import { stripLeadingCdPrefix } from './turn-projector.js';
import {
  EXECUTABLE_HEREDOC_BINS as DEFAULT_EXECUTABLE_HEREDOC_BINS,
  type ShellToken,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  isStandardExtensionlessFile,
  parseSubcommandSkippingFlags,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from './shell-command-utils.js';

/**
 * 纯领域防浪费引擎（Layer 2/3 共享纯函数内核，零 Node I/O）。
 *
 * 覆盖四类高性价比防空转护栏：
 * 1. `runaway_command`：拦停未排除大目录的递归 grep / 全目录 find / 整份 cat 大文件；
 * 2. `repeat_large_read`：拦停同对话短期内重复整份通读未改动的较大文件（带 60s 重试逃生舱）；
 * 3. `error_loop_brake`：拦停未改代码前连续失败的同一命令重复空转（1 次刹车后放行逃生舱）；
 * 4. `cold_cache_alert`：由 `session-hygiene.ts` 在冷对话续聊变慢前提前给出大白话开新窗提醒。
 */

export type EfficiencyGuardKind =
  | 'repeat_large_read'
  | 'runaway_command'
  | 'interactive_hang'
  | 'cold_cache_alert';

export type EfficiencyRuleId =
  | 'efficiency_repeat_large_read'
  | 'efficiency_runaway_search'
  | 'efficiency_interactive_hang'
  | 'efficiency_error_loop_brake'
  | 'efficiency_cold_cache_handoff';

export interface RunawayCommandFinding {
  readonly kind: 'runaway_grep' | 'runaway_find' | 'giant_cat' | 'interactive_hang';
  readonly ruleId: 'efficiency_runaway_search' | 'efficiency_interactive_hang';
  readonly reason: string;
  readonly targetEncoded: string;
  readonly savedBytes?: number;
}

export const HEAVY_DIR_NAMES: readonly string[] = [
  'node_modules',
  '.git',
  'target',
  'DerivedData',
  '.build',
  'dist',
  'build',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'Pods',
];

const HEAVY_DIR_NAME_SET: ReadonlySet<string> = new Set(HEAVY_DIR_NAMES);
const RUNAWAY_VENDOR_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.build',
  'DerivedData',
]);

export interface LargeReadLedgerEntry {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly readAt: number;
  readonly blockedOnceAt?: number;
}

export interface RepeatLargeReadDecision {
  readonly decision: 'allow' | 'deny';
  readonly ruleId?: 'efficiency_repeat_large_read';
  readonly reason?: string;
  readonly targetEncoded?: string;
  readonly nextEntries: readonly LargeReadLedgerEntry[];
}

export interface ErrorLoopLedgerState {
  readonly lastFailedCommand?: string;
  readonly consecutiveFailures: number;
  readonly lastFailureAt?: number;
  readonly lastMutationAt?: number;
}

export interface ErrorLoopDecision {
  readonly decision: 'allow' | 'deny';
  readonly ruleId?: 'efficiency_error_loop_brake';
  readonly reason?: string;
  readonly targetEncoded?: string;
  readonly nextState: ErrorLoopLedgerState;
}

const DEFAULT_MIN_LARGE_READ_BYTES = 12_288;
const DEFAULT_LARGE_READ_WINDOW_MS = 15 * 60_000;
const DEFAULT_LARGE_READ_ESCAPE_MS = 60_000;
const MAX_LARGE_READ_LEDGER_ENTRIES = 40;

const DEFAULT_ERROR_LOOP_WINDOW_MS = 5 * 60_000;
const DEFAULT_ERROR_LOOP_MIN_FAILURES = 2;
const MAX_NORMALIZED_COMMAND_CHARS = 240;
const MAX_TARGET_PREVIEW_CHARS = 160;
const GIANT_CAT_MIN_BYTES = 65_536;

const NARROWING_PIPE_COMMANDS: ReadonlySet<string> = new Set([
  'head',
  'tail',
  'sed',
  'awk',
  'grep',
  'rg',
  'wc',
  'jq',
  'cut',
  'less',
  'more',
  'sort',
  'uniq',
  'tr',
  'python3',
  'python',
  'node',
  'xargs',
  'pbcopy',
  'shasum',
  'sha256sum',
  'md5',
  'md5sum',
  'base64',
  'diff',
  'tee',
]);

const EXECUTABLE_HEREDOC_BINS: ReadonlySet<string> = new Set([
  ...DEFAULT_EXECUTABLE_HEREDOC_BINS,
  'fish',
  'eval',
  'source',
  '.',
  'ssh',
]);

const HANG_EXEMPT_WRAPPERS: ReadonlySet<string> = new Set([
  'nohup',
  'tmux',
  'screen',
  'timeout',
  'gtimeout',
]);

const MAX_FIND_BOUNDED_DEPTH = 6;
const MAX_NESTED_ANALYZE_DEPTH = 4;

const GREP_EFFECTIVE_EXCLUDE_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
]);

const GREP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e',
  '--regexp',
  '-f',
  '--file',
  '-m',
  '--max-count',
  '-A',
  '--after-context',
  '-B',
  '--before-context',
  '-C',
  '--context',
  '-d',
  '--directories',
  '-D',
  '--devices',
  '--include',
  '--exclude',
  '--exclude-from',
  '--exclude-dir',
  '--label',
  '--binary-files',
  '--color',
  '--colour',
]);

function commandBasename(token: string): string {
  return shellCommandBasename(token);
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clipTarget(text: string, max = MAX_TARGET_PREVIEW_CHARS): string {
  const collapsed = collapseSpaces(text);
  if (collapsed.length <= max) {
    return collapsed;
  }
  return collapsed.slice(0, max);
}

function stripNonExecutableHeredocBodies(command: string): string {
  return stripSafeShellHeredocs(command, EXECUTABLE_HEREDOC_BINS);
}

/**
 * Quote/comment/heredoc-aware splitter for command sequences (`&&`, `||`, `;`, `\n`, `&`).
 */
function splitShellSegments(command: string): string[] {
  return splitShellStatements(stripNonExecutableHeredocBodies(command));
}

/**
 * Quote/comment-aware splitter for pipeline stages (`|`, excluding `||`).
 */
function splitPipelineStages(segment: string): string[] {
  return splitShellPipeSegments(segment);
}

function tokenizeStage(stage: string): ShellToken[] {
  return tokenizeShellSegment(stage);
}

function hasUnquotedStdinRedirect(tokens: readonly ShellToken[]): boolean {
  const redir = extractShellRedirections(tokens);
  return redir.redirections.some(
    (r) => r.op === '<' || r.op === '<<' || r.op === '<<-' || r.op === '<<<' || r.op === '<>',
  );
}

function stripRedirectionShellTokens(tokens: readonly ShellToken[]): ShellToken[] {
  return [...extractShellRedirections(tokens).cleanTokens];
}

function normalizeTargetPath(target: string): string {
  const replaced = target.trim().replace(/\\/gu, '/');
  if (replaced === '/' || replaced === '.') {
    return replaced;
  }
  const noLeadingDot = replaced.replace(/^\.\//u, '');
  const trimmed = noLeadingDot.replace(/\/+$/u, '');
  return trimmed.length === 0 ? '.' : trimmed;
}

function isExplicitSingleFilePath(target: string): boolean {
  const trimmed = target.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('\\') ||
    trimmed.includes('*') ||
    trimmed.includes('?')
  ) {
    return false;
  }
  const base = commandBasename(trimmed);
  if (isStandardExtensionlessFile(base)) {
    return true;
  }
  return /^.+?\.[A-Za-z0-9_-]{1,12}$/u.test(base);
}

function isShallowSingleLayerWildcard(target: string): boolean {
  const norm = normalizeTargetPath(target);
  if (norm.length === 0 || norm.includes('**')) {
    return false;
  }
  if (!norm.includes('*') && !norm.includes('?')) {
    return false;
  }
  // 排除裸 `*` / `./*` / `dir/*`（会展开并递归进目录里的 node_modules / .git）
  if (norm === '*' || norm === '?' || norm.endsWith('/*') || norm.endsWith('/?')) {
    return false;
  }
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  const lastSeg = segments[segments.length - 1]!;
  // 只放行最末段带通配符的浅层文件匹配（如 src/*.ts、macos/Sources/*.swift）
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]!.includes('*') || segments[i]!.includes('?')) {
      return false;
    }
  }
  return /[*?]/u.test(lastSeg) && lastSeg !== '*' && lastSeg !== '?';
}

function isSinglePackageNodeModulesPath(target: string): boolean {
  const norm = normalizeTargetPath(target);
  const parts = norm.split('/').filter(Boolean);
  const nmIdx = parts.lastIndexOf('node_modules');
  if (nmIdx < 0 || nmIdx >= parts.length - 1) {
    return false;
  }
  // 若路径本身仍以 node_modules 结尾（如 pkg/node_modules），仍属顶层重目录
  if (parts[parts.length - 1] === 'node_modules') {
    return false;
  }
  const afterNm = parts.slice(nmIdx + 1);
  const firstPkg = afterNm[0]!;
  if (firstPkg.includes('*') || firstPkg.includes('?')) {
    return false;
  }
  if (firstPkg.startsWith('@')) {
    if (afterNm.length < 2) {
      return false;
    }
    const scopedPkg = afterNm[1]!;
    return scopedPkg.length > 0 && !scopedPkg.includes('*') && !scopedPkg.includes('?');
  }
  return firstPkg.length > 0;
}

function isSafeTargetedPath(target: string): boolean {
  return (
    isExplicitSingleFilePath(target) ||
    isShallowSingleLayerWildcard(target) ||
    isSinglePackageNodeModulesPath(target)
  );
}

function isGlobalRootPath(target: string): boolean {
  const trimmed = target.trim().replace(/^["']|["']$/gu, '').replace(/\\/gu, '/');
  if (trimmed.length === 0) return false;
  if (trimmed === '/' || trimmed === '~' || trimmed === '~/') return true;
  if (
    trimmed === '$HOME' ||
    trimmed === '$HOME/' ||
    trimmed === '${HOME}' ||
    trimmed === '${HOME}/'
  ) {
    return true;
  }
  return false;
}

function isRepoRootTarget(target: string): boolean {
  const norm = normalizeTargetPath(target);
  return norm === '.' || norm === '..' || norm === '*' || norm === './*';
}

function isPathInsideHeavyDir(target: string): boolean {
  if (isSinglePackageNodeModulesPath(target)) {
    return false;
  }
  const norm = normalizeTargetPath(target);
  if (norm === '.' || norm === '..' || norm === '/') {
    return false;
  }
  const parts = norm.split('/').filter(Boolean);
  return parts.some((seg) => RUNAWAY_VENDOR_DIR_NAMES.has(seg));
}

function expandExcludeDirEntries(rawVal: string): string[] {
  const cleaned = rawVal.trim();
  if (cleaned.length === 0) return [];
  const braceMatch = /^\{([^}]+)\}$/u.exec(cleaned);
  const candidates = braceMatch ? braceMatch[1]!.split(',') : [cleaned];
  const out: string[] = [];
  for (const item of candidates) {
    let dir = item.trim();
    dir = dir.replace(/^\*\*?\//u, '').replace(/\/\*\*?$/u, '').replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (dir.length > 0) {
      out.push(dir);
    }
  }
  return out;
}

function isEffectiveGrepExcludeDir(rawVal: string): boolean {
  const dirs = expandExcludeDirEntries(rawVal);
  return dirs.some((dir) => GREP_EFFECTIVE_EXCLUDE_DIRS.has(dir));
}

function extractMatchingHeavyDirs(pattern: string): string[] {
  const hits: string[] = [];
  for (const dir of HEAVY_DIR_NAMES) {
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (new RegExp(`(?:^|[/*])${escaped}(?:$|[/*])`, 'u').test(pattern)) {
      hits.push(dir);
    }
  }
  return hits;
}

interface RunawayStageAnalysis {
  readonly runaway: boolean;
  readonly targetRoots: readonly string[];
  readonly targetingIgnoredDir: boolean;
  readonly alwaysRunaway?: boolean;
}

function isRunawayGrepStage(tokens: readonly ShellToken[], cmdIdx: number): RunawayStageAnalysis {
  if (cmdIdx >= tokens.length) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const cmdName = commandBasename(tokens[cmdIdx]!.text);
  if (cmdName !== 'grep' && cmdName !== 'egrep' && cmdName !== 'fgrep') {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }

  let isRecursive = false;
  let hasExcludeLargeDir = false;
  let hasScopingFilter = false;
  let hasExplicitPatternFlag = false;
  let afterDoubleDash = false;
  const positionalArgs: string[] = [];

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!.text;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
      if (tok === '--recursive' || tok === '-d=recurse' || tok === '--directories=recurse') {
        isRecursive = true;
        continue;
      }
      if ((tok === '-d' || tok === '--directories') && tokens[i + 1]?.text === 'recurse') {
        isRecursive = true;
        i += 1;
        continue;
      }
      if (
        tok.startsWith('--include=') ||
        tok.startsWith('--exclude=') ||
        tok.startsWith('--exclude-from=')
      ) {
        hasScopingFilter = true;
        continue;
      }
      if (tok === '--include' || tok === '--exclude' || tok === '--exclude-from') {
        hasScopingFilter = true;
        i += 1;
        continue;
      }
      if (tok.startsWith('--exclude-dir=')) {
        const val = tok.slice('--exclude-dir='.length);
        if (isEffectiveGrepExcludeDir(val)) {
          hasExcludeLargeDir = true;
        }
        continue;
      }
      if (tok === '--exclude-dir') {
        const val = tokens[i + 1]?.text ?? '';
        if (isEffectiveGrepExcludeDir(val)) {
          hasExcludeLargeDir = true;
        }
        i += 1;
        continue;
      }
      if (tok === '-e' || tok === '--regexp' || tok === '-f' || tok === '--file') {
        hasExplicitPatternFlag = true;
        i += 1;
        continue;
      }
      if (tok.startsWith('--regexp=') || tok.startsWith('--file=') || tok.startsWith('-e') || tok.startsWith('-f')) {
        hasExplicitPatternFlag = true;
        continue;
      }
      if (!tok.startsWith('--') && /^-[A-Za-z0-9]*[rR][A-Za-z0-9]*$/u.test(tok)) {
        isRecursive = true;
        if (tok.includes('e') || tok.includes('f')) {
          hasExplicitPatternFlag = true;
          if (tok.endsWith('e') || tok.endsWith('f')) {
            i += 1;
          }
        }
        continue;
      }
      if (GREP_VALUE_FLAGS.has(tok)) {
        i += 1;
      }
      continue;
    }
    positionalArgs.push(tok);
  }

  if (!isRecursive || hasExcludeLargeDir) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }

  const targetArgs = hasExplicitPatternFlag ? positionalArgs : positionalArgs.slice(1);
  const candidateRoots = targetArgs.length === 0 ? ['.'] : targetArgs;
  const nonSafeRoots = candidateRoots.filter((arg) => !isSafeTargetedPath(arg));
  if (nonSafeRoots.length === 0) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }

  const alwaysRunawayRoots = nonSafeRoots.filter(
    (arg) => isGlobalRootPath(arg) || isPathInsideHeavyDir(arg),
  );
  if (alwaysRunawayRoots.length > 0) {
    const targetingIgnoredDir = alwaysRunawayRoots.some((arg) => isPathInsideHeavyDir(arg));
    return {
      runaway: true,
      targetRoots: alwaysRunawayRoots,
      targetingIgnoredDir,
      alwaysRunaway: true,
    };
  }

  // Only flag bare repo-root scans when no scoping filter (--include / --exclude / --exclude-dir) is present.
  // Explicit clean subdirectories (src/, macos/, packages/, Sources/, docs/, target/, dist/, etc.) pass.
  if (hasScopingFilter) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const repoRoots = nonSafeRoots.filter((arg) => isRepoRootTarget(arg));
  if (repoRoots.length === 0) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  return {
    runaway: true,
    targetRoots: repoRoots,
    targetingIgnoredDir: false,
  };
}

function isRunawayFindStage(tokens: readonly ShellToken[], cmdIdx: number): RunawayStageAnalysis {
  if (cmdIdx >= tokens.length) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const cmdName = commandBasename(tokens[cmdIdx]!.text);
  if (cmdName !== 'find') {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }

  // 解析第一个 predicate（以 `-` / `!` / `(` / `,` 开头）之前的起始路径参数
  let scanIdx = cmdIdx + 1;
  while (scanIdx < tokens.length) {
    const tok = tokens[scanIdx]!.text;
    if (tok === '-H' || tok === '-L' || tok === '-P' || tok.startsWith('-O')) {
      scanIdx += 1;
      continue;
    }
    if (tok === '-D') {
      scanIdx += 2;
      continue;
    }
    break;
  }

  const parsedRoots: string[] = [];
  while (scanIdx < tokens.length) {
    const tok = tokens[scanIdx]!.text;
    if (
      tok.startsWith('-') ||
      tok === '!' ||
      tok === '(' ||
      tok === ','
    ) {
      break;
    }
    parsedRoots.push(tok);
    scanIdx += 1;
  }

  const candidateRoots = parsedRoots.length === 0 ? ['.'] : parsedRoots;
  const nonSafeRoots = candidateRoots.filter((arg) => !isSafeTargetedPath(arg));
  if (nonSafeRoots.length === 0) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const targetingIgnoredDir = nonSafeRoots.some((arg) => isPathInsideHeavyDir(arg));

  let hasBoundedMaxDepth = false;
  let hasExcessiveMaxDepth = false;
  let hasNameFilter = false;
  const excludedHeavyDirs = new Set<string>();
  const pendingPruneDirs = new Set<string>();

  for (let i = scanIdx; i < tokens.length; i += 1) {
    const tok = tokens[i]!.text;
    if (tok === '-maxdepth') {
      const depthStr = tokens[i + 1]?.text ?? '';
      if (/^\d+$/u.test(depthStr)) {
        if (Number(depthStr) <= MAX_FIND_BOUNDED_DEPTH) {
          hasBoundedMaxDepth = true;
        } else {
          hasExcessiveMaxDepth = true;
        }
      }
      i += 1;
      continue;
    }
    if (tok.startsWith('-maxdepth=')) {
      const depthStr = tok.slice('-maxdepth='.length);
      if (/^\d+$/u.test(depthStr)) {
        if (Number(depthStr) <= MAX_FIND_BOUNDED_DEPTH) {
          hasBoundedMaxDepth = true;
        } else {
          hasExcessiveMaxDepth = true;
        }
      }
      continue;
    }
    if (tok === '-o' || tok === '-or' || tok === ',') {
      pendingPruneDirs.clear();
      continue;
    }
    if (tok === '-path' || tok === '-wholename' || tok === '-ipath' || tok === '-name' || tok === '-iname') {
      const pattern = tokens[i + 1]?.text ?? '';
      if (tok === '-name' || tok === '-iname') {
        hasNameFilter = true;
        if (tok === '-name') {
          for (const dir of HEAVY_DIR_NAMES) {
            if (pattern === dir) pendingPruneDirs.add(dir);
          }
        }
      } else {
        for (const dir of extractMatchingHeavyDirs(pattern)) {
          pendingPruneDirs.add(dir);
        }
      }
      i += 1;
      continue;
    }
    if (tok === '-prune') {
      for (const dir of pendingPruneDirs) {
        excludedHeavyDirs.add(dir);
      }
      pendingPruneDirs.clear();
      continue;
    }
    if (tok === '-not' || tok === '!') {
      let offset = i + 1;
      if (tokens[offset]?.text === '(') {
        offset += 1;
      }
      const next = tokens[offset]?.text;
      const pattern = tokens[offset + 1]?.text ?? '';
      if (next === '-path' || next === '-wholename' || next === '-ipath') {
        for (const dir of extractMatchingHeavyDirs(pattern)) {
          excludedHeavyDirs.add(dir);
        }
      } else if (next === '-name') {
        for (const dir of HEAVY_DIR_NAMES) {
          if (pattern === dir) excludedHeavyDirs.add(dir);
        }
      }
    }
  }

  // Require bounded maxdepth (<=6) or meaningful heavy-dir exclusion (not just `.git` alone or `dist` alone).
  const hasRealHeavyDirExclusion =
    excludedHeavyDirs.has('node_modules') ||
    excludedHeavyDirs.has('target') ||
    excludedHeavyDirs.has('.build') ||
    excludedHeavyDirs.has('DerivedData');

  if (hasBoundedMaxDepth || hasRealHeavyDirExclusion) {
    return { runaway: false, targetRoots: nonSafeRoots, targetingIgnoredDir };
  }

  // Global roots (/, ~, $HOME) and explicit vendor dirs (node_modules, .git, .build, DerivedData)
  // are always runaway without bounded maxdepth or real heavy-dir exclusion.
  const alwaysRunawayRoots = nonSafeRoots.filter(
    (arg) => isGlobalRootPath(arg) || isPathInsideHeavyDir(arg),
  );
  if (alwaysRunawayRoots.length > 0) {
    return {
      runaway: true,
      targetRoots: alwaysRunawayRoots,
      targetingIgnoredDir: alwaysRunawayRoots.some((arg) => isPathInsideHeavyDir(arg)),
      alwaysRunaway: true,
    };
  }

  // Explicit clean subdirectories (src/, macos/, packages/, Sources/, docs/, target/, dist/, etc.) pass.
  // For repo-root `.`, only block bare unscoped scans (no -name/-iname or explicit excessive -maxdepth > 6).
  const repoRoots = nonSafeRoots.filter((arg) => isRepoRootTarget(arg));
  if (repoRoots.length === 0) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }
  const hasOnlyGitExclusion =
    excludedHeavyDirs.size > 0 && excludedHeavyDirs.has('.git') && !hasRealHeavyDirExclusion;
  if (hasNameFilter && !hasExcessiveMaxDepth && !hasOnlyGitExclusion) {
    return { runaway: false, targetRoots: [], targetingIgnoredDir: false };
  }

  return {
    runaway: true,
    targetRoots: repoRoots,
    targetingIgnoredDir: false,
  };
}

function extractUnboundedCatTargetFromSegment(segment: string): string | undefined {
  const stages = splitPipelineStages(segment);
  if (stages.length === 0) {
    return undefined;
  }
  const rawFirstTokens = tokenizeStage(stages[0]!);
  const firstRedir = extractShellRedirections(rawFirstTokens);
  if (
    firstRedir.hasNonNullStdoutWriteRedir ||
    firstRedir.redirections.some((r) => r.op === '<<' || r.op === '<<-' || r.op === '<<<')
  ) {
    return undefined;
  }
  const unwrapped = unwrapCommandPrefix(firstRedir.cleanTokens);
  const firstTokens = unwrapped.innerTokens;
  if (firstTokens.length === 0) {
    return undefined;
  }
  if (commandBasename(firstTokens[0]!.text) !== 'cat') {
    return undefined;
  }

  for (let s = 1; s < stages.length; s += 1) {
    const rawStageTokens = tokenizeStage(stages[s]!);
    const stageRedir = extractShellRedirections(rawStageTokens);
    const stageUnwrapped = unwrapCommandPrefix(stageRedir.cleanTokens);
    const stageCmd =
      stageUnwrapped.innerTokens.length > 0
        ? commandBasename(stageUnwrapped.innerTokens[0]!.text)
        : '';
    if (NARROWING_PIPE_COMMANDS.has(stageCmd)) {
      return undefined;
    }
  }

  const fileArgs: string[] = [];
  let afterDoubleDash = false;
  for (let i = 1; i < firstTokens.length; i += 1) {
    const tok = firstTokens[i]!.text;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
      continue;
    }
    if (tok === '-') {
      return undefined;
    }
    if (tok.trim().length > 0) {
      fileArgs.push(tok.trim());
    }
  }

  if (fileArgs.length !== 1) {
    return undefined;
  }
  return fileArgs[0];
}

/**
 * 识别简单或以 `cd <dir> &&` 开头的无限制 `cat <filepath>`。
 * 存在缩窄管道（`head`/`tail`/`sed`/`awk`/`grep`/`rg`/`wc`/`jq`/`cut`/`less`/`more`）、
 * stdout 重定向写入（`>`/`>>`）或 heredoc（`<<`）时返回 `undefined`；仅 stderr 重定向（如 `2>/dev/null`）仍会识别。
 */
export function extractUnboundedCatTarget(command: string): string | undefined {
  if (command.trim().length === 0) {
    return undefined;
  }
  const segments = splitShellSegments(command);
  let idx = 0;
  while (idx < segments.length) {
    const tokens = stripRedirectionShellTokens(tokenizeStage(segments[idx]!));
    const unwrapped = unwrapCommandPrefix(tokens);
    if (
      unwrapped.innerTokens.length > 0 &&
      commandBasename(unwrapped.innerTokens[0]!.text) === 'cd'
    ) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= segments.length) {
    return undefined;
  }
  for (let i = idx; i < segments.length; i += 1) {
    const target = extractUnboundedCatTargetFromSegment(segments[i]!);
    if (target !== undefined) {
      return target;
    }
  }
  return undefined;
}

function resolveEffectiveCwd(current: string | undefined, cdTarget: string | undefined): string | undefined {
  if (cdTarget === undefined) {
    return undefined;
  }
  const trimmed = cdTarget.trim();
  if (trimmed.length === 0 || trimmed === '-' || trimmed.startsWith('~') || trimmed.includes('$')) {
    return undefined;
  }
  if (trimmed.startsWith('/')) {
    const parts = trimmed.replace(/\\/gu, '/').split('/').filter(Boolean);
    const resolved: string[] = [];
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') {
        resolved.pop();
      } else {
        resolved.push(part);
      }
    }
    return `/${resolved.join('/')}`;
  }

  const baseParts = current !== undefined && current.length > 0 ? current.split('/').filter(Boolean) : [];
  const isAbsBase = current !== undefined && current.startsWith('/');
  const combined = [...baseParts, ...trimmed.replace(/\\/gu, '/').split('/').filter(Boolean)];
  const resolved: string[] = [];
  for (const part of combined) {
    if (part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
        resolved.pop();
      } else if (!isAbsBase) {
        resolved.push('..');
      }
    } else {
      resolved.push(part);
    }
  }
  if (isAbsBase) {
    return `/${resolved.join('/')}`;
  }
  return resolved.length > 0 ? resolved.join('/') : undefined;
}

function shouldFlagRunawaySearch(
  analysis: RunawayStageAnalysis,
  context: {
    readonly hasLargeDirs?: boolean;
    readonly targetFileSizeBytes?: number;
    readonly hasHeavyDirInTarget?: (targetRoot: string, effectiveRelativeCwd?: string) => boolean;
  } | undefined,
  effectiveRelativeCwd: string | undefined,
): boolean {
  if (!analysis.runaway) {
    return false;
  }
  if (analysis.alwaysRunaway === true) {
    return true;
  }
  if (context?.hasHeavyDirInTarget !== undefined) {
    return analysis.targetRoots.some(
      (root) => isPathInsideHeavyDir(root) || context.hasHeavyDirInTarget!(root, effectiveRelativeCwd),
    );
  }
  if (analysis.targetRoots.some((root) => isPathInsideHeavyDir(root))) {
    return true;
  }
  return context?.hasLargeDirs ?? true;
}

function analyzeRunawayShellCommandRecursive(
  command: string,
  context: {
    readonly hasLargeDirs?: boolean;
    readonly targetFileSizeBytes?: number;
    readonly hasHeavyDirInTarget?: (targetRoot: string, effectiveRelativeCwd?: string) => boolean;
  } | undefined,
  depth: number,
): RunawayCommandFinding | undefined {
  const sanitized = stripNonExecutableHeredocBodies(command);
  const segments = splitShellStatements(sanitized);
  let effectiveRelativeCwd: string | undefined;

  for (const segment of segments) {
    const stages = splitPipelineStages(segment);
    for (const stage of stages) {
      const rawTokens = tokenizeStage(stage);
      const redir = extractShellRedirections(rawTokens);
      const cleanTokens = redir.cleanTokens;
      const unwrapped = unwrapCommandPrefix(cleanTokens);
      const innerTokens = unwrapped.innerTokens;

      if (
        stages.length === 1 &&
        innerTokens.length > 0 &&
        commandBasename(innerTokens[0]!.text) === 'cd'
      ) {
        const cdArg = innerTokens.slice(1).find((t) => !t.text.startsWith('-') || t.text === '-')?.text;
        effectiveRelativeCwd = resolveEffectiveCwd(effectiveRelativeCwd, cdArg);
        continue;
      }

      const grepAnalysis = isRunawayGrepStage(innerTokens, 0);
      if (shouldFlagRunawaySearch(grepAnalysis, context, effectiveRelativeCwd)) {
        const reason = grepAnalysis.targetingIgnoredDir
          ? '【防浪费护栏】检测到对忽略/重目录的递归 grep（容易扫描数万文件卡住数分钟）。请改用 rg -u（含忽略目录）或补充 -maxdepth 3 / 指定具体子目录（如 node_modules/<pkg>）后再执行。'
          : '【防浪费护栏】检测到未排除大目录的递归 grep（容易扫描 .git / node_modules 卡住数分钟）。请改用 rg（自动跳过忽略目录），或补充 --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.build --exclude-dir=dist 后再执行。';
        return {
          kind: 'runaway_grep',
          ruleId: 'efficiency_runaway_search',
          reason,
          targetEncoded: `grep|${clipTarget(stage)}`,
        };
      }

      const findAnalysis = isRunawayFindStage(innerTokens, 0);
      if (shouldFlagRunawaySearch(findAnalysis, context, effectiveRelativeCwd)) {
        const reason = findAnalysis.targetingIgnoredDir
          ? '【防浪费护栏】检测到对忽略/重目录的未限深 find（容易扫描数万文件导致卡顿）。请改用 rg -u（含忽略目录）或补充 -maxdepth 3 / 指定子目录后再执行。'
          : "【防浪费护栏】检测到未限制深度的全目录 find（容易扫进 .git / node_modules 导致卡顿）。请改用 rg --files，或加上 -maxdepth 3 及 -not -path '*/.git/*' -not -path '*/node_modules/*' 后再执行。";
        return {
          kind: 'runaway_find',
          ruleId: 'efficiency_runaway_search',
          reason,
          targetEncoded: `find|${clipTarget(stage)}`,
        };
      }

      if (depth < MAX_NESTED_ANALYZE_DEPTH) {
        const nestedCmds = extractNestedShellCommands(cleanTokens);
        for (const nested of nestedCmds) {
          const hit = analyzeRunawayShellCommandRecursive(nested, context, depth + 1);
          if (hit !== undefined) {
            return hit;
          }
        }
      }
    }
  }

  if (depth < MAX_NESTED_ANALYZE_DEPTH) {
    const cmdSubs = extractCommandSubstitutions(sanitized);
    for (const sub of cmdSubs) {
      const hit = analyzeRunawayShellCommandRecursive(sub, context, depth + 1);
      if (hit !== undefined) {
        return hit;
      }
    }
  }

  return undefined;
}

/**
 * 分析终端命令是否属于失控全量搜索或整份读取大文件。
 */
export function analyzeRunawayShellCommand(
  command: string,
  context?: {
    readonly hasLargeDirs?: boolean;
    readonly targetFileSizeBytes?: number;
    readonly hasHeavyDirInTarget?: (targetRoot: string, effectiveRelativeCwd?: string) => boolean;
  },
): RunawayCommandFinding | undefined {
  if (command.trim().length === 0) {
    return undefined;
  }

  const runawayHit = analyzeRunawayShellCommandRecursive(command, context, 0);
  if (runawayHit !== undefined) {
    return runawayHit;
  }

  const catTarget = extractUnboundedCatTarget(command);
  if (
    catTarget !== undefined &&
    context?.targetFileSizeBytes !== undefined &&
    Number.isFinite(context.targetFileSizeBytes) &&
    context.targetFileSizeBytes >= GIANT_CAT_MIN_BYTES
  ) {
    const roundedBytes = Math.round(context.targetFileSizeBytes);
    const kb = Math.max(64, Math.round(roundedBytes / 1024));
    return {
      kind: 'giant_cat',
      ruleId: 'efficiency_runaway_search',
      reason: `【防浪费护栏】该文件体积较大（约 ${kb} KB），直接整份 cat 会占满上下文并拖慢后续思考。请改用 head -n 120、sed -n '1,120p' 或 rg -n 按关键词查看。`,
      targetEncoded: `cat|${catTarget}|${roundedBytes}`,
      savedBytes: roundedBytes,
    };
  }

  return undefined;
}

interface SegmentWithBg {
  readonly text: string;
  readonly isBackground: boolean;
}

function isCommentStartAt(input: string, index: number): boolean {
  if (input[index] !== '#') return false;
  if (index === 0) return true;
  const prev = input[index - 1]!;
  return (
    prev === ' ' ||
    prev === '\t' ||
    prev === '\n' ||
    prev === '\r' ||
    prev === ';' ||
    prev === '&' ||
    prev === '|' ||
    prev === '(' ||
    prev === ')'
  );
}

function splitShellSegmentsWithBackground(command: string): SegmentWithBg[] {
  const sanitized = stripNonExecutableHeredocBodies(command);
  const segments: SegmentWithBg[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = 0; i < sanitized.length; i += 1) {
    const ch = sanitized[i]!;
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      current += ch;
      if (i + 1 < sanitized.length) {
        current += sanitized[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (inBacktick) {
      current += ch;
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"') inDouble = false;
      else if (ch === '`') inBacktick = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      current += ch;
      continue;
    }
    if (isCommentStartAt(sanitized, i)) {
      while (i < sanitized.length && sanitized[i] !== '\n' && sanitized[i] !== '\r') {
        i += 1;
      }
      if (current.trim().length > 0) {
        segments.push({ text: current.trim(), isBackground: false });
      }
      current = '';
      continue;
    }
    const next = sanitized[i + 1];
    const prev = i > 0 ? sanitized[i - 1] : '';
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim().length > 0) {
        segments.push({ text: current.trim(), isBackground: false });
      }
      current = '';
      i += 1;
      continue;
    }
    if (ch === '&' && next !== '>' && prev !== '>' && prev !== '<' && prev !== '|') {
      if (current.trim().length > 0) {
        segments.push({ text: current.trim(), isBackground: true });
      }
      current = '';
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (current.trim().length > 0) {
        segments.push({ text: current.trim(), isBackground: false });
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push({ text: current.trim(), isBackground: false });
  }
  return segments;
}

function unwrapCommandForHang(tokens: readonly ShellToken[]): {
  readonly exemptWrapper: boolean;
  readonly innerTokens: readonly ShellToken[];
  readonly envVars: ReadonlyMap<string, string>;
} {
  const unwrapped = unwrapCommandPrefix(tokens);
  const envVars = new Map<string, string>();
  for (const entry of unwrapped.envAssignments) {
    envVars.set(entry.name, entry.value);
  }
  if (
    unwrapped.hadTimeoutWrapper ||
    unwrapped.wrapperBins.some((b) => HANG_EXEMPT_WRAPPERS.has(b))
  ) {
    return { exemptWrapper: true, innerTokens: unwrapped.innerTokens, envVars };
  }
  if (
    unwrapped.innerTokens.length > 0 &&
    HANG_EXEMPT_WRAPPERS.has(commandBasename(unwrapped.innerTokens[0]!.text))
  ) {
    return { exemptWrapper: true, innerTokens: unwrapped.innerTokens, envVars };
  }
  return { exemptWrapper: false, innerTokens: unwrapped.innerTokens, envVars };
}

const WATCH_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
  'vitest',
  'jest',
  'tsc',
  'vite',
  'webpack',
  'esbuild',
  'rollup',
  'nodemon',
  'tsx',
  'cargo',
]);

const RUNNER_BINS: ReadonlySet<string> = new Set([
  'npx',
  'bunx',
  'pnpx',
  'pnpm',
  'yarn',
  'npm',
  'bun',
]);

const RUNNER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--filter',
  '-F',
  '-C',
  '--prefix',
  '-c',
  '--package',
  '-p',
  '--cwd',
  '--workspace',
  '-w',
]);

function extractWatchToolInvocation(
  tokens: readonly ShellToken[],
  cmdIdx: number,
): { readonly tool: string; readonly args: readonly string[]; readonly allowAfterDoubleDash?: boolean } | undefined {
  if (cmdIdx >= tokens.length) {
    return undefined;
  }
  const headBase = commandBasename(tokens[cmdIdx]!.text);
  const normalizedHead = headBase.includes('@') && !headBase.startsWith('@')
    ? headBase.slice(0, headBase.indexOf('@'))
    : headBase;
  if (WATCH_CAPABLE_TOOLS.has(normalizedHead)) {
    return {
      tool: normalizedHead,
      args: tokens.slice(cmdIdx + 1).map((t) => t.text),
    };
  }

  if (!RUNNER_BINS.has(headBase)) {
    return undefined;
  }

  let idx = cmdIdx + 1;
  let sawNpmExec = headBase !== 'npm';
  let sawRun = false;
  while (idx < tokens.length) {
    const val = tokens[idx]!.text;
    if (val === '--') {
      idx += 1;
      continue;
    }
    if (val.startsWith('-')) {
      if (RUNNER_VALUE_FLAGS.has(val)) {
        idx += 2;
      } else {
        idx += 1;
      }
      continue;
    }
    if (
      (headBase === 'npm' || headBase === 'pnpm' || headBase === 'yarn' || headBase === 'bun') &&
      (val === 'exec' || val === 'x')
    ) {
      if (headBase === 'npm') sawNpmExec = true;
      idx += 1;
      continue;
    }
    if (
      (headBase === 'npm' || headBase === 'pnpm' || headBase === 'yarn' || headBase === 'bun') &&
      (val === 'run' || val === 'run-script')
    ) {
      sawRun = true;
      idx += 1;
      continue;
    }
    if (
      (headBase === 'npm' || headBase === 'pnpm' || headBase === 'yarn' || headBase === 'bun') &&
      val === 'test' &&
      (!sawNpmExec || sawRun || headBase !== 'npm')
    ) {
      return {
        tool: `${headBase} test`,
        args: tokens.slice(idx + 1).map((t) => t.text),
        allowAfterDoubleDash: true,
      };
    }
    if (!sawNpmExec) {
      return undefined;
    }
    const subBase = commandBasename(val);
    const normSub = subBase.includes('@') && !subBase.startsWith('@')
      ? subBase.slice(0, subBase.indexOf('@'))
      : subBase;
    if (WATCH_CAPABLE_TOOLS.has(normSub)) {
      return {
        tool: normSub,
        args: tokens.slice(idx + 1).map((t) => t.text),
      };
    }
    return undefined;
  }
  return undefined;
}

const VITEST_SAFE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run',
  '--run',
  'bench',
  'list',
  'typecheck',
  'related',
  '--version',
  '-v',
  '--help',
  '-h',
]);

function hasExplicitWatchDisableFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === '--watch=false' || arg === '--no-watch' || arg === '--watchAll=false' || arg === '--watch=0' || arg === '--watchAll=0');
}

function hasHelpOrVersionFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === '-h' || arg === '--help' || arg === '-v' || arg === '-V' || arg === '--version');
}

function hasExplicitWatchEnableFlag(
  tool: string,
  args: readonly string[],
  allowAfterDoubleDash = false,
): boolean {
  if (hasExplicitWatchDisableFlag(args)) {
    return false;
  }
  for (const arg of args) {
    if (arg === '--') {
      if (allowAfterDoubleDash) continue;
      break;
    }
    if (
      arg === '--watch' ||
      arg === '--watchAll' ||
      arg === '--watch=true' ||
      arg === '--watchAll=true' ||
      (arg.startsWith('--watch=') && arg !== '--watch=false' && arg !== '--watch=0')
    ) {
      return true;
    }
    if (arg === '-w' && (tool === 'tsc' || tool === 'rollup' || tool === 'webpack')) {
      return true;
    }
  }
  return false;
}

function checkWatchModeHang(
  tokens: readonly ShellToken[],
  cmdIdx: number,
  envVars: ReadonlyMap<string, string>,
  stage: string,
): RunawayCommandFinding | undefined {
  const invoked = extractWatchToolInvocation(tokens, cmdIdx);
  if (invoked === undefined) {
    return undefined;
  }
  const { tool, args, allowAfterDoubleDash } = invoked;

  if (hasExplicitWatchEnableFlag(tool, args, allowAfterDoubleDash)) {
    const hint = tool === 'vitest'
      ? '请改用 npx vitest run 或 CI=true 单次运行，避免进入交互 Watch 模式挂死。'
      : `请移除 ${tool} 的 --watch/--watchAll 参数以单次运行，或放到后台执行避免挂死。`;
    return {
      kind: 'interactive_hang',
      ruleId: 'efficiency_interactive_hang',
      reason: `【防挂死护栏】检测到常驻 Watch 命令（${tool}），在非交互终端会一直挂起。${hint}`,
      targetEncoded: `hang|${clipTarget(stage)}`,
    };
  }

  if (tool === 'vitest') {
    if (args.includes('--watch=false') || args.includes('--no-watch')) {
      return undefined;
    }
    const ciVal = envVars.get('CI')?.toLowerCase();
    const vitestRunVal = envVars.get('VITEST_RUN')?.toLowerCase();
    if (ciVal === '1' || ciVal === 'true' || vitestRunVal === '1' || vitestRunVal === 'true') {
      return undefined;
    }
    if (args.some((arg) => VITEST_SAFE_SUBCOMMANDS.has(arg) || arg === '--run=true')) {
      return undefined;
    }
    return {
      kind: 'interactive_hang',
      ruleId: 'efficiency_interactive_hang',
      reason: '【防挂死护栏】检测到 vitest 默认会进入交互 Watch 模式挂死。请改用 npx vitest run 或 CI=true 单次运行，避免进入交互 Watch 模式挂死。',
      targetEncoded: `hang|${clipTarget(stage)}`,
    };
  }

  if (tool === 'nodemon') {
    if (!hasHelpOrVersionFlag(args)) {
      return {
        kind: 'interactive_hang',
        ruleId: 'efficiency_interactive_hang',
        reason: '【防挂死护栏】检测到常驻监听工具 nodemon，在非交互终端会一直挂起。请直接单次运行目标脚本或放到后台执行。',
        targetEncoded: `hang|${clipTarget(stage)}`,
      };
    }
    return undefined;
  }

  if (tool === 'tsx' || tool === 'cargo') {
    if (!hasHelpOrVersionFlag(args)) {
      const firstNonFlag = args.find((arg) => !arg.startsWith('-'));
      if (firstNonFlag === 'watch') {
        return {
          kind: 'interactive_hang',
          ruleId: 'efficiency_interactive_hang',
          reason: `【防挂死护栏】检测到常驻监听命令（${tool} watch），在非交互终端会一直挂起。请改用单次执行或放到后台运行。`,
          targetEncoded: `hang|${clipTarget(stage)}`,
        };
      }
    }
  }

  return undefined;
}

const KUBECTL_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n',
  '--namespace',
  '--context',
  '--kubeconfig',
  '--cluster',
  '--user',
  '--as',
  '--as-group',
  '--as-uid',
  '--cache-dir',
  '--certificate-authority',
  '--client-certificate',
  '--client-key',
  '--request-timeout',
  '--token',
  '--tls-server-name',
  '--profile',
  '-s',
  '--server',
  '-v',
  '--v',
  '--vmodule',
]);

const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '--context',
  '--config',
  '-H',
  '--host',
  '-l',
  '--log-level',
  '--tlscacert',
  '--tlscert',
  '--tlskey',
  '-f',
  '--file',
  '-p',
  '--project-name',
  '--env-file',
  '--project-directory',
  '--profile',
]);

const LOGS_SUBCMD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n',
  '--tail',
  '--since',
  '--until',
  '--since-time',
  '--limit-bytes',
  '--max-log-requests',
  '-c',
  '--container',
  '--pod-running-timeout',
  '-l',
  '--selector',
]);

function checkLogStreamHang(
  tokens: readonly ShellToken[],
  cmdIdx: number,
  stage: string,
): RunawayCommandFinding | undefined {
  if (cmdIdx >= tokens.length) {
    return undefined;
  }
  const cmdName = commandBasename(tokens[cmdIdx]!.text);

  if (cmdName === 'tail') {
    for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
      const arg = tokens[i]!.text;
      if (arg === '--') break;
      if (
        arg === '-f' ||
        arg === '-F' ||
        arg === '--follow' ||
        arg.startsWith('--follow=') ||
        (!arg.startsWith('--') && /^-[A-Za-z0-9]*[fF]/u.test(arg))
      ) {
        return {
          kind: 'interactive_hang',
          ruleId: 'efficiency_interactive_hang',
          reason: '【防挂死护栏】检测到流式日志跟踪命令（tail -f），会永久阻塞等待新日志。请改用 tail -n 100 <file>（不加 -f）一次性读取。',
          targetEncoded: `hang|${clipTarget(stage)}`,
        };
      }
    }
    return undefined;
  }

  if (cmdName === 'journalctl') {
    for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
      const arg = tokens[i]!.text;
      if (arg === '--') break;
      if (
        arg === '-f' ||
        arg === '--follow' ||
        (!arg.startsWith('--') && /^-[A-Za-z]*f[A-Za-z]*$/u.test(arg))
      ) {
        return {
          kind: 'interactive_hang',
          ruleId: 'efficiency_interactive_hang',
          reason: '【防挂死护栏】检测到流式日志跟踪命令（journalctl -f），会永久阻塞等待新日志。请改用 journalctl -n 100 --no-pager（或 --tail=100，不加 -f）一次性读取。',
          targetEncoded: `hang|${clipTarget(stage)}`,
        };
      }
    }
    return undefined;
  }

  if (
    cmdName === 'kubectl' ||
    cmdName === 'docker' ||
    cmdName === 'podman' ||
    cmdName === 'docker-compose'
  ) {
    const valueFlags =
      cmdName === 'kubectl' ? KUBECTL_GLOBAL_VALUE_FLAGS : DOCKER_GLOBAL_VALUE_FLAGS;
    const attached = cmdName === 'kubectl' ? ['-n', '-s', '-v'] : ['-c', '-H', '-l', '-f', '-p'];
    let parsed = parseSubcommandSkippingFlags(tokens.slice(cmdIdx + 1), valueFlags, attached);
    if (cmdName === 'docker' && parsed.subcommand === 'compose') {
      parsed = parseSubcommandSkippingFlags(parsed.subArgs, DOCKER_GLOBAL_VALUE_FLAGS, ['-f', '-p']);
    }

    if (parsed.subcommand === 'logs') {
      for (let i = 0; i < parsed.subArgs.length; i += 1) {
        const arg = parsed.subArgs[i]!.text;
        if (arg === '--') break;
        if (LOGS_SUBCMD_VALUE_FLAGS.has(arg)) {
          i += 1;
          continue;
        }
        if (
          arg === '-f' ||
          arg === '--follow' ||
          arg === '--follow=true' ||
          (!arg.startsWith('--') && /^-[A-Za-z]*f[A-Za-z]*$/u.test(arg))
        ) {
          return {
            kind: 'interactive_hang',
            ruleId: 'efficiency_interactive_hang',
            reason: `【防挂死护栏】检测到流式日志跟踪命令（${cmdName} logs -f），会永久阻塞等待新日志。请改用 --tail=100 或 tail -n 100 <file>（不加 -f）一次性读取。`,
            targetEncoded: `hang|${clipTarget(stage)}`,
          };
        }
      }
    }
  }

  return undefined;
}

const SCRIPT_REPL_EXEC_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '-e',
  '-m',
  '-p',
  '-f',
  '--eval',
  '--print',
  '-h',
  '--help',
  '-V',
  '-v',
  '--version',
  '--command',
]);

const PYTHON_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-W',
  '-X',
  '-Q',
  '--check-hash-based-pycs',
]);

const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--conditions',
  '-C',
  '--env-file',
  '--input-type',
  '--title',
  '--max-old-space-size',
]);

const IRB_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-r', '-C', '-E', '--encoding']);

const SQLITE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-separator',
  '-nullvalue',
  '-newline',
  '-cmd',
  '-init',
  '-lookaside',
  '-mmap',
  '-pagecache',
  '-pcache',
  '-scratch',
  '-vfs',
  '-A',
]);

const REDIS_CLI_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h',
  '-p',
  '-s',
  '-a',
  '--pass',
  '--user',
  '-u',
  '-n',
  '-r',
  '-i',
  '-d',
  '--delimiter',
  '--pattern',
  '--count',
  '--tls-ciphers',
  '--cacert',
  '--cacertdir',
  '--cert',
  '--key',
  '--eval',
]);

function checkBareInteractiveReplHang(
  tokens: readonly ShellToken[],
  cmdIdx: number,
  stageIdx: number,
  rawStage: string,
  hasStdinRedir: boolean,
): RunawayCommandFinding | undefined {
  if (cmdIdx >= tokens.length) {
    return undefined;
  }
  const cmdName = commandBasename(tokens[cmdIdx]!.text);
  const args = tokens.slice(cmdIdx + 1).map((t) => t.text);

  const isReplCandidate =
    cmdName === 'python' ||
    cmdName === 'python3' ||
    cmdName === 'node' ||
    cmdName === 'irb' ||
    cmdName === 'psql' ||
    cmdName === 'mysql' ||
    cmdName === 'redis-cli' ||
    cmdName === 'sqlite3' ||
    cmdName === 'mongo' ||
    cmdName === 'mongosh';
  if (!isReplCandidate) {
    return undefined;
  }

  // 有上游管道或 stdin 重定向（< / << / <<<）时非交互挂死
  if (stageIdx > 0 || hasStdinRedir) {
    return undefined;
  }

  const makeReplFinding = (): RunawayCommandFinding => ({
    kind: 'interactive_hang',
    ruleId: 'efficiency_interactive_hang',
    reason: `【防挂死护栏】检测到裸交互式 REPL 命令（${cmdName}），在非交互终端会一直等待输入挂死。请传入 -c / -e / 脚本文件或 heredoc 一次性执行，避免进入交互式 REPL 挂死。`,
    targetEncoded: `hang|${clipTarget(rawStage)}`,
  });

  if (cmdName === 'python' || cmdName === 'python3' || cmdName === 'node' || cmdName === 'irb') {
    const valueFlags =
      cmdName === 'node' ? NODE_VALUE_FLAGS : cmdName === 'irb' ? IRB_VALUE_FLAGS : PYTHON_VALUE_FLAGS;
    let afterDoubleDash = false;
    const positionalArgs: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
        if (
          SCRIPT_REPL_EXEC_FLAGS.has(arg) ||
          arg.startsWith('--eval=') ||
          arg.startsWith('--print=') ||
          arg.startsWith('--command=') ||
          (!arg.startsWith('--') && /^-[A-Za-z]*[cemp]/u.test(arg))
        ) {
          return undefined;
        }
        if (valueFlags.has(arg)) {
          i += 1;
        }
        continue;
      }
      positionalArgs.push(arg);
    }

    if (positionalArgs.some((arg) => arg !== '-')) {
      return undefined;
    }
    return makeReplFinding();
  }

  if (cmdName === 'sqlite3') {
    let afterDoubleDash = false;
    const positionalArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
        if (
          arg === '-h' ||
          arg === '--help' ||
          arg === '-v' ||
          arg === '-version' ||
          arg === '--version'
        ) {
          return undefined;
        }
        if (SQLITE_VALUE_FLAGS.has(arg)) {
          i += 1;
        }
        continue;
      }
      positionalArgs.push(arg);
    }
    if (positionalArgs.length >= 2) {
      return undefined;
    }
    return makeReplFinding();
  }

  if (cmdName === 'redis-cli') {
    let afterDoubleDash = false;
    const positionalArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
        if (
          arg === '--help' ||
          arg === '-v' ||
          arg === '--version' ||
          arg === '--eval' ||
          arg === '--scan' ||
          arg === '--pipe' ||
          arg === '--bigkeys' ||
          arg === '--hotkeys' ||
          arg === '--rdb' ||
          arg === '--stat' ||
          arg === '--latency' ||
          arg === '--latency-history' ||
          arg === '--csv'
        ) {
          return undefined;
        }
        if (REDIS_CLI_VALUE_FLAGS.has(arg)) {
          i += 1;
        }
        continue;
      }
      positionalArgs.push(arg);
    }
    if (positionalArgs.length >= 1) {
      return undefined;
    }
    return makeReplFinding();
  }

  if (cmdName === 'psql' || cmdName === 'mysql') {
    for (const arg of args) {
      if (arg === '--') break;
      if (
        arg === '-c' ||
        arg === '--command' ||
        arg.startsWith('--command=') ||
        arg === '-e' ||
        arg === '--execute' ||
        arg.startsWith('--execute=') ||
        arg === '-f' ||
        arg === '--file' ||
        arg.startsWith('--file=') ||
        arg === '--help' ||
        arg === '-?' ||
        arg === '-V' ||
        arg === '--version' ||
        arg === '-l' ||
        arg === '--list'
      ) {
        return undefined;
      }
    }
    return makeReplFinding();
  }

  // mongo / mongosh
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      if (
        arg === '--eval' ||
        arg.startsWith('--eval=') ||
        arg === '-f' ||
        arg === '--file' ||
        arg.startsWith('--file=') ||
        arg === '-h' ||
        arg === '--help' ||
        arg === '-v' ||
        arg === '--version'
      ) {
        return undefined;
      }
      if (
        arg === '--host' ||
        arg === '--port' ||
        arg === '-u' ||
        arg === '--username' ||
        arg === '-p' ||
        arg === '--password' ||
        arg === '--authenticationDatabase' ||
        arg === '--uri'
      ) {
        i += 1;
      }
      continue;
    }
    if (/\.(?:js|mjs|cjs)$/iu.test(arg)) {
      return undefined;
    }
  }
  return makeReplFinding();
}

function analyzeInteractiveHangCommandRecursive(
  command: string,
  depth: number,
): RunawayCommandFinding | undefined {
  const sanitized = stripNonExecutableHeredocBodies(command);
  const segments = splitShellSegmentsWithBackground(sanitized);
  const exportedEnvVars = new Map<string, string>();
  for (const segment of segments) {
    if (segment.isBackground) {
      continue;
    }
    const stages = splitPipelineStages(segment.text);
    for (let stageIdx = 0; stageIdx < stages.length; stageIdx += 1) {
      const stage = stages[stageIdx]!;
      const rawTokens = tokenizeStage(stage);
      const hasStdinRedir = hasUnquotedStdinRedirect(rawTokens);
      const cleanTokens = stripRedirectionShellTokens(rawTokens);
      const { exemptWrapper, innerTokens, envVars } = unwrapCommandForHang(cleanTokens);
      if (exemptWrapper || innerTokens.length === 0) {
        continue;
      }

      const cmdBase = commandBasename(innerTokens[0]!.text);
      if (cmdBase === 'export') {
        for (let j = 1; j < innerTokens.length; j += 1) {
          const arg = innerTokens[j]!;
          if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(arg.text)) {
            const eq = arg.text.indexOf('=');
            exportedEnvVars.set(arg.text.slice(0, eq), arg.text.slice(eq + 1));
          }
        }
        continue;
      }
      if (cmdBase === 'unset') {
        for (let j = 1; j < innerTokens.length; j += 1) {
          const arg = innerTokens[j]!;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(arg.text)) {
            exportedEnvVars.delete(arg.text);
          }
        }
        continue;
      }

      const mergedEnvVars =
        exportedEnvVars.size > 0
          ? new Map<string, string>([...exportedEnvVars, ...envVars])
          : envVars;

      const watchHit = checkWatchModeHang(innerTokens, 0, mergedEnvVars, stage);
      if (watchHit !== undefined) {
        return watchHit;
      }

      const logHit = checkLogStreamHang(innerTokens, 0, stage);
      if (logHit !== undefined) {
        return logHit;
      }

      const replHit = checkBareInteractiveReplHang(
        innerTokens,
        0,
        stageIdx,
        stage,
        hasStdinRedir,
      );
      if (replHit !== undefined) {
        return replHit;
      }

      if (depth < MAX_NESTED_ANALYZE_DEPTH) {
        const nestedCmds = extractNestedShellCommands(cleanTokens);
        for (const nested of nestedCmds) {
          const hit = analyzeInteractiveHangCommandRecursive(nested, depth + 1);
          if (hit !== undefined) {
            return hit;
          }
        }
      }
    }
  }

  if (depth < MAX_NESTED_ANALYZE_DEPTH) {
    const cmdSubs = extractCommandSubstitutions(sanitized);
    for (const sub of cmdSubs) {
      const hit = analyzeInteractiveHangCommandRecursive(sub, depth + 1);
      if (hit !== undefined) {
        return hit;
      }
    }
  }

  return undefined;
}

/**
 * 识别常驻 Watch / 流式 tail -f / 裸交互式 REPL 挂死命令。
 */
export function analyzeInteractiveHangCommand(
  command: string,
  options?: { readonly isBackground?: boolean },
): RunawayCommandFinding | undefined {
  if (options?.isBackground === true || command.trim().length === 0) {
    return undefined;
  }
  return analyzeInteractiveHangCommandRecursive(command, 0);
}

/**
 * 规范化 Shell 命令用于错误循环比对：去首尾空白、折叠空白、剥离前导 `cd <path> && `，截断至 240 字符。
 */
export function normalizeShellCommandForLoop(command: string): string {
  const stripped = stripLeadingCdPrefix(command);
  if (stripped.length <= MAX_NORMALIZED_COMMAND_CHARS) {
    return stripped;
  }
  return stripped.slice(0, MAX_NORMALIZED_COMMAND_CHARS);
}

function extractBasename(filePath: string, displayName: string): string {
  const candidate = displayName.trim().length > 0 ? displayName.trim() : filePath.trim();
  const base = commandBasename(candidate);
  return base.length > 0 ? base : candidate;
}

/**
 * 评估同一对话内对大文件的整份重复读取（带文件修改失效与 60 秒二次确认逃生舱）。
 */
export function evaluateRepeatLargeReadLedger(input: {
  readonly entries: readonly LargeReadLedgerEntry[];
  readonly filePath: string;
  readonly displayName: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly isSlicedRead: boolean;
  readonly nowMs: number;
  readonly minBytes?: number;
  readonly windowMs?: number;
  readonly escapeHatchMs?: number;
}): RepeatLargeReadDecision {
  const minBytes = input.minBytes ?? DEFAULT_MIN_LARGE_READ_BYTES;
  const windowMs = input.windowMs ?? DEFAULT_LARGE_READ_WINDOW_MS;
  const escapeHatchMs = input.escapeHatchMs ?? DEFAULT_LARGE_READ_ESCAPE_MS;

  const active = input.entries
    .filter(
      (entry) =>
        Number.isFinite(entry.readAt) &&
        input.nowMs >= entry.readAt &&
        input.nowMs - entry.readAt <= windowMs,
    )
    .slice(-MAX_LARGE_READ_LEDGER_ENTRIES);

  if (input.isSlicedRead || !Number.isFinite(input.sizeBytes) || input.sizeBytes < minBytes) {
    return {
      decision: 'allow',
      nextEntries: active,
    };
  }

  const existing = active.find((entry) => entry.filePath === input.filePath);
  const withoutTarget = active.filter((entry) => entry.filePath !== input.filePath);

  if (
    existing === undefined ||
    existing.mtimeMs !== input.mtimeMs ||
    existing.sizeBytes !== input.sizeBytes
  ) {
    const updated: LargeReadLedgerEntry = {
      filePath: input.filePath,
      mtimeMs: input.mtimeMs,
      sizeBytes: input.sizeBytes,
      readAt: input.nowMs,
    };
    return {
      decision: 'allow',
      nextEntries: [...withoutTarget, updated].slice(-MAX_LARGE_READ_LEDGER_ENTRIES),
    };
  }

  if (
    existing.blockedOnceAt !== undefined &&
    input.nowMs >= existing.blockedOnceAt &&
    input.nowMs - existing.blockedOnceAt <= escapeHatchMs
  ) {
    const refreshed: LargeReadLedgerEntry = {
      filePath: input.filePath,
      mtimeMs: input.mtimeMs,
      sizeBytes: input.sizeBytes,
      readAt: input.nowMs,
    };
    return {
      decision: 'allow',
      nextEntries: [...withoutTarget, refreshed].slice(-MAX_LARGE_READ_LEDGER_ENTRIES),
    };
  }

  const blockedEntry: LargeReadLedgerEntry = {
    filePath: existing.filePath,
    mtimeMs: existing.mtimeMs,
    sizeBytes: existing.sizeBytes,
    readAt: existing.readAt,
    blockedOnceAt: input.nowMs,
  };
  const nextEntries = [...withoutTarget, blockedEntry].slice(-MAX_LARGE_READ_LEDGER_ENTRIES);

  const roundedBytes = Math.round(input.sizeBytes);
  const kb = Math.max(1, Math.round(roundedBytes / 1024));
  const mins = Math.max(1, Math.round((input.nowMs - existing.readAt) / 60_000));
  const baseName = extractBasename(input.filePath, input.displayName);

  return {
    decision: 'deny',
    ruleId: 'efficiency_repeat_large_read',
    reason: `【防浪费护栏】${input.displayName}（约 ${kb} KB）在本次对话 ${mins} 分钟前已完整读过且此后未修改，已拦停重复通读。请直接复用已有记忆，或传入行号范围（StartLine/EndLine 或 offset/limit）只读需要修改的片段；如因压缩遗忘确需重读全文，再次调用即可放行。`,
    targetEncoded: `${baseName}|${roundedBytes}`,
    nextEntries,
  };
}

/**
 * 执行命令前检查是否陷入「未改代码连续失败的重复命令空转」，命中时刹车一次并自动复位防死锁。
 */
export function evaluateErrorLoopBeforeRun(input: {
  readonly state: ErrorLoopLedgerState | undefined;
  readonly command: string;
  readonly nowMs: number;
  readonly windowMs?: number;
  readonly minFailures?: number;
}): ErrorLoopDecision {
  const windowMs = input.windowMs ?? DEFAULT_ERROR_LOOP_WINDOW_MS;
  const minFailures = input.minFailures ?? DEFAULT_ERROR_LOOP_MIN_FAILURES;
  const currentState: ErrorLoopLedgerState = input.state ?? { consecutiveFailures: 0 };
  const normCommand = normalizeShellCommandForLoop(input.command);

  const withinWindow =
    currentState.lastFailureAt !== undefined &&
    input.nowMs >= currentState.lastFailureAt &&
    input.nowMs - currentState.lastFailureAt <= windowMs;
  const mutatedSinceLastFailure =
    currentState.lastMutationAt !== undefined &&
    currentState.lastFailureAt !== undefined &&
    currentState.lastMutationAt >= currentState.lastFailureAt;

  if (
    normCommand.length > 0 &&
    currentState.lastFailedCommand === normCommand &&
    currentState.consecutiveFailures >= minFailures &&
    withinWindow &&
    !mutatedSinceLastFailure
  ) {
    return {
      decision: 'deny',
      ruleId: 'efficiency_error_loop_brake',
      reason: `【防浪费护栏】相同命令在最近 5 分钟内已连续失败 ${currentState.consecutiveFailures} 次且期间未修改代码，已拦停重复空转。请先查看报错原因或修改对应文件后再重试；若已确认外部环境恢复，再次执行将放行。`,
      targetEncoded: `error_loop|${clipTarget(normCommand, 180)}|${currentState.consecutiveFailures}`,
      nextState: {
        ...currentState,
        consecutiveFailures: 0,
      },
    };
  }

  return {
    decision: 'allow',
    nextState: currentState,
  };
}

/**
 * 记录命令成功、命令失败或文件修改结果，推进错误循环状态机。
 */
export function recordErrorLoopOutcome(input: {
  readonly state: ErrorLoopLedgerState | undefined;
  readonly kind: 'shell_error' | 'shell_success' | 'file_mutation';
  readonly command?: string;
  readonly nowMs: number;
  readonly windowMs?: number;
}): ErrorLoopLedgerState {
  const windowMs = input.windowMs ?? DEFAULT_ERROR_LOOP_WINDOW_MS;
  const prev: ErrorLoopLedgerState = input.state ?? { consecutiveFailures: 0 };

  if (input.kind === 'file_mutation') {
    return {
      ...(prev.lastFailedCommand === undefined ? {} : { lastFailedCommand: prev.lastFailedCommand }),
      consecutiveFailures: 0,
      ...(prev.lastFailureAt === undefined ? {} : { lastFailureAt: prev.lastFailureAt }),
      lastMutationAt: input.nowMs,
    };
  }

  if (input.kind === 'shell_success') {
    return {
      consecutiveFailures: 0,
      ...(prev.lastMutationAt === undefined ? {} : { lastMutationAt: prev.lastMutationAt }),
    };
  }

  const normCommand = normalizeShellCommandForLoop(input.command ?? '');
  if (normCommand.length === 0) {
    return {
      ...prev,
      consecutiveFailures: 0,
    };
  }

  const withinWindow =
    prev.lastFailureAt !== undefined &&
    input.nowMs >= prev.lastFailureAt &&
    input.nowMs - prev.lastFailureAt <= windowMs;
  const mutatedSinceLastFailure =
    prev.lastMutationAt !== undefined &&
    prev.lastFailureAt !== undefined &&
    prev.lastMutationAt >= prev.lastFailureAt;
  const continuesStreak =
    prev.lastFailedCommand === normCommand &&
    prev.consecutiveFailures > 0 &&
    withinWindow &&
    !mutatedSinceLastFailure;

  return {
    lastFailedCommand: normCommand,
    consecutiveFailures: continuesStreak ? prev.consecutiveFailures + 1 : 1,
    lastFailureAt: input.nowMs,
    ...(prev.lastMutationAt === undefined ? {} : { lastMutationAt: prev.lastMutationAt }),
  };
}
