import { isNoiseFilePath } from './code-change-analyzer.js';
import { detectFileTechStack, isExemptDocOrConfigPath } from './quality-guard.js';
import type {
  DeliveryReceipt,
  SilentRiskCode,
  SilentRiskFinding,
  SilentRiskReport,
  SilentRiskSeverity,
  WaveFileDiffInput,
  WorkWave,
  WorkspaceSilentRiskInput,
} from './types.js';

// ============================================================================
// Pure 0-Token Silent Risk Radar & Option-A Delivery Receipt Reconciliation
//
// Zero Node I/O, zero clocks, zero LLM calls, 100% deterministic.
// ============================================================================

const MAX_FINDINGS = 24;
const MAX_SNIPPET_CHARS = 96;

export interface ParsedDiffLine {
  readonly kind: 'added' | 'removed';
  readonly line: number;
  readonly text: string;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/u;

const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__)\//iu;
const TEST_SUFFIX_RE = /\.(?:test|spec)\.[^./]+$/iu;
const SWIFT_TEST_FILE_RE = /Tests?\.swift$/u;

const TS_JS_EXTS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
]);
const JAVA_KT_EXTS: ReadonlySet<string> = new Set(['.java', '.kt', '.kts']);
const CODE_FILE_EXTS: ReadonlySet<string> = new Set([
  ...TS_JS_EXTS,
  '.swift',
  '.py',
  '.go',
  '.rs',
  ...JAVA_KT_EXTS,
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
]);

// Rule 1: Public / exported declaration patterns on removed (-) lines
const TS_PUBLIC_CONTRACT_RE =
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u;
const SWIFT_PUBLIC_CONTRACT_RE =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:public|open)\s+(?:final\s+|static\s+|class\s+|override\s+|nonisolated\s+|mutating\s+)*(?:func|struct|class|enum|protocol|actor|var|let|typealias|init)\b/u;
const GO_PUBLIC_CONTRACT_RE =
  /^\s*(?:func\s+(?:\([^)]+\)\s*)?[A-Z][A-Za-z0-9_]*\s*\(|type\s+[A-Z][A-Za-z0-9_]*\s+(?:struct|interface)\b)/u;
const RUST_PUBLIC_CONTRACT_RE =
  /^\s*pub(?:\([^)]+\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+[A-Za-z_][A-Za-z0-9_]*/u;
const PYTHON_PUBLIC_CONTRACT_RE =
  /^(?:async\s+)?def\s+[a-zA-Z][A-Za-z0-9_]*\s*\(|^class\s+[A-Z][A-Za-z0-9_]*/u;
const JAVA_KT_PUBLIC_CONTRACT_RE =
  /^\s*public\s+(?:static\s+|final\s+|abstract\s+)*(?:class|interface|enum|record|[\w<>\[\]?]+\s+[A-Za-z_][A-Za-z0-9_]*\s*\()/u;

// Rule 2: Test assertions & skip markers
const ASSERTION_COUNT_RE =
  /\b(?:expect|assert|assertEqual|assertTrue|assertFalse|XCTAssert\w*|XCTUnwrap|XCTFail)\s*[.(]|#expect\s*\(/gu;
const TEST_SKIP_RE =
  /\b(?:it|test|describe)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bXCTSkip\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\s*\(/u;

// Rule 3: Suppressed checks & empty catch / silent error swallow
const CHECK_SUPPRESSION_RE =
  /@ts-ignore\b|@ts-expect-error\b|@ts-nocheck\b|eslint-disable(?:-next-line|-line)?\b|swiftlint:disable\b|#\s*(?:noqa|type:\s*ignore)\b|#\[allow\(|\/\/\s*nolint\b/iu;
const SINGLE_LINE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/u;
const PROMISE_SILENT_SWALLOW_RE =
  /\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)?\s*=>\s*(?:\{\s*\}|undefined|null)\s*\)/u;
const PYTHON_EXCEPT_PASS_RE = /\bexcept\b[^:]*:\s*pass\b/u;
const MULTILINE_CATCH_OPEN_RE =
  /\bcatch(?:\s*\([^)]*\)|\s+[A-Za-z_][\w.<>,\s]*)?\s*\{\s*$/u;
const CLOSING_BRACE_LINE_RE = /^\}\s*;?$/u;

// Rule 4: High-impact config / build / policy / guard paths
const HIGH_IMPACT_BASENAMES: ReadonlySet<string> = new Set([
  'package.json',
  'Package.swift',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'Makefile',
  'Info.plist',
  '.env',
  '.env.local',
  '.env.production',
]);
const TSCONFIG_RE = /^tsconfig(?:\.[^/]+)?\.json$/iu;
const AGENTPULSE_RULES_RE = /\.agentpulse\/rules\.json$/iu;
const GITHUB_WORKFLOW_RE = /^\.github\/workflows\//iu;
const DOCKERFILE_RE = /^Dockerfile(?:\..+)?$/iu;
const DOCKER_COMPOSE_RE = /^docker-compose(?:\.[^/]+)?\.ya?ml$/iu;
const ENTITLEMENTS_RE = /\.entitlements$/iu;
const BUILD_APP_SCRIPT_RE = /build-app\.sh$/iu;
const VITE_CONFIG_RE = /^(?:vite|vitest)\.config\.[^/]+$/iu;

// Rule 6: Hardcoded secrets & security/TLS bypasses
const EXAMPLE_OR_FIXTURE_PATH_RE =
  /(?:^|\/)(?:fixtures?|examples?|samples?|mocks?)\/|(?:\.example|\.sample)$/iu;
const PLACEHOLDER_TOKEN_RE =
  /test|example|dummy|placeholder|fake|sample|redacted|your_|xxxx|000000/iu;
const ALL_SAME_CHAR_RE = /^(.)\1+$/u;

interface SecretPatternSpec {
  readonly regex: RegExp;
  readonly keepPrefixGroup1?: boolean;
}

const SECRET_PATTERN_SPECS: readonly SecretPatternSpec[] = [
  { regex: /\b(sk-(?:proj-|ant-)?)([A-Za-z0-9_-]{20,})\b/gu },
  { regex: /\b((?:ghp|gho|ghu|ghs|ghr)_)([A-Za-z0-9]{30,})\b/gu },
  { regex: /\b(AKIA)([0-9A-Z]{16})\b/gu },
  { regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/gu },
  { regex: /\b(SEC)([0-9a-f]{40,})\b/gu },
  { regex: /(access_token=)([0-9a-f]{32,})/gu, keepPrefixGroup1: true },
];

const TLS_BYPASS_RE =
  /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b|\bInsecureSkipVerify\s*:\s*true\b/u;
const PYTHON_VERIFY_FALSE_RE = /\bverify\s*=\s*False\b/u;

// Rule 7: Placeholder or stub added
const GENERIC_THROW_STUB_RE =
  /\bthrow\s+new\s+Error\s*\(\s*['"](?:not\s+implemented|todo|unimplemented|stub|placeholder)[^'"]*['"]/iu;
const RUST_STUB_MACRO_RE = /\b(?:todo|unimplemented)!\s*\(/u;
const SWIFT_FATAL_STUB_RE =
  /\bfatalError\s*\(\s*"(?:TODO|FIXME|not\s+implemented|unimplemented)[^"]*"/iu;
const PYTHON_NOT_IMPLEMENTED_RE = /\braise\s+NotImplementedError\b/u;
const EXPLICIT_UNIMPLEMENTED_COMMENT_RE =
  /(?:\/\/|#)\s*(?:TODO|FIXME)\s*[:：]\s*(?:implement|finish|stub|placeholder|not\s+implemented|待实现|占位|先占位|后续补)/iu;

// Rule 8: Debug leftovers
const JS_DEBUGGER_RE = /^\s*debugger\s*;?\s*$/u;
const JS_CONSOLE_DEBUG_RE = /\bconsole\.(?:log|debug|trace)\s*\(/u;
const CONSOLE_EXEMPT_PATH_RE = /(?:^|\/)(?:cli|bin|scripts?)\//iu;
const CONSOLE_EXEMPT_BASENAMES: ReadonlySet<string> = new Set([
  'cli.ts',
  'cli.js',
  'logger.ts',
]);
const PYTHON_DEBUG_RE = /\b(?:pdb\.set_trace|breakpoint)\s*\(/u;
const RUST_DEBUG_RE = /\bdbg!\s*\(/u;
const SWIFT_DEBUG_RE = /\b(?:debugPrint|NSLog)\s*\(/u;
const JAVA_KT_DEBUG_RE = /\bSystem\.out\.println\s*\(/u;

function normalizeRelativePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/');
}

function normalizeWorkspacePrefix(workspaceCwd: string | undefined): string {
  if (workspaceCwd === undefined) {
    return '';
  }
  const norm = workspaceCwd
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '');
  return norm;
}

function stripWorkspacePrefix(normPath: string, workspacePrefix: string): string {
  if (workspacePrefix.length === 0) {
    return normPath;
  }
  if (normPath.startsWith(`${workspacePrefix}/`)) {
    return normPath.slice(workspacePrefix.length + 1);
  }
  // macOS `/private/var` <-> `/var` and `/private/tmp` <-> `/tmp` alias tolerance
  const altPrefix = workspacePrefix.startsWith('/private/')
    ? workspacePrefix.slice('/private'.length)
    : `/private${workspacePrefix}`;
  if (normPath.startsWith(`${altPrefix}/`)) {
    return normPath.slice(altPrefix.length + 1);
  }
  return normPath;
}

function resolveMatchingWavePath(
  normDiffPath: string,
  waveFiles: readonly string[],
  originalIndexByPath: ReadonlyMap<string, number>,
): string | undefined {
  if (originalIndexByPath.has(normDiffPath)) {
    return normDiffPath;
  }
  const diffIsAbs = normDiffPath.startsWith('/');
  const suffixMatches: string[] = [];
  for (const wavePath of waveFiles) {
    const waveIsAbs = wavePath.startsWith('/');
    if (!diffIsAbs && waveIsAbs && wavePath.endsWith(`/${normDiffPath}`)) {
      suffixMatches.push(wavePath);
    } else if (diffIsAbs && !waveIsAbs && normDiffPath.endsWith(`/${wavePath}`)) {
      suffixMatches.push(wavePath);
    }
  }
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
}

function basenameOf(normPath: string): string {
  const trimmed = normPath.replace(/\/+$/u, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function extensionOf(normPath: string): string {
  const base = basenameOf(normPath);
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) {
    return '';
  }
  return base.slice(idx).toLowerCase();
}

function isCodeFilePath(normPath: string): boolean {
  return CODE_FILE_EXTS.has(extensionOf(normPath));
}

function clipSnippet(text: string): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= MAX_SNIPPET_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_SNIPPET_CHARS - 1).trimEnd()}…`;
}

function isPureCommentLine(text: string, allowHashComment: boolean): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  ) {
    return true;
  }
  if (allowHashComment && trimmed.startsWith('#') && !/^#expect\s*\(/u.test(trimmed)) {
    return true;
  }
  return false;
}

function matchesPublicContractForExt(lineText: string, ext: string): boolean {
  if (TS_JS_EXTS.has(ext)) {
    return TS_PUBLIC_CONTRACT_RE.test(lineText);
  }
  if (ext === '.swift') {
    return SWIFT_PUBLIC_CONTRACT_RE.test(lineText);
  }
  if (ext === '.go') {
    return GO_PUBLIC_CONTRACT_RE.test(lineText);
  }
  if (ext === '.rs') {
    return RUST_PUBLIC_CONTRACT_RE.test(lineText);
  }
  if (ext === '.py') {
    return PYTHON_PUBLIC_CONTRACT_RE.test(lineText);
  }
  if (JAVA_KT_EXTS.has(ext)) {
    return JAVA_KT_PUBLIC_CONTRACT_RE.test(lineText);
  }
  return false;
}

function countAssertionMatches(lineText: string): number {
  const matches = lineText.match(ASSERTION_COUNT_RE);
  return matches === null ? 0 : matches.length;
}

function isEmptyCatchInAddedLines(
  addedLines: readonly ParsedDiffLine[],
): ParsedDiffLine | undefined {
  for (let i = 0; i < addedLines.length; i += 1) {
    const entry = addedLines[i]!;
    if (isPureCommentLine(entry.text, true)) {
      continue;
    }
    if (
      SINGLE_LINE_EMPTY_CATCH_RE.test(entry.text) ||
      PROMISE_SILENT_SWALLOW_RE.test(entry.text) ||
      PYTHON_EXCEPT_PASS_RE.test(entry.text)
    ) {
      return entry;
    }
    if (MULTILINE_CATCH_OPEN_RE.test(entry.text)) {
      let prevLine = entry.line;
      for (let j = i + 1; j < addedLines.length; j += 1) {
        const nextEntry = addedLines[j]!;
        if (nextEntry.line !== prevLine + 1) {
          break;
        }
        prevLine = nextEntry.line;
        const trimmed = nextEntry.text.trim();
        if (trimmed.length === 0) {
          continue;
        }
        if (CLOSING_BRACE_LINE_RE.test(trimmed)) {
          return entry;
        }
        break;
      }
    }
  }
  return undefined;
}

function isPlaceholderSecret(fullMatch: string, secretBody: string): boolean {
  if (PLACEHOLDER_TOKEN_RE.test(fullMatch)) {
    return true;
  }
  return secretBody.length > 0 && ALL_SAME_CHAR_RE.test(secretBody);
}

function maskSecretToken(token: string): string {
  if (token.length <= 8) {
    return '***';
  }
  return `${token.slice(0, 4)}***${token.slice(-4)}`;
}

export function scanAndRedactSecretLine(lineText: string): string | undefined {
  let hasRealSecret = false;
  let redacted = lineText;

  for (const spec of SECRET_PATTERN_SPECS) {
    spec.regex.lastIndex = 0;
    redacted = redacted.replace(
      spec.regex,
      (fullMatch: string, g1?: string, g2?: string): string => {
        const body = g2 ?? g1 ?? fullMatch;
        if (isPlaceholderSecret(fullMatch, body)) {
          return fullMatch;
        }
        hasRealSecret = true;
        if (spec.keepPrefixGroup1 && g1 !== undefined && g2 !== undefined) {
          return `${g1}${maskSecretToken(g2)}`;
        }
        return maskSecretToken(fullMatch);
      },
    );
  }

  return hasRealSecret ? clipSnippet(redacted) : undefined;
}

function matchesTlsBypassForExt(lineText: string, ext: string): boolean {
  if (TLS_BYPASS_RE.test(lineText)) {
    return true;
  }
  return ext === '.py' && PYTHON_VERIFY_FALSE_RE.test(lineText);
}

function matchesPlaceholderOrStub(lineText: string, ext: string): boolean {
  if (EXPLICIT_UNIMPLEMENTED_COMMENT_RE.test(lineText)) {
    return true;
  }
  if (isPureCommentLine(lineText, true)) {
    return false;
  }
  if (GENERIC_THROW_STUB_RE.test(lineText)) {
    return true;
  }
  if (ext === '.rs' && RUST_STUB_MACRO_RE.test(lineText)) {
    return true;
  }
  if (ext === '.swift' && SWIFT_FATAL_STUB_RE.test(lineText)) {
    return true;
  }
  if (ext === '.py' && PYTHON_NOT_IMPLEMENTED_RE.test(lineText)) {
    return true;
  }
  return false;
}

function isConsoleDebugExemptPath(normPath: string): boolean {
  if (CONSOLE_EXEMPT_PATH_RE.test(normPath)) {
    return true;
  }
  return CONSOLE_EXEMPT_BASENAMES.has(basenameOf(normPath).toLowerCase());
}

function matchesDebugLeftover(lineText: string, normPath: string, ext: string): boolean {
  if (TS_JS_EXTS.has(ext)) {
    if (JS_DEBUGGER_RE.test(lineText)) {
      return true;
    }
    return !isConsoleDebugExemptPath(normPath) && JS_CONSOLE_DEBUG_RE.test(lineText);
  }
  if (ext === '.py') {
    return PYTHON_DEBUG_RE.test(lineText);
  }
  if (ext === '.rs') {
    return RUST_DEBUG_RE.test(lineText);
  }
  if (ext === '.swift') {
    return SWIFT_DEBUG_RE.test(lineText);
  }
  if (JAVA_KT_EXTS.has(ext)) {
    return JAVA_KT_DEBUG_RE.test(lineText);
  }
  return false;
}

/**
 * Returns true if the path belongs to an exempted fixture/mock/example/sample path
 * (never exempts `tests/` as a whole).
 */
export function isExemptSecretFixturePath(filePath: string): boolean {
  const norm = normalizeRelativePath(filePath);
  if (norm.length === 0) {
    return false;
  }
  return EXAMPLE_OR_FIXTURE_PATH_RE.test(norm);
}

/**
 * Returns true if the given path points to a test file across TS/JS, Swift, Python, Go, or Rust.
 */
export function isTestFilePath(filePath: string): boolean {
  const norm = normalizeRelativePath(filePath);
  if (norm.length === 0) {
    return false;
  }
  return (
    TEST_DIR_RE.test(norm) ||
    TEST_SUFFIX_RE.test(norm) ||
    SWIFT_TEST_FILE_RE.test(norm)
  );
}

/**
 * Returns true for high-impact configuration, build, manifest, workflow, or guard boundary files.
 */
export function isHighImpactConfigPath(filePath: string): boolean {
  const norm = normalizeRelativePath(filePath);
  if (norm.length === 0) {
    return false;
  }
  const base = basenameOf(norm);
  return (
    HIGH_IMPACT_BASENAMES.has(base) ||
    TSCONFIG_RE.test(base) ||
    AGENTPULSE_RULES_RE.test(norm) ||
    GITHUB_WORKFLOW_RE.test(norm) ||
    DOCKERFILE_RE.test(base) ||
    DOCKER_COMPOSE_RE.test(base) ||
    ENTITLEMENTS_RE.test(base) ||
    BUILD_APP_SCRIPT_RE.test(norm) ||
    VITE_CONFIG_RE.test(base)
  );
}

/**
 * Deterministically parses unified diff hunks into added/removed lines with 1-based line numbers.
 */
export function parseUnifiedDiffChanges(unifiedDiff: string): readonly ParsedDiffLine[] {
  if (unifiedDiff.length === 0) {
    return [];
  }
  const lines = unifiedDiff.replace(/\r\n?/gu, '\n').split('\n');
  const result: ParsedDiffLine[] = [];
  let inHunk = false;
  let newLine = 1;

  for (const rawLine of lines) {
    if (rawLine.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(rawLine);
    if (hunkMatch !== null) {
      const parsedNewStart = Number.parseInt(hunkMatch[3] ?? '1', 10);
      newLine = Number.isFinite(parsedNewStart) ? parsedNewStart : 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      // Skip diff metadata headers before the first hunk (index, ---, +++, mode, rename, etc.)
      continue;
    }
    if (rawLine.startsWith('\\ No newline')) {
      continue;
    }
    if (rawLine.startsWith(' ')) {
      newLine += 1;
      continue;
    }
    if (rawLine.startsWith('+')) {
      const lineNum = Math.max(1, newLine);
      result.push({
        kind: 'added',
        line: lineNum,
        text: rawLine.slice(1),
      });
      newLine += 1;
      continue;
    }
    if (rawLine.startsWith('-')) {
      result.push({
        kind: 'removed',
        line: Math.max(1, newLine),
        text: rawLine.slice(1),
      });
    }
  }

  return result;
}

function scanDiffBasedRulesForFile(
  normPath: string,
  parsedLines: readonly ParsedDiffLine[],
): SilentRiskFinding[] {
  const findings: SilentRiskFinding[] = [];
  const isTest = isTestFilePath(normPath);
  const isCode = isCodeFilePath(normPath);
  const ext = extensionOf(normPath);

  const removedLines = parsedLines.filter((entry) => entry.kind === 'removed');
  const addedLines = parsedLines.filter((entry) => entry.kind === 'added');

  // Rule 1: public_contract_change (non-test code files only, removed lines only)
  if (!isTest && isCode) {
    for (const entry of removedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      if (matchesPublicContractForExt(entry.text, ext)) {
        const snippet = clipSnippet(entry.text);
        findings.push({
          code: 'public_contract_change',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: '修改对外接口',
          detail: `修改或删除了导出/公共接口声明：${snippet}`,
          snippet,
        });
        break;
      }
    }
  }

  // Rule 2: test_assertion_weakened (test files only)
  if (isTest) {
    let firstSkip: ParsedDiffLine | undefined;
    for (const entry of addedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      if (TEST_SKIP_RE.test(entry.text)) {
        firstSkip = entry;
        break;
      }
    }

    let removedAssertions = 0;
    let firstRemovedAssertion: ParsedDiffLine | undefined;
    for (const entry of removedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      const count = countAssertionMatches(entry.text);
      if (count > 0) {
        removedAssertions += count;
        if (firstRemovedAssertion === undefined) {
          firstRemovedAssertion = entry;
        }
      }
    }

    let addedAssertions = 0;
    for (const entry of addedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      addedAssertions += countAssertionMatches(entry.text);
    }

    if (firstSkip !== undefined) {
      const snippet = clipSnippet(firstSkip.text);
      findings.push({
        code: 'test_assertion_weakened',
        severity: 'high',
        filePath: normPath,
        line: firstSkip.line,
        label: '跳过测试',
        detail: '新增跳过测试标记',
        snippet,
      });
    } else if (removedAssertions > addedAssertions && firstRemovedAssertion !== undefined) {
      const delta = removedAssertions - addedAssertions;
      const snippet = clipSnippet(firstRemovedAssertion.text);
      findings.push({
        code: 'test_assertion_weakened',
        severity: 'high',
        filePath: normPath,
        line: firstRemovedAssertion.line,
        label: '删减断言',
        detail: `测试断言净减少 ${delta} 处`,
        snippet,
      });
    }
  }

  // Rule 3: error_or_check_suppressed (non-test code files only, added lines only)
  if (!isTest && isCode) {
    let suppressionEntry: ParsedDiffLine | undefined;
    for (const entry of addedLines) {
      if (CHECK_SUPPRESSION_RE.test(entry.text)) {
        suppressionEntry = entry;
        break;
      }
    }
    if (suppressionEntry !== undefined) {
      const snippet = clipSnippet(suppressionEntry.text);
      findings.push({
        code: 'error_or_check_suppressed',
        severity: 'high',
        filePath: normPath,
        line: suppressionEntry.line,
        label: '跳过静态检查',
        detail: '新增类型或 Lint 检查抑制指令',
        snippet,
      });
    } else {
      const emptyCatchEntry = isEmptyCatchInAddedLines(addedLines);
      if (emptyCatchEntry !== undefined) {
        const snippet = clipSnippet(emptyCatchEntry.text);
        findings.push({
          code: 'error_or_check_suppressed',
          severity: 'high',
          filePath: normPath,
          line: emptyCatchEntry.line,
          label: '静默吞异常',
          detail: '新增空 catch 或静默吞错逻辑',
          snippet,
        });
      }
    }
  }

  // Rule 6: hardcoded_secret_or_bypass (non-test, non-example/fixture paths, added lines only)
  if (!isTest && !EXAMPLE_OR_FIXTURE_PATH_RE.test(normPath)) {
    let secretHit: { line: number; snippet: string } | undefined;
    for (const entry of addedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      const redactedSnippet = scanAndRedactSecretLine(entry.text);
      if (redactedSnippet !== undefined) {
        secretHit = { line: entry.line, snippet: redactedSnippet };
        break;
      }
    }

    if (secretHit !== undefined) {
      findings.push({
        code: 'hardcoded_secret_or_bypass',
        severity: 'high',
        filePath: normPath,
        line: secretHit.line,
        label: '疑含硬编码密钥',
        detail: '新增疑似硬编码 API 密钥或私钥凭证',
        snippet: secretHit.snippet,
      });
    } else if (isCode) {
      for (const entry of addedLines) {
        if (isPureCommentLine(entry.text, true)) {
          continue;
        }
        if (matchesTlsBypassForExt(entry.text, ext)) {
          findings.push({
            code: 'hardcoded_secret_or_bypass',
            severity: 'high',
            filePath: normPath,
            line: entry.line,
            label: '弱化安全校验',
            detail: '新增关闭 TLS/证书校验的绕过配置',
            snippet: clipSnippet(entry.text),
          });
          break;
        }
      }
    }
  }

  // Rule 7: placeholder_or_stub_added (non-test code files, added lines only)
  if (!isTest && isCode) {
    for (const entry of addedLines) {
      if (matchesPlaceholderOrStub(entry.text, ext)) {
        findings.push({
          code: 'placeholder_or_stub_added',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: '疑似未实现占位',
          detail: '新增未实现存根或占位实现，可能存在未真正生效的风险',
          snippet: clipSnippet(entry.text),
        });
        break;
      }
    }
  }

  // Rule 8: debug_leftover (non-test code files, added lines only, skip pure comments)
  if (!isTest && isCode) {
    for (const entry of addedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      if (matchesDebugLeftover(entry.text, normPath, ext)) {
        findings.push({
          code: 'debug_leftover',
          severity: 'medium',
          filePath: normPath,
          line: entry.line,
          label: '残留调试输出',
          detail: '新增调试断点或临时控制台打印语句',
          snippet: clipSnippet(entry.text),
        });
        break;
      }
    }
  }

  return findings;
}

function findingPriorityRank(finding: SilentRiskFinding): number {
  if (finding.severity === 'high') {
    return 0;
  }
  return finding.code === 'unverified_source_mutation' ? 2 : 1;
}

function buildReportSummary(
  codeHighCount: number,
  codeMediumCount: number,
  unverifiedCount: number,
  isSandboxBlocked: boolean,
): string {
  const substantiveTotal = codeHighCount + codeMediumCount;
  let core = '';
  if (codeHighCount > 0 && codeMediumCount > 0) {
    core = `含 ${codeHighCount} 处高风险隐患（共 ${substantiveTotal} 处待复核）`;
  } else if (codeHighCount > 0) {
    core = `含 ${codeHighCount} 处高风险隐患待复核`;
  } else if (codeMediumCount > 0) {
    core = `含 ${codeMediumCount} 处代码隐患待复核`;
  }

  if (unverifiedCount === 0) {
    return core;
  }

  const unverifiedPart = `${unverifiedCount} 个文件${isSandboxBlocked ? '待沙箱外重跑' : '待验证'}`;
  if (core.length === 0) {
    return unverifiedPart;
  }
  if (codeHighCount > 0 && codeMediumCount === 0) {
    return `含 ${codeHighCount} 处高风险隐患 · ${unverifiedPart}`;
  }
  return `${core} · ${unverifiedPart}`;
}

/**
 * Pure 0-token scanner for silent risks inside a single WorkWave's mutated files (`wave.codeChanges`).
 * Any extra file diffs outside `wave.codeChanges` are strictly ignored.
 */
export function scanWaveSilentRisks(input: {
  readonly wave: WorkWave;
  readonly fileDiffs?: readonly WaveFileDiffInput[];
  readonly workspaceCwd?: string;
}): SilentRiskReport | undefined {
  const { wave, fileDiffs, workspaceCwd } = input;
  const codeChanges = wave.codeChanges ?? [];
  if (codeChanges.length === 0) {
    return undefined;
  }

  const workspacePrefix = normalizeWorkspacePrefix(workspaceCwd);

  // Strictly scope to files present in wave.codeChanges (skip noise/temp paths)
  const waveFiles: string[] = [];
  const originalIndexByPath = new Map<string, number>();
  for (const change of codeChanges) {
    const rawNorm = normalizeRelativePath(change.path);
    if (rawNorm.length === 0 || isNoiseFilePath(rawNorm)) {
      continue;
    }
    const normPath = stripWorkspacePrefix(rawNorm, workspacePrefix);
    if (normPath.length === 0) {
      continue;
    }
    if (!originalIndexByPath.has(normPath)) {
      originalIndexByPath.set(normPath, waveFiles.length);
      waveFiles.push(normPath);
    }
  }

  if (waveFiles.length === 0) {
    return undefined;
  }

  // Index diffs ONLY for paths in waveFiles (ignore unrelated files in fileDiffs).
  // Supports both exact match and unambiguous absolute-vs-cwd-relative path match.
  const diffByPath = new Map<string, WaveFileDiffInput>();
  if (fileDiffs !== undefined) {
    for (const diff of fileDiffs) {
      const rawDiffPath = normalizeRelativePath(diff.filePath);
      const normDiffPath = stripWorkspacePrefix(rawDiffPath, workspacePrefix);
      const matchedWavePath = resolveMatchingWavePath(
        normDiffPath,
        waveFiles,
        originalIndexByPath,
      );
      if (matchedWavePath === undefined || diffByPath.has(matchedWavePath)) {
        continue;
      }
      diffByPath.set(matchedWavePath, diff);
    }
  }

  const rawFindings: SilentRiskFinding[] = [];
  const receipt = !wave.isRunning ? wave.deliveryReceipt : undefined;

  for (const normPath of waveFiles) {
    const diffEntry = diffByPath.get(normPath);
    const unifiedDiff = diffEntry?.unifiedDiff;
    const semanticFindings = diffEntry?.semanticFindings ?? [];
    const hasSemanticTestTamper = semanticFindings.some(
      (item) => item.code === 'test_assertion_weakened',
    );
    if (semanticFindings.length > 0) {
      for (const item of semanticFindings) {
        rawFindings.push({
          ...item,
          filePath: normPath,
        });
      }
    }
    if (unifiedDiff !== undefined && unifiedDiff.length > 0) {
      const parsedLines = parseUnifiedDiffChanges(unifiedDiff);
      if (parsedLines.length > 0) {
        const diffFindings = scanDiffBasedRulesForFile(normPath, parsedLines);
        for (const item of diffFindings) {
          // When M10.1 AST analyzer already emitted precise test-tampering findings for this test file,
          // suppress only the coarse regex assertion-count fallback (still keep explicit `.skip` skips).
          if (
            hasSemanticTestTamper &&
            item.code === 'test_assertion_weakened' &&
            item.label === '删减断言'
          ) {
            continue;
          }
          rawFindings.push(item);
        }
      }
    }

    // Rule 4: config_or_guard_modified (pure path check, works even without diff)
    if (isHighImpactConfigPath(normPath)) {
      rawFindings.push({
        code: 'config_or_guard_modified',
        severity: 'medium',
        filePath: normPath,
        label: '修改构建或配置',
        detail: '修改了项目配置、构建或门禁边界文件',
      });
    }

    // Rule 5: unverified_source_mutation (finished wave with deliveryReceipt)
    if (receipt !== undefined && !isExemptDocOrConfigPath(normPath)) {
      const fileStack = detectFileTechStack(normPath);
      const isUnverifiedVerdict =
        receipt.verdict === 'unverified_mutation' || receipt.verdict === 'failing_exit';
      const isUncoveredStack =
        receipt.uncoveredStacks !== undefined &&
        receipt.uncoveredStacks.length > 0 &&
        fileStack !== undefined &&
        receipt.uncoveredStacks.includes(fileStack);
      const isCoveredByVerifiedStacks =
        receipt.verifiedStacks !== undefined &&
        receipt.verifiedStacks.length > 0 &&
        (receipt.verifiedStacks.includes('all') ||
          (fileStack !== undefined && receipt.verifiedStacks.includes(fileStack)));
      const isAlreadyVerifiedStack =
        receipt.verdict === 'unverified_mutation' &&
        receipt.sandboxBlocked !== true &&
        !isUncoveredStack &&
        isCoveredByVerifiedStacks;
      if (!isAlreadyVerifiedStack && (isUnverifiedVerdict || isUncoveredStack)) {
        if (receipt.sandboxBlocked === true) {
          rawFindings.push({
            code: 'unverified_source_mutation',
            severity: 'medium',
            filePath: normPath,
            label: '沙箱待重跑',
            detail: '本轮校验因沙箱权限受限中断，建议在沙箱外补跑验证',
          });
        } else {
          rawFindings.push({
            code: 'unverified_source_mutation',
            severity: 'medium',
            filePath: normPath,
            label: '缺少测试验证',
            detail: '本轮修改后缺少匹配的编译或测试通过记录',
          });
        }
      }
    }
  }

  if (rawFindings.length === 0) {
    return undefined;
  }

  // Deduplicate by (filePath, code) for general findings; for M10.1 `test_assertion_weakened`,
  // allow up to 2 distinct semantic labels per file (e.g. `断言被改弱` + `删减测试用例`).
  const seenKeys = new Set<string>();
  const testTamperCountByFile = new Map<string, number>();
  const deduped: SilentRiskFinding[] = [];
  for (const finding of rawFindings) {
    const isTestTamper = finding.code === 'test_assertion_weakened';
    const key = isTestTamper
      ? `${finding.filePath}\0${finding.code}\0${finding.label}`
      : `${finding.filePath}\0${finding.code}`;
    if (seenKeys.has(key)) {
      continue;
    }
    if (isTestTamper) {
      const prevCount = testTamperCountByFile.get(finding.filePath) ?? 0;
      if (prevCount >= 2) {
        continue;
      }
      testTamperCountByFile.set(finding.filePath, prevCount + 1);
    }
    seenKeys.add(key);
    deduped.push(finding);
  }

  // Sort high -> substantive medium -> unverified_source_mutation (stable sort preserves wave file order)
  deduped.sort((left, right) => findingPriorityRank(left) - findingPriorityRank(right));
  const findings = deduped.slice(0, MAX_FINDINGS);

  let highCount = 0;
  let mediumCount = 0;
  let codeMediumCount = 0;
  let unverifiedCount = 0;
  const statsByFile = new Map<
    string,
    { hasHigh: boolean; hasSubstantiveMedium: boolean; count: number; originalIndex: number }
  >();

  for (const finding of findings) {
    const isUnverified = finding.code === 'unverified_source_mutation';
    const isSubstantiveMedium = finding.severity === 'medium' && !isUnverified;
    if (finding.severity === 'high') {
      highCount += 1;
    } else {
      mediumCount += 1;
      if (isUnverified) {
        unverifiedCount += 1;
      } else {
        codeMediumCount += 1;
      }
    }
    const existing = statsByFile.get(finding.filePath);
    if (existing === undefined) {
      statsByFile.set(finding.filePath, {
        hasHigh: finding.severity === 'high',
        hasSubstantiveMedium: isSubstantiveMedium,
        count: 1,
        originalIndex: originalIndexByPath.get(finding.filePath) ?? Number.MAX_SAFE_INTEGER,
      });
    } else {
      existing.hasHigh = existing.hasHigh || finding.severity === 'high';
      existing.hasSubstantiveMedium = existing.hasSubstantiveMedium || isSubstantiveMedium;
      existing.count += 1;
    }
  }

  const focusReviewFiles = [...statsByFile.entries()]
    .sort(([, left], [, right]) => {
      if (left.hasHigh !== right.hasHigh) {
        return left.hasHigh ? -1 : 1;
      }
      if (left.hasSubstantiveMedium !== right.hasSubstantiveMedium) {
        return left.hasSubstantiveMedium ? -1 : 1;
      }
      if (left.count !== right.count) {
        return right.count - left.count;
      }
      return left.originalIndex - right.originalIndex;
    })
    .map(([filePath]) => filePath);

  return {
    findings,
    highCount,
    mediumCount,
    focusReviewFiles,
    summary: buildReportSummary(
      highCount,
      codeMediumCount,
      unverifiedCount,
      receipt?.sandboxBlocked === true,
    ),
  };
}

/**
 * Option-A reconciliation: attaches `silentRisk` to the wave and appends its concise summary
 * onto `deliveryReceipt.summary` WITHOUT ever modifying `deliveryReceipt.verdict`.
 * Path & verification rules still run even when `input` is absent or `input.waveId !== wave.id`.
 */
export function reconcileWaveWithSilentRisk(
  wave: WorkWave,
  input?: WorkspaceSilentRiskInput,
  workspaceCwd?: string,
): WorkWave {
  const fileDiffs =
    input !== undefined && input.waveId === wave.id ? input.fileDiffs : undefined;
  const report = scanWaveSilentRisks({
    wave,
    fileDiffs,
    ...(workspaceCwd === undefined ? {} : { workspaceCwd }),
  });
  if (report === undefined) {
    return wave;
  }

  let updatedReceipt: DeliveryReceipt | undefined;
  if (wave.deliveryReceipt !== undefined) {
    const isUnverifiedNoSandbox =
      wave.deliveryReceipt.verdict === 'unverified_mutation' &&
      wave.deliveryReceipt.sandboxBlocked !== true;
    const summaryForReceipt = isUnverifiedNoSandbox
      ? buildReportSummary(
          report.highCount,
          report.findings.filter(
            (finding) =>
              finding.severity === 'medium' && finding.code !== 'unverified_source_mutation',
          ).length,
          0,
          false,
        )
      : report.summary;
    const currentSummary = wave.deliveryReceipt.summary;
    const nextSummary =
      summaryForReceipt.length === 0 || currentSummary.includes(summaryForReceipt)
        ? currentSummary
        : currentSummary.length > 0
          ? `${currentSummary} · ${summaryForReceipt}`
          : summaryForReceipt;
    if (nextSummary !== currentSummary) {
      updatedReceipt = {
        ...wave.deliveryReceipt,
        summary: nextSummary,
      };
    }
  }

  return {
    ...wave,
    silentRisk: report,
    ...(updatedReceipt === undefined ? {} : { deliveryReceipt: updatedReceipt }),
  };
}
