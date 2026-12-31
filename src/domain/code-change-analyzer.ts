// ============================================================================
// Pure 0-Token Code Change Analyzer & Verification Output Extractor
//
// Zero Node I/O, zero LLM calls, 100% deterministic.
// ============================================================================

export interface CodeEditAnalysis {
  readonly addedLines: number;
  readonly removedLines: number;
  readonly changedSymbols: readonly string[];
}

const MAX_SYMBOLS_PER_EDIT = 6;

const NOISE_PATH_PATTERNS: readonly RegExp[] = [
  /^(?:\/private)?\/tmp\//iu,
  /^\/var\/folders\//iu,
  /\/\.gemini\//iu,
  /\/\.claude\/(?:projects|sessions|session-env|todos|plans|shell-snapshots|statsig|telemetry|paste-cache|file-history)\//iu,
  /\/\.codex\/(?:sessions|archived_sessions|shell_snapshots|tmp|\.tmp|cache)\//iu,
  /\/\.workbuddy\/(?:projects|tasks|plans|file-history|traces|audit-log|app)\//iu,
  /\/\.copilot\/(?:session-state|logs|pkg)\//iu,
  /\/\.codebuddy\//iu,
  /\/\.agent-pulse\//iu,
  /\/Library\/Caches\//iu,
  /\/subagent-artifacts\//iu,
  /(?:^|\/)\.agent_context\//iu,
  /(?:^|\/)(?:workdir|workspace)\/(?:reply|delivery|issue_context)\.md$/iu,
  /(?:^|\/)(?:workdir|workspace)\/save\.json$/iu,
  /\.(?:png|jpe?g|webp|gif|bmp|ico|svg\.tmp|log)$/iu,
];

/** Returns true for scratch/temp/cache/screenshot files that should not clutter project code summaries. */
export function isNoiseFilePath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/gu, '/');
  if (normalized.length === 0) return true;
  return NOISE_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function splitLines(text: string | undefined): string[] {
  if (text === undefined || text.length === 0) return [];
  return text.replace(/\r\n?/gu, '\n').split('\n');
}

/** Fast deterministic line delta (common prefix/suffix trim + multiset fallback). */
export function computeLineDelta(
  oldText: string | undefined,
  newText: string | undefined,
): { readonly addedLines: number; readonly removedLines: number } {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (oldLines.length === 0) {
    return { addedLines: newLines.length, removedLines: 0 };
  }
  if (newLines.length === 0) {
    return { addedLines: 0, removedLines: oldLines.length };
  }

  let start = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (start < minLen && oldLines[start] === newLines[start]) {
    start += 1;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldMid = oldLines.slice(start, oldEnd + 1);
  const newMid = newLines.slice(start, newEnd + 1);
  if (oldMid.length === 0 && newMid.length === 0) {
    return { addedLines: 0, removedLines: 0 };
  }

  const freq = new Map<string, number>();
  for (const line of oldMid) {
    const key = line.trim();
    if (key.length === 0) continue;
    freq.set(key, (freq.get(key) ?? 0) + 1);
  }

  let unchanged = 0;
  for (const line of newMid) {
    const key = line.trim();
    if (key.length === 0) continue;
    const count = freq.get(key) ?? 0;
    if (count > 0) {
      freq.set(key, count - 1);
      unchanged += 1;
    }
  }

  const removedLines = Math.max(0, oldMid.length - unchanged);
  const addedLines = Math.max(0, newMid.length - unchanged);
  return { addedLines, removedLines };
}

const SYMBOL_DECLARATION_PATTERNS: readonly RegExp[] = [
  /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]{1,48})\s*\(/u,
  /\b(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{1,48})\b/u,
  /\b(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]{1,48})\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/u,
  /\b(?:public|private|fileprivate|internal|open|static|class|override|mutating|nonisolated|@\w+\s+)*func\s+([A-Za-z_][A-Za-z0-9_]{1,48})\s*[<(]/u,
  /\b(?:public|private|fileprivate|internal|open|final)?\s*(?:struct|class|enum|actor|protocol)\s+([A-Za-z_][A-Za-z0-9_]{1,48})\b/u,
  /\b(?:private|public|internal)?\s*var\s+([A-Za-z_][A-Za-z0-9_]{1,48})\s*:\s*some\s+View\b/u,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]{1,48})\s*\(/u,
  /\bfn\s+([A-Za-z_][A-Za-z0-9_]{1,48})\s*[<(]/u,
  /\bfunc\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]{1,48})\s*\(/u,
];

const IGNORED_SYMBOLS = new Set<string>([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'constructor',
  'body',
  'init',
  'deinit',
  'main',
  'default',
  'get',
  'set',
]);

/** Extract declared function / class / struct / method names from code snippets. */
export function extractSymbolsFromCode(text: string | undefined): string[] {
  if (text === undefined || text.length === 0) return [];
  const found: string[] = [];
  for (const rawLine of splitLines(text)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('//') || line.startsWith('*') || line.startsWith('#')) {
      continue;
    }
    for (const pattern of SYMBOL_DECLARATION_PATTERNS) {
      const match = pattern.exec(line);
      const name = match?.[1];
      if (name !== undefined && !IGNORED_SYMBOLS.has(name) && !found.includes(name)) {
        found.push(name);
        if (found.length >= MAX_SYMBOLS_PER_EDIT) {
          return found;
        }
        break;
      }
    }
  }
  return found;
}

/** Pure 0-token edit analysis: line delta + touched declarations. */
export function analyzeCodeEdit(
  oldText: string | undefined,
  newText: string | undefined,
): CodeEditAnalysis {
  const { addedLines, removedLines } = computeLineDelta(oldText, newText);
  const symbols: string[] = [];
  for (const name of [...extractSymbolsFromCode(newText), ...extractSymbolsFromCode(oldText)]) {
    if (!symbols.includes(name)) {
      symbols.push(name);
      if (symbols.length >= MAX_SYMBOLS_PER_EDIT) break;
    }
  }
  return { addedLines, removedLines, changedSymbols: symbols };
}

function clipOneLine(text: string, max = 88): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Deterministic 1-line digest of verification / build / command output (0-Token).
 * Extracts test counts, build success, or the first concrete compiler/runtime error line.
 */
export function extractVerificationSummary(
  rawOutput: string | undefined,
  isError: boolean,
): string | undefined {
  if (rawOutput === undefined) return undefined;
  const output = rawOutput
    .replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
    .replace(/^\s*(?:Created At|Completed At):.*$/gmu, '')
    .replace(/^\s*Command output:\s*$/gmu, '')
    .trim();
  if (output.length === 0) return undefined;

  if (isError) {
    const lines = output.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
    const errorPatterns: readonly RegExp[] = [
      /\bTS\d{3,5}\b[:\s]/u,
      /\berror\[E\d+\]/u,
      /\bBUILD FAILURE\b/u,
      /^\[ERROR\]/u,
      /\berror:\s+/iu,
      /\b(?:TypeError|ReferenceError|SyntaxError|AssertionError|RangeError):/u,
      /\bAssertionError\b/u,
      /\bTraceback\b/u,
      /\bFAIL:\s+/u,
      /^FAIL\s+/u,
      /\bFAILED\b/u,
      /^✗\s+/u,
      /Command exited with code [1-9]\d*/u,
      /^##\s*\[(?:FAIL|TIMEOUT|ERROR)\b/iu,
      /^Checks:\s*\d+\/\d+\s+passed,\s*[1-9]\d*\s+(?:failed|timed\s*out)/iu,
    ];
    for (const pattern of errorPatterns) {
      const hit = lines.find((line) => pattern.test(line));
      if (hit !== undefined) return clipOneLine(hit, 88);
    }
    return clipOneLine(lines[0] ?? output, 88);
  }

  // fast_run_checks summary: "Checks: 3/3 passed"（部分失败绝不误报为通过）
  const checksMatch = /Checks:\s*(\d+)\/(\d+)\s+passed(?:\s*,\s*(\d+)\s+failed)?/iu.exec(output);
  if (checksMatch !== null) {
    const passed = Number(checksMatch[1] ?? '0');
    const total = Number(checksMatch[2] ?? '0');
    const failed = Number(checksMatch[3] ?? '0');
    if (failed > 0 || (total > 0 && passed < total)) {
      const failCount = Math.max(failed, total - passed);
      return `${failCount}/${total} 项检查失败`;
    }
    if (total > 0) {
      return `${passed}/${total} 项检查通过`;
    }
  }

  const swiftTestMatch = /Executed\s+(\d+)\s+tests?,\s+with\s+(\d+)\s+failures?/iu.exec(output);
  if (swiftTestMatch !== null && (swiftTestMatch[1] ?? '0') !== '0') {
    const total = swiftTestMatch[1] ?? '0';
    const failures = swiftTestMatch[2] ?? '0';
    return failures === '0' ? `Swift 测试 ${total}/${total} 通过` : `Swift 测试 ${failures}/${total} 失败`;
  }

  // Explicit multi-language failure checks BEFORE claiming "测试 N 项通过"
  const explicitFailedMatch =
    /\b([1-9]\d*)\s+(?:failed|failures?)\b/iu.exec(output) ??
    /\b(?:Errors|Failures):\s*([1-9]\d*)\b/u.exec(output);
  if (explicitFailedMatch !== null && explicitFailedMatch[1] !== undefined) {
    return `测试 ${explicitFailedMatch[1]} 项失败`;
  }
  if (/\bBUILD FAILURE\b/u.test(output)) {
    return '构建失败 (BUILD FAILURE)';
  }
  const goFailMatch = /^---\s*FAIL:\s*(\S+)/mu.exec(output) ?? /^FAIL:\s*(\S+)/mu.exec(output);
  if (goFailMatch?.[1] !== undefined) {
    return clipOneLine(`FAIL: ${goFailMatch[1]}`, 88);
  }

  const vitestMatch = /(\d+)\s+passed(?:\s*\((\d+)\))?/iu.exec(output);
  if (vitestMatch !== null && (vitestMatch[1] ?? '0') !== '0') {
    const passed = vitestMatch[1] ?? '';
    return `测试 ${passed} 项通过`;
  }

  const swiftTestingMatch = /Test run with\s+(\d+)\s+tests?.*passed/iu.exec(output);
  if (swiftTestingMatch !== null && (swiftTestingMatch[1] ?? '0') !== '0') {
    return `Swift 测试 ${swiftTestingMatch[1]} 项通过`;
  }

  const zhRatioTestMatch = /((?:Swift\s*)?测试\s*\d+\/\d+\s*通过)/u.exec(output);
  if (zhRatioTestMatch?.[1] !== undefined) {
    return clipOneLine(zhRatioTestMatch[1], 88);
  }

  if (/Built app bundle:|Build complete!/iu.test(output)) {
    return '构建成功';
  }
  if (/Verify \[PASS/iu.test(output)) {
    return '校验通过';
  }
  if (/Command exited with code 0/iu.test(output)) {
    return '执行成功';
  }

  return undefined;
}

/**
 * 判断命令输出/摘要是否带有明确测试或构建验证特征（如 `Swift 测试 161/161 通过`、`Build complete!`）。
 */
export function isVerificationOutputFeature(text: string | undefined): boolean {
  if (text === undefined) {
    return false;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return (
    /(?:Swift\s*)?测试\s*\d+(?:\/\d+)?\s*(?:项)?通过/u.test(trimmed) ||
    /\d+\/\d+\s*项检查通过/u.test(trimmed) ||
    /\bBuild complete!|Built app bundle:|构建成功|校验通过|Verify \[PASS/iu.test(trimmed) ||
    /Executed\s+\d+\s+tests?,\s+with\s+0\s+failures?/iu.test(trimmed) ||
    /Test run with\s+\d+\s+tests?.*passed/iu.test(trimmed)
  );
}
