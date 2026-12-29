import { isNoiseFilePath } from './code-change-analyzer.js';
import { classifyFilePath, type FileClassification } from './file-classifier.js';
import type {
  DeliveryReceipt,
  SilentRiskFinding,
  SilentRiskReport,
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
  /\b(?:expect|assert|assertEqual|assertEquals|assertNotEquals|assertTrue|assertFalse|assertNull|assertNotNull|assertThrows|assertThat|verify|XCTAssert\w*|XCTUnwrap|XCTFail)\s*\(|\b(?:assert|require)\.[A-Za-z_]\w*\s*\(|\bt\.(?:Errorf?|Fatalf?)\s*\(|#expect\s*\(|assert_(?:eq|ne)!\s*\(|assert!\s*\(/gu;
const TEST_SKIP_RE =
  /\b(?:it|test|describe)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bXCTSkip\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\s*\(/u;

// Rule 3: Suppressed checks & empty catch / silent error swallow
const SLASH_CHECK_SUPPRESSION_RE =
  /(?:^|\s)(?:\/\/|\/\*)\s*(?:@ts-ignore|@ts-expect-error|@ts-nocheck|eslint-disable(?:-next-line|-line)?|swiftlint:disable|nolint)\b/iu;
const TS_NOCHECK_SUPPRESSION_RE = /(?:^|\s)(?:\/\/|\/\*)\s*@ts-nocheck\b/iu;
const PYTHON_CHECK_SUPPRESSION_RE = /(?:^|\s)#\s*(?:noqa|type:\s*ignore)\b/iu;
const RUST_CHECK_SUPPRESSION_RE = /^\s*#\[allow\(/u;
const SINGLE_LINE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/u;
const PROMISE_SILENT_SWALLOW_RE =
  /\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)?\s*=>\s*(?:\{\s*\}|undefined|null)\s*\)/u;
const PYTHON_EXCEPT_PASS_RE = /\bexcept\b[^:]*:\s*pass\b/u;
const MULTILINE_CATCH_OPEN_RE =
  /\bcatch(?:\s*\([^)]*\)|\s+[A-Za-z_][\w.<>,\s]*)?\s*\{\s*$/u;
const CLOSING_BRACE_LINE_RE = /^\}\s*;?$/u;

// Rule 6: Hardcoded secrets & security/TLS bypasses
const EXAMPLE_OR_FIXTURE_PATH_RE =
  /(?:^|\/)(?:fixtures?|__fixtures__|mocks?|__mocks__|testdata|examples?|samples?|src\/test\/resources)\/|(?:\.example|\.sample|\.template)$/iu;
const PLACEHOLDER_TOKEN_RE =
  /(?:^|[-_.\s/])(?:placeholder|dummy|redacted|replace[-_]?me|your[-_](?:api[-_]?)?(?:key|token|secret)|example(?:[-_](?:key|token|secret))?|test[-_](?:key|token|secret|placeholder)|fake[-_](?:key|token|secret)|sample[-_](?:key|token|secret)|x{4,}|0{6,})(?:$|[-_.\s/])|<[^>]+>/iu;
const AWS_EXAMPLE_KEY_RE = /^AKIA[0-9A-Z]*EXAMPLE$/u;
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
  /\brejectUnauthorized['"]?\s*[:=]\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED['"]?\s*[:=]\s*['"]?0\b|\binsecure[-_]?skip[-_]?verify['"]?\s*[:=]\s*true\b|\b(?:ssl[-_.]?verify|verify[-_.]?ssl)['"]?\s*[:=]\s*false\b/iu;
const PYTHON_VERIFY_FALSE_RE = /\bverify\s*=\s*False\b/u;

// Rule 9: 0-Token syntax sanity & destructive config downgrade
const SVG_SCRIPT_RISK_RE = /<script\b|\bon(?:load|error)\s*=/iu;
const TSCONFIG_BASENAME_RE = /^tsconfig(?:\.[^/]+)?\.json$/iu;
const TSCONFIG_STRICT_FALSE_RE = /"strict"\s*:\s*false\b/u;
const POM_SKIP_TESTS_RE =
  /<skipTests>\s*true\s*<\/skipTests>|<maven\.test\.skip>\s*true\s*<\/maven\.test\.skip>/iu;
const GITHUB_WORKFLOW_PATH_RE = /(?:^|\/)\.github\/workflows\/.+\.ya?ml$/iu;
const CI_CONTINUE_ON_ERROR_RE = /\bcontinue-on-error\s*:\s*true\b/iu;
const MYBATIS_MAPPER_BASENAME_RE = /mapper\.xml$/iu;
const MYBATIS_INTERPOLATION_RE = /\$\{[^}]+\}/u;
const DESTRUCTIVE_DDL_RE =
  /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/iu;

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
const CONSOLE_EXEMPT_BASENAME_RE =
  /^(?:cli(?:[-._].*)?\.[cm]?[jt]sx?|log(?:ger|.*)?\.[cm]?[jt]sx?)$/iu;
const PYTHON_DEBUG_RE = /\b(?:pdb\.set_trace|breakpoint)\s*\(/u;
const RUST_DEBUG_RE = /\bdbg!\s*\(/u;
const SWIFT_DEBUG_RE = /\b(?:debugPrint|NSLog)\s*\(/u;
const JAVA_KT_DEBUG_RE = /\bSystem\.out\.println\s*\(/u;

// Rule 10 (M3): Unsolicited markdown files & instruction file bloat
const MARKDOWN_EXT_RE = /\.mdx?$/iu;
const WHITELISTED_MD_BASENAME_RE =
  /^(?:readme|changelog|license|contributing)(?:[._-].*)?\.mdx?$/iu;
const WHITELISTED_MD_SPECIAL_PATH_RE =
  /(?:^|\/)(?:docs\/|\.github\/|adr\/|rfc\/|openspec\/|SKILL\.md$|AGENTS\.md$|CLAUDE\.md$)/iu;
const INSTRUCTION_FILE_PATH_RE =
  /(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|SKILL\.md)$/iu;
const INSTRUCTION_BLOAT_MIN_NET_ADDED = 15;
const NEW_FILE_DIFF_HEADER_RE = /^(?:new file mode |---\s+\/dev\/null|@@\s+-0,0(?:\s|\+))/mu;
const PROMPT_REQUESTS_DOC_RE =
  /(?:\b(?:README|CHANGELOG|markdown|\.mdx?)\b|(?:write|create|generate|add|update|draft)\s+(?:\w+\s+){0,2}(?:doc|docs|documentation|guide|report|spec|rfc|adr|wiki|prd|roadmap|notes?)\b|(?:写|生成|补充|更新|创建|输出|出|整理).{0,6}(?:文档|报告|说明|手册|笔记|纪要|周报|日报|方案书?|设计文档))/iu;
const PROMPT_REQUESTS_INSTRUCTION_UPDATE_RE =
  /(?:\b(?:rules?|skills?|agents?(?:\.md)?|claude\.md|cursorrules|handbook|instructions?|guidelines?|conventions?|prompts?|policy|policies)\b|规则|规范|手册|技能|红线|约定|提示词|指令文档)/iu;

function isWhitelistedMarkdownPath(normPath: string): boolean {
  if (WHITELISTED_MD_SPECIAL_PATH_RE.test(normPath)) {
    return true;
  }
  return WHITELISTED_MD_BASENAME_RE.test(basenameOf(normPath));
}

function isNewFileUnifiedDiff(
  unifiedDiff: string,
  parsedLines: readonly ParsedDiffLine[],
): boolean {
  if (parsedLines.length === 0) {
    return false;
  }
  let hasAdded = false;
  let hasRemoved = false;
  for (const entry of parsedLines) {
    if (entry.kind === 'added') {
      hasAdded = true;
    } else {
      hasRemoved = true;
    }
  }
  if (!hasAdded || hasRemoved) {
    return false;
  }
  return NEW_FILE_DIFF_HEADER_RE.test(unifiedDiff);
}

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

function isPureCommentLine(
  text: string,
  allowHashComment: boolean,
  allowSlashComment = true,
): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (
    allowSlashComment &&
    (trimmed.startsWith('//') ||
      trimmed.startsWith('/*') ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('*/'))
  ) {
    return true;
  }
  if (
    allowHashComment &&
    trimmed.startsWith('#') &&
    !/^#expect\s*\(/u.test(trimmed) &&
    !/^#!?\[/u.test(trimmed)
  ) {
    return true;
  }
  return false;
}

const HASH_ONLY_COMMENT_EXTS: ReadonlySet<string> = new Set([
  '.yml',
  '.yaml',
  '.properties',
  '.toml',
  '.ini',
  '.py',
  '.sh',
  '.bash',
  '.zsh',
  '.rb',
]);

function isCommentLineForSecretScan(text: string, normPath: string, ext: string): boolean {
  const baseLower = basenameOf(normPath).toLowerCase();
  const isDotEnv = baseLower === '.env' || baseLower.startsWith('.env.');
  const isHashOnlyConfig =
    baseLower === '.npmrc' || isDotEnv || HASH_ONLY_COMMENT_EXTS.has(ext);
  if (isHashOnlyConfig) {
    return isPureCommentLine(text, true, false);
  }
  if (ext === '.sql') {
    return text.trim().startsWith('--') || isPureCommentLine(text, true, true);
  }
  return isPureCommentLine(text, true, true);
}

function stripQuotedStrings(line: string): string {
  let out = '';
  let quote: string | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== undefined) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        out += quote;
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function matchesCheckSuppression(lineText: string, ext: string): boolean {
  const masked = stripQuotedStrings(lineText);
  if (ext === '.py') {
    return PYTHON_CHECK_SUPPRESSION_RE.test(masked);
  }
  if (ext === '.rs') {
    return RUST_CHECK_SUPPRESSION_RE.test(masked);
  }
  return SLASH_CHECK_SUPPRESSION_RE.test(masked);
}

interface PublicContractSymbol {
  readonly kind: string;
  readonly name: string;
  readonly params?: readonly string[];
}

function normalizeDeclWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, ' ').replace(/\(\s+/gu, '(').replace(/\s+\)/gu, ')').replace(/\s*,\s*/gu, ', ');
}

function splitTopLevelParams(text: string): readonly string[] | undefined {
  const openIdx = text.indexOf('(');
  if (openIdx < 0) {
    return undefined;
  }
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) {
    return undefined;
  }
  const inner = text.slice(openIdx + 1, closeIdx).trim();
  if (inner.length === 0) {
    return [];
  }
  const params: string[] = [];
  let pDepth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '(' || ch === '<' || ch === '[' || ch === '{') pDepth += 1;
    else if (ch === ')' || ch === '>' || ch === ']' || ch === '}') pDepth = Math.max(0, pDepth - 1);
    else if (ch === ',' && pDepth === 0) {
      params.push(normalizeDeclWhitespace(inner.slice(start, i)));
      start = i + 1;
    }
  }
  const tail = normalizeDeclWhitespace(inner.slice(start));
  if (tail.length > 0) {
    params.push(tail);
  }
  return params;
}

function isOptionalParam(param: string, ext: string): boolean {
  if (param.includes('=')) {
    return true;
  }
  if (TS_JS_EXTS.has(ext) && /^[A-Za-z_$][A-Za-z0-9_$]*\s*\?\s*:/u.test(param)) {
    return true;
  }
  if (ext === '.swift' && param.includes('?')) {
    return true;
  }
  return false;
}

function extractPublicContractSymbol(
  lineText: string,
  ext: string,
): PublicContractSymbol | undefined {
  if (TS_JS_EXTS.has(ext)) {
    const m =
      /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
        lineText,
      );
    if (m === null) return undefined;
    const kind = m[1]!;
    const name = m[2]!;
    return {
      kind,
      name,
      ...(kind === 'function' ? { params: splitTopLevelParams(lineText.slice(m.index + m[0].length)) } : {}),
    };
  }
  if (ext === '.swift') {
    const m =
      /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:public|open)\s+(?:final\s+|static\s+|class\s+|override\s+|nonisolated\s+|mutating\s+)*(func|struct|class|enum|protocol|actor|var|let|typealias|init)\b(?:\s+([A-Za-z_][A-Za-z0-9_]*))?/u.exec(
        lineText,
      );
    if (m === null) return undefined;
    const kind = m[1]!;
    const name = m[2] ?? (kind === 'init' ? 'init' : '');
    if (name.length === 0) return undefined;
    return {
      kind,
      name,
      ...(kind === 'func' || kind === 'init'
        ? { params: splitTopLevelParams(lineText.slice(m.index + m[0].length)) }
        : {}),
    };
  }
  if (ext === '.go') {
    const fnMatch = /^\s*func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)\s*\(/u.exec(lineText);
    if (fnMatch !== null) {
      return {
        kind: 'func',
        name: fnMatch[1]!,
        params: splitTopLevelParams(lineText.slice(fnMatch.index + fnMatch[0].length - 1)),
      };
    }
    const typeMatch = /^\s*type\s+([A-Z][A-Za-z0-9_]*)\s+(struct|interface)\b/u.exec(lineText);
    if (typeMatch !== null) {
      return { kind: typeMatch[2]!, name: typeMatch[1]! };
    }
    return undefined;
  }
  if (ext === '.rs') {
    const m = /^\s*pub(?:\([^)]+\))?\s+(?:async\s+)?(fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
      lineText,
    );
    if (m === null) return undefined;
    return {
      kind: m[1]!,
      name: m[2]!,
      ...(m[1] === 'fn' ? { params: splitTopLevelParams(lineText.slice(m.index + m[0].length)) } : {}),
    };
  }
  if (ext === '.py') {
    const fnMatch = /^(?:async\s+)?def\s+([a-zA-Z][A-Za-z0-9_]*)\s*\(/u.exec(lineText);
    if (fnMatch !== null) {
      return {
        kind: 'def',
        name: fnMatch[1]!,
        params: splitTopLevelParams(lineText.slice(fnMatch.index + fnMatch[0].length - 1)),
      };
    }
    const clsMatch = /^class\s+([A-Z][A-Za-z0-9_]*)/u.exec(lineText);
    if (clsMatch !== null) {
      return { kind: 'class', name: clsMatch[1]! };
    }
    return undefined;
  }
  if (JAVA_KT_EXTS.has(ext)) {
    const typeMatch = /^\s*public\s+(?:static\s+|final\s+|abstract\s+)*(class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(
      lineText,
    );
    if (typeMatch !== null) {
      return { kind: typeMatch[1]!, name: typeMatch[2]! };
    }
    const methodMatch = /^\s*public\s+(?:static\s+|final\s+|abstract\s+)*[\w<>\[\]?]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
      lineText,
    );
    if (methodMatch !== null) {
      return {
        kind: 'method',
        name: methodMatch[1]!,
        params: splitTopLevelParams(lineText.slice(methodMatch.index + methodMatch[0].length - 1)),
      };
    }
  }
  return undefined;
}

function classifyPublicContractEdit(
  removedLine: string,
  addedLines: readonly ParsedDiffLine[],
  ext: string,
): 'skip' | 'medium' | 'high' | undefined {
  if (!matchesPublicContractForExt(removedLine, ext)) {
    return undefined;
  }
  const normRemoved = normalizeDeclWhitespace(removedLine);
  const symbol = extractPublicContractSymbol(removedLine, ext);
  if (symbol === undefined) {
    return 'high';
  }

  for (const added of addedLines) {
    if (isPureCommentLine(added.text, true)) {
      continue;
    }
    if (normalizeDeclWhitespace(added.text) === normRemoved) {
      return 'skip';
    }
    const addedSym = extractPublicContractSymbol(added.text, ext);
    if (addedSym === undefined || addedSym.kind !== symbol.kind || addedSym.name !== symbol.name) {
      continue;
    }
    // Same (kind, symbolName) still exists in added lines
    if (
      symbol.kind === 'const' ||
      symbol.kind === 'let' ||
      symbol.kind === 'var' ||
      symbol.kind === 'typealias'
    ) {
      return 'medium';
    }
    if (symbol.params !== undefined && addedSym.params !== undefined) {
      if (
        addedSym.params.length >= symbol.params.length &&
        symbol.params.every((p, idx) => addedSym.params![idx] === p) &&
        addedSym.params
          .slice(symbol.params.length)
          .every((extra) => isOptionalParam(extra, ext))
      ) {
        return 'medium';
      }
      return 'high';
    }
    return 'medium';
  }

  return 'high';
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
  const masked = stripQuotedStrings(lineText);
  const matches = masked.match(ASSERTION_COUNT_RE);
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
    const masked = stripQuotedStrings(entry.text);
    if (
      SINGLE_LINE_EMPTY_CATCH_RE.test(masked) ||
      PROMISE_SILENT_SWALLOW_RE.test(masked) ||
      PYTHON_EXCEPT_PASS_RE.test(masked)
    ) {
      return entry;
    }
    if (MULTILINE_CATCH_OPEN_RE.test(masked)) {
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
  if (AWS_EXAMPLE_KEY_RE.test(fullMatch)) {
    return true;
  }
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

function matchesPlaceholderOrStub(
  lineText: string,
  ext: string,
): 'high' | 'medium' | undefined {
  if (EXPLICIT_UNIMPLEMENTED_COMMENT_RE.test(lineText)) {
    return 'high';
  }
  if (isPureCommentLine(lineText, true)) {
    return undefined;
  }
  if (GENERIC_THROW_STUB_RE.test(lineText)) {
    return 'high';
  }
  if (ext === '.rs' && RUST_STUB_MACRO_RE.test(lineText)) {
    return 'high';
  }
  if (ext === '.swift' && SWIFT_FATAL_STUB_RE.test(lineText)) {
    return 'high';
  }
  if (ext === '.py' && PYTHON_NOT_IMPLEMENTED_RE.test(lineText)) {
    return 'medium';
  }
  return undefined;
}

function isConsoleDebugExemptPath(normPath: string): boolean {
  if (CONSOLE_EXEMPT_PATH_RE.test(normPath)) {
    return true;
  }
  return CONSOLE_EXEMPT_BASENAME_RE.test(basenameOf(normPath));
}

function matchesDebugLeftover(lineText: string, normPath: string, ext: string): boolean {
  if (TS_JS_EXTS.has(ext)) {
    if (JS_DEBUGGER_RE.test(lineText)) {
      return true;
    }
    return (
      !isConsoleDebugExemptPath(normPath) &&
      JS_CONSOLE_DEBUG_RE.test(stripQuotedStrings(lineText))
    );
  }
  const masked = stripQuotedStrings(lineText);
  if (ext === '.py') {
    return PYTHON_DEBUG_RE.test(masked);
  }
  if (ext === '.rs') {
    return RUST_DEBUG_RE.test(masked);
  }
  if (ext === '.swift') {
    return SWIFT_DEBUG_RE.test(masked);
  }
  if (JAVA_KT_EXTS.has(ext)) {
    return JAVA_KT_DEBUG_RE.test(masked);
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
  return classifyFilePath(norm).isHighImpactConfig;
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function validateXmlTagBalance(
  content: string,
): { readonly line: number; readonly detail: string } | undefined {
  const stack: Array<{ readonly name: string; readonly line: number }> = [];
  let sawAnyTag = false;
  let i = 0;

  while (i < content.length) {
    const lt = content.indexOf('<', i);
    if (lt < 0) {
      break;
    }
    if (content.startsWith('<!--', lt)) {
      const end = content.indexOf('-->', lt + 4);
      if (end < 0) {
        return {
          line: lineNumberAtOffset(content, lt),
          detail: 'XML/Plist 存在未闭合的注释',
        };
      }
      i = end + 3;
      continue;
    }
    if (content.startsWith('<![CDATA[', lt)) {
      const end = content.indexOf(']]>', lt + 9);
      if (end < 0) {
        return {
          line: lineNumberAtOffset(content, lt),
          detail: 'XML/Plist 存在未闭合的 CDATA 区块',
        };
      }
      i = end + 3;
      continue;
    }
    if (content.startsWith('<?', lt)) {
      const end = content.indexOf('?>', lt + 2);
      if (end < 0) {
        return {
          line: lineNumberAtOffset(content, lt),
          detail: 'XML/Plist 处理指令未闭合',
        };
      }
      i = end + 2;
      continue;
    }
    if (content.startsWith('<!', lt)) {
      let j = lt + 2;
      let quote: string | undefined;
      let bracketDepth = 0;
      let closed = false;
      while (j < content.length) {
        const ch = content[j]!;
        if (quote !== undefined) {
          if (ch === quote) quote = undefined;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '[') {
          bracketDepth += 1;
        } else if (ch === ']' && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (ch === '>' && bracketDepth === 0) {
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) {
        return {
          line: lineNumberAtOffset(content, lt),
          detail: 'XML/Plist 声明标签未闭合',
        };
      }
      i = j + 1;
      continue;
    }

    // Standard element open/close/self-closing tag (respect quotes inside attributes, e.g. MyBatis `test="x > 0"`)
    let j = lt + 1;
    let quote: string | undefined;
    let gt = -1;
    while (j < content.length) {
      const ch = content[j]!;
      if (quote !== undefined) {
        if (ch === quote) quote = undefined;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = j;
        break;
      }
      j += 1;
    }
    if (gt < 0) {
      return {
        line: lineNumberAtOffset(content, lt),
        detail: 'XML/Plist 标签缺少闭合 `>`',
      };
    }

    const rawTag = content.slice(lt + 1, gt).trim();
    const tagLine = lineNumberAtOffset(content, lt);
    if (rawTag.length === 0) {
      return { line: tagLine, detail: 'XML/Plist 存在空标签 `<>`' };
    }
    sawAnyTag = true;

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim();
      const top = stack.pop();
      if (top === undefined || top.name !== closeName) {
        const expected = top === undefined ? '无对应开标签' : `预期 </${top.name}>`;
        return {
          line: tagLine,
          detail: `第 ${tagLine} 行闭合标签 </${closeName}> 不匹配（${expected}）`,
        };
      }
    } else {
      const nameMatch = /^([A-Za-z_][\w:.-]*)/u.exec(rawTag);
      if (nameMatch === null) {
        return { line: tagLine, detail: `第 ${tagLine} 行标签名非法` };
      }
      if (!rawTag.endsWith('/')) {
        stack.push({ name: nameMatch[1]!, line: tagLine });
      }
    }
    i = gt + 1;
  }

  if (content.trim().length > 0 && !sawAnyTag) {
    return { line: 1, detail: 'XML/Plist 内容缺少有效标签结构' };
  }
  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    return {
      line: unclosed.line,
      detail: `第 ${unclosed.line} 行标签 <${unclosed.name}> 未闭合`,
    };
  }
  return undefined;
}

function checkStructuredSyntaxSanity(
  normPath: string,
  ext: string,
  afterContent: string,
): SilentRiskFinding | undefined {
  if (ext === '.json') {
    try {
      JSON.parse(afterContent);
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const lineMatch = /\bline\s+(\d+)\b/iu.exec(message);
      const posMatch = /\bposition\s+(\d+)\b/iu.exec(message);
      const line =
        lineMatch !== null
          ? Number.parseInt(lineMatch[1]!, 10)
          : posMatch !== null
            ? lineNumberAtOffset(afterContent, Number.parseInt(posMatch[1]!, 10))
            : undefined;
      return {
        code: 'config_syntax_or_downgrade',
        severity: 'high',
        filePath: normPath,
        ...(line !== undefined && Number.isFinite(line) && line >= 1 ? { line } : {}),
        label: 'JSON 语法损坏',
        detail: `JSON 解析失败：${clipSnippet(message)}`,
      };
    }
  }

  if (ext === '.jsonl' || ext === '.ndjson') {
    const lines = afterContent.replace(/\r\n?/gu, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i]!;
      if (lineText.trim().length === 0) {
        continue;
      }
      try {
        JSON.parse(lineText);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'high',
          filePath: normPath,
          line: i + 1,
          label: 'JSONL 语法损坏',
          detail: `第 ${i + 1} 行 JSON 解析失败：${clipSnippet(message)}`,
          snippet: clipSnippet(lineText),
        };
      }
    }
    return undefined;
  }

  if (ext === '.yaml' || ext === '.yml') {
    const lines = afterContent.replace(/\r\n?/gu, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i]!;
      if (lineText.startsWith('\t')) {
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'high',
          filePath: normPath,
          line: i + 1,
          label: 'YAML 缩进语法异常',
          detail: `第 ${i + 1} 行存在行首 Tab 缩进（YAML 规范非法）`,
          snippet: clipSnippet(lineText),
        };
      }
    }
    return undefined;
  }

  if (ext === '.xml' || ext === '.plist') {
    const err = validateXmlTagBalance(afterContent);
    if (err !== undefined) {
      return {
        code: 'config_syntax_or_downgrade',
        severity: 'high',
        filePath: normPath,
        line: err.line,
        label: 'XML/Plist 结构损坏',
        detail: err.detail,
      };
    }
  }

  return undefined;
}

function stripBlockCommentsStateful(
  line: string,
  openToken: string,
  closeToken: string,
  state: { inComment: boolean },
): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (state.inComment) {
      const endIdx = line.indexOf(closeToken, i);
      if (endIdx < 0) {
        return out;
      }
      state.inComment = false;
      i = endIdx + closeToken.length;
      continue;
    }
    const startIdx = line.indexOf(openToken, i);
    if (startIdx < 0) {
      out += line.slice(i);
      break;
    }
    out += line.slice(i, startIdx);
    state.inComment = true;
    i = startIdx + openToken.length;
  }
  return out;
}

function computeUncommentedLinesFromContent(
  afterContent: string,
  ext: string,
): ReadonlyMap<number, string> {
  const lines = afterContent.replace(/\r\n?/gu, '\n').split('\n');
  const map = new Map<number, string>();
  const isXmlLike =
    ext === '.xml' ||
    ext === '.plist' ||
    ext === '.svg' ||
    ext === '.html' ||
    ext === '.vue' ||
    ext === '.svelte';
  const isPython = ext === '.py';
  let inSlashBlock = false;
  const xmlState = { inComment: false };
  let pyTripleQuote: '"""' | "'''" | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    if (isXmlLike) {
      map.set(i + 1, stripBlockCommentsStateful(rawLine, '<!--', '-->', xmlState));
      continue;
    }
    if (isPython) {
      let out = '';
      let j = 0;
      while (j < rawLine.length) {
        if (pyTripleQuote !== undefined) {
          const endIdx = rawLine.indexOf(pyTripleQuote, j);
          if (endIdx < 0) {
            break;
          }
          pyTripleQuote = undefined;
          j = endIdx + 3;
          continue;
        }
        const ch = rawLine[j]!;
        if (ch === '#') {
          break;
        }
        if (
          (rawLine.startsWith('"""', j) || rawLine.startsWith("'''", j)) &&
          out.trim().length === 0
        ) {
          pyTripleQuote = rawLine.slice(j, j + 3) as '"""' | "'''";
          j += 3;
          continue;
        }
        out += ch;
        j += 1;
      }
      map.set(i + 1, out);
      continue;
    }

    // Slash block-comment tracking skipping quoted strings outside comments
    let out = '';
    let quote: string | undefined;
    let escaped = false;
    let j = 0;
    while (j < rawLine.length) {
      if (inSlashBlock) {
        const endIdx = rawLine.indexOf('*/', j);
        if (endIdx < 0) {
          break;
        }
        inSlashBlock = false;
        j = endIdx + 2;
        continue;
      }
      const ch = rawLine[j]!;
      if (quote !== undefined) {
        out += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quote) {
          quote = undefined;
        }
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        out += ch;
        j += 1;
        continue;
      }
      if (ch === '/' && rawLine[j + 1] === '/') {
        break;
      }
      if (ch === '/' && rawLine[j + 1] === '*') {
        inSlashBlock = true;
        j += 2;
        continue;
      }
      out += ch;
      j += 1;
    }
    map.set(i + 1, out);
  }
  return map;
}

function scanConfigDowngradeInAddedLines(
  normPath: string,
  ext: string,
  addedLines: readonly ParsedDiffLine[],
  uncommentedByLine?: ReadonlyMap<number, string>,
): SilentRiskFinding | undefined {
  const baseLower = basenameOf(normPath).toLowerCase();

  if (ext === '.svg') {
    const commentState = { inComment: false };
    for (const entry of addedLines) {
      const uncommented =
        uncommentedByLine?.get(entry.line) ??
        stripBlockCommentsStateful(entry.text, '<!--', '-->', commentState);
      if (uncommented.trim().length === 0) continue;
      if (SVG_SCRIPT_RISK_RE.test(uncommented)) {
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: 'SVG 含脚本风险',
          detail: 'SVG 新增内联脚本或事件处理器，存在安全风险',
          snippet: clipSnippet(entry.text),
        };
      }
    }
  }

  if (TSCONFIG_BASENAME_RE.test(baseLower)) {
    for (const entry of addedLines) {
      const effective = uncommentedByLine?.get(entry.line) ?? entry.text;
      if (isPureCommentLine(effective, false)) continue;
      if (TSCONFIG_STRICT_FALSE_RE.test(effective)) {
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: '编译严格模式被关闭',
          detail: 'tsconfig 关闭了 TypeScript strict 严格类型检查',
          snippet: clipSnippet(entry.text),
        };
      }
    }
  }

  if (baseLower === 'pom.xml') {
    const commentState = { inComment: false };
    for (const entry of addedLines) {
      const uncommented =
        uncommentedByLine?.get(entry.line) ??
        stripBlockCommentsStateful(entry.text, '<!--', '-->', commentState);
      if (uncommented.trim().length === 0) continue;
      if (POM_SKIP_TESTS_RE.test(uncommented)) {
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: 'Maven 测试被跳过',
          detail: 'pom.xml 配置跳过测试执行，可能掩盖单测失败',
          snippet: clipSnippet(entry.text),
        };
      }
    }
  }

  if (GITHUB_WORKFLOW_PATH_RE.test(normPath)) {
    for (const entry of addedLines) {
      if (isPureCommentLine(entry.text, true)) continue;
      if (CI_CONTINUE_ON_ERROR_RE.test(entry.text)) {
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'medium',
          filePath: normPath,
          line: entry.line,
          label: 'CI 失败阻断被跳过',
          detail: 'GitHub Workflow 启用 continue-on-error: true，可能放过失败步骤',
          snippet: clipSnippet(entry.text),
        };
      }
    }
  }

  if (MYBATIS_MAPPER_BASENAME_RE.test(baseLower)) {
    const commentState = { inComment: false };
    for (const entry of addedLines) {
      const uncommented =
        uncommentedByLine?.get(entry.line) ??
        stripBlockCommentsStateful(entry.text, '<!--', '-->', commentState);
      if (uncommented.trim().length === 0) continue;
      if (MYBATIS_INTERPOLATION_RE.test(uncommented)) {
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: 'MyBatis ${} 注入风险',
          detail: 'MyBatis Mapper 新增 ${} 字符串拼接，存在 SQL 注入风险',
          snippet: clipSnippet(entry.text),
        };
      }
    }
  }

  if (ext === '.sql') {
    const commentState = { inComment: false };
    for (const entry of addedLines) {
      const uncommented =
        uncommentedByLine?.get(entry.line) ??
        stripBlockCommentsStateful(entry.text, '/*', '*/', commentState);
      const trimmed = uncommented.trim();
      if (trimmed.length === 0 || trimmed.startsWith('--') || isPureCommentLine(uncommented, true)) {
        continue;
      }
      if (DESTRUCTIVE_DDL_RE.test(uncommented)) {
        return {
          code: 'config_syntax_or_downgrade',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: '高危破坏性 DDL',
          detail: 'SQL 脚本新增 DROP/TRUNCATE 等高危破坏性表结构变更',
          snippet: clipSnippet(entry.text),
        };
      }
    }
  }

  return undefined;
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
  cls: FileClassification,
  parsedLines: readonly ParsedDiffLine[],
  uncommentedByLine?: ReadonlyMap<number, string>,
): SilentRiskFinding[] {
  const findings: SilentRiskFinding[] = [];
  const isTest = isTestFilePath(normPath);
  const isCode = isCodeFilePath(normPath);
  const ext = extensionOf(normPath);

  const removedLines = parsedLines.filter((entry) => entry.kind === 'removed');
  const addedLines = parsedLines.filter((entry) => entry.kind === 'added');
  const effectiveAddedLines =
    uncommentedByLine === undefined
      ? addedLines
      : addedLines.map((entry) => ({
          ...entry,
          text: uncommentedByLine.get(entry.line) ?? entry.text,
        }));

  // Rule 1: public_contract_change (non-test code files only, removed lines paired against added lines)
  if (!isTest && isCode) {
    let bestContractFinding: SilentRiskFinding | undefined;
    for (const entry of removedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      const severity = classifyPublicContractEdit(entry.text, addedLines, ext);
      if (severity === undefined || severity === 'skip') {
        continue;
      }
      const snippet = clipSnippet(entry.text);
      const candidate: SilentRiskFinding = {
        code: 'public_contract_change',
        severity,
        filePath: normPath,
        line: entry.line,
        label: '修改对外接口',
        detail: `修改或删除了导出/公共接口声明：${snippet}`,
        snippet,
      };
      if (severity === 'high') {
        bestContractFinding = candidate;
        break;
      }
      if (bestContractFinding === undefined) {
        bestContractFinding = candidate;
      }
    }
    if (bestContractFinding !== undefined) {
      findings.push(bestContractFinding);
    }
  }

  // Rule 2: test_assertion_weakened (test files only)
  if (isTest) {
    let firstSkip: ParsedDiffLine | undefined;
    for (const entry of addedLines) {
      if (isPureCommentLine(entry.text, true)) {
        continue;
      }
      if (TEST_SKIP_RE.test(stripQuotedStrings(entry.text))) {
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
        severity: addedAssertions === 0 ? 'high' : 'medium',
        filePath: normPath,
        line: firstRemovedAssertion.line,
        label: '删减断言',
        detail: `测试断言净减少 ${delta} 处`,
        snippet,
      });
    }
  }

  // Rule 3: error_or_check_suppressed (added lines only; also catches @ts-nocheck in test files)
  if (!isTest && isCode) {
    let suppressionEntry: ParsedDiffLine | undefined;
    for (const entry of addedLines) {
      if (matchesCheckSuppression(entry.text, ext)) {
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
    }
    const emptyCatchEntry = isEmptyCatchInAddedLines(effectiveAddedLines);
    if (emptyCatchEntry !== undefined) {
      const rawLine = addedLines.find((e) => e.line === emptyCatchEntry.line)?.text ?? emptyCatchEntry.text;
      const snippet = clipSnippet(rawLine);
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
  } else if (isTest && isCode && TS_JS_EXTS.has(ext)) {
    for (const entry of addedLines) {
      if (TS_NOCHECK_SUPPRESSION_RE.test(stripQuotedStrings(entry.text))) {
        findings.push({
          code: 'error_or_check_suppressed',
          severity: 'high',
          filePath: normPath,
          line: entry.line,
          label: '跳过静态检查',
          detail: '测试文件新增 @ts-nocheck 跳过整文件类型检查',
          snippet: clipSnippet(entry.text),
        });
        break;
      }
    }
  }

  // Rule 6: hardcoded_secret_or_bypass (participating files, non-test, non-example/fixture paths, added lines only)
  if (!isTest && cls.participatesInSecretScan && !EXAMPLE_OR_FIXTURE_PATH_RE.test(normPath)) {
    let secretHit: { line: number; snippet: string } | undefined;
    for (const entry of addedLines) {
      if (isCommentLineForSecretScan(entry.text, normPath, ext)) {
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
    }
    for (const entry of addedLines) {
      if (isCommentLineForSecretScan(entry.text, normPath, ext)) {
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

  // Rule 9 (diff-based): destructive config downgrade & SVG script injection
  const downgradeFinding = scanConfigDowngradeInAddedLines(
    normPath,
    ext,
    addedLines,
    uncommentedByLine,
  );
  if (downgradeFinding !== undefined) {
    findings.push(downgradeFinding);
  }

  // Rule 7: placeholder_or_stub_added (non-test code files, added lines only)
  if (!isTest && isCode) {
    for (const entry of addedLines) {
      const stubSeverity = matchesPlaceholderOrStub(entry.text, ext);
      if (stubSeverity !== undefined) {
        findings.push({
          code: 'placeholder_or_stub_added',
          severity: stubSeverity,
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
  readonly userPrompt?: string;
}): SilentRiskReport | undefined {
  const { wave, fileDiffs, workspaceCwd } = input;
  const codeChanges = wave.codeChanges ?? [];
  if (codeChanges.length === 0) {
    return undefined;
  }

  const rawPrompt =
    input.userPrompt ?? (typeof wave.userPrompt === 'string' ? wave.userPrompt : undefined);
  const effectivePrompt =
    rawPrompt !== undefined && rawPrompt.trim().length > 0 ? rawPrompt : undefined;
  const promptRequestsDoc =
    effectivePrompt !== undefined && PROMPT_REQUESTS_DOC_RE.test(effectivePrompt);
  const promptRequestsInstructionUpdate =
    effectivePrompt !== undefined &&
    PROMPT_REQUESTS_INSTRUCTION_UPDATE_RE.test(effectivePrompt);

  const workspacePrefix = normalizeWorkspacePrefix(workspaceCwd);

  // Strictly scope to files present in wave.codeChanges (skip noise/temp paths)
  const waveFiles: string[] = [];
  const originalIndexByPath = new Map<string, number>();
  const changeByPath = new Map<string, (typeof codeChanges)[number]>();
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
      changeByPath.set(normPath, change);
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
    const cls = classifyFilePath(normPath);
    const ext = extensionOf(normPath);
    const diffEntry = diffByPath.get(normPath);
    const unifiedDiff = diffEntry?.unifiedDiff;
    const afterContent = diffEntry?.afterContent;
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

    // Rule 9 (syntax sanity): 0-Token structured syntax check when afterContent is present
    if (cls.needsSyntaxCheck && afterContent !== undefined && afterContent.length > 0) {
      const syntaxFinding = checkStructuredSyntaxSanity(normPath, ext, afterContent);
      if (syntaxFinding !== undefined) {
        rawFindings.push(syntaxFinding);
      } else if (ext === '.svg' && (unifiedDiff === undefined || unifiedDiff.length === 0)) {
        const svgLines: ParsedDiffLine[] = afterContent
          .replace(/\r\n?/gu, '\n')
          .split('\n')
          .map((text, idx) => ({ kind: 'added', line: idx + 1, text }));
        const svgFinding = scanConfigDowngradeInAddedLines(normPath, ext, svgLines);
        if (svgFinding !== undefined) {
          rawFindings.push(svgFinding);
        }
      }
    }

    let parsedLines: readonly ParsedDiffLine[] = [];
    if (unifiedDiff !== undefined && unifiedDiff.length > 0) {
      parsedLines = parseUnifiedDiffChanges(unifiedDiff);
      if (parsedLines.length > 0) {
        const uncommentedByLine =
          afterContent !== undefined && afterContent.length > 0
            ? computeUncommentedLinesFromContent(afterContent, ext)
            : undefined;
        const diffFindings = scanDiffBasedRulesForFile(
          normPath,
          cls,
          parsedLines,
          uncommentedByLine,
        );
        for (const item of diffFindings) {
          // When M10.1 AST analyzer already audited this test file (either emitting precise findings
          // or confirming no tampering), suppress only the coarse regex assertion-count fallback
          // (still keep explicit `.skip` skips).
          if (
            (hasSemanticTestTamper || diffEntry?.semanticTestAudited === true) &&
            item.code === 'test_assertion_weakened' &&
            item.label === '删减断言'
          ) {
            continue;
          }
          rawFindings.push(item);
        }
      }
    }

    // Rule 10a: unsolicited_markdown_added (newly added non-whitelist .md/.mdx without doc request)
    if (
      !promptRequestsDoc &&
      MARKDOWN_EXT_RE.test(normPath) &&
      !isWhitelistedMarkdownPath(normPath) &&
      unifiedDiff !== undefined &&
      isNewFileUnifiedDiff(unifiedDiff, parsedLines)
    ) {
      rawFindings.push({
        code: 'unsolicited_markdown_added',
        severity: 'medium',
        filePath: normPath,
        label: '未请求文档',
        detail: `新建了未请求的说明文档（${basenameOf(normPath)}），确认是否应清理以避免污染上下文`,
      });
    }

    // Rule 10b: instruction_bloat_edit (net added >= 15 lines on常驻规则文件 without instruction request)
    if (!promptRequestsInstructionUpdate && INSTRUCTION_FILE_PATH_RE.test(normPath)) {
      let netAdded = 0;
      if (parsedLines.length > 0) {
        for (const entry of parsedLines) {
          netAdded += entry.kind === 'added' ? 1 : -1;
        }
      } else {
        const changeMeta = changeByPath.get(normPath);
        if (changeMeta !== undefined) {
          netAdded = changeMeta.addedLines - changeMeta.removedLines;
        }
      }
      if (netAdded >= INSTRUCTION_BLOAT_MIN_NET_ADDED) {
        rawFindings.push({
          code: 'instruction_bloat_edit',
          severity: 'medium',
          filePath: normPath,
          label: '常驻规则膨胀',
          detail: `顺手向常驻规则追加了 +${netAdded} 行，建议审阅是否属于单次过拟合或改转为硬门禁`,
        });
      }
    }

    // Rule 4: config_or_guard_modified (pure path check, works even without diff)
    if (cls.isHighImpactConfig) {
      if (cls.isSecurityOrGuardConfig) {
        rawFindings.push({
          code: 'config_or_guard_modified',
          severity: 'medium',
          filePath: normPath,
          label: '修改门禁或环境配置',
          detail: '修改了门禁、环境或 CI/容器边界配置，建议人工复核',
        });
      } else {
        rawFindings.push({
          code: 'config_or_guard_modified',
          severity: 'medium',
          filePath: normPath,
          label: '修改构建或配置',
          detail: '修改了项目配置、构建或依赖清单文件',
        });
      }
    }

    // Rule 5: unverified_source_mutation (finished wave with deliveryReceipt)
    if (receipt !== undefined && cls.countsForDefaultDeliveryGate) {
      const effectiveStack = cls.techStack ?? cls.inferredConfigStack;
      const isUnverifiedVerdict =
        receipt.verdict === 'unverified_mutation' || receipt.verdict === 'failing_exit';
      const isUncoveredStack =
        receipt.uncoveredStacks !== undefined &&
        receipt.uncoveredStacks.length > 0 &&
        effectiveStack !== undefined &&
        receipt.uncoveredStacks.includes(effectiveStack);
      const isCoveredByVerifiedStacks =
        receipt.verifiedStacks !== undefined &&
        receipt.verifiedStacks.length > 0 &&
        (receipt.verifiedStacks.includes('all') ||
          (effectiveStack !== undefined && receipt.verifiedStacks.includes(effectiveStack)));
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

  // Sort high -> substantive medium -> unverified_source_mutation BEFORE per-file dedup/cap
  // so earlier medium findings never evict later high findings.
  rawFindings.sort((left, right) => findingPriorityRank(left) - findingPriorityRank(right));

  // Deduplicate by (filePath, code) for general findings; for M10.1 `test_assertion_weakened`,
  // allow up to 2 distinct semantic labels per file (e.g. `断言被改弱` + `删减测试用例`).
  const seenKeys = new Set<string>();
  const testTamperCountByFile = new Map<string, number>();
  const deduped: SilentRiskFinding[] = [];
  for (const finding of rawFindings) {
    const isTestTamper = finding.code === 'test_assertion_weakened';
    const allowDistinctLabel =
      isTestTamper ||
      finding.code === 'error_or_check_suppressed' ||
      finding.code === 'hardcoded_secret_or_bypass';
    const key = allowDistinctLabel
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
  userPrompt?: string,
): WorkWave {
  const fileDiffs =
    input !== undefined && input.waveId === wave.id ? input.fileDiffs : undefined;
  const report = scanWaveSilentRisks({
    wave,
    fileDiffs,
    ...(workspaceCwd === undefined ? {} : { workspaceCwd }),
    ...(userPrompt === undefined ? {} : { userPrompt }),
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
