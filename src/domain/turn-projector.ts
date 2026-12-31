import type {
  ActionFinishedFact,
  ActionStartedFact,
  DeliveryReceipt,
  Episode,
  EpisodePhase,
  EvidenceLevel,
  FactEvent,
  FileChangeSummary,
  GuardrailAlert,
  LifecycleState,
  PlanStepItem,
  RuleAlert,
  StopAttributionKind,
  SubagentActivity,
  TimelineStepKind,
  TimelineStepStatus,
  TurnMicroStep,
  TurnProjection,
  TurnTimelineStep,
} from './types.js';
import { cleanPromptText, summarizeAssistantNote } from './prompt-cleaner.js';
import { isNoiseFilePath, isVerificationOutputFeature } from './code-change-analyzer.js';
import { extractCommandKey } from './command-slo.js';
import { classifyFilePath } from './file-classifier.js';
import {
  extractCommandMentionedBasenames,
  extractCommandReferencedRepos,
} from './git-reconciler.js';
import { evaluateDeliveryReceipt, evaluateRuntimeGuardrails } from './quality-guard.js';
import { evaluateStopAttribution } from './stop-attribution.js';
import { aggregateTurnTelemetry } from './wave-telemetry.js';
import { isSyntheticKeepaliveFact } from './cache-warmth.js';

/**
 * Turn-level roll-up (Layer 2, pure deterministic projection).
 *
 * A *turn* is everything the agent did for one user prompt. The episode
 * projector slices that work into phase episodes; this module folds those
 * episodes back into a single story so a turn that "mutated, then verified"
 * reads as `verified_pass` instead of "unverified mutation" — the episode-level
 * badge only ever sees its own slice of the work, which is exactly the bug a
 * turn-level verdict fixes.
 *
 * Everything here is a pure function of `(episodes, turnPrompts, alerts)`:
 * no I/O, no clock, no LLM. The `contentHash` is a deterministic FNV-1a
 * fingerprint of the turn's shape so a local cache can skip duplicate LLM calls.
 */

const MAX_PROMPT_CHARS = 300;
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export interface TurnProjectionOptions {
  /** 每轮最后一条 agent 最终回复（Layer 1 `assistant_note` 原文），用于抽 0 Token 交付摘要。 */
  readonly turnAssistantNotes?: ReadonlyMap<number, string>;
  /** 每轮最新 0-Token 进度播报原文（含 `stopReason='tool_use'` 中途播报），用于抽 `liveProgressNote`。 */
  readonly turnProgressNotes?: ReadonlyMap<number, string>;
  /** 每轮最新 `update_steps` 检查清单（0-Token）。 */
  readonly turnPlanSteps?: ReadonlyMap<number, readonly PlanStepItem[]>;
  /**
   * 完整 Layer 1 事实账本（append-only）。Turn 投影只读它抽取 0 Token 细节：
   * 代码增删行数 / 触达符号 / subagent 活动 / 关键节点时间线 / 当前步骤。
   * 不传则退化为旧行为（只有轮次统计），绝不引入 I/O。
   */
  readonly facts?: readonly FactEvent[];
  /**
   * 0-based turn index of the first `user_prompt` present in `facts` when
   * earlier turns were evicted from a bounded ledger (defaults to `0`).
   */
  readonly baseTurnIndex?: number;
  /** 项目根目录（用于范围对齐与相对路径格式化，纯字符串处理无 I/O）。 */
  readonly cwd?: string;
}

export interface TurnContentHashInput {
  readonly turnIndex: number;
  readonly isRunning: boolean;
  readonly actionCount: number;
  readonly mutationCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly probeCount: number;
  readonly evidenceLevel: EvidenceLevel;
  readonly activeAlertCount: number;
  readonly touchedFiles: readonly string[];
  readonly episodeIds: readonly string[];
  readonly stopAttributionKind?: StopAttributionKind;
}

function fnv1a32Hex(input: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < input.length; index += 1) {
    hash = (hash ^ input.charCodeAt(index)) >>> 0;
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Pure-JS FNV-1a 32-bit fingerprint rendered as 8 hex chars.
 * Deliberately avoids `node:crypto`: the kernel has zero Node dependencies and
 * the hash only needs to be stable within a session, not cryptographic.
 */
export function computeTurnContentHash(input: TurnContentHashInput): string {
  const canonical = [
    `turnIndex=${input.turnIndex}`,
    `isRunning=${input.isRunning ? 1 : 0}`,
    `actionCount=${input.actionCount}`,
    `mutationCount=${input.mutationCount}`,
    `verifyPassCount=${input.verifyPassCount}`,
    `verifyFailCount=${input.verifyFailCount}`,
    `probeCount=${input.probeCount}`,
    `evidenceLevel=${input.evidenceLevel}`,
    `activeAlertCount=${input.activeAlertCount}`,
    `touchedFiles=${input.touchedFiles.join(',')}`,
    `episodeIds=${input.episodeIds.join(',')}`,
    ...(input.stopAttributionKind === undefined
      ? []
      : [`stopAttribution=${input.stopAttributionKind}`]),
  ].join('|');
  return fnv1a32Hex(canonical);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 任意「绝对路径 + 图片扩展名」与英文系统提示词模板的净化都收进 `prompt-cleaner`，
 * 这样单 Turn 卡片与并行波次 worker 卡片共用同一套口径，绝不把
 * `You are a focused implementation worker ... Rules: ...` 漏到用户眼前。
 */
function truncatePrompt(text: string): string {
  const collapsed = collapseWhitespace(cleanPromptText(text));
  return collapsed.length <= MAX_PROMPT_CHARS ? collapsed : collapsed.slice(0, MAX_PROMPT_CHARS);
}

function addUnique(target: string[], values: readonly string[]): void {
  for (const value of values) {
    if (value.length > 0 && !target.includes(value)) {
      target.push(value);
    }
  }
}

/** An episode closed with nothing observable in it; it never becomes a micro step. */
function isEmptyShell(episode: Episode): boolean {
  return episode.actionCount === 0 && episode.endedAt !== undefined;
}

function lastOf(episodes: readonly Episode[]): Episode | undefined {
  return episodes.length === 0 ? undefined : episodes[episodes.length - 1];
}

function lastVerificationFailed(episodes: readonly Episode[]): boolean {
  for (let index = episodes.length - 1; index >= 0; index -= 1) {
    const episode = episodes[index];
    if (episode === undefined) {
      continue;
    }
    if (episode.verifyPassCount + episode.verifyFailCount === 0) {
      continue;
    }
    // The last verification-bearing episode is the newest evidence available;
    // if it only ever failed, the loop was never actually closed.
    return episode.verifyFailCount > 0 && episode.verifyPassCount === 0;
  }
  return false;
}

interface TurnTotals {
  readonly actionCount: number;
  readonly mutationCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly probeCount: number;
}

function sumTotals(episodes: readonly Episode[]): TurnTotals {
  let actionCount = 0;
  let mutationCount = 0;
  let verifyPassCount = 0;
  let verifyFailCount = 0;
  let probeCount = 0;
  for (const episode of episodes) {
    actionCount += episode.actionCount;
    mutationCount += episode.mutationCount;
    verifyPassCount += episode.verifyPassCount;
    verifyFailCount += episode.verifyFailCount;
    probeCount += episode.probeCount;
  }
  return { actionCount, mutationCount, verifyPassCount, verifyFailCount, probeCount };
}

function computeDominantPhase(episodes: readonly Episode[], totals: TurnTotals): EpisodePhase {
  const last = lastOf(episodes);
  if (totals.mutationCount > 0) {
    const unrecoveredFail =
      last !== undefined && last.verifyFailCount > 0 && last.verifyPassCount === 0;
    if (last !== undefined && last.phase === 'recovering' && unrecoveredFail) {
      return 'recovering';
    }
    return 'mutating';
  }
  if (totals.verifyPassCount + totals.verifyFailCount > 0) {
    return 'verifying';
  }
  if (last !== undefined && last.phase === 'recovering') {
    return 'recovering';
  }
  return 'exploring';
}

/**
 * Turn-level closure verdict.
 *
 * The episode badge answers "did *this slice* have evidence?"; this answers
 * "did *the whole turn* close the loop?" — mutating in one episode and verifying
 * in the next is a `verified_pass` turn, and a red-loop alert anywhere in the
 * turn beats everything else.
 */
function computeTurnEvidenceLevel(
  episodes: readonly Episode[],
  totals: TurnTotals,
  activeAlerts: readonly RuleAlert[],
  deliveryReceipt?: DeliveryReceipt,
): EvidenceLevel {
  if (deliveryReceipt?.verdict === 'verified_pass') {
    return 'verified_pass';
  }
  if (deliveryReceipt?.verdict === 'unverified_mutation') {
    return 'unverified_mutation';
  }
  if (deliveryReceipt?.verdict === 'failing_exit') {
    return 'failing_loop';
  }
  const hasErrorLoop = activeAlerts.some((alert) => alert.code === 'error_loop');
  if (hasErrorLoop || lastVerificationFailed(episodes)) {
    return 'failing_loop';
  }
  if (totals.verifyPassCount > 0) {
    return 'verified_pass';
  }
  if (totals.probeCount > 0) {
    return 'runtime_probed';
  }
  if (totals.mutationCount > 0 && deliveryReceipt?.verdict !== 'read_only') {
    return 'unverified_mutation';
  }
  return 'static_only';
}

function buildMicroSteps(episodes: readonly Episode[]): TurnMicroStep[] {
  const steps: TurnMicroStep[] = [];
  for (const episode of episodes) {
    if (episode.actionCount === 0) {
      continue;
    }
    const previous = steps.length === 0 ? undefined : steps[steps.length - 1];
    if (previous !== undefined && previous.phase === episode.phase) {
      // Adjacent same-phase episodes collapse into one readable step.
      steps[steps.length - 1] = {
        phase: previous.phase,
        actionCount: previous.actionCount + episode.actionCount,
        verifyPassCount: previous.verifyPassCount + episode.verifyPassCount,
        verifyFailCount: previous.verifyFailCount + episode.verifyFailCount,
        mutationCount: previous.mutationCount + episode.mutationCount,
        probeCount: previous.probeCount + episode.probeCount,
      };
      continue;
    }
    steps.push({
      phase: episode.phase,
      actionCount: episode.actionCount,
      verifyPassCount: episode.verifyPassCount,
      verifyFailCount: episode.verifyFailCount,
      mutationCount: episode.mutationCount,
      probeCount: episode.probeCount,
    });
  }
  return steps;
}

// ---------------------------------------------------------------------------
// 0 Token 细节投影：关键节点时间线 / 符号级代码改动 / subagent 活动
//
// 全部只读 Layer 1 事实，纯确定性，无时钟、无 I/O、无 LLM。目标是干掉
// 「探索 8 > 修改 12」这种零信息量彩虹条，换成「改了哪个文件几行、跑什么命令
// 报了什么错、派了哪个子任务、现在卡在哪一步」。
// ---------------------------------------------------------------------------

const MAX_TIMELINE_STEPS = 6;
const MAX_FILE_SYMBOLS = 6;
const MAX_DETAIL_CHARS = 88;
const MAX_TASK_SNIPPET_CHARS = 60;
const THINKING_STEP_LABEL = '思考与规划中';
/**
 * 真正的「思考中」标签：只写进 `currentStepLabel`，**绝不再往时间线里塞一条伪 command 节点**。
 * 卡片头部已经用 `✨ LLM 思考中 · 17s` 表达了同一件事，再挂一个带终端图标 `[>_]` 的
 * 「思考与规划中」节点既是重复信息又难看。
 */
const THINKING_DEEP_STEP_LABEL = 'LLM 深度思考中';
const COMPACTING_STEP_LABEL = '压缩上下文中';
const WAITING_USER_STEP_LABEL = '等待你确认操作';
/** Pi 异步 subagent 启动回执的特征词：出现即说明子任务还在后台跑。 */
const ASYNC_LAUNCH_HINT =
  /(?:^|[\s(（\[])(?:still\s+)?(?:running|started|background|bg)\b|(?:^|\s)id\s*[:：]|\basync\s+subagent\b/iu;

const MCP_TOOL_PREFIX_RE = /^mcp_(?:agy-fast_fast|billion-context_acp|[^_]+)_/iu;

export type HumanizedToolKind =
  | 'subagent'
  | 'verify'
  | 'command'
  | 'edit'
  | 'read'
  | 'search'
  | 'other';

export interface HumanizedToolInfo {
  readonly kind: HumanizedToolKind;
  readonly actionPhrase: string;
  readonly displayName: string;
}

const TOOL_PHRASE_TABLE: Readonly<Record<string, HumanizedToolInfo>> = {
  subagent: { kind: 'subagent', actionPhrase: '等待子任务返回', displayName: '子任务' },
  invoke_subagent: { kind: 'subagent', actionPhrase: '调度子任务', displayName: '子任务' },
  task: { kind: 'subagent', actionPhrase: '等待子任务返回', displayName: '子任务' },
  send_message: { kind: 'subagent', actionPhrase: '向子任务发消息', displayName: '子任务通信' },
  manage_subagents: { kind: 'subagent', actionPhrase: '管理子任务', displayName: '子任务管理' },
  run_checks: { kind: 'verify', actionPhrase: '执行校验命令', displayName: '校验命令' },
  bash: { kind: 'command', actionPhrase: '执行终端命令', displayName: '终端命令' },
  run_command: { kind: 'command', actionPhrase: '执行终端命令', displayName: '终端命令' },
  run_shell_command: { kind: 'command', actionPhrase: '执行终端命令', displayName: '终端命令' },
  exec_command: { kind: 'command', actionPhrase: '执行终端命令', displayName: '终端命令' },
  shell_command: { kind: 'command', actionPhrase: '执行终端命令', displayName: '终端命令' },
  shell: { kind: 'command', actionPhrase: '执行终端命令', displayName: '终端命令' },
  terminal: { kind: 'command', actionPhrase: '执行终端命令', displayName: '终端命令' },
  write: { kind: 'edit', actionPhrase: '写入文件', displayName: '写入文件' },
  write_file: { kind: 'edit', actionPhrase: '写入文件', displayName: '写入文件' },
  write_to_file: { kind: 'edit', actionPhrase: '写入文件', displayName: '写入文件' },
  edit: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  edit_file: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  multiedit: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  replace_file_content: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  multi_replace_file_content: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  apply_edits: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  apply_patch: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  patch_file: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  notebookedit: { kind: 'edit', actionPhrase: '修改文件', displayName: '修改文件' },
  read: { kind: 'read', actionPhrase: '查阅代码', displayName: '查阅代码' },
  read_file: { kind: 'read', actionPhrase: '查阅代码', displayName: '查阅代码' },
  view_file: { kind: 'read', actionPhrase: '查阅代码', displayName: '查阅代码' },
  view_file_outline: { kind: 'read', actionPhrase: '查阅代码', displayName: '查阅代码' },
  view_code_item: { kind: 'read', actionPhrase: '查阅代码', displayName: '查阅代码' },
  read_slices: { kind: 'read', actionPhrase: '查阅代码', displayName: '查阅代码' },
  quick_outline: { kind: 'read', actionPhrase: '查阅代码', displayName: '查阅代码' },
  list_dir: { kind: 'search', actionPhrase: '检索文件', displayName: '检索文件' },
  find_by_name: { kind: 'search', actionPhrase: '检索文件', displayName: '检索文件' },
  find: { kind: 'search', actionPhrase: '检索文件', displayName: '检索文件' },
  grep: { kind: 'search', actionPhrase: '检索文件', displayName: '检索文件' },
  grep_search: { kind: 'search', actionPhrase: '检索文件', displayName: '检索文件' },
  glob: { kind: 'search', actionPhrase: '检索文件', displayName: '检索文件' },
  batch_search: { kind: 'search', actionPhrase: '检索文件', displayName: '检索文件' },
  search_context: { kind: 'search', actionPhrase: '检索上下文', displayName: '检索上下文' },
  search_web: { kind: 'search', actionPhrase: '检索资料', displayName: '检索资料' },
  read_url_content: { kind: 'search', actionPhrase: '检索资料', displayName: '检索资料' },
  web_fetch: { kind: 'search', actionPhrase: '检索资料', displayName: '检索资料' },
  update_steps: { kind: 'other', actionPhrase: '更新任务进度', displayName: '更新进度' },
  update_focus: { kind: 'other', actionPhrase: '更新任务进度', displayName: '更新进度' },
};

/** 将宿主/MCP 原始工具名映射为面向用户的人类化中文短语（剥离 `mcp_<server>_` 前缀）。 */
export function humanizeToolInfo(rawToolName: string): HumanizedToolInfo {
  const trimmed = rawToolName.trim();
  if (trimmed.length === 0) {
    return { kind: 'other', actionPhrase: '执行工具', displayName: '工具' };
  }
  const stripped = trimmed.replace(MCP_TOOL_PREFIX_RE, '');
  const lower = stripped.toLowerCase();
  const exact = TOOL_PHRASE_TABLE[lower];
  if (exact !== undefined) {
    return exact;
  }
  if (lower.includes('run_checks')) {
    return TOOL_PHRASE_TABLE.run_checks!;
  }
  if (lower.includes('apply_edits')) {
    return TOOL_PHRASE_TABLE.apply_edits!;
  }
  if (lower.includes('read_slices') || lower.includes('outline')) {
    return TOOL_PHRASE_TABLE.read_slices!;
  }
  if (lower.includes('search')) {
    return TOOL_PHRASE_TABLE.batch_search!;
  }
  const friendly = stripped.replace(/[_-]+/gu, ' ').replace(/\s+/gu, ' ').trim() || '工具';
  return {
    kind: 'other',
    actionPhrase: `调用 ${friendly}`,
    displayName: friendly,
  };
}

function basenameOfPath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/gu, '/');
  const index = normalized.lastIndexOf('/');
  const tail = index >= 0 ? normalized.slice(index + 1) : normalized;
  return tail.length > 0 ? tail : normalized;
}

function clipText(text: string, max: number): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function nonEmptyText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** 合并符号名，去重并封顶（同一文件多次编辑不重复屯符号）。 */
function addSymbols(target: string[], values: readonly string[] | undefined): void {
  if (values === undefined) {
    return;
  }
  for (const value of values) {
    const name = value.trim();
    if (name.length === 0 || target.includes(name)) {
      continue;
    }
    if (target.length >= MAX_FILE_SYMBOLS) {
      return;
    }
    target.push(name);
  }
}

function fallbackCommandLabel(raw: string): string {
  const segment =
    raw
      .split(/\s*(?:&&|;|\|\|)\s*/u)
      .find((part) => !/^(?:cd|export|source|\.|pushd|popd)\b/iu.test(part.trim())) ?? raw;
  const tokens = segment
    .trim()
    .split(/\s+/u)
    .filter((tok) => tok.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok));
  if (tokens.length === 0) {
    return 'shell';
  }
  const first = basenameOfPath(tokens[0]!);
  const sub = tokens.slice(1).find((tok) => !tok.startsWith('-'));
  const combined = sub !== undefined && !sub.includes('/') ? `${first} ${sub}` : first;
  return clipText(combined, 24);
}

/** 剥离命令行前导的 `cd <path> && ` / `cd <path>; ` 前缀，直接露出实际执行的命令。 */
const LEADING_CD_PREFIX_RE =
  /^\s*cd(?:\s+(?:-[PL]|--))?\s+(?:"[^"]*"|'[^']*'|(?:\\.|[^\s;&|\\])+)\s*(?:&&|;)\s*/u;

export function stripLeadingCdPrefix(command: string): string {
  let current = command.replace(/\s+/gu, ' ').trim();
  while (LEADING_CD_PREFIX_RE.test(current)) {
    const next = current.replace(LEADING_CD_PREFIX_RE, '').trim();
    if (next.length === 0) {
      break;
    }
    current = next;
  }
  return current;
}

/** 精简命令名（`cd x && npm run test -- --foo` -> `npm run test`；`cd x && mvn -q -o compile ...` -> `mvn compile`）。 */
function commandLabel(started: ActionStartedFact): string {
  const raw = stripLeadingCdPrefix(started.command ?? '');
  if (raw.length === 0) {
    return started.tool.trim().length === 0 ? '验证' : humanizeToolInfo(started.tool).displayName;
  }
  const lowered = raw.toLowerCase();
  const pkg = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?([a-z0-9:_][a-z0-9:_-]*)/u.exec(lowered);
  if (pkg !== null && pkg[1] !== undefined && pkg[3] !== undefined) {
    return `${pkg[1]} ${pkg[2] === undefined ? '' : 'run '}${pkg[3]}`;
  }
  const known: readonly (readonly [RegExp, string])[] = [
    [/\bswift\s+test\b/u, 'swift test'],
    [/\bswift\s+build\b/u, 'swift build'],
    [/\bxcodebuild\b/u, 'xcodebuild'],
    [/\bvitest\b/u, 'vitest'],
    [/\btsc\b/u, 'tsc'],
    [/\bmake\b/u, 'make'],
    [/\bpytest\b/u, 'pytest'],
    [/\bgo\s+test\b/u, 'go test'],
    [/\bcargo\s+test\b/u, 'cargo test'],
  ];
  for (const [pattern, label] of known) {
    if (pattern.test(lowered)) {
      return label;
    }
  }
  const scriptMatch = /([\w./-]+\.(?:sh|bash|mjs|cjs|js|ts|py|swift))\b/u.exec(raw);
  if (scriptMatch?.[1] !== undefined) {
    return basenameOfPath(scriptMatch[1]);
  }
  const key = extractCommandKey(raw);
  if (key !== 'shell') {
    return clipText(key, 24);
  }
  return fallbackCommandLabel(raw);
}

function editStepLabel(targetPath: string | undefined, added: number, removed: number): string {
  const base = targetPath === undefined ? '修改代码' : `修改 ${basenameOfPath(targetPath)}`;
  return added + removed > 0 ? `${base} (+${added}/-${removed})` : base;
}

const SUBAGENT_QUERY_OR_CONTROL_PATTERN =
  /^subagent\s+(?:status|wait|poll|check|list|logs?|output|result|read|inspect|cancel|kill|stop|abort|delete|remove|close)\b/iu;

const SPAWNED_SUBAGENT_ID_PATTERN =
  /(?:conversationId|subagentId|agentId|\bid)\s*[:=：]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{6,})["']?/giu;

function isSubagentQueryOrControlCall(started: ActionStartedFact): boolean {
  if (
    nonEmptyText(started.subagentName) !== undefined ||
    nonEmptyText(started.subagentTask) !== undefined
  ) {
    return false;
  }
  return SUBAGENT_QUERY_OR_CONTROL_PATTERN.test((started.command ?? '').trim());
}

function extractSpawnedSubagentIds(outputSummary: string | undefined): string[] {
  if (outputSummary === undefined) {
    return [];
  }
  const ids: string[] = [];
  for (const match of outputSummary.matchAll(SPAWNED_SUBAGENT_ID_PATTERN)) {
    const captured = nonEmptyText(match[1]);
    if (captured !== undefined) {
      ids.push(captured);
    }
  }
  return ids;
}

function isSubagentCall(started: ActionStartedFact): boolean {
  return (
    started.subagentName !== undefined ||
    started.subagentId !== undefined ||
    started.tool.trim().toLowerCase() === 'subagent'
  );
}

function subagentDisplayName(started: ActionStartedFact): string {
  return (
    nonEmptyText(started.subagentName) ??
    nonEmptyText(started.subagentId) ??
    '并行子任务'
  );
}

function isAsyncLaunchDigest(summary: string | undefined): boolean {
  return summary !== undefined && ASYNC_LAUNCH_HINT.test(summary);
}

interface ActionPair {
  readonly started: ActionStartedFact;
  readonly finished?: ActionFinishedFact;
}

/** 该 Turn 拥有的全部事实（按 episode.factIds 收集，按 ts 排序）。 */
function turnFactsOf(
  episodes: readonly Episode[],
  factById: ReadonlyMap<string, FactEvent>,
): FactEvent[] {
  const seen = new Set<string>();
  const facts: FactEvent[] = [];
  for (const episode of episodes) {
    for (const factId of episode.factIds) {
      if (seen.has(factId)) {
        continue;
      }
      const fact = factById.get(factId);
      if (fact === undefined) {
        continue;
      }
      seen.add(factId);
      facts.push(fact);
    }
  }
  return facts.sort((left, right) => left.ts - right.ts);
}

/** Merge episode-attached facts with same-turn slice facts (e.g. stranded trailing notes) in ledger order. */
function mergeTurnFacts(
  episodeFacts: readonly FactEvent[],
  sliceFacts: readonly FactEvent[] | undefined,
  factOrderById: ReadonlyMap<string, number>,
): FactEvent[] {
  if (sliceFacts === undefined || sliceFacts.length === 0) {
    return [...episodeFacts];
  }
  const seen = new Set<string>(episodeFacts.map((fact) => fact.id));
  const merged: FactEvent[] = [...episodeFacts];
  for (const fact of sliceFacts) {
    if (!seen.has(fact.id)) {
      seen.add(fact.id);
      merged.push(fact);
    }
  }
  return merged.sort((left, right) => {
    const leftOrder = factOrderById.get(left.id);
    const rightOrder = factOrderById.get(right.id);
    if (leftOrder !== undefined && rightOrder !== undefined) {
      return leftOrder - rightOrder;
    }
    return left.ts - right.ts;
  });
}

/** 按 callId 配对 action_started / action_finished（跨 episode 也能配上）。 */
function actionPairsOf(
  facts: readonly FactEvent[],
  finishedByCallId: ReadonlyMap<string, ActionFinishedFact>,
): ActionPair[] {
  const pairs: ActionPair[] = [];
  for (const fact of facts) {
    if (fact.kind !== 'action_started') {
      continue;
    }
    const finished = finishedByCallId.get(fact.callId);
    pairs.push(finished === undefined ? { started: fact } : { started: fact, finished });
  }
  return pairs;
}

/** 是否读过 subagent 产物（读到产物 = 子任务已交付，绝不能还显示「运行中」）。 */
function artifactReadAt(facts: readonly FactEvent[]): number | undefined {
  let latest: number | undefined;
  for (const fact of facts) {
    if (fact.kind !== 'action_started') {
      continue;
    }
    const target = fact.targetPath ?? fact.command ?? '';
    if (!/subagent-artifacts/u.test(target)) {
      continue;
    }
    if (latest === undefined || fact.ts > latest) {
      latest = fact.ts;
    }
  }
  return latest;
}

/** 按文件聚合 0 Token 代码改动（过滤 /tmp、缓存、截图等噪音路径）。 */
function buildCodeChanges(pairs: readonly ActionPair[]): FileChangeSummary[] {
  const byPath = new Map<
    string,
    { added: number; removed: number; symbols: string[]; editCount: number; lastMutatedAt: number }
  >();
  for (const pair of pairs) {
    const { started, finished } = pair;
    if (started.category !== 'mutate') {
      continue;
    }
    const target = nonEmptyText(started.targetPath);
    if (target === undefined || isNoiseFilePath(target)) {
      continue;
    }
    const mutatedAt = finished?.ts ?? started.ts;
    let entry = byPath.get(target);
    if (entry === undefined) {
      entry = { added: 0, removed: 0, symbols: [], editCount: 0, lastMutatedAt: mutatedAt };
      byPath.set(target, entry);
    }
    let added = Math.max(0, started.addedLines ?? 0);
    let removed = Math.max(0, started.removedLines ?? 0);
    if (added === 0 && removed === 0) {
      // 参数被截断时 action_started 拿不到行数，但 adapter 会从工具输出回填
      // `diffLines`（正数=净增、负数=净删），别让卡片永远是 `+0 -0`。
      const diffLines = finished?.diffLines;
      if (diffLines !== undefined && diffLines !== 0) {
        if (diffLines > 0) {
          added = diffLines;
        } else {
          removed = -diffLines;
        }
      }
    }
    entry.added += added;
    entry.removed += removed;
    entry.editCount += 1;
    entry.lastMutatedAt = Math.max(entry.lastMutatedAt, mutatedAt);
    addSymbols(entry.symbols, started.changedSymbols);
  }
  return [...byPath.entries()]
    .map(([path, entry]) => ({
      path,
      addedLines: entry.added,
      removedLines: entry.removed,
      symbols: entry.symbols,
      editCount: entry.editCount,
      lastMutatedAt: entry.lastMutatedAt,
      fileCategory: classifyFilePath(path).fileCategory,
    }))
    .sort((left, right) => {
      if (right.editCount !== left.editCount) {
        return right.editCount - left.editCount;
      }
      const rightTotal = right.addedLines + right.removedLines;
      const leftTotal = left.addedLines + left.removedLines;
      if (rightTotal !== leftTotal) {
        return rightTotal - leftTotal;
      }
      return left.path.localeCompare(right.path);
    });
}

const SUBAGENT_PRE_LAUNCH_REJECTION_PATTERNS: readonly RegExp[] = [
  /\bno child(?:ren)? (?:was|were) launched\b/iu,
  /\bargs contain unsupported fields\b/iu,
  /\b(?:missing required|invalid|unknown)\s+(?:field|fields|parameter|parameters|argument|arguments|args|workflow|schema)\b/iu,
];

const GENERIC_SUBAGENT_TASK_KEYS = new Set<string>([
  '并行子任务',
  '子任务',
  'subagent',
  'delegate',
  'worker',
  'task',
]);

function isSubagentPreLaunchRejection(detail: string | undefined): boolean {
  if (detail === undefined) {
    return false;
  }
  const trimmed = detail.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return SUBAGENT_PRE_LAUNCH_REJECTION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function normalizeTaskKey(taskSnippet: string): string {
  return collapseWhitespace(taskSnippet).toLowerCase();
}

function isGenericSubagentTaskKey(normalizedKey: string): boolean {
  return (
    normalizedKey.length < 6 ||
    GENERIC_SUBAGENT_TASK_KEYS.has(normalizedKey) ||
    /^并行\s*\d+\s*个子任务$/u.test(normalizedKey)
  );
}

/** 内置 subagent 活动（Pi `subagent` 工具）：运行中 / 完成 / 失败 + 起止时间。 */
function buildSubagents(
  pairs: readonly ActionPair[],
  turnRunning: boolean,
  artifactTs: number | undefined,
): SubagentActivity[] {
  const byId = new Map<string, SubagentActivity>();
  const aliasToKey = new Map<string, string>();
  const order: string[] = [];
  for (const pair of pairs) {
    const { started, finished } = pair;
    if (!isSubagentCall(started)) {
      continue;
    }
    const rawId = nonEmptyText(started.subagentId) ?? started.callId;
    const key = byId.has(rawId)
      ? rawId
      : (aliasToKey.get(rawId) ?? aliasToKey.get(rawId.toLowerCase()) ?? rawId);
    const existing = byId.get(key);
    if (existing === undefined && isSubagentQueryOrControlCall(started)) {
      // 孤立的状态轮询 / 控制调用（无对应派发记录）绝不凭空建出裸 UUID 子任务行。
      continue;
    }
    if (
      existing === undefined &&
      finished?.isError === true &&
      (isSubagentPreLaunchRejection(finished.outputSummary) ||
        isSubagentPreLaunchRejection(finished.errorSummary))
    ) {
      // 派发前参数/schema 校验被拒（未实际拉起子代理），不造幽灵失败节点。
      continue;
    }
    let status: SubagentActivity['status'];
    if (finished === undefined) {
      status = 'running';
    } else if (finished.isError) {
      status = 'fail';
    } else if (isAsyncLaunchDigest(nonEmptyText(finished.outputSummary))) {
      // 异步启动回执只是「已派出去」，子任务仍在后台跑。
      status = 'running';
    } else {
      status = 'done';
    }
    const sawArtifact = artifactTs !== undefined && artifactTs > started.ts;
    if (status === 'running' && (sawArtifact || !turnRunning)) {
      // 本轮已结束或已读回产物：绝不留假「进行中」。
      status = 'done';
    }
    const detail =
      nonEmptyText(finished?.outputSummary) ?? nonEmptyText(finished?.errorSummary);
    const endedAt = finished?.ts ?? (status !== 'running' && sawArtifact ? artifactTs : undefined);

    if (existing === undefined) {
      order.push(key);
      byId.set(key, {
        id: key,
        name: subagentDisplayName(started),
        taskSnippet: clipText(
          nonEmptyText(started.subagentTask) ?? subagentDisplayName(started),
          MAX_TASK_SNIPPET_CHARS,
        ),
        status,
        startedAt: started.ts,
        ...(endedAt === undefined ? {} : { endedAt }),
        ...(detail === undefined ? {} : { detail }),
      });
    } else if (existing.status === 'running' && status !== 'running') {
      // 同一 subagentId（含输出别名）的后续动作（status 检查 / 收尾）：保留最早起点，收敛状态。
      byId.set(key, {
        ...existing,
        status,
        ...(endedAt === undefined ? {} : { endedAt }),
        ...(detail === undefined ? {} : { detail }),
      });
    }

    for (const spawnedId of extractSpawnedSubagentIds(nonEmptyText(finished?.outputSummary))) {
      aliasToKey.set(spawnedId, key);
      aliasToKey.set(spawnedId.toLowerCase(), key);
    }
  }
  const activities = order
    .map((id) => byId.get(id))
    .filter((activity): activity is SubagentActivity => activity !== undefined);

  return activities.filter((activity, index) => {
    if (activity.status !== 'fail') {
      return true;
    }
    const taskKey = normalizeTaskKey(activity.taskSnippet);
    if (isGenericSubagentTaskKey(taskKey)) {
      return true;
    }
    const thresholdTs = activity.endedAt ?? activity.startedAt;
    const superseded = activities.some(
      (later, laterIndex) =>
        laterIndex > index &&
        later.startedAt >= thresholdTs &&
        (later.status === 'done' || later.status === 'running') &&
        normalizeTaskKey(later.taskSnippet) === taskKey,
    );
    return !superseded;
  });
}

interface TimelineDraft {
  id: string;
  ts: number;
  kind: TimelineStepKind;
  label: string;
  detail?: string;
  status: TimelineStepStatus;
  count?: number;
  durationMs?: number;
  /** 相邻同类合并键 */
  pathKey: string;
  failFingerprint: string;
  failSummary: string;
  added: number;
  removed: number;
  symbols: string[];
}

interface TimelineBuildResult {
  readonly steps: readonly TurnTimelineStep[];
  readonly currentStepStartedAt?: number;
  readonly currentStepLabel?: string;
}

function newDraft(overrides: Partial<TimelineDraft> & { id: string; ts: number; kind: TimelineStepKind; label: string }): TimelineDraft {
  return {
    status: 'ok',
    pathKey: '',
    failFingerprint: '',
    failSummary: '',
    added: 0,
    removed: 0,
    symbols: [],
    ...overrides,
  };
}

function appendEditStep(
  drafts: TimelineDraft[],
  started: ActionStartedFact,
  finished: ActionFinishedFact,
): void {
  const target = nonEmptyText(started.targetPath);
  if (target !== undefined && isNoiseFilePath(target)) {
    return;
  }
  const pathKey = target ?? '__no_target__';
  let added = Math.max(0, started.addedLines ?? 0);
  let removed = Math.max(0, started.removedLines ?? 0);
  if (added === 0 && removed === 0) {
    // 参数被截断时 adapter 会从工具输出回填 `diffLines`：别在时间线上显示 `+0/-0`。
    const diffLines = finished.diffLines;
    if (diffLines !== undefined && diffLines !== 0) {
      if (diffLines > 0) {
        added = diffLines;
      } else {
        removed = -diffLines;
      }
    }
  }
  const previous = drafts[drafts.length - 1];
  if (
    previous !== undefined &&
    previous.kind === 'edit' &&
    previous.pathKey === pathKey &&
    previous.status === (finished.isError ? 'fail' : 'ok')
  ) {
    // 相邻连续修改同一文件：合并计数与行数，避免 10 张「修改 X」刷屏。
    previous.added += added;
    previous.removed += removed;
    previous.count = (previous.count ?? 1) + 1;
    previous.ts = started.ts;
    previous.label = editStepLabel(target, previous.added, previous.removed);
    addSymbols(previous.symbols, started.changedSymbols);
    previous.detail =
      previous.symbols.length === 0 ? undefined : previous.symbols.join(', ');
    return;
  }
  const symbols: string[] = [];
  addSymbols(symbols, started.changedSymbols);
  drafts.push(
    newDraft({
      id: `step-${started.id}`,
      ts: started.ts,
      kind: 'edit',
      label: editStepLabel(target, added, removed),
      ...(symbols.length === 0 ? {} : { detail: symbols.join(', ') }),
      status: finished.isError ? 'fail' : 'ok',
      count: 1,
      ...(finished.durationMs === undefined ? {} : { durationMs: finished.durationMs }),
      pathKey,
      added,
      removed,
      symbols,
    }),
  );
}

function appendVerifyStep(
  drafts: TimelineDraft[],
  started: ActionStartedFact,
  finished: ActionFinishedFact,
): void {
  const status: TimelineStepStatus = finished.isError ? 'fail' : 'ok';
  const failureFingerprint = status === 'fail' ? (nonEmptyText(finished.errorFingerprint) ?? '') : '';
  const failureSummary = status === 'fail' ? (nonEmptyText(finished.errorSummary) ?? '') : '';
  const detail =
    nonEmptyText(finished.outputSummary) ?? nonEmptyText(finished.errorSummary);
  const previous = drafts[drafts.length - 1];
  const sameFailure =
    previous !== undefined &&
    previous.kind === 'verify' &&
    previous.status === 'fail' &&
    status === 'fail' &&
    ((failureFingerprint.length > 0 && previous.failFingerprint === failureFingerprint) ||
      (failureSummary.length > 0 && previous.failSummary === failureSummary));
  if (previous !== undefined && sameFailure) {
    // 连续同一个报错：折叠成一条并累加次数（连续第 3 次同样的错）。
    previous.count = (previous.count ?? 1) + 1;
    previous.ts = started.ts;
    if (detail !== undefined) {
      previous.detail = detail;
    }
    if (finished.durationMs !== undefined) {
      previous.durationMs = finished.durationMs;
    }
    return;
  }
  drafts.push(
    newDraft({
      id: `step-${started.id}`,
      ts: started.ts,
      kind: 'verify',
      label: commandLabel(started),
      ...(detail === undefined ? {} : { detail }),
      status,
      count: 1,
      ...(finished.durationMs === undefined ? {} : { durationMs: finished.durationMs }),
      failFingerprint: failureFingerprint,
      failSummary: failureSummary,
    }),
  );
}

function appendSubagentStep(
  drafts: TimelineDraft[],
  started: ActionStartedFact,
  finished: ActionFinishedFact,
): void {
  const isQueryOrControl = isSubagentQueryOrControlCall(started);
  const detail =
    nonEmptyText(started.subagentTask) ??
    nonEmptyText(finished.outputSummary) ??
    nonEmptyText(finished.errorSummary);
  drafts.push(
    newDraft({
      id: `step-${started.id}`,
      ts: started.ts,
      kind: 'subagent',
      label: isQueryOrControl ? '查询子任务状态' : `子任务 ${subagentDisplayName(started)}`,
      ...(detail === undefined ? {} : { detail: clipText(detail, MAX_DETAIL_CHARS) }),
      status: finished.isError ? 'fail' : 'ok',
      ...(finished.durationMs === undefined ? {} : { durationMs: finished.durationMs }),
    }),
  );
}

const VIGIL_ISLAND_ANSWER_RELAY_RE =
  /(?:用户已在\s*Vigil\s*灵动岛直接回答|已在\s*Vigil\s*灵动岛(?:直接)?(?:回答|确认|回复)|无需再次调用\s*ask_question)/iu;

function isVigilIslandAnswerRelayStep(
  started: ActionStartedFact,
  finished: ActionFinishedFact,
): boolean {
  const tool = started.tool.trim().toLowerCase();
  if (tool !== 'ask_question' && tool !== 'ask_user' && tool !== 'askuserquestion') {
    return false;
  }
  const summary = nonEmptyText(finished.errorSummary) ?? nonEmptyText(finished.outputSummary);
  return summary !== undefined && VIGIL_ISLAND_ANSWER_RELAY_RE.test(summary);
}

function appendFailedCommandStep(
  drafts: TimelineDraft[],
  started: ActionStartedFact,
  finished: ActionFinishedFact,
): void {
  const detail = nonEmptyText(finished.errorSummary) ?? nonEmptyText(finished.outputSummary);
  drafts.push(
    newDraft({
      id: `step-${started.id}`,
      ts: started.ts,
      kind: 'command',
      label: commandLabel(started),
      ...(detail === undefined ? {} : { detail: clipText(detail, MAX_DETAIL_CHARS) }),
      status: 'fail',
      ...(finished.durationMs === undefined ? {} : { durationMs: finished.durationMs }),
    }),
  );
}

function runningStepOf(started: ActionStartedFact): { label: string; kind: TimelineStepKind; detail?: string } {
  if (isSubagentCall(started)) {
    if (isSubagentQueryOrControlCall(started)) {
      return {
        label: '正在查询子任务状态',
        kind: 'subagent',
      };
    }
    const detail = nonEmptyText(started.subagentTask);
    return {
      label: `正在等待子任务 ${subagentDisplayName(started)}`,
      kind: 'subagent',
      ...(detail === undefined ? {} : { detail: clipText(detail, MAX_DETAIL_CHARS) }),
    };
  }
  const target = nonEmptyText(started.targetPath);
  switch (started.category) {
    case 'mutate': {
      return {
        label: target === undefined ? '正在修改代码' : `正在修改 ${basenameOfPath(target)}`,
        kind: 'edit',
      };
    }
    case 'verify': {
      return { label: `正在运行 ${commandLabel(started)}`, kind: 'verify' };
    }
    case 'inspect': {
      if (target === undefined && nonEmptyText(started.command) !== undefined) {
        return {
          label: `正在执行 ${commandLabel(started)}`,
          kind: 'command',
        };
      }
      return {
        label: target === undefined ? '正在检索代码' : `正在阅读 ${basenameOfPath(target)}`,
        kind: 'command',
      };
    }
    default: {
      const info = humanizeToolInfo(started.tool);
      const label =
        info.kind === 'other'
          ? `正在${info.actionPhrase}`
          : `正在${info.actionPhrase}`;
      return {
        label,
        kind: info.kind === 'edit' ? 'edit' : info.kind === 'verify' ? 'verify' : 'command',
      };
    }
  }
}

function runningPairPriority(started: ActionStartedFact): number {
  if (started.requiresApprovalHint === true) {
    return 3;
  }
  if (
    nonEmptyText(started.command) !== undefined ||
    started.category === 'verify' ||
    started.category === 'mutate'
  ) {
    return 2;
  }
  return 1;
}

/**
 * 高信号关键节点流（最多 6 条，0 Token）：
 * 只留「改了哪个文件 / 跑了什么验证及真实报错首行 / 派了哪个子任务 / 当前在跑什么」；
 * 连续同类失败折叠 `count`，相邻同文件编辑折叠行数。
 */
function buildTimeline(
  pairs: readonly ActionPair[],
  turnRunning: boolean,
  lastEventTs: number | undefined,
  lifecycleState: LifecycleState | undefined,
): TimelineBuildResult {
  const drafts: TimelineDraft[] = [];
  let runningPair: ActionPair | undefined;

  for (const pair of pairs) {
    const { started, finished } = pair;
    if (finished === undefined) {
      if (
        turnRunning &&
        (runningPair === undefined ||
          runningPairPriority(pair.started) > runningPairPriority(runningPair.started) ||
          (runningPairPriority(pair.started) === runningPairPriority(runningPair.started) &&
            pair.started.ts >= runningPair.started.ts))
      ) {
        runningPair = pair;
      }
      continue;
    }
    if (isSubagentCall(started)) {
      appendSubagentStep(drafts, started, finished);
      continue;
    }
    if (started.category === 'mutate') {
      appendEditStep(drafts, started, finished);
      continue;
    }
    if (
      started.category === 'verify' ||
      (started.category === 'probe' && isVerificationOutputFeature(finished.outputSummary))
    ) {
      appendVerifyStep(drafts, started, finished);
      continue;
    }
    if (finished.isError && !isVigilIslandAnswerRelayStep(started, finished)) {
      appendFailedCommandStep(drafts, started, finished);
    }
    // 纯 inspect（read/grep/ls）默认不进时间线：留着只会把关键节点挤掉。
  }

  let currentStepStartedAt: number | undefined;
  let currentStepLabel: string | undefined;

  if (drafts.length === 0) {
    // 只有探索、没有任何高信号动作时，保留最后一条具体阅读节点，别给空时间线。
    const lastInspect = [...pairs]
      .reverse()
      .find((pair) => pair.started.category === 'inspect' && pair.finished !== undefined);
    if (lastInspect !== undefined) {
      const target = nonEmptyText(lastInspect.started.targetPath);
      drafts.push(
        newDraft({
          id: `step-${lastInspect.started.id}`,
          ts: lastInspect.started.ts,
          kind: 'command',
          label: target === undefined ? '检索代码' : `阅读 ${basenameOfPath(target)}`,
          status: 'ok',
        }),
      );
    }
  }

  if (runningPair !== undefined) {
    const running = runningStepOf(runningPair.started);
    drafts.push(
      newDraft({
        id: `step-running-${runningPair.started.id}`,
        ts: runningPair.started.ts,
        kind: running.kind,
        label: running.label,
        ...(running.detail === undefined ? {} : { detail: running.detail }),
        status: 'running',
      }),
    );
    currentStepStartedAt = runningPair.started.ts;
    currentStepLabel = running.label;
  } else if (turnRunning && lifecycleState === 'waiting_user') {
    currentStepStartedAt = lastEventTs;
    currentStepLabel = WAITING_USER_STEP_LABEL;
  } else if (turnRunning && lifecycleState === 'compacting') {
    currentStepStartedAt = lastEventTs;
    currentStepLabel = COMPACTING_STEP_LABEL;
  } else if (turnRunning && lastEventTs !== undefined) {
    currentStepStartedAt = lastEventTs;
    currentStepLabel = THINKING_DEEP_STEP_LABEL;
    // 历史兼容：`executing_tool` 却没有在途工具属于事实滞后（日志比 beacon 慢一拍），
    // 保留旧节点/旧标签形态；真正的思考态（thinking）不再伪造 command 节点。
    if (lifecycleState === 'executing_tool') {
      drafts.push(
        newDraft({
          id: `step-thinking-${lastEventTs}`,
          ts: lastEventTs,
          kind: 'command',
          label: THINKING_STEP_LABEL,
          status: 'running',
        }),
      );
      currentStepLabel = THINKING_STEP_LABEL;
    }
  }

  const steps: TurnTimelineStep[] = drafts.slice(-MAX_TIMELINE_STEPS).map((draft) => ({
    id: draft.id,
    ts: draft.ts,
    kind: draft.kind,
    label: draft.label,
    ...(draft.detail === undefined ? {} : { detail: draft.detail }),
    status: draft.status,
    ...(draft.count === undefined || draft.count <= 1 ? {} : { count: draft.count }),
    ...(draft.durationMs === undefined ? {} : { durationMs: draft.durationMs }),
  }));

  return {
    steps,
    ...(currentStepStartedAt === undefined ? {} : { currentStepStartedAt }),
    ...(currentStepLabel === undefined ? {} : { currentStepLabel }),
  };
}

function mergeToolsUsed(episodes: readonly Episode[]): Readonly<Record<string, number>> {
  const merged = new Map<string, number>();
  for (const episode of episodes) {
    for (const [tool, count] of Object.entries(episode.toolsUsed)) {
      merged.set(tool, (merged.get(tool) ?? 0) + count);
    }
  }
  return Object.fromEntries(merged);
}

function representativeEpisodeId(episodes: readonly Episode[], last: Episode): string {
  for (let index = episodes.length - 1; index >= 0; index -= 1) {
    const episode = episodes[index];
    if (episode !== undefined && episode.mutationCount > 0) {
      return episode.id;
    }
  }
  return last.id;
}

interface TurnGroup {
  readonly turnIndex: number;
  readonly episodes: Episode[];
}

function groupByTurn(episodes: readonly Episode[]): TurnGroup[] {
  const byTurn = new Map<number, Episode[]>();
  for (const episode of episodes) {
    if (isEmptyShell(episode)) {
      continue;
    }
    const bucket = byTurn.get(episode.turnIndex);
    if (bucket === undefined) {
      byTurn.set(episode.turnIndex, [episode]);
    } else {
      bucket.push(episode);
    }
  }
  return [...byTurn.entries()]
    .map(([turnIndex, group]) => ({ turnIndex, episodes: group }))
    .sort((left, right) => left.turnIndex - right.turnIndex);
}

function lastTimelineFailSummary(steps: readonly TurnTimelineStep[]): string | undefined {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step !== undefined && step.status === 'fail' && step.detail !== undefined && step.detail.trim().length > 0) {
      return step.detail;
    }
  }
  return undefined;
}

function buildTurn(
  group: TurnGroup,
  turnPrompts: ReadonlyMap<number, string>,
  alerts: readonly RuleAlert[],
  sessionSettled: boolean,
  turnAssistantNotes: ReadonlyMap<number, string> | undefined,
  turnProgressNotes: ReadonlyMap<number, string> | undefined,
  turnPlanSteps: ReadonlyMap<number, readonly PlanStepItem[]> | undefined,
  factById: ReadonlyMap<string, FactEvent>,
  factOrderById: ReadonlyMap<string, number>,
  finishedByCallId: ReadonlyMap<string, ActionFinishedFact>,
  lifecycleState: LifecycleState | undefined,
  hasFactsLedger: boolean,
  cwd: string | undefined,
  promptSlice: PromptTurnSlice | undefined,
): TurnProjection | undefined {
  const episodes = group.episodes;
  const last = lastOf(episodes);
  if (last === undefined) {
    return undefined;
  }

  const totals = sumTotals(episodes);
  const episodeIdSet = new Set(episodes.map((episode) => episode.id));
  const activeAlerts = alerts.filter(
    (alert) => !alert.resolved && episodeIdSet.has(alert.episodeId),
  );
  const isRunning = !sessionSettled && last.endedAt === undefined;
  const touchedFiles: string[] = [];
  const inspectedFiles: string[] = [];
  const fileLastMutatedAt: Record<string, number> = {};
  for (const episode of episodes) {
    addUnique(touchedFiles, episode.touchedFiles.filter((file) => !isNoiseFilePath(file)));
    addUnique(inspectedFiles, episode.inspectedFiles.filter((file) => !isNoiseFilePath(file)));
    if (episode.fileLastMutatedAt !== undefined) {
      for (const [file, ts] of Object.entries(episode.fileLastMutatedAt)) {
        if (!isNoiseFilePath(file) && Number.isFinite(ts)) {
          const prev = fileLastMutatedAt[file];
          fileLastMutatedAt[file] = prev === undefined ? ts : Math.max(prev, ts);
        }
      }
    }
    for (const file of episode.touchedFiles) {
      if (!isNoiseFilePath(file) && episode.fileLastMutatedAt?.[file] === undefined) {
        const fallbackTs = episode.endedAt ?? episode.startedAt;
        const prev = fileLastMutatedAt[file];
        fileLastMutatedAt[file] = prev === undefined ? fallbackTs : Math.max(prev, fallbackTs);
      }
    }
  }
  const episodeIds = episodes.map((episode) => episode.id);
  const rawPrompt = turnPrompts.get(group.turnIndex) ?? '';
  const note = turnAssistantNotes?.get(group.turnIndex);
  const assistantSummary = note === undefined ? '' : summarizeAssistantNote(note);
  const rawProgressNote = turnProgressNotes?.get(group.turnIndex);
  const liveProgressNote =
    rawProgressNote === undefined ? '' : summarizeAssistantNote(rawProgressNote, 180);
  const planSteps = turnPlanSteps?.get(group.turnIndex);

  // --- 0 Token 细节投影（全部来自 Layer 1 事实） -------------------------
  const turnFacts = turnFactsOf(episodes, factById);
  const mergedTurnFacts = mergeTurnFacts(turnFacts, promptSlice?.facts, factOrderById);
  const pairs = actionPairsOf(mergedTurnFacts, finishedByCallId);
  for (const pair of pairs) {
    if (pair.started.category !== 'mutate') {
      continue;
    }
    const target = nonEmptyText(pair.started.targetPath);
    if (target === undefined || isNoiseFilePath(target)) {
      continue;
    }
    const mutatedAt = pair.finished?.ts ?? pair.started.ts;
    const prev = fileLastMutatedAt[target];
    fileLastMutatedAt[target] = prev === undefined ? mutatedAt : Math.max(prev, mutatedAt);
  }
  const codeChanges = buildCodeChanges(pairs);
  const subagents = buildSubagents(pairs, isRunning, artifactReadAt(mergedTurnFacts));
  const lastFactTs =
    mergedTurnFacts.length > 0 ? mergedTurnFacts[mergedTurnFacts.length - 1]?.ts : undefined;
  const baseEndedAt = last.endedAt ?? last.startedAt;
  const resolvedEndedAt = isRunning
    ? undefined
    : lastFactTs === undefined
      ? baseEndedAt
      : Math.max(baseEndedAt, lastFactTs);
  const lastEventTs = lastFactTs ?? baseEndedAt;
  const timelineResult = buildTimeline(pairs, isRunning, lastEventTs, lifecycleState);

  const errorLoopAlert = activeAlerts.find((alert) => alert.code === 'error_loop');
  const hasErrorLoop = errorLoopAlert !== undefined;
  const hasTurnFacts = hasFactsLedger && (mergedTurnFacts.length > 0 || totals.actionCount === 0);
  const deliveryReceipt = hasTurnFacts
    ? evaluateDeliveryReceipt({
        facts: mergedTurnFacts,
        hasErrorLoop,
        ...(cwd === undefined ? {} : { cwd }),
      })
    : undefined;
  const stopAttribution = hasTurnFacts
    ? evaluateStopAttribution({
        facts: mergedTurnFacts,
        isRunning,
        ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
      })
    : undefined;
  const telemetry = hasTurnFacts ? aggregateTurnTelemetry(mergedTurnFacts) : undefined;
  const shellCommands: string[] = [];
  for (const pair of pairs) {
    const cmd = nonEmptyText(pair.started.command);
    if (cmd !== undefined) {
      shellCommands.push(cmd);
    }
  }
  const normTurnCwd =
    cwd === undefined
      ? ''
      : cwd.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/\/+$/u, '');
  const referencedRepos =
    shellCommands.length > 0
      ? extractCommandReferencedRepos(shellCommands).filter(
          (ref) => normTurnCwd.length === 0 || ref.repoDir !== normTurnCwd,
        )
      : [];
  const commandMentionedBasenames =
    referencedRepos.length > 0
      ? [...extractCommandMentionedBasenames(shellCommands)].slice(0, 32)
      : [];
  const evidenceLevel = computeTurnEvidenceLevel(episodes, totals, activeAlerts, deliveryReceipt);

  let activeGuardrail: GuardrailAlert | undefined;
  if (isRunning && hasFactsLedger) {
    const errorLoopInfo =
      errorLoopAlert === undefined
        ? undefined
        : {
            count: Math.max(2, Math.round(errorLoopAlert.metricValue)),
            ...(lastTimelineFailSummary(timelineResult.steps) === undefined
              ? {}
              : { errorSummary: lastTimelineFailSummary(timelineResult.steps) }),
          };
    const stalledInfo =
      lifecycleState === 'stalled'
        ? {
            ...(timelineResult.currentStepLabel === undefined
              ? {}
              : { stepLabel: timelineResult.currentStepLabel }),
          }
        : undefined;
    activeGuardrail = evaluateRuntimeGuardrails({
      facts: mergedTurnFacts,
      userPrompt: rawPrompt,
      ...(cwd === undefined ? {} : { cwd }),
      ...(errorLoopInfo === undefined ? {} : { errorLoopInfo }),
      ...(stalledInfo === undefined ? {} : { stalledInfo }),
    });
  }

  return {
    id: `turn-${String(group.turnIndex + 1)}`,
    turnIndex: group.turnIndex,
    userPrompt: truncatePrompt(rawPrompt),
    startedAt: episodes[0]?.startedAt ?? last.startedAt,
    ...(resolvedEndedAt === undefined ? {} : { endedAt: resolvedEndedAt }),
    isRunning,
    dominantPhase: computeDominantPhase(episodes, totals),
    evidenceLevel,
    microSteps: buildMicroSteps(episodes),
    episodeIds,
    representativeEpisodeId: representativeEpisodeId(episodes, last),
    actionCount: totals.actionCount,
    mutationCount: totals.mutationCount,
    verifyPassCount: totals.verifyPassCount,
    verifyFailCount: totals.verifyFailCount,
    probeCount: totals.probeCount,
    toolsUsed: mergeToolsUsed(episodes),
    touchedFiles,
    inspectedFiles,
    ...(Object.keys(fileLastMutatedAt).length > 0 ? { fileLastMutatedAt } : {}),
    activeAlertCount: activeAlerts.length,
    contentHash: computeTurnContentHash({
      turnIndex: group.turnIndex,
      isRunning,
      actionCount: totals.actionCount,
      mutationCount: totals.mutationCount,
      verifyPassCount: totals.verifyPassCount,
      verifyFailCount: totals.verifyFailCount,
      probeCount: totals.probeCount,
      evidenceLevel,
      activeAlertCount: activeAlerts.length,
      touchedFiles,
      episodeIds,
      ...(stopAttribution === undefined ? {} : { stopAttributionKind: stopAttribution.kind }),
    }),
    ...(assistantSummary.length === 0 ? {} : { assistantSummary }),
    ...(liveProgressNote.length === 0 ? {} : { liveProgressNote }),
    ...(planSteps === undefined || planSteps.length === 0 ? {} : { planSteps }),
    ...(timelineResult.steps.length === 0 ? {} : { timeline: timelineResult.steps }),
    ...(codeChanges.length === 0 ? {} : { codeChanges }),
    ...(subagents.length === 0 ? {} : { subagents }),
    ...(timelineResult.currentStepStartedAt === undefined
      ? {}
      : { currentStepStartedAt: timelineResult.currentStepStartedAt }),
    ...(timelineResult.currentStepLabel === undefined
      ? {}
      : { currentStepLabel: timelineResult.currentStepLabel }),
    ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
    ...(activeGuardrail === undefined ? {} : { activeGuardrail }),
    ...(stopAttribution === undefined ? {} : { stopAttribution }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(referencedRepos.length === 0 ? {} : { referencedRepos }),
    ...(commandMentionedBasenames.length === 0 ? {} : { commandMentionedBasenames }),
  };
}

interface PromptTurnSlice {
  readonly startedAt: number;
  readonly endedAt: number;
  readonly facts: FactEvent[];
}

function sliceFactsByPromptTurn(
  facts: readonly FactEvent[] | undefined,
  baseTurnIndex = 0,
): ReadonlyMap<number, PromptTurnSlice> {
  const byTurn = new Map<number, PromptTurnSlice>();
  if (facts === undefined || facts.length === 0) {
    return byTurn;
  }
  const normalizedBase = Number.isFinite(baseTurnIndex) && baseTurnIndex > 0 ? Math.floor(baseTurnIndex) : 0;
  let currentTurn = normalizedBase - 1;
  for (const fact of facts) {
    if (isSyntheticKeepaliveFact(fact)) {
      continue;
    }
    if (fact.kind === 'user_prompt') {
      currentTurn += 1;
      byTurn.set(currentTurn, {
        startedAt: fact.ts,
        endedAt: fact.ts,
        facts: [fact],
      });
      continue;
    }
    if (currentTurn < 0) {
      continue;
    }
    const existing = byTurn.get(currentTurn);
    if (existing !== undefined) {
      existing.facts.push(fact);
      if (fact.ts > existing.endedAt) {
        byTurn.set(currentTurn, {
          startedAt: existing.startedAt,
          endedAt: fact.ts,
          facts: existing.facts,
        });
      }
    } else {
      // Facts trailing after an evicted `user_prompt` belong to `currentTurn` (`normalizedBase - 1`).
      byTurn.set(currentTurn, {
        startedAt: fact.ts,
        endedAt: fact.ts,
        facts: [fact],
      });
    }
  }
  return byTurn;
}

function buildZeroActionTurn(
  turnIndex: number,
  rawPrompt: string,
  isRunning: boolean,
  slice: PromptTurnSlice | undefined,
  turnAssistantNotes: ReadonlyMap<number, string> | undefined,
  turnProgressNotes: ReadonlyMap<number, string> | undefined,
  turnPlanSteps: ReadonlyMap<number, readonly PlanStepItem[]> | undefined,
  lifecycleState: LifecycleState | undefined,
  hasFactsLedger: boolean,
  cwd: string | undefined,
): TurnProjection | undefined {
  const planSteps = turnPlanSteps?.get(turnIndex);
  const hasPlanSteps = planSteps !== undefined && planSteps.length > 0;
  const turnFacts = slice?.facts ?? [];
  const deliveryReceipt =
    hasFactsLedger && !isRunning
      ? evaluateDeliveryReceipt({
          facts: turnFacts,
          hasErrorLoop: false,
          ...(cwd === undefined ? {} : { cwd }),
        })
      : undefined;
  const stopAttribution =
    hasFactsLedger && turnFacts.length > 0
      ? evaluateStopAttribution({
          facts: turnFacts,
          isRunning,
          ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
        })
      : undefined;
  const telemetry =
    hasFactsLedger && turnFacts.length > 0 ? aggregateTurnTelemetry(turnFacts) : undefined;
  const hasLlmStopFault = stopAttribution?.blame === 'llm';

  // 已收口且无计划步骤、无 LLM 故障的纯聊天回合不落卡片，保持编码时间线干净；
  // 但正在思考/规划的最新回合必须立即成卡，绝不能让 UI 停在上一轮旧卡片上。
  if (!isRunning && !hasPlanSteps && !hasLlmStopFault) {
    return undefined;
  }

  const startedAt = slice?.startedAt ?? 0;
  const lastEventTs = slice?.endedAt ?? startedAt;
  const resolvedEndedAt = isRunning ? undefined : lastEventTs;
  const note = turnAssistantNotes?.get(turnIndex);
  const assistantSummary = note === undefined ? '' : summarizeAssistantNote(note);
  const rawProgressNote = turnProgressNotes?.get(turnIndex);
  const liveProgressNote =
    rawProgressNote === undefined ? '' : summarizeAssistantNote(rawProgressNote, 180);
  const timelineResult = buildTimeline(
    [],
    isRunning,
    lastEventTs > 0 ? lastEventTs : undefined,
    lifecycleState,
  );

  let activeGuardrail: GuardrailAlert | undefined;
  if (isRunning && hasFactsLedger && lifecycleState === 'stalled') {
    activeGuardrail = evaluateRuntimeGuardrails({
      facts: turnFacts,
      userPrompt: rawPrompt,
      ...(cwd === undefined ? {} : { cwd }),
      stalledInfo: {
        ...(timelineResult.currentStepLabel === undefined
          ? {}
          : { stepLabel: timelineResult.currentStepLabel }),
      },
    });
  }

  const evidenceLevel: EvidenceLevel = 'static_only';
  return {
    id: `turn-${String(turnIndex + 1)}`,
    turnIndex,
    userPrompt: truncatePrompt(rawPrompt),
    startedAt,
    ...(resolvedEndedAt === undefined ? {} : { endedAt: resolvedEndedAt }),
    isRunning,
    dominantPhase: 'exploring',
    evidenceLevel,
    microSteps: [],
    episodeIds: [],
    representativeEpisodeId: '',
    actionCount: 0,
    mutationCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: [],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: computeTurnContentHash({
      turnIndex,
      isRunning,
      actionCount: 0,
      mutationCount: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      probeCount: 0,
      evidenceLevel,
      activeAlertCount: 0,
      touchedFiles: [],
      episodeIds: [],
      ...(stopAttribution === undefined ? {} : { stopAttributionKind: stopAttribution.kind }),
    }),
    ...(assistantSummary.length === 0 ? {} : { assistantSummary }),
    ...(liveProgressNote.length === 0 ? {} : { liveProgressNote }),
    ...(hasPlanSteps ? { planSteps } : {}),
    ...(timelineResult.steps.length === 0 ? {} : { timeline: timelineResult.steps }),
    ...(timelineResult.currentStepStartedAt === undefined
      ? {}
      : { currentStepStartedAt: timelineResult.currentStepStartedAt }),
    ...(timelineResult.currentStepLabel === undefined
      ? {}
      : { currentStepLabel: timelineResult.currentStepLabel }),
    ...(deliveryReceipt === undefined ? {} : { deliveryReceipt }),
    ...(activeGuardrail === undefined ? {} : { activeGuardrail }),
    ...(stopAttribution === undefined ? {} : { stopAttribution }),
    ...(telemetry === undefined ? {} : { telemetry }),
  };
}

/**
 * Fold phase episodes into 1-based turn projections, ordered by `turnIndex`.
 * Empty shells (closed with zero actions) are dropped so the timeline never
 * shows a turn that did nothing.
 */
export function buildTurnProjections(
  episodes: readonly Episode[],
  turnPrompts: ReadonlyMap<number, string>,
  alerts: readonly RuleAlert[],
  lifecycleState?: LifecycleState,
  options?: TurnProjectionOptions,
): TurnProjection[] {
  const sessionSettled = lifecycleState === 'idle' || lifecycleState === 'aborted';
  const sessionActive = lifecycleState !== undefined && !sessionSettled;
  const factById = new Map<string, FactEvent>();
  const factOrderById = new Map<string, number>();
  const finishedByCallId = new Map<string, ActionFinishedFact>();
  const hasFactsLedger = options?.facts !== undefined;
  const ledgerFacts = options?.facts ?? [];
  for (let index = 0; index < ledgerFacts.length; index += 1) {
    const fact = ledgerFacts[index]!;
    factById.set(fact.id, fact);
    factOrderById.set(fact.id, index);
    if (fact.kind === 'action_finished') {
      finishedByCallId.set(fact.callId, fact);
    }
  }
  const promptSlices = sliceFactsByPromptTurn(options?.facts, options?.baseTurnIndex);
  const turnGroups = groupByTurn(episodes);
  const hasAnyUserPrompt = ledgerFacts.some(
    (fact) => fact.kind === 'user_prompt' && !isSyntheticKeepaliveFact(fact),
  );
  const fallbackTurn0Slice: PromptTurnSlice | undefined =
    !hasAnyUserPrompt &&
    turnGroups.length === 1 &&
    turnGroups[0]?.turnIndex === 0 &&
    ledgerFacts.length > 0
      ? {
          startedAt: ledgerFacts[0]!.ts,
          endedAt: ledgerFacts[ledgerFacts.length - 1]!.ts,
          facts: [...ledgerFacts],
        }
      : undefined;
  const turns: TurnProjection[] = [];
  const emittedTurnIndices = new Set<number>();
  for (const group of turnGroups) {
    const promptSlice =
      promptSlices.get(group.turnIndex) ??
      (group.turnIndex === 0 ? fallbackTurn0Slice : undefined);
    const turn = buildTurn(
      group,
      turnPrompts,
      alerts,
      sessionSettled,
      options?.turnAssistantNotes,
      options?.turnProgressNotes,
      options?.turnPlanSteps,
      factById,
      factOrderById,
      finishedByCallId,
      lifecycleState,
      hasFactsLedger,
      options?.cwd,
      promptSlice,
    );
    if (turn !== undefined) {
      turns.push(turn);
      emittedTurnIndices.add(turn.turnIndex);
    }
  }

  if (turnPrompts.size > 0) {
    let latestPromptTurnIndex = -1;
    for (const turnIndex of turnPrompts.keys()) {
      if (turnIndex > latestPromptTurnIndex) {
        latestPromptTurnIndex = turnIndex;
      }
    }
    for (const [turnIndex, rawPrompt] of [...turnPrompts.entries()].sort((a, b) => a[0] - b[0])) {
      if (emittedTurnIndices.has(turnIndex)) {
        continue;
      }
      const isRunning = sessionActive && turnIndex === latestPromptTurnIndex;
      const zeroActionTurn = buildZeroActionTurn(
        turnIndex,
        rawPrompt,
        isRunning,
        promptSlices.get(turnIndex),
        options?.turnAssistantNotes,
        options?.turnProgressNotes,
        options?.turnPlanSteps,
        lifecycleState,
        hasFactsLedger,
        options?.cwd,
      );
      if (zeroActionTurn !== undefined) {
        turns.push(zeroActionTurn);
      }
    }
    turns.sort((left, right) => left.turnIndex - right.turnIndex);
  }

  return turns;
}
