import { stripLeadingCdPrefix } from './turn-projector.js';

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
  | 'cold_cache_alert';

export type EfficiencyRuleId =
  | 'efficiency_repeat_large_read'
  | 'efficiency_runaway_search'
  | 'efficiency_error_loop_brake'
  | 'efficiency_cold_cache_handoff';

export interface RunawayCommandFinding {
  readonly kind: 'runaway_grep' | 'runaway_find' | 'giant_cat';
  readonly ruleId: 'efficiency_runaway_search';
  readonly reason: string;
  readonly targetEncoded: string;
  readonly savedBytes?: number;
}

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
]);

const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'env',
  'command',
  'time',
  'nohup',
  'nice',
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

const KNOWN_EXTENSIONLESS_FILES: ReadonlySet<string> = new Set([
  'Makefile',
  'makefile',
  'GNUmakefile',
  'Dockerfile',
  'Containerfile',
  'Jenkinsfile',
  'Procfile',
  'Vagrantfile',
  'Rakefile',
  'Gemfile',
  'Podfile',
  'Cartfile',
  'Brewfile',
  'README',
  'LICENSE',
  'CHANGELOG',
  'NOTICE',
  'AUTHORS',
]);

interface ShellToken {
  readonly value: string;
  readonly quoted: boolean;
}

function commandBasename(token: string): string {
  const idx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return idx >= 0 ? token.slice(idx + 1) : token;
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

/**
 * Quote-aware splitter for command sequences (`&&`, `||`, `;`, `\n`).
 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim().length > 0) {
        segments.push(current.trim());
      }
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim().length > 0) {
        segments.push(current.trim());
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current.trim());
  }
  return segments;
}

/**
 * Quote-aware splitter for pipeline stages (`|`, excluding `||`).
 */
function splitPipelineStages(segment: string): string[] {
  const stages: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|' && segment[i + 1] !== '|') {
      if (current.trim().length > 0) {
        stages.push(current.trim());
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    stages.push(current.trim());
  }
  return stages;
}

function tokenizeStage(stage: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let current = '';
  let hasToken = false;
  let wasQuoted = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]!;
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wasQuoted = true;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push({ value: current, quoted: wasQuoted });
        current = '';
        hasToken = false;
        wasQuoted = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push({ value: current, quoted: wasQuoted });
  }
  return tokens;
}

function unwrapCommandIndex(tokens: readonly ShellToken[]): number {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (!token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token.value)) {
      idx += 1;
      continue;
    }
    const base = commandBasename(token.value);
    if (WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.value.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return idx;
}

function hasUnquotedRedirectOrHeredoc(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '>' || (ch === '<' && segment[i + 1] === '<')) {
      return true;
    }
  }
  return false;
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
  if (KNOWN_EXTENSIONLESS_FILES.has(base)) {
    return true;
  }
  return /^.+?\.[A-Za-z0-9_-]{1,12}$/u.test(base);
}

function isRunawayGrepStage(tokens: readonly ShellToken[], cmdIdx: number): boolean {
  if (cmdIdx >= tokens.length) {
    return false;
  }
  const cmdName = commandBasename(tokens[cmdIdx]!.value);
  if (cmdName !== 'grep' && cmdName !== 'egrep' && cmdName !== 'fgrep') {
    return false;
  }

  let isRecursive = false;
  let hasExcludeLargeDir = false;
  let hasExplicitPatternFlag = false;
  let afterDoubleDash = false;
  const positionalArgs: string[] = [];

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!.value;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
      if (tok === '--recursive' || tok === '-d=recurse' || tok === '--directories=recurse') {
        isRecursive = true;
        continue;
      }
      if ((tok === '-d' || tok === '--directories') && tokens[i + 1]?.value === 'recurse') {
        isRecursive = true;
        i += 1;
        continue;
      }
      if (tok.startsWith('--exclude-dir=')) {
        const val = tok.slice('--exclude-dir='.length);
        if (val.includes('.git') || val.includes('node_modules')) {
          hasExcludeLargeDir = true;
        }
        continue;
      }
      if (tok === '--exclude-dir') {
        const val = tokens[i + 1]?.value ?? '';
        if (val.includes('.git') || val.includes('node_modules')) {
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
    return false;
  }

  const targetArgs = hasExplicitPatternFlag ? positionalArgs : positionalArgs.slice(1);
  if (targetArgs.length === 0) {
    return true;
  }
  return !targetArgs.every((arg) => isExplicitSingleFilePath(arg));
}

function isRunawayFindStage(tokens: readonly ShellToken[], cmdIdx: number): boolean {
  if (cmdIdx >= tokens.length) {
    return false;
  }
  const cmdName = commandBasename(tokens[cmdIdx]!.value);
  if (cmdName !== 'find') {
    return false;
  }

  let hasMaxDepth = false;
  let hasPrune = false;
  let hasExplicitLargeDirExclusion = false;

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!.value;
    if (tok === '-maxdepth' || tok.startsWith('-maxdepth=')) {
      hasMaxDepth = true;
      break;
    }
    if (tok === '-prune') {
      hasPrune = true;
      break;
    }
    if (tok === '-not' || tok === '!') {
      const next = tokens[i + 1]?.value;
      const pattern = tokens[i + 2]?.value ?? '';
      if (
        (next === '-path' || next === '-wholename' || next === '-ipath') &&
        (pattern.includes('.git') || pattern.includes('node_modules'))
      ) {
        hasExplicitLargeDirExclusion = true;
        break;
      }
    }
  }

  return !hasMaxDepth && !hasPrune && !hasExplicitLargeDirExclusion;
}

function extractUnboundedCatTargetFromSegment(segment: string): string | undefined {
  if (hasUnquotedRedirectOrHeredoc(segment)) {
    return undefined;
  }
  const stages = splitPipelineStages(segment);
  if (stages.length === 0) {
    return undefined;
  }
  const firstTokens = tokenizeStage(stages[0]!);
  const cmdIdx = unwrapCommandIndex(firstTokens);
  if (cmdIdx >= firstTokens.length) {
    return undefined;
  }
  if (commandBasename(firstTokens[cmdIdx]!.value) !== 'cat') {
    return undefined;
  }

  for (let s = 1; s < stages.length; s += 1) {
    const stageTokens = tokenizeStage(stages[s]!);
    const stageCmdIdx = unwrapCommandIndex(stageTokens);
    const stageCmd =
      stageCmdIdx < stageTokens.length ? commandBasename(stageTokens[stageCmdIdx]!.value) : '';
    if (NARROWING_PIPE_COMMANDS.has(stageCmd)) {
      return undefined;
    }
  }

  const fileArgs: string[] = [];
  let afterDoubleDash = false;
  for (let i = cmdIdx + 1; i < firstTokens.length; i += 1) {
    const tok = firstTokens[i]!.value;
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
 * 重定向写入（`>`/`>>`）或 heredoc（`<<`）时返回 `undefined`。
 */
export function extractUnboundedCatTarget(command: string): string | undefined {
  if (command.trim().length === 0) {
    return undefined;
  }
  const segments = splitShellSegments(command);
  let idx = 0;
  while (idx < segments.length) {
    const tokens = tokenizeStage(segments[idx]!);
    const cmdIdx = unwrapCommandIndex(tokens);
    if (cmdIdx < tokens.length && commandBasename(tokens[cmdIdx]!.value) === 'cd') {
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

/**
 * 分析终端命令是否属于失控全量搜索或整份读取大文件。
 */
export function analyzeRunawayShellCommand(
  command: string,
  context?: {
    readonly hasLargeDirs?: boolean;
    readonly targetFileSizeBytes?: number;
  },
): RunawayCommandFinding | undefined {
  if (command.trim().length === 0) {
    return undefined;
  }

  const segments = splitShellSegments(command);
  for (const segment of segments) {
    const stages = splitPipelineStages(segment);
    for (const stage of stages) {
      const tokens = tokenizeStage(stage);
      const cmdIdx = unwrapCommandIndex(tokens);
      if (isRunawayGrepStage(tokens, cmdIdx)) {
        return {
          kind: 'runaway_grep',
          ruleId: 'efficiency_runaway_search',
          reason:
            '【防浪费护栏】检测到未排除大目录的递归 grep（容易扫描 .git / node_modules 卡住数分钟）。请改用 rg（自动跳过忽略目录），或补充 --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.build --exclude-dir=dist 后再执行。',
          targetEncoded: `grep|${clipTarget(stage)}`,
        };
      }
      if (context?.hasLargeDirs !== false && isRunawayFindStage(tokens, cmdIdx)) {
        return {
          kind: 'runaway_find',
          ruleId: 'efficiency_runaway_search',
          reason:
            "【防浪费护栏】检测到未限制深度的全目录 find（容易扫进 .git / node_modules 导致卡顿）。请改用 rg --files，或加上 -maxdepth 3 及 -not -path '*/.git/*' -not -path '*/node_modules/*' 后再执行。",
          targetEncoded: `find|${clipTarget(stage)}`,
        };
      }
    }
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
