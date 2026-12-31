// ============================================================================
// Antigravity (AGY) transcript.jsonl → canonical FactEvent[] 解析内核
//
// AGY 的 brain/<conversationId>/.system_generated/logs/transcript.jsonl 是
// append-only 的「步骤日志」，每行一个 step：
//
//   { step_index, source, type, status, created_at, content?, thinking?,
//     tool_calls?, error?, model? }
//
// 与 Pi 的树形 JSONL 不同，它没有 parentId —— 事实链由本解析器顺序串起来。
// 关键难点（全部来自真实数据）：
//
//  1) tool_calls[].args 的每个值往往被 **再次 JSON 字符串化**
//     （`Path: "\"/Users/x/a.ts\""`、`edits: "[{...}]"`、`bestEffort: "true"`），
//     所以必须 decodeAgyArgValue() 自动解包一层。
//  2) 一个 PLANNER_RESPONSE 可以带多个 tool_call，随后按顺序每调用一条 GENERIC
//     （工具结果）。因此必须维护「待配对队列」：PLANNER 入队、GENERIC 出队。
//  3) update_steps / update_focus 这类纯状态工具不发 action 事实，但仍占位
//     消耗一条 GENERIC（标记 skipped 丢弃，避免动作数被污染）。
//  4) mcp_agy-fast_fast_apply_edits 一次改多个文件，而只有一条 GENERIC：
//     多文件时按 `${callId}#${i}` 发多条 action_started，收到 GENERIC 时整批收尾，
//     这样 touchedFiles 才能完整记账。
//
// 容错优先：任何单行损坏只记 warnings，绝不抛异常。
// ============================================================================

import {
  classifyAction as domainClassifyAction,
  isSandboxBlockedFailure,
  normalizeErrorFingerprint as domainNormalizeErrorFingerprint,
} from '../../domain/action-classifier.js';
import {
  analyzeCodeEdit,
  extractVerificationSummary,
} from '../../domain/code-change-analyzer.js';
import { lookupModelSpec } from '../../domain/wave-telemetry.js';
import type {
  ActionCategory,
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  CompactionFact,
  FactEvent,
  LifecycleFact,
  LifecycleState,
  PlanStepItem,
  PlanStepStatus,
  PlanUpdatedFact,
  SessionMetaFact,
  UserPromptFact,
} from '../../domain/types.js';

export const ANTIGRAVITY_AGENT_TYPE = 'antigravity';
/**
 * Antigravity Desktop / CLI harness enforces a decimal 512K (`512_000`) context
 * window cap on larger native models (e.g. 1M Gemini Pro/Flash/Neon) without
 * emitting a `context_window` field in `transcript.jsonl`. Automatically lifts
 * back to the native model window if observed prompt tokens exceed `512_000`.
 */
export const ANTIGRAVITY_HARNESS_DEFAULT_CONTEXT_WINDOW = 512_000;

const ERROR_SUMMARY_LIMIT = 240;
const NOTE_TEXT_LIMIT = 600;
const FOCUS_DETAIL_LIMIT = 160;
const PLAN_STEP_TITLE_LIMIT = 120;
const MAX_PLAN_STEPS = 12;
/** 单文件累计的触达符号上限（防多 hunk 挂载几十个名字）。 */
const MAX_CHANGED_SYMBOLS = 12;

const VALID_PLAN_STEP_STATUSES: ReadonlySet<string> = new Set<PlanStepStatus>([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
]);

const TRUNCATED_AGY_VALUE_PATTERN = /<truncated\s+\d+\s+bytes>/u;

/** 纯状态工具：不发 action 事实（仍占位消耗一条 GENERIC）。 */
const STATE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'update_steps',
  'update_focus',
  'update_tasks',
  'update_plan',
]);

/**
 * 注意：normalizeToolName() 会把 `-` / `.` 等一律换成 `_`，所以这里的集合
 * 统一使用归一化后的名字（
 * `mcp_agy-fast_fast_apply_edits` → `mcp_agy_fast_fast_apply_edits`）。
 */

/** mcp_agy-fast_* 里属于「读」的工具（category=inspect）。 */
const AGY_INSPECT_TOOLS: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_batch_search',
  'mcp_agy_fast_fast_quick_outline',
  'mcp_agy_fast_fast_read_slices',
  'mcp_agy_fast_fast_search_context',
  'mcp_agy_fast_fast_ctx_index',
  'mcp_agy_fast_fast_acp_status',
]);

/** 搜索类工具：不应把工作区根目录 `cwd` 当成 `targetPath`（避免误触发 duplicate_read）。 */
const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_batch_search',
  'batch_search',
  'mcp_agy_fast_fast_search_context',
  'search_context',
  'grep_search',
  'find_by_name',
]);

/** 切片/大纲读类工具：优先从 slices/lineRanges/outlines 提取真实文件目标，而非 cwd。 */
const SLICE_OR_OUTLINE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_read_slices',
  'read_slices',
  'mcp_agy_fast_fast_quick_outline',
  'quick_outline',
]);

const AGY_APPLY_EDITS_TOOLS: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_apply_edits',
  'mcp_agy_fast_fast_write_file',
]);

const AGY_RUN_CHECKS_TOOLS: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_run_checks',
  'fast_run_checks',
  'run_checks',
]);

function hasRunChecksFailureOutput(tool: string, content: string): boolean {
  if (!AGY_RUN_CHECKS_TOOLS.has(normalizeToolName(tool))) {
    return false;
  }
  const checksSummary = /Checks:\s*(\d+)\/(\d+)\s+passed(?:\s*,\s*(\d+)\s+(?:failed|timed\s*out|error))?/iu.exec(
    content,
  );
  if (checksSummary !== null) {
    const passed = Number(checksSummary[1] ?? '0');
    const total = Number(checksSummary[2] ?? '0');
    const failed = Number(checksSummary[3] ?? '0');
    if (failed > 0 || (total > 0 && passed < total)) {
      return true;
    }
  }
  return /^##\s*\[(?:FAIL|TIMEOUT|ERROR)\b/imu.test(content);
}

const FILE_APPROVAL_TOOLS: ReadonlySet<string> = new Set<string>([
  'read_file',
  'view_file',
  'edit_file',
  'write_file',
  'create_file',
  'delete_file',
  'list_dir',
]);

const QUESTION_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'ask_question',
  'ask_user',
  'askuserquestion',
]);

/**
 * AGY `PreToolUse` 不支持直接回填 `ask_question` 答案，Vigil 借道 `decision: "deny"`
 * 将用户已提交的选项或自定义回复回灌给模型。AGY 日志会把该步落盘为 `status: "ERROR"`，
 * 实际属于「回答已成功送达模型」；仅真正未送达、超时或用户明确拒绝才应标记 `isError: true`。
 */
const VIGIL_ISLAND_ANSWER_RELAY_RE =
  /(?:用户已在\s*Vigil\s*灵动岛直接回答|已在\s*Vigil\s*灵动岛(?:直接)?(?:回答|确认|回复)|无需再次调用\s*ask_question)/iu;

function isVigilIslandAnswerRelay(tool: string, text: string): boolean {
  if (!QUESTION_TOOL_NAMES.has(tool.trim().toLowerCase())) {
    return false;
  }
  return VIGIL_ISLAND_ANSWER_RELAY_RE.test(text);
}

function extractVigilIslandAnswerSummary(text: string): string {
  const answerMatches = Array.from(text.matchAll(/回答[：:]\s*([^\n]+)/gu))
    .map((match) => (match[1] ?? '').trim())
    .filter((item) => item.length > 0);
  if (answerMatches.length > 0) {
    return `已在灵动岛回复：${answerMatches.join('；')}`.slice(0, 140);
  }
  return '已在灵动岛回复';
}

export interface AntigravityParserOptions {
  /** 会话 id（AGY conversationId）。缺省时由调用方从目录名注入。 */
  readonly sessionId?: string;
  /** 父会话 id（AGY parentConversationId），仅子代理具备；用于识别父会话 send_message 唤醒。 */
  readonly parentSessionId?: string;
  /** 已知工作目录（通常来自 DB 的 workspace_uris），用于解析相对路径。 */
  readonly cwd?: string;
  readonly classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  readonly normalizeErrorFingerprint?: (text: string) => string;
  readonly resolveModelContextWindow?: (model: string) => number | undefined;
}

export interface AntigravityFeedResult {
  readonly events: readonly FactEvent[];
  readonly warnings: readonly string[];
}

// ============================================================================
// 宽松 JSON 访问器
// ============================================================================

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as JsonObject;
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? (value as readonly unknown[]) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return undefined;
}

function positiveRoundedNumber(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function summarize(text: string, limit: number): string {
  const collapsed = collapseWhitespace(text);
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

function toEpochMs(value: unknown, fallback: number): number {
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  return fallback;
}

// ============================================================================
// AGY 双重 JSON 解包
// ============================================================================

/** 检测 AGY transcript 截断标记（例如 `\n<truncated 1290 bytes>`）。 */
export function isTruncatedAgyValue(text: string | undefined): boolean {
  return text !== undefined && TRUNCATED_AGY_VALUE_PATTERN.test(text);
}

/**
 * AGY tool_call args 的每个值常常是「再次 JSON 字符串化」的产物：
 *
 *   { Path: '"/Users/x/a.ts"', CommandLine: '"hc run ..."', edits: '[{...}]' }
 *
 * 这里只解包 **一层**：`'"abc"'` → `'abc'`，`'[{...}]'` → 数组，`'true'` → true。
 * 解析失败（例如被 AGY 截断的超长 edits）原样返回，绝不抛异常。
 */
export function decodeAgyArgValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length < 2) return value;
  const first = trimmed[0];
  const looksLikeJson =
    first === '"' ||
    first === '{' ||
    first === '[' ||
    first === '-' ||
    (first !== undefined && /[0-9tfn]/i.test(first));
  if (!looksLikeJson) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

/** 把整个 args 对象逐值解包一层（不递归进数组内部）。 */
export function decodeAgyArgs(rawArgs: JsonObject | undefined): JsonObject {
  if (rawArgs === undefined) return {};
  const decoded: JsonObject = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    decoded[key] = decodeAgyArgValue(value);
  }
  return decoded;
}

function decodeStringLiteral(value: string): string | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function joinPath(cwd: string, target: string): string {
  if (cwd.length === 0) return target;
  const base = cwd.replace(/\/+$/u, '');
  const rel = target.replace(/^\.\//u, '').replace(/^\/+/u, '');
  return `${base}/${rel}`;
}

function absolutize(target: string, cwd: string): string {
  const trimmed = target.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.startsWith('/') || /^[A-Za-z]:[/\\]/u.test(trimmed)) return trimmed;
  return joinPath(cwd, trimmed);
}

/** `~/.gemini/...` 是 AGY 自己的私有目录，不能当工作目录。 */
function isUsableCwd(candidate: string): boolean {
  return candidate.startsWith('/') && !candidate.includes('/.gemini/');
}

/**
 * 判断工具访问的目标路径是否位于当前工作区外且需要宿主审批：
 * 排除当前工作区及其子路径，以及 AGY 自有免审目录（brain / builtin）；
 * 其余工作区外绝对路径（如 spill 文件、/tmp、其它仓库）均视为需审批目标。
 */
export function isOutsideWorkspaceApprovalTarget(
  resolvedTarget: string | undefined,
  cwd: string,
): boolean {
  if (resolvedTarget === undefined) return false;
  const trimmedTarget = resolvedTarget.trim();
  const trimmedCwd = cwd.trim();
  if (trimmedTarget.length === 0 || trimmedCwd.length === 0 || !isUsableCwd(trimmedCwd)) {
    return false;
  }
  const normTarget = trimmedTarget.replace(/\/+$/u, '') || '/';
  const normCwd = trimmedCwd.replace(/\/+$/u, '') || '/';
  if (!normTarget.startsWith('/')) {
    return false;
  }
  if (normTarget === normCwd || normTarget.startsWith(`${normCwd}/`)) {
    return false;
  }
  if (
    normTarget.includes('/.gemini/antigravity/brain/') ||
    normTarget.endsWith('/.gemini/antigravity/brain') ||
    normTarget.includes('/.gemini/antigravity/builtin/') ||
    normTarget.endsWith('/.gemini/antigravity/builtin') ||
    normTarget.includes('/.gemini/config/plugins/') ||
    normTarget.endsWith('/.gemini/config/plugins') ||
    normTarget.includes('/.agents/skills/') ||
    normTarget.endsWith('/.agents/skills')
  ) {
    return false;
  }
  return true;
}

// ============================================================================
// USER_INPUT 清洗
// ============================================================================

const CONTEXT_SUMMARY_BLOCK = /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gu;
const ADDITIONAL_METADATA_BLOCK = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu;
const USER_SETTINGS_BLOCK = /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu;
const USER_REQUEST_TAG = /<\/?USER_REQUEST>/gu;

/** 去掉 AGY 注入的元数据包装，只留下用户真实输入。 */
export function cleanAgyUserContent(content: string): string {
  return content
    .replace(CONTEXT_SUMMARY_BLOCK, '')
    .replace(ADDITIONAL_METADATA_BLOCK, '')
    .replace(USER_SETTINGS_BLOCK, '')
    .replace(USER_REQUEST_TAG, '')
    .trim();
}

interface InlineVerifyResult {
  readonly passed: boolean;
  readonly command: string;
  readonly durationMs?: number;
}

function extractInlineVerifyResult(content: string): InlineVerifyResult | undefined {
  const match = /Verify\s+\[(PASS|FAIL)[^\]]*?(?:(\d+)\s*ms)?\]\s*`([^`]+)`/u.exec(content);
  if (match === null) return undefined;
  const statusWord = match[1];
  const durationRaw = match[2];
  const command = match[3]?.trim();
  if (command === undefined || command.length === 0) return undefined;
  const durationMs = durationRaw !== undefined ? Number(durationRaw) : undefined;
  return {
    passed: statusWord === 'PASS',
    command,
    ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
  };
}

function extractBackgroundTaskId(content: string): string | undefined {
  const match = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/u.exec(content);
  const id = match?.[1]?.trim();
  return id !== undefined && id.length > 0 ? id : undefined;
}

function extractFinishedBackgroundTaskId(content: string): string | undefined {
  const match =
    /Task id\s+"([^"]+)"\s+(?:finished|was\s+cancell?ed|failed|timed\s+out)/iu.exec(content);
  const id = match?.[1]?.trim();
  return id !== undefined && id.length > 0 ? id : undefined;
}

function extractTerminatedBackgroundTaskId(content: string): string | undefined {
  const match =
    /(?:cannot kill task|killed task|terminated task)\s+"([^"]+)"|Task\s+"([^"]+)"\s+(?:cancell?ed|killed|terminated|finished)/iu.exec(
      content,
    );
  const id = (match?.[1] ?? match?.[2])?.trim();
  return id !== undefined && id.length > 0 ? id : undefined;
}

function isCompactPrompt(text: string): boolean {
  return /^\/compact(?:[ \t]+[^\n]*)?$/iu.test(text.trim());
}

function isNoisePrompt(text: string): boolean {
  if (text.length === 0) return true;
  return isCompactPrompt(text);
}

const AGY_IMAGE_URI_PATTERN = /\.(?:png|jpe?g|webp|gif|heic)(?:[?#].*)?$/iu;
const AGY_NON_IMAGE_URI_PATTERN =
  /\.(?:pdf|mp4|mov|avi|mkv|webm|mp3|wav|ogg|m4a|txt|md|json|csv|zip|tar|gz)(?:[?#].*)?$/iu;

function countAgyImageMedia(rawMedia: unknown): number {
  const items = asArray(rawMedia);
  if (items === undefined || items.length === 0) return 0;
  let count = 0;
  for (const item of items) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.startsWith('data:image/') || AGY_IMAGE_URI_PATTERN.test(trimmed)) {
        count += 1;
      }
      continue;
    }
    const obj = asObject(item);
    if (obj === undefined) continue;
    const mimeType = asString(obj['mime_type']) ?? asString(obj['mimeType']);
    if (mimeType !== undefined) {
      if (mimeType.trim().toLowerCase().startsWith('image/')) {
        count += 1;
      }
      continue;
    }
    const uri =
      asString(obj['uri']) ??
      asString(obj['url']) ??
      asString(obj['path']) ??
      asString(obj['file_uri']);
    if (uri !== undefined) {
      const trimmed = uri.trim();
      if (trimmed.startsWith('data:image/') || AGY_IMAGE_URI_PATTERN.test(trimmed)) {
        count += 1;
      } else if (trimmed.length > 0 && !AGY_NON_IMAGE_URI_PATTERN.test(trimmed)) {
        count += 1;
      }
      continue;
    }
    if (obj['inline_data'] !== undefined || obj['data'] !== undefined || obj['image'] !== undefined) {
      count += 1;
    }
  }
  return count;
}

const MESSAGE_BLOCK_START_RE = /(?:^|\r?\n)\[Message\]\s+([^\r\n]*?)\bcontent=/gu;
const SWARM_ASSIGNMENT_HEADER_RE =
  /^\s*(?:You have just started\.\s*)?Your assignment\s*\(recorded on the board as #\d+\s+for\s+@([^\s):]+)\)\s*:\s*/iu;

interface ParentWakeupDetail {
  readonly text: string;
  readonly workerName?: string;
}

function stripSwarmAssignmentHeader(text: string): {
  readonly workerName?: string;
  readonly body: string;
} {
  const match = SWARM_ASSIGNMENT_HEADER_RE.exec(text);
  if (match === null) {
    return { body: text };
  }
  const workerName = match[1]?.trim();
  const body = text.slice(match[0].length).trimStart();
  return {
    ...(workerName !== undefined && workerName.length > 0 ? { workerName } : {}),
    body,
  };
}

function extractParentWakeupDetail(
  content: string,
  expectedParentId: string,
): ParentWakeupDetail | undefined {
  const parentId = expectedParentId.trim();
  if (parentId.length === 0) return undefined;
  if (extractFinishedBackgroundTaskId(content) !== undefined) return undefined;

  for (const match of content.matchAll(MESSAGE_BLOCK_START_RE)) {
    const header = match[1] ?? '';
    const senderMatch = /\bsender=([^\s\r\n]+)/u.exec(header);
    const sender = senderMatch?.[1]?.trim();
    if (sender === undefined || sender !== parentId) continue;

    const bodyStart = (match.index ?? 0) + match[0].length;
    const rawBody = content.slice(bodyStart);
    const closeIdx = rawBody.search(
      /(?:\r?\n)?<\/SYSTEM_MESSAGE>\s*(?=$|The following is a <SYSTEM_MESSAGE>|<SYSTEM_MESSAGE>)/iu,
    );
    const unwrapped = closeIdx >= 0 ? rawBody.slice(0, closeIdx) : rawBody;
    const cleaned = cleanAgyUserContent(unwrapped);
    const stripped = stripSwarmAssignmentHeader(cleaned);
    const body = stripped.body.trim();
    if (isNoisePrompt(body)) continue;
    return {
      text: body,
      ...(stripped.workerName === undefined ? {} : { workerName: stripped.workerName }),
    };
  }
  return undefined;
}

export interface InferredSwarmParentDetail {
  readonly parentSessionId: string;
  readonly workerName: string;
  readonly text: string;
}

/**
 * 在缺失 DB `parent_conversation_id` 元信息时，从 Swarm worker 首条 `SYSTEM_MESSAGE`
 * 严格匹配 `[Message] ... sender=<parentId> ... content=You have just started. Your assignment (recorded on the board as #N for @<workerName>): ...`
 * 自动推断父会话 ID 与 worker 角色名。
 * 必须命中 `SWARM_ASSIGNMENT_HEADER_RE`（含 `@workerName`），防止普通主控会话收到消息时误判。
 */
export function extractInferredSwarmParentDetail(
  content: string,
  selfSessionId?: string,
): InferredSwarmParentDetail | undefined {
  if (extractFinishedBackgroundTaskId(content) !== undefined) return undefined;

  for (const match of content.matchAll(MESSAGE_BLOCK_START_RE)) {
    const header = match[1] ?? '';
    const senderMatch = /\bsender=([^\s\r\n]+)/u.exec(header);
    const sender = senderMatch?.[1]?.trim();
    if (sender === undefined || sender.length === 0) continue;
    const lowerSender = sender.toLowerCase();
    if (
      lowerSender === 'system' ||
      lowerSender === 'user' ||
      (selfSessionId !== undefined && sender === selfSessionId)
    ) {
      continue;
    }

    const bodyStart = (match.index ?? 0) + match[0].length;
    const rawBody = content.slice(bodyStart);
    const closeIdx = rawBody.search(
      /(?:\r?\n)?<\/SYSTEM_MESSAGE>\s*(?=$|The following is a <SYSTEM_MESSAGE>|<SYSTEM_MESSAGE>)/iu,
    );
    const unwrapped = closeIdx >= 0 ? rawBody.slice(0, closeIdx) : rawBody;
    const cleaned = cleanAgyUserContent(unwrapped);
    const headerMatch = SWARM_ASSIGNMENT_HEADER_RE.exec(cleaned);
    if (headerMatch === null) continue;
    const workerName = headerMatch[1]?.trim();
    if (workerName === undefined || workerName.length === 0) continue;
    const text = cleaned.slice(headerMatch[0].length).trimStart().trim();
    return {
      parentSessionId: sender,
      workerName,
      text,
    };
  }
  return undefined;
}

/**
 * 从子代理的 `SYSTEM_MESSAGE` 中提取父会话 `send_message` 唤醒正文：
 * 格式为 `[Message] ... sender=<id> ... content=<body...>`。
 * 严格门禁：仅当 `sender === expectedParentId` 时返回清洗后的正文，防止主控或无关来源被误切为新轮次。
 * 若正文为 Swarm 注入样板（`You have just started. Your assignment (recorded on the board as #N for @<name>):`），
 * 自动剥离固定样板前缀并返回真实任务描述首行。
 */
export function extractParentWakeupMessage(
  content: string,
  expectedParentId: string,
): string | undefined {
  return extractParentWakeupDetail(content, expectedParentId)?.text;
}

// ============================================================================
// 工具调用 → 一次性事实计划
// ============================================================================

export interface SubagentKillPlan {
  readonly killedSubagentIds?: readonly string[];
  readonly killedAllSubagents?: true;
}

export interface SubagentKillSignal extends SubagentKillPlan {
  readonly ts: number;
}

interface PendingToolCall {
  /** 需要收尾的 callId（apply_edits 多文件时是多个）。 */
  readonly callIds: readonly string[];
  /** 与 `callIds` 一一对应的目标文件，用于从 GENERIC 输出里回填每文件行数。 */
  readonly targets: readonly (string | undefined)[];
  readonly tool: string;
  /** 纯状态工具：丢弃对应的 GENERIC，不发任何 action 事实。 */
  readonly skipped: boolean;
  /** 长驻守护进程（`IsDaemon: true`）：后台启动即视为完成，不阻塞 pendingTools 也不触发卡死告警。 */
  readonly isDaemon?: boolean;
  /** `manage_subagents(kill / kill_all)` 终止意图，等成功回执后落到工具结果事实。 */
  readonly subagentKill?: SubagentKillPlan;
  readonly startedAt: number;
}

interface PlannedCall {
  readonly callIds: readonly string[];
  readonly tool: string;
  readonly skipped: boolean;
  readonly isDaemon?: boolean;
  readonly subagentKill?: SubagentKillPlan;
  readonly startedFacts: readonly ActionStartedFact[];
  readonly extraFacts?: readonly FactEvent[];
}

// ============================================================================
// 解析器
// ============================================================================

function isTruthyFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') {
    const normalized = value.trim().replace(/^"+|"+$/gu, '').toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return false;
}

function isVigilKeepalivePrompt(content: string): boolean {
  const rawTrimmed = content.trim();
  if (rawTrimmed.startsWith('[vigil-keepalive:')) return true;
  return cleanAgyUserContent(content).startsWith('[vigil-keepalive:');
}

function isKeepaliveSystemMessage(content: string): boolean {
  return /\bReply with OK only\.?\b/iu.test(content);
}

function isKeepaliveAckText(content: string): boolean {
  return /^ok[.!！。]?$/iu.test(content.trim());
}

export class AntigravityTranscriptParser {
  private readonly options: AntigravityParserOptions;
  private readonly classify: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeFingerprint: (text: string) => string;
  private readonly resolveModelContextWindow?: (model: string) => number | undefined;

  private static readonly MAX_SEEN_FACT_IDS = 4096;
  private readonly seenFactIds = new Set<string>();
  private readonly modelsExceedingDefaultCap = new Set<string>();
  private readonly queue: PendingToolCall[] = [];
  /** AGY 转后台执行的命令（GENERIC status=RUNNING）：等对应 SYSTEM_MESSAGE 完成回执后再发 action_finished。 */
  private readonly backgroundTasks = new Map<string, PendingToolCall>();

  private sessionId: string;
  private parentSessionId: string | undefined;
  private swarmWorkerName: string | undefined;
  private cwd: string;
  private previousFactId: string | null = null;
  private lastTs = 0;
  /** update_focus 提取出的 focus 摘要，由调用方（tailer）转成 lifecycle 事实。 */
  private pendingFocus: { detail: string; ts: number } | undefined;
  /** Billion-Context 等插件触发的 KV-Cache 保活心跳（Reply with OK only. → OK），绝不唤醒已结束会话或污染进度文案。 */
  private pendingKeepalivePing = false;
  private lastKeepaliveAt = 0;
  /** Vigil 自身发出的 `[vigil-keepalive:<nonce>]` 探测轮次，配对下一条 assistant 回复以标注 `synthetic: 'cache_keepalive'`。 */
  private pendingVigilKeepalive = false;
  /** 用户发出 `/compact` 后、对应 `CHECKPOINT` 落盘或被新步骤取代前正处于上下文压缩阶段。 */
  private pendingCompaction = false;

  constructor(options?: AntigravityParserOptions) {
    this.options = options ?? {};
    this.classify = options?.classifyAction ?? domainClassifyAction;
    this.normalizeFingerprint =
      options?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.resolveModelContextWindow = options?.resolveModelContextWindow;
    this.sessionId = options?.sessionId ?? 'unknown-agy-session';
    const initialParent = options?.parentSessionId?.trim();
    this.parentSessionId =
      initialParent !== undefined && initialParent.length > 0 ? initialParent : undefined;
    this.cwd = options?.cwd ?? '';
  }

  get knownCwd(): string {
    return this.cwd;
  }

  get detectedWorkerName(): string | undefined {
    return this.swarmWorkerName;
  }

  get detectedParentSessionId(): string | undefined {
    return this.parentSessionId;
  }

  get lastTimestamp(): number {
    return this.lastTs;
  }

  get previousId(): string | null {
    return this.previousFactId;
  }

  /** 尚未与 GENERIC / 后台回执配对的工具数（skipped 的不算）→ 决定 lifecycle 是否 executing_tool。 */
  get pendingToolCount(): number {
    const queued = this.queue.reduce((total, entry) => (entry.skipped ? total : total + 1), 0);
    return queued + this.backgroundTasks.size;
  }

  /** 尚未收尾的工具名（用于 lifecycle detail，例如 `hc wait` / 后台 `run_command`）。 */
  get pendingTools(): readonly string[] {
    return [
      ...this.queue.filter((entry) => !entry.skipped).map((entry) => entry.tool),
      ...[...this.backgroundTasks.values()].map((entry) => entry.tool),
    ];
  }

  /** 是否正处于或刚完成一次 KV-Cache 保活心跳（20s 窗口内且无真实用户/工具新动作）。 */
  isKeepaliveRecent(nowMs: number): boolean {
    if (this.pendingKeepalivePing || this.pendingVigilKeepalive) return true;
    if (this.lastKeepaliveAt <= 0) return false;
    const elapsed = nowMs - this.lastKeepaliveAt;
    return elapsed >= 0 && elapsed < 20_000;
  }

  /** 是否已观测到 `/compact` 指令且尚未落盘 `CHECKPOINT` 或进入新的真实步骤。 */
  get isCompacting(): boolean {
    return this.pendingCompaction;
  }

  /** 会话切回空闲时清理挂起压缩态，防止被取消的 `/compact` 泄漏到下一次正常对话。 */
  clearPendingCompaction(): void {
    this.pendingCompaction = false;
  }

  setKnownCwd(cwd: string): void {
    if (this.cwd.length === 0 && cwd.length > 0) this.cwd = cwd;
  }

  setParentSessionId(parentId: string | undefined): void {
    const normalized = parentId?.trim();
    this.parentSessionId =
      normalized !== undefined && normalized.length > 0 ? normalized : undefined;
  }

  private resolveEffectiveContextWindow(
    model: string | undefined,
    explicitContextWindow: number | undefined,
    observedPromptTokens: number,
  ): number | undefined {
    if (explicitContextWindow !== undefined) {
      return explicitContextWindow;
    }
    if (model === undefined) {
      return undefined;
    }
    const customWindow = positiveRoundedNumber(this.resolveModelContextWindow?.(model));
    if (customWindow !== undefined) {
      return customWindow;
    }
    const nativeSpec = lookupModelSpec(model);
    if (
      nativeSpec === undefined ||
      nativeSpec.contextWindow <= ANTIGRAVITY_HARNESS_DEFAULT_CONTEXT_WINDOW
    ) {
      return undefined;
    }
    const modelKey = model.trim().toLowerCase();
    if (
      observedPromptTokens > ANTIGRAVITY_HARNESS_DEFAULT_CONTEXT_WINDOW ||
      this.modelsExceedingDefaultCap.has(modelKey)
    ) {
      this.modelsExceedingDefaultCap.add(modelKey);
      return nativeSpec.contextWindow;
    }
    return ANTIGRAVITY_HARNESS_DEFAULT_CONTEXT_WINDOW;
  }

  // --------------------------------------------------------------------------
  // 合成事实（session_meta / lifecycle）
  // --------------------------------------------------------------------------

  buildSessionMeta(
    ts?: number,
    cwdOverride?: string,
    parentSession?: string,
    subagentType?: string,
  ): SessionMetaFact {
    const factTs = ts !== undefined && ts > 0 ? ts : this.lastTs > 0 ? this.lastTs : Date.now();
    const factCwd = cwdOverride !== undefined && cwdOverride.length > 0 ? cwdOverride : this.cwd;
    const trimmedParent = parentSession?.trim();
    const trimmedSubagentType = subagentType?.trim();
    const fact: SessionMetaFact = {
      kind: 'session_meta',
      id: this.uniqueId(`${this.sessionId}:meta`),
      parentId: null,
      ts: factTs,
      sessionId: this.sessionId,
      cwd: factCwd,
      agentType: ANTIGRAVITY_AGENT_TYPE,
      ...(trimmedParent !== undefined && trimmedParent.length > 0
        ? { parentSession: trimmedParent }
        : {}),
      ...(trimmedSubagentType !== undefined && trimmedSubagentType.length > 0
        ? { subagentType: trimmedSubagentType }
        : {}),
    };
    this.previousFactId = fact.id;
    return fact;
  }

  createLifecycleFact(state: LifecycleState, detail?: string, ts?: number): LifecycleFact {
    const factTs = ts !== undefined && ts > 0 ? ts : Date.now();
    const fact: LifecycleFact = {
      kind: 'lifecycle',
      id: this.uniqueId(`${this.sessionId}:lifecycle:${factTs}:${state}`),
      parentId: this.previousFactId,
      ts: factTs,
      state,
      ...(detail === undefined || detail.length === 0 ? {} : { detail }),
    };
    this.previousFactId = fact.id;
    this.lastTs = Math.max(this.lastTs, factTs);
    return fact;
  }

  // --------------------------------------------------------------------------
  // 输入：整段 / 单行
  // --------------------------------------------------------------------------

  feed(content: string): AntigravityFeedResult {
    const events: FactEvent[] = [];
    const warnings: string[] = [];
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const result = this.feedLine(line);
      events.push(...result.events);
      warnings.push(...result.warnings);
    }
    return { events, warnings };
  }

  feedLine(line: string): AntigravityFeedResult {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return { events: [], warnings: [`AGY transcript 行 JSON 解析失败，已跳过（${this.sessionId}）`] };
    }
    const entry = asObject(parsed);
    if (entry === undefined) {
      return { events: [], warnings: [`AGY transcript 行不是 JSON 对象，已跳过（${this.sessionId}）`] };
    }
    return this.feedEntry(entry);
  }

  // --------------------------------------------------------------------------
  // 单条 step
  // --------------------------------------------------------------------------

  private feedEntry(entry: JsonObject): AntigravityFeedResult {
    const type = asString(entry['type']) ?? '';
    const source = asString(entry['source']) ?? '';
    const status = asString(entry['status']) ?? '';
    const ts = toEpochMs(entry['created_at'], this.lastTs > 0 ? this.lastTs : Date.now());
    const stepIndex = asFiniteNumber(entry['step_index']);
    const events: FactEvent[] = [];
    const warnings: string[] = [];
    const stepBase = `${this.sessionId}:s${stepIndex ?? 'x'}`;

    const isEmptyErrorStep =
      type === 'ERROR_MESSAGE' &&
      (asString(entry['content']) ?? '').trim().length === 0 &&
      (asString(entry['error']) ?? '').trim().length === 0;
    const rawContentForKeepalive = asString(entry['content']) ?? '';
    const isVigilKeepalivePromptStep =
      type === 'USER_INPUT' && isVigilKeepalivePrompt(rawContentForKeepalive);
    const isVigilKeepaliveReplyStep =
      type === 'PLANNER_RESPONSE' &&
      this.pendingVigilKeepalive &&
      (asArray(entry['tool_calls'])?.length ?? 0) === 0;
    const isKeepalivePingStep =
      !isVigilKeepalivePromptStep &&
      (type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') &&
      isKeepaliveSystemMessage(rawContentForKeepalive);
    const isKeepaliveAckStep =
      !isVigilKeepaliveReplyStep &&
      type === 'PLANNER_RESPONSE' &&
      this.pendingKeepalivePing &&
      (asArray(entry['tool_calls'])?.length ?? 0) === 0 &&
      isKeepaliveAckText(rawContentForKeepalive);

    if (
      !isEmptyErrorStep &&
      !isKeepalivePingStep &&
      !isKeepaliveAckStep &&
      !isVigilKeepalivePromptStep &&
      !isVigilKeepaliveReplyStep
    ) {
      this.lastTs = Math.max(this.lastTs, ts);
    }

    switch (type) {
      case 'USER_INPUT': {
        const content = asString(entry['content']) ?? '';
        if (isVigilKeepalivePromptStep) {
          this.pendingVigilKeepalive = true;
          this.pendingKeepalivePing = false;
          this.lastKeepaliveAt = ts;
          const cleaned = cleanAgyUserContent(content);
          const fact: UserPromptFact = {
            kind: 'user_prompt',
            id: this.uniqueId(`${stepBase}:prompt`),
            parentId: this.previousFactId,
            ts,
            text: cleaned.length > 0 ? cleaned : content.trim(),
            synthetic: 'cache_keepalive',
          };
          this.register(fact);
          events.push(fact);
          return { events, warnings };
        }
        if (isKeepalivePingStep) {
          this.pendingKeepalivePing = true;
          this.lastKeepaliveAt = ts;
          return { events, warnings };
        }
        if (source !== 'USER_EXPLICIT') return { events, warnings };
        this.pendingVigilKeepalive = false;
        const text = cleanAgyUserContent(content);
        const imageCount = countAgyImageMedia(entry['media']);
        if (isCompactPrompt(text)) {
          this.pendingKeepalivePing = false;
          this.lastKeepaliveAt = 0;
          this.pendingCompaction = true;
          return { events, warnings };
        }
        if (imageCount === 0 && isNoisePrompt(text)) return { events, warnings };
        this.emitUserPrompt(
          stepBase,
          ts,
          text.length > 0 ? text : '[图片]',
          events,
          imageCount,
        );
        return { events, warnings };
      }

      case 'SYSTEM_MESSAGE': {
        const content = asString(entry['content']) ?? '';
        if (isKeepalivePingStep) {
          this.pendingKeepalivePing = true;
          this.lastKeepaliveAt = ts;
          return { events, warnings };
        }
        this.absorbCwd(content);
        const finishedTaskId = extractFinishedBackgroundTaskId(content);
        if (finishedTaskId !== undefined) {
          const pending = this.backgroundTasks.get(finishedTaskId);
          if (pending !== undefined) {
            this.backgroundTasks.delete(finishedTaskId);
            const isError =
              /Command exited with code [1-9]\d*/u.test(content) ||
              /Encountered error in step execution/u.test(content);
            this.emitFinishedPending(pending, stepBase, ts, content, '', isError, events);
          }
          return { events, warnings };
        }
        if (this.parentSessionId !== undefined) {
          const wakeup = extractParentWakeupDetail(content, this.parentSessionId);
          if (wakeup !== undefined) {
            if (wakeup.workerName !== undefined && this.swarmWorkerName === undefined) {
              this.swarmWorkerName = wakeup.workerName;
            }
            this.emitUserPrompt(stepBase, ts, wakeup.text, events);
          }
        } else {
          const inferred = extractInferredSwarmParentDetail(content, this.sessionId);
          if (inferred !== undefined) {
            this.parentSessionId = inferred.parentSessionId;
            if (this.swarmWorkerName === undefined) {
              this.swarmWorkerName = inferred.workerName;
            }
            if (!isNoisePrompt(inferred.text)) {
              this.emitUserPrompt(stepBase, ts, inferred.text, events);
            }
          }
        }
        return { events, warnings };
      }

      case 'PLANNER_RESPONSE': {
        const toolCalls = asArray(entry['tool_calls']) ?? [];
        const content = asString(entry['content']) ?? '';
        const thinking = asString(entry['thinking']);
        const thinkingLength = thinking !== undefined ? thinking.trim().length : 0;
        const model = asString(entry['model']);
        const inputTokensRaw = asFiniteNumber(entry['input_tokens']);
        const cacheReadTokensRaw = asFiniteNumber(entry['cache_read_tokens']);
        const cacheWriteTokensRaw =
          asFiniteNumber(entry['cache_creation_input_tokens']) ??
          asFiniteNumber(entry['cache_write_tokens']);
        const outputTokensRaw = asFiniteNumber(entry['output_tokens']);
        const observedPromptTokens = Math.max(
          0,
          Math.round(
            (inputTokensRaw ?? 0) + (cacheReadTokensRaw ?? 0) + (cacheWriteTokensRaw ?? 0),
          ),
        );
        const explicitContextWindow = positiveRoundedNumber(
          asFiniteNumber(entry['model_context_window'] ?? entry['context_window']),
        );
        const modelContextWindow = this.resolveEffectiveContextWindow(
          model,
          explicitContextWindow,
          observedPromptTokens,
        );
        const noteHygieneFields = {
          timestampAnchor: 'start' as const,
          ...(thinkingLength > 0 ? { thinkingLength } : {}),
          ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
        };
        const hasTokenUsage =
          inputTokensRaw !== undefined ||
          cacheReadTokensRaw !== undefined ||
          cacheWriteTokensRaw !== undefined ||
          outputTokensRaw !== undefined;
        const totalTokens = hasTokenUsage
          ? Math.max(
              0,
              Math.round(
                (inputTokensRaw ?? 0) +
                  (cacheReadTokensRaw ?? 0) +
                  (cacheWriteTokensRaw ?? 0) +
                  (outputTokensRaw ?? 0),
              ),
            )
          : undefined;
        const outputTokens =
          outputTokensRaw !== undefined ? Math.max(0, Math.round(outputTokensRaw)) : undefined;
        const hasPromptTokens =
          inputTokensRaw !== undefined ||
          cacheReadTokensRaw !== undefined ||
          cacheWriteTokensRaw !== undefined;
        const uncachedInputTokens = hasPromptTokens
          ? Math.max(0, Math.round((inputTokensRaw ?? 0) + (cacheWriteTokensRaw ?? 0)))
          : undefined;
        const cacheReadTokens =
          cacheReadTokensRaw !== undefined
            ? Math.max(0, Math.round(cacheReadTokensRaw))
            : undefined;
        const cacheWriteTokens =
          cacheWriteTokensRaw !== undefined
            ? Math.max(0, Math.round(cacheWriteTokensRaw))
            : undefined;
        const tokenUsageFields = {
          ...(outputTokens === undefined ? {} : { outputTokens }),
          ...(totalTokens === undefined ? {} : { totalTokens }),
          ...(uncachedInputTokens === undefined ? {} : { uncachedInputTokens }),
          ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
          ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
        };
        if (isVigilKeepaliveReplyStep) {
          this.pendingVigilKeepalive = false;
          this.pendingKeepalivePing = false;
          this.lastKeepaliveAt = ts;
          const trimmedReply = content.trim();
          const note: AssistantNoteFact = {
            kind: 'assistant_note',
            id: this.uniqueId(`${stepBase}:note`),
            parentId: this.previousFactId,
            ts,
            text: trimmedReply.length > 0 ? summarize(content, NOTE_TEXT_LIMIT) : '',
            hasThinking: thinkingLength > 0,
            synthetic: 'cache_keepalive',
            stopReason: 'stop',
            toolCallCount: 0,
            ...(model === undefined ? {} : { model }),
            ...tokenUsageFields,
            ...noteHygieneFields,
          };
          this.register(note);
          events.push(note);
          return { events, warnings };
        }
        if (isKeepaliveAckStep) {
          this.pendingKeepalivePing = false;
          this.lastKeepaliveAt = ts;
          return { events, warnings };
        }
        this.pendingVigilKeepalive = false;
        this.pendingKeepalivePing = false;
        this.lastKeepaliveAt = 0;
        this.pendingCompaction = false;
        const normalizedStatus = status.trim().toUpperCase();
        if (normalizedStatus === 'ERROR') {
          const rawErrorField = asString(entry['error']);
          const errText =
            rawErrorField !== undefined && rawErrorField.trim().length > 0
              ? rawErrorField
              : content;
          if (errText.trim().length > 0 || content.trim().length > 0) {
            const errorNote: AssistantNoteFact = {
              kind: 'assistant_note',
              id: this.uniqueId(`${stepBase}:error`),
              parentId: this.previousFactId,
              ts,
              text: content.trim().length > 0 ? summarize(content, NOTE_TEXT_LIMIT) : '',
              hasThinking: thinking !== undefined && thinking.trim().length > 0,
              stopReason: 'error',
              errorMessage: summarize(
                errText.trim().length > 0 ? errText : 'Stream interrupted',
                ERROR_SUMMARY_LIMIT,
              ),
              ...(model === undefined ? {} : { model }),
              ...tokenUsageFields,
              ...noteHygieneFields,
            };
            this.register(errorNote);
            events.push(errorNote);
          }
          return { events, warnings };
        }
        if (toolCalls.length > 0) {
          const hasText = content.trim().length > 0;
          if (hasText || model !== undefined || (totalTokens ?? 0) > 0) {
            const progressNote: AssistantNoteFact = {
              kind: 'assistant_note',
              id: this.uniqueId(`${stepBase}:progress`),
              parentId: this.previousFactId,
              ts,
              text: hasText ? summarize(content, NOTE_TEXT_LIMIT) : '',
              hasThinking: thinking !== undefined && thinking.trim().length > 0,
              stopReason: 'tool_use',
              ...(model === undefined ? {} : { model }),
              ...tokenUsageFields,
              ...noteHygieneFields,
            };
            this.register(progressNote);
            events.push(progressNote);
          }
          const toolCallsTruncated = isFieldTruncated(entry['truncated_fields'], 'tool_calls');
          toolCalls.forEach((call, index) => {
            const planned = this.planToolCall(call, index, stepBase, ts, toolCallsTruncated);
            if (planned === undefined) return;
            this.queue.push({
              callIds: planned.callIds,
              targets: planned.startedFacts.map((fact) => fact.targetPath),
              tool: planned.tool,
              skipped: planned.skipped,
              ...(planned.isDaemon === true ? { isDaemon: true } : {}),
              ...(planned.subagentKill === undefined ? {} : { subagentKill: planned.subagentKill }),
              startedAt: ts,
            });
            for (const fact of planned.extraFacts ?? []) {
              this.register(fact);
              events.push(fact);
            }
            for (const fact of planned.startedFacts) {
              this.register(fact);
              events.push(fact);
            }
          });
          return { events, warnings };
        }

        const trimmedContent = content.trim();
        const hasText = trimmedContent.length > 0;
        const isTerminalStatus =
          normalizedStatus === 'DONE' ||
          normalizedStatus === 'COMPLETED' ||
          normalizedStatus === '';
        const hasModelTelemetry =
          thinkingLength > 0 || (outputTokens !== undefined && outputTokens > 0);
        if (!hasText && (!isTerminalStatus || !hasModelTelemetry)) {
          return { events, warnings };
        }
        const note: AssistantNoteFact = {
          kind: 'assistant_note',
          id: this.uniqueId(`${stepBase}:note`),
          parentId: this.previousFactId,
          ts,
          text: hasText ? summarize(content, NOTE_TEXT_LIMIT) : '',
          hasThinking: thinkingLength > 0,
          stopReason: 'stop',
          toolCallCount: 0,
          ...(model === undefined ? {} : { model }),
          ...tokenUsageFields,
          ...noteHygieneFields,
        };
        this.register(note);
        events.push(note);
        return { events, warnings };
      }

      case 'GENERIC': {
        const pending = this.queue.shift();
        const content = asString(entry['content']) ?? '';
        const errorText = asString(entry['error']) ?? '';

        // 若 manage_task（本身是 skipped 工具）强杀或发现某后台任务已取消/结束，
        // 必须在 skipped 早退之前清理 backgroundTasks，防止幽灵挂起。
        const terminatedBgId = extractTerminatedBackgroundTaskId(content);
        if (terminatedBgId !== undefined) {
          const bgPending = this.backgroundTasks.get(terminatedBgId);
          if (bgPending !== undefined) {
            this.backgroundTasks.delete(terminatedBgId);
            this.emitFinishedPending(bgPending, `${stepBase}:bg`, ts, content, '', false, events);
          }
        }

        if (pending === undefined || pending.skipped || pending.callIds.length === 0) {
          return { events, warnings };
        }
        this.pendingCompaction = false;

        // 后台任务尚未真正结束：挂到 backgroundTasks，保留 action_started 处于进行中状态，
        // 直到 SYSTEM_MESSAGE 报 `Task id "<id>" finished` 才发 action_finished。
        if (status === 'RUNNING' && pending.isDaemon !== true) {
          const bgTaskId = extractBackgroundTaskId(content);
          if (bgTaskId !== undefined) {
            this.backgroundTasks.set(bgTaskId, pending);
            const runningFact: LifecycleFact = {
              kind: 'lifecycle',
              id: this.uniqueId(`${stepBase}:bg-running`),
              parentId: this.previousFactId,
              ts,
              state: 'executing_tool',
              detail: `后台任务运行中 (${pending.tool})`,
              approvedCallIds: [...pending.callIds],
            };
            this.register(runningFact);
            events.push(runningFact);
            return { events, warnings };
          }
        }

        const combinedErrorProbe =
          errorText.length > 0 && content.length > 0 && errorText !== content
            ? `${errorText}\n${content}`
            : errorText.length > 0
              ? errorText
              : content;
        const isIslandAnswerRelay = isVigilIslandAnswerRelay(pending.tool, combinedErrorProbe);
        const isError =
          !isIslandAnswerRelay &&
          (status === 'ERROR' ||
            errorText.length > 0 ||
            /Command exited with code [1-9]\d*/u.test(content) ||
            hasRunChecksFailureOutput(pending.tool, content));
        const killSucceeded =
          pending.subagentKill !== undefined &&
          !isError &&
          status !== 'CANCELED' &&
          status !== 'CANCELLED' &&
          !/^\s*Step was canceled\s*$/imu.test(stripAgyOutputNoise(content)) &&
          !/\b(?:failed to kill|cannot kill|error killing)\b/iu.test(content);
        this.emitFinishedPending(
          pending,
          stepBase,
          ts,
          content,
          errorText,
          isError,
          events,
          killSucceeded,
          isIslandAnswerRelay ? extractVigilIslandAnswerSummary(combinedErrorProbe) : undefined,
        );
        return { events, warnings };
      }

      case 'CHECKPOINT': {
        this.pendingCompaction = false;
        let tokensBefore = asFiniteNumber(entry['tokens_before'] ?? entry['tokensBefore']);
        if (tokensBefore === undefined) {
          const inputTokens = asFiniteNumber(entry['input_tokens']);
          const cacheReadTokens = asFiniteNumber(entry['cache_read_tokens']);
          const cacheWriteTokens =
            asFiniteNumber(entry['cache_creation_input_tokens']) ??
            asFiniteNumber(entry['cache_write_tokens']);
          if (
            inputTokens !== undefined ||
            cacheReadTokens !== undefined ||
            cacheWriteTokens !== undefined
          ) {
            const derivedTokensBefore = Math.round(
              (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
            );
            if (derivedTokensBefore > 0) {
              tokensBefore = derivedTokensBefore;
            }
          }
        }
        // 仅在观测到真实上下文压缩（tokensBefore > 0）时发射 compaction，
        // 避免 0-token / 元数据 checkpoint 污染下游 compactionCount。
        if (tokensBefore === undefined || tokensBefore <= 0) {
          return { events, warnings };
        }
        const content = asString(entry['content']);
        const compaction: CompactionFact = {
          kind: 'compaction',
          id: this.uniqueId(`${stepBase}:compaction`),
          parentId: this.previousFactId,
          ts,
          tokensBefore: Math.round(tokensBefore),
          ...(content === undefined
            ? {}
            : { summarySnippet: summarize(content, ERROR_SUMMARY_LIMIT) }),
        };
        this.register(compaction);
        events.push(compaction);
        return { events, warnings };
      }

      case 'ERROR_MESSAGE': {
        const errField = asString(entry['error']);
        const contentField = asString(entry['content']);
        const rawErr =
          errField !== undefined && errField.trim().length > 0
            ? errField
            : (contentField ?? errField ?? '');
        if (rawErr.trim().length === 0) {
          return { events, warnings };
        }
        this.pendingCompaction = false;
        const errorNote: AssistantNoteFact = {
          kind: 'assistant_note',
          id: this.uniqueId(`${stepBase}:error`),
          parentId: this.previousFactId,
          ts,
          text: '',
          hasThinking: false,
          stopReason: 'error',
          errorMessage: summarize(rawErr, ERROR_SUMMARY_LIMIT),
        };
        this.register(errorNote);
        events.push(errorNote);
        return { events, warnings };
      }

      default:
        return { events, warnings };
    }
  }

  // --------------------------------------------------------------------------
  // 工具调用计划
  // --------------------------------------------------------------------------

  private planToolCall(
    rawCall: unknown,
    index: number,
    stepBase: string,
    ts: number,
    toolCallsTruncated = false,
  ): PlannedCall | undefined {
    const call = asObject(rawCall);
    if (call === undefined) return undefined;

    const tool = asString(call['name']) ?? 'unknown';
    const rawArgs = asObject(call['args']);
    const args = decodeAgyArgs(rawArgs);
    const normalized = normalizeToolName(tool);
    const baseCallId = `${stepBase}#${index}`;
    this.absorbCwdFromArgs(args);

    const requiresApprovalHint =
      isTruthyFlag(args['BypassSandbox']) || isTruthyFlag(args['bypassSandbox']);
    const rawToolSummary = asString(args['toolSummary']);
    const toolSummary =
      rawToolSummary === undefined ? undefined : summarize(rawToolSummary, 140) || undefined;
    const hintFields = {
      ...(requiresApprovalHint ? { requiresApprovalHint: true } : {}),
      ...(toolSummary !== undefined && toolSummary.length > 0 ? { toolSummary } : {}),
    };

    // 纯状态工具：不入账，但要占位丢弃它自己的 GENERIC。
    if (STATE_TOOL_NAMES.has(normalized)) {
      if (normalized === 'update_steps') {
        const steps = parsePlanSteps(args['steps']);
        if (steps.length > 0) {
          const planFact: PlanUpdatedFact = {
            kind: 'plan_updated',
            id: this.uniqueId(`${stepBase}:plan-${index}`),
            parentId: this.previousFactId,
            ts,
            steps,
            sourceTool: 'update_steps',
          };
          return { callIds: [], tool, skipped: true, startedFacts: [], extraFacts: [planFact] };
        }
      } else if (normalized === 'update_focus') {
        const focus = asString(args['focus']) ?? '';
        const detail = summarize(focus, FOCUS_DETAIL_LIMIT);
        if (detail.length > 0) {
          // 最近 focus 是重要的「它在干什么」信号，以 lifecycle 形式补一条。
          // 注意：该事实由调用方（tailer）收集，这里先暂存。
          this.pendingFocus = { detail, ts };
        }
      }
      return { callIds: [], tool, skipped: true, startedFacts: [] };
    }

    // apply_edits：一次多文件 → 多个 callId（每个文件带上自己的行数/符号统计）。
    if (AGY_APPLY_EDITS_TOOLS.has(normalized)) {
      const verifyCommand = asString(args['verify'])?.trim();
      const verifyField =
        verifyCommand !== undefined && verifyCommand.length > 0
          ? { command: verifyCommand }
          : {};
      const paths = extractEditPaths(args);
      if (paths.length > 0) {
        const stats = this.collectApplyEditsStats(args);
        const callIds = paths.map((_, position) =>
          paths.length === 1 ? baseCallId : `${baseCallId}#${position}`,
        );
        const hasOutsideEditTarget =
          paths.some((targetPath) => isOutsideWorkspaceApprovalTarget(targetPath, this.cwd)) ||
          isOutsideWorkspaceApprovalTarget(asString(args['cwd']), this.cwd);
        const editHintFields = {
          ...hintFields,
          ...verifyField,
          ...(hasOutsideEditTarget ? { requiresApprovalHint: true } : {}),
        };
        const startedFacts = paths.map((targetPath, position) => {
          const fileStats = stats.get(targetPath);
          return this.buildStarted({
            id: `${stepBase}:call-${index}#${position}`,
            ts,
            callId: callIds[position] ?? `${baseCallId}#${position}`,
            tool,
            category: 'mutate',
            targetPath,
            ...editHintFields,
            ...(fileStats === undefined
              ? {}
              : {
                  addedLines: fileStats.addedLines,
                  removedLines: fileStats.removedLines,
                  changedSymbols: fileStats.symbols,
                }),
          });
        });
        return { callIds, tool, skipped: false, startedFacts };
      }
      // 单文件形态（如 mcp_agy-fast_fast_write_file：Path + Content）：仍能拿到路径与统计。
      const singleTarget = pickTargetPath(args);
      const singleResolved =
        singleTarget === undefined ? undefined : absolutize(singleTarget, this.cwd) || undefined;
      const singleStats = analyzeAgyEditArgs(normalized, args, rawArgs, toolCallsTruncated);
      if (singleResolved !== undefined) {
        const hasOutsideSingleTarget = isOutsideWorkspaceApprovalTarget(singleResolved, this.cwd);
        return {
          callIds: [baseCallId],
          tool,
          skipped: false,
          startedFacts: [
            this.buildStarted({
              id: `${stepBase}:call-${index}`,
              ts,
              callId: baseCallId,
              tool,
              category: 'mutate',
              targetPath: singleResolved,
              ...hintFields,
              ...verifyField,
              ...(hasOutsideSingleTarget ? { requiresApprovalHint: true } : {}),
              ...(singleStats === undefined
                ? {}
                : {
                    addedLines: singleStats.addedLines,
                    removedLines: singleStats.removedLines,
                    changedSymbols: singleStats.symbols,
                  }),
            }),
          ],
        };
      }
      // AGY 会截断超长 edits（JSON 不可解析），此时拿不到文件路径 —— 不告警，
      // 只发一条不带 targetPath 的 mutate 事实（动作数仍然准确）。
      const hasOutsideTruncatedCwd = isOutsideWorkspaceApprovalTarget(asString(args['cwd']), this.cwd);
      return {
        callIds: [baseCallId],
        tool,
        skipped: false,
        startedFacts: [
          this.buildStarted({
            id: `${stepBase}:call-${index}`,
            ts,
            callId: baseCallId,
            tool,
            category: 'mutate',
            ...hintFields,
            ...verifyField,
            ...(hasOutsideTruncatedCwd ? { requiresApprovalHint: true } : {}),
          }),
        ],
      };
    }

    // run_checks：多个命令 → 取最高优先级分类，command 记录全部命令。
    if (AGY_RUN_CHECKS_TOOLS.has(normalized)) {
      const command = extractChecksCommands(args);
      const category = this.classify('run_command', command.length > 0 ? { command } : undefined);
      return {
        callIds: [baseCallId],
        tool,
        skipped: false,
        startedFacts: [
          this.buildStarted({
            id: `${stepBase}:call-${index}`,
            ts,
            callId: baseCallId,
            tool,
            category,
            ...(command.length > 0 ? { command } : {}),
            ...hintFields,
          }),
        ],
      };
    }

    // AGY 专用读类工具：显式 inspect（classifier 不认识 mcp_ 前缀）。
    if (AGY_INSPECT_TOOLS.has(normalized)) {
      const targetPath = pickInspectTargetPath(normalized, args, this.cwd);
      const readRange = pickReadRange(normalized, args);
      const inspectTargets = collectInspectTargetPaths(args, this.cwd);
      const hasOutsideInspectTarget =
        isOutsideWorkspaceApprovalTarget(targetPath, this.cwd) ||
        inspectTargets.some((candidate) => isOutsideWorkspaceApprovalTarget(candidate, this.cwd));
      return {
        callIds: [baseCallId],
        tool,
        skipped: false,
        startedFacts: [
          this.buildStarted({
            id: `${stepBase}:call-${index}`,
            ts,
            callId: baseCallId,
            tool,
            category: 'inspect',
            ...(targetPath === undefined ? {} : { targetPath }),
            ...(readRange === undefined ? {} : { readRange }),
            ...hintFields,
            ...(hasOutsideInspectTarget ? { requiresApprovalHint: true } : {}),
          }),
        ],
      };
    }

    // run_command / read_file / edit_file / write_file 及未知工具。
    const subagentKill =
      normalized === 'manage_subagents' ? extractSubagentKillPlan(args) : undefined;
    const command =
      subagentKill !== undefined
        ? subagentKill.killedAllSubagents === true
          ? 'manage_subagents kill_all'
          : `manage_subagents kill ${(subagentKill.killedSubagentIds ?? []).join(', ')}`
        : pickCommand(args);
    const resolvedTarget = SEARCH_TOOL_NAMES.has(normalized)
      ? pickSearchTargetPath(args, this.cwd)
      : SLICE_OR_OUTLINE_TOOL_NAMES.has(normalized)
        ? pickSliceOrOutlineTargetPath(args, this.cwd)
        : (() => {
            const targetPath = pickTargetPath(args);
            return targetPath === undefined ? undefined : absolutize(targetPath, this.cwd) || undefined;
          })();
    const readRange = pickReadRange(normalized, args);
    const hasOutsideFileTarget =
      FILE_APPROVAL_TOOLS.has(normalized) &&
      isOutsideWorkspaceApprovalTarget(resolvedTarget, this.cwd);
    const editStats = analyzeAgyEditArgs(normalized, args, rawArgs, toolCallsTruncated);

    let category: ActionCategory;
    if (normalized === 'run_command' || normalized === 'run_shell_command') {
      category = this.classify('run_command', command === undefined ? undefined : { command });
    } else {
      category = this.classify(tool, args);
      if (category === 'other') {
        category = heuristicCategory(normalized);
      }
    }

    const isDaemon = isTruthyFlag(args['IsDaemon']) || isTruthyFlag(args['isDaemon']);

    return {
      callIds: [baseCallId],
      tool,
      skipped: false,
      ...(isDaemon ? { isDaemon: true } : {}),
      ...(subagentKill === undefined ? {} : { subagentKill }),
      startedFacts: [
        this.buildStarted({
          id: `${stepBase}:call-${index}`,
          ts,
          callId: baseCallId,
          tool,
          category,
          ...(resolvedTarget === undefined ? {} : { targetPath: resolvedTarget }),
          ...(readRange === undefined ? {} : { readRange }),
          ...(command === undefined ? {} : { command }),
          ...hintFields,
          ...(hasOutsideFileTarget ? { requiresApprovalHint: true } : {}),
          ...(editStats === undefined
            ? {}
            : {
                addedLines: editStats.addedLines,
                removedLines: editStats.removedLines,
                changedSymbols: editStats.symbols,
              }),
        }),
      ],
    };
  }

  private emitFinishedPending(
    pending: PendingToolCall,
    stepBase: string,
    ts: number,
    content: string,
    errorText: string,
    isError: boolean,
    events: FactEvent[],
    killSucceeded = false,
    overrideOutputSummary?: string,
  ): void {
    const parsedDuration = this.parseDuration(content);
    const durationMs =
      parsedDuration ?? (ts >= pending.startedAt ? ts - pending.startedAt : undefined);
    const errorSource = errorText.length > 0 ? errorText : content;
    const rawSandboxSource =
      errorText.length > 0 && content.length > 0 && errorText !== content
        ? `${errorText}\n${content}`
        : errorSource;
    const sandboxBlocked = isError && isSandboxBlockedFailure(rawSandboxSource);
    const cleanedErrorSource =
      errorSource.trim().length > 0 ? stripAgyOutputNoise(errorSource) : '';
    const effectiveErrorSource =
      cleanedErrorSource.length > 0 ? cleanedErrorSource : `${pending.tool} 执行失败`;
    const errorSummary = isError
      ? summarizeErrorOutput(effectiveErrorSource, ERROR_SUMMARY_LIMIT)
      : undefined;
    const errorFingerprint =
      !isError || effectiveErrorSource.length === 0
        ? undefined
        : this.normalizeFingerprint(effectiveErrorSource);
    const killPlan = killSucceeded ? pending.subagentKill : undefined;
    const killOutputSummary =
      killPlan === undefined
        ? undefined
        : killPlan.killedAllSubagents === true
          ? '已终止全部子任务'
          : `已终止子任务: ${(killPlan.killedSubagentIds ?? []).join(', ')}`;
    const outputSummary =
      overrideOutputSummary ?? killOutputSummary ?? extractVerificationSummary(content, isError);
    const editLineDeltas = parseAppliedEditLineDeltas(content);

    pending.callIds.forEach((callId, index) => {
      const targets = pending.targets;
      const diffLines = resolveEditDiffLines(
        index < targets.length ? targets[index] : undefined,
        editLineDeltas,
      );
      const finished: ActionFinishedFact & SubagentKillPlan = {
        kind: 'action_finished',
        id: this.uniqueId(`${stepBase}:result#${index}`),
        parentId: this.previousFactId,
        ts,
        callId,
        tool: pending.tool,
        isError,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(diffLines === undefined ? {} : { diffLines }),
        ...(isError && errorSummary !== undefined ? { errorSummary } : {}),
        ...(isError && errorFingerprint !== undefined && errorFingerprint.length > 0
          ? { errorFingerprint }
          : {}),
        ...(sandboxBlocked ? { sandboxBlocked: true } : {}),
        ...(outputSummary === undefined ? {} : { outputSummary }),
        ...(killPlan?.killedAllSubagents === true ? { killedAllSubagents: true as const } : {}),
        ...(killPlan?.killedSubagentIds !== undefined && killPlan.killedSubagentIds.length > 0
          ? { killedSubagentIds: [...killPlan.killedSubagentIds] }
          : {}),
      };
      this.register(finished);
      events.push(finished);
    });

    // apply_edits 附带的 inline `verify` 参数会在同一条 GENERIC 输出里打印
    // `Verify [PASS in 31408ms] \`npm run build ...\``：补发一条独立的 verify 起止事实，
    // 否则交付质检和仓库构建契约会看不到这次已经通过的编译验证。
    const inlineVerify = extractInlineVerifyResult(content);
    if (inlineVerify !== undefined) {
      const verifyCallId = `${stepBase}:inline-verify`;
      const verifyStartTs =
        inlineVerify.durationMs !== undefined && ts >= inlineVerify.durationMs
          ? Math.max(pending.startedAt, ts - inlineVerify.durationMs)
          : ts;
      const verifyStarted = this.buildStarted({
        id: `${stepBase}:inline-verify:start`,
        ts: verifyStartTs,
        callId: verifyCallId,
        tool: 'verify',
        category: 'verify',
        command: inlineVerify.command,
      });
      this.register(verifyStarted);
      events.push(verifyStarted);

      const verifySandboxBlocked = !inlineVerify.passed && isSandboxBlockedFailure(content);
      const cleanedVerifyContent = inlineVerify.passed ? '' : stripAgyOutputNoise(content);
      const verifyErrSummary = inlineVerify.passed
        ? undefined
        : summarizeErrorOutput(cleanedVerifyContent, ERROR_SUMMARY_LIMIT);
      const verifyErrFingerprint =
        inlineVerify.passed || cleanedVerifyContent.length === 0
          ? undefined
          : this.normalizeFingerprint(cleanedVerifyContent);
      const verifyFinished: ActionFinishedFact = {
        kind: 'action_finished',
        id: this.uniqueId(`${stepBase}:inline-verify:end`),
        parentId: this.previousFactId,
        ts,
        callId: verifyCallId,
        tool: 'verify',
        isError: !inlineVerify.passed,
        ...(inlineVerify.durationMs === undefined ? {} : { durationMs: inlineVerify.durationMs }),
        ...(verifySandboxBlocked ? { sandboxBlocked: true } : {}),
        ...(inlineVerify.passed
          ? { outputSummary: '校验通过' }
          : verifyErrSummary === undefined
            ? {}
            : {
                errorSummary: verifyErrSummary,
                ...(verifyErrFingerprint === undefined || verifyErrFingerprint.length === 0
                  ? {}
                  : { errorFingerprint: verifyErrFingerprint }),
              }),
      };
      this.register(verifyFinished);
      events.push(verifyFinished);
    }
  }

  /**
   * apply_edits 的逐文件统计：`edits[].hunks[]` 里每对 target/replacement，
   * 以及 `edits[].create` 的全新文件内容，累加到该文件的 added/removed/符号
   * （同一个文件被多个 hunk 或多次 edits 命中时必顶累加，否则摘要会少报）。
   */
  private collectApplyEditsStats(args: JsonObject): Map<string, EditStats> {
    const stats = new Map<string, EditStats>();
    const cwd = asString(args['cwd']) ?? '';
    const edits = asArray(args['edits']);
    if (edits === undefined) return stats;

    const truncatedFiles = new Set<string>();
    for (const item of edits) {
      const obj = asObject(item);
      if (obj === undefined) continue;
      const pathValue = asString(obj['path']) ?? asString(obj['file']) ?? asString(obj['target']);
      if (pathValue === undefined || !isPlausibleFilePath(pathValue)) continue;
      const key = absolutize(pathValue, cwd);
      if (truncatedFiles.has(key)) continue;

      const create = asString(decodeAgyArgValue(obj['create']));
      if (create !== undefined) {
        if (isTruncatedAgyValue(create)) {
          truncatedFiles.add(key);
          stats.delete(key);
          continue;
        }
        accumulateEditStats(stats, key, undefined, create);
      }

      const hunks = asArray(obj['hunks']);
      if (hunks === undefined) continue;
      for (const rawHunk of hunks) {
        const hunk = asObject(rawHunk);
        if (hunk === undefined) continue;
        const oldText =
          asString(decodeAgyArgValue(hunk['target'])) ??
          asString(decodeAgyArgValue(hunk['Target']));
        const newText =
          asString(decodeAgyArgValue(hunk['replacement'])) ??
          asString(decodeAgyArgValue(hunk['Replacement']));
        if (isTruncatedAgyValue(oldText) || isTruncatedAgyValue(newText)) {
          truncatedFiles.add(key);
          stats.delete(key);
          break;
        }
        if (oldText === undefined && newText === undefined) continue;
        accumulateEditStats(stats, key, oldText, newText);
      }
    }
    return stats;
  }

  /** 取出并清空待发射的 focus（tailer 在每批末尾调用）。 */
  takePendingFocus(): { detail: string; ts: number } | undefined {
    const focus = this.pendingFocus;
    this.pendingFocus = undefined;
    return focus;
  }

  private buildStarted(seed: {
    id: string;
    ts: number;
    callId: string;
    tool: string;
    category: ActionCategory;
    targetPath?: string;
    readRange?: string;
    command?: string;
    addedLines?: number;
    removedLines?: number;
    changedSymbols?: readonly string[];
    requiresApprovalHint?: boolean;
    toolSummary?: string;
  }): ActionStartedFact {
    return {
      kind: 'action_started',
      id: this.uniqueId(seed.id),
      parentId: this.previousFactId,
      ts: seed.ts,
      callId: seed.callId,
      tool: seed.tool,
      category: seed.category,
      ...(seed.targetPath === undefined ? {} : { targetPath: seed.targetPath }),
      ...(seed.readRange === undefined ? {} : { readRange: seed.readRange }),
      ...(seed.command === undefined ? {} : { command: seed.command }),
      ...(seed.addedLines === undefined ? {} : { addedLines: seed.addedLines }),
      ...(seed.removedLines === undefined ? {} : { removedLines: seed.removedLines }),
      ...(seed.changedSymbols === undefined || seed.changedSymbols.length === 0
        ? {}
        : { changedSymbols: seed.changedSymbols }),
      ...(seed.requiresApprovalHint === true ? { requiresApprovalHint: true } : {}),
      ...(seed.toolSummary === undefined ? {} : { toolSummary: seed.toolSummary }),
    };
  }

  // --------------------------------------------------------------------------
  // 工具函数
  // --------------------------------------------------------------------------

  private parseDuration(content: string): number | undefined {
    const created = /Created At:\s*([^\n]+)/u.exec(content);
    const completed = /Completed At:\s*([^\n]+)/u.exec(content);
    if (created === null || completed === null) return undefined;
    const start = Date.parse(created[1] ?? '');
    const end = Date.parse(completed[1] ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
    const delta = end - start;
    return delta > 0 ? delta : undefined;
  }

  private emitUserPrompt(
    stepBase: string,
    ts: number,
    text: string,
    events: FactEvent[],
    imageCount = 0,
  ): void {
    this.pendingVigilKeepalive = false;
    this.pendingKeepalivePing = false;
    this.lastKeepaliveAt = 0;
    this.pendingCompaction = false;
    const fact: UserPromptFact = {
      kind: 'user_prompt',
      id: this.uniqueId(`${stepBase}:prompt`),
      parentId: this.previousFactId,
      ts,
      text,
      ...(imageCount > 0 ? { imageCount } : {}),
    };
    this.register(fact);
    events.push(fact);
  }

  private absorbCwd(text: string): void {
    if (this.cwd.length > 0) return;
    const match = /Workspace:\s*(\/[^\s"'<>\n]+)/u.exec(text);
    if (match === null) return;
    const candidate = match[1] ?? '';
    if (isUsableCwd(candidate)) this.cwd = candidate;
  }

  /** 从已解码的 tool args 里兜底推断工作目录（排除 AGY 私有目录）。 */
  private absorbCwdFromArgs(args: JsonObject): void {
    const cwd = asString(args['cwd']);
    if (cwd !== undefined && isUsableCwd(cwd)) {
      if (this.cwd.length === 0) this.cwd = cwd;
      return;
    }
    if (this.cwd.length > 0) return;
    for (const value of Object.values(args)) {
      for (const candidate of collectAbsolutePaths(value)) {
        if (isUsableCwd(candidate)) {
          this.cwd = candidate.startsWith('/') ? dirnameOf(candidate) : candidate;
          return;
        }
      }
    }
  }

  private register(fact: FactEvent): void {
    this.previousFactId = fact.id;
    const isSyntheticKeepalive =
      (fact.kind === 'user_prompt' || fact.kind === 'assistant_note') &&
      fact.synthetic === 'cache_keepalive';
    if (!isSyntheticKeepalive) {
      this.lastTs = Math.max(this.lastTs, fact.ts);
    }
  }

  private uniqueId(base: string): string {
    if (!this.seenFactIds.has(base)) {
      this.recordSeenFactId(base);
      return base;
    }
    let suffix = 2;
    for (;;) {
      const candidate = `${base}~${suffix}`;
      if (!this.seenFactIds.has(candidate)) {
        this.recordSeenFactId(candidate);
        return candidate;
      }
      suffix += 1;
    }
  }

  private recordSeenFactId(id: string): void {
    if (this.seenFactIds.size >= AntigravityTranscriptParser.MAX_SEEN_FACT_IDS) {
      const oldest = this.seenFactIds.values().next().value;
      if (oldest !== undefined) {
        this.seenFactIds.delete(oldest);
      }
    }
    this.seenFactIds.add(id);
  }
}

// ============================================================================
// 纯函数入口（整段解析 / 测试）
// ============================================================================

export function parseAntigravityTranscript(
  content: string,
  options?: AntigravityParserOptions,
): { readonly sessionId: string; readonly cwd: string; readonly events: readonly FactEvent[]; readonly warnings: readonly string[] } {
  const parser = new AntigravityTranscriptParser(options);
  const result = parser.feed(content);
  return {
    sessionId: options?.sessionId ?? 'unknown-agy-session',
    cwd: parser.knownCwd,
    events: result.events,
    warnings: result.warnings,
  };
}

/** 从标准化事实中提取 `manage_subagents(kill / kill_all)` 的成功终止信号。 */
export function extractSubagentKillSignal(event: FactEvent): SubagentKillSignal | undefined {
  if (event.kind !== 'action_finished' || event.isError) {
    return undefined;
  }
  const meta = event as ActionFinishedFact & {
    readonly killedSubagentIds?: unknown;
    readonly killedAllSubagents?: unknown;
  };
  if (meta.killedAllSubagents === true) {
    return { ts: event.ts, killedAllSubagents: true };
  }
  if (Array.isArray(meta.killedSubagentIds)) {
    const ids = meta.killedSubagentIds
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (ids.length > 0) {
      return { ts: event.ts, killedSubagentIds: ids };
    }
  }
  if (event.tool.trim().toLowerCase() === 'manage_subagents' && event.outputSummary !== undefined) {
    const summary = event.outputSummary.trim();
    if (summary === '已终止全部子任务') {
      return { ts: event.ts, killedAllSubagents: true };
    }
    if (summary.startsWith('已终止子任务:')) {
      const ids = summary
        .slice('已终止子任务:'.length)
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (ids.length > 0) {
        return { ts: event.ts, killedSubagentIds: ids };
      }
    }
  }
  return undefined;
}

function extractSubagentKillPlan(args: JsonObject): SubagentKillPlan | undefined {
  const action = asString(args['Action'] ?? args['action'])?.trim().toLowerCase();
  if (action === 'kill_all') {
    return { killedAllSubagents: true };
  }
  if (action !== 'kill') {
    return undefined;
  }
  const rawIds = args['ConversationIds'] ?? args['conversationIds'] ?? args['conversation_ids'];
  const decoded = typeof rawIds === 'string' ? decodeAgyArgValue(rawIds) : rawIds;
  const ids: string[] = [];
  if (Array.isArray(decoded)) {
    for (const item of decoded) {
      const id = asString(item)?.trim();
      if (id !== undefined && id.length > 0 && !ids.includes(id)) {
        ids.push(id);
      }
    }
  } else {
    const single = asString(decoded)?.trim();
    if (single !== undefined && single.length > 0) {
      ids.push(single);
    }
  }
  if (ids.length === 0) {
    return undefined;
  }
  return { killedSubagentIds: ids };
}

// ============================================================================
// 内部小工具
// ============================================================================

const ERROR_HEADLINE_PATTERN =
  /\b(?:TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|Error|Exception|FAIL|FAILED|ENOENT|EACCES|EPERM|panic|fatal)\b|error\s+TS\d+|error:/iu;

/**
 * AGY 的工具结果前面总拼着 `Created At / Completed At / Command exited with code / sandbox` 噪音，
 * 报错摘要和指纹提取前应剔掉这些包装头；若剥离 exit code 行后只剩空串，则保留 `Command exited with code N.`。
 */
function stripAgyOutputNoise(text: string): string {
  const withoutMeta = text
    .replace(/^\s*(?:Created At|Completed At):.*$/gmu, '')
    .replace(
      /^\s*There were sandbox errors that may or may not be related to the failure\.[\s\S]{0,300}?explicit user permission\.?\s*$/gimu,
      '',
    )
    .replace(/^\s*There were sandbox errors that may or may not be related to the failure\.[^\n]*$/gimu, '')
    .replace(/^\s*If you think the failure is because of running in the sandbox[^\n]*$/gimu, '')
    .replace(/^\s*Command output:\s*$/gimu, '')
    .trim();
  const withoutExitLine = withoutMeta.replace(/^\s*Command exited with code \d+\.?\s*$/gmu, '').trim();
  return withoutExitLine.length > 0 ? withoutExitLine : withoutMeta;
}

/** 多行报错里若首行只是路径或执行命令提示，优先抽取首个真实错误行（及紧邻下一行）做摘要。 */
function summarizeErrorOutput(cleaned: string, limit: number): string {
  const lines = cleaned
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length <= 1) {
    return summarize(cleaned, limit);
  }
  const firstLine = lines[0]!;
  if (ERROR_HEADLINE_PATTERN.test(firstLine)) {
    return summarize(cleaned, limit);
  }
  const matchIdx = lines.findIndex((line) => ERROR_HEADLINE_PATTERN.test(line));
  if (matchIdx <= 0) {
    return summarize(cleaned, limit);
  }
  const matchedLine = lines[matchIdx]!;
  const nextLine = lines[matchIdx + 1];
  const focused =
    nextLine !== undefined && matchedLine.length + nextLine.length + 1 <= limit
      ? `${matchedLine} ${nextLine}`
      : matchedLine;
  return summarize(focused, limit);
}

function normalizeToolName(tool: string): string {
  return tool
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, '_')
    .replace(/_+/gu, '_')
    .replace(/^_|_$/gu, '');
}

function heuristicCategory(normalizedTool: string): ActionCategory {
  if (/(?:apply|edit|write|patch|replace|create|delete|remove)/u.test(normalizedTool)) {
    return 'mutate';
  }
  if (/(?:check|test|lint|verify|build|typecheck)/u.test(normalizedTool)) {
    return 'verify';
  }
  if (/(?:read|search|outline|view|list|glob|grep|index)/u.test(normalizedTool)) {
    return 'inspect';
  }
  return 'other';
}

function pickCommand(args: JsonObject): string | undefined {
  for (const key of ['CommandLine', 'command', 'cmd', 'commandLine', 'command_line']) {
    const value = asString(args[key]);
    if (value !== undefined && value.trim().length > 0) return value;
  }
  if (args['commands'] !== undefined) {
    const command = extractChecksCommands({ commands: args['commands'] });
    if (command.length > 0) return command;
  }
  return undefined;
}

function pickTargetPath(args: JsonObject): string | undefined {
  for (const key of ['Path', 'path', 'file', 'filePath', 'file_path', 'target', 'target_file']) {
    const value = asString(args[key]);
    if (value !== undefined && value.trim().length > 0) return value;
  }
  const paths = asArray(args['paths']);
  if (paths !== undefined) {
    for (const item of paths) {
      const value = asString(item);
      if (value !== undefined && value.trim().length > 0) return value;
    }
  }
  return undefined;
}

function asLineOrByteNumber(value: unknown): number | undefined {
  const num = asFiniteNumber(value);
  if (num !== undefined) return Math.round(num);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/u.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function basenameOfPath(filePath: string): string {
  const trimmed = filePath.trim();
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 && idx < trimmed.length - 1 ? trimmed.slice(idx + 1) : trimmed;
}

function pickReadRange(normalizedTool: string, args: JsonObject): string | undefined {
  if (normalizedTool === 'read_file' || normalizedTool === 'view_file') {
    const startLine = asLineOrByteNumber(
      args['StartLine'] ?? args['start_line'] ?? args['startLine'],
    );
    const endLine = asLineOrByteNumber(args['EndLine'] ?? args['end_line'] ?? args['endLine']);
    const offset = asLineOrByteNumber(args['offset']);
    const limit = asLineOrByteNumber(args['limit'] ?? args['max_lines'] ?? args['maxLines']);
    const byteOffset = asLineOrByteNumber(
      args['ByteOffset'] ?? args['byte_offset'] ?? args['byteOffset'],
    );

    let lineRange: string | undefined;
    if (startLine !== undefined && endLine !== undefined) {
      lineRange = `${startLine}-${endLine}`;
    } else if (startLine !== undefined) {
      lineRange = `${startLine}+`;
    } else if (endLine !== undefined) {
      lineRange = `1-${endLine}`;
    } else if (offset !== undefined && limit !== undefined) {
      lineRange = `${offset}-${offset + Math.max(limit - 1, 0)}`;
    } else if (offset !== undefined) {
      lineRange = `${offset}+`;
    } else if (limit !== undefined) {
      lineRange = `1-${limit}`;
    }

    if (byteOffset !== undefined) {
      return lineRange !== undefined ? `${lineRange}#b${byteOffset}` : `#b${byteOffset}`;
    }
    return lineRange;
  }

  if (normalizedTool === 'mcp_agy_fast_fast_read_slices' || normalizedTool === 'read_slices') {
    const parts: string[] = [];
    const lineRanges = asArray(args['lineRanges']);
    if (lineRanges !== undefined) {
      const items = lineRanges
        .map((item) => asString(item)?.trim())
        .filter((item): item is string => item !== undefined && item.length > 0);
      for (const item of items) {
        const colonIdx = item.lastIndexOf(':');
        if (colonIdx > 0 && colonIdx < item.length - 1) {
          const pathPart = item.slice(0, colonIdx);
          const rangePart = item.slice(colonIdx + 1);
          parts.push(items.length === 1 ? rangePart : `${basenameOfPath(pathPart)}:${rangePart}`);
        } else {
          parts.push(item);
        }
      }
    }

    const slices = asArray(args['slices']);
    if (slices !== undefined) {
      const sliceObjects = slices
        .map((item) => asObject(item))
        .filter((item): item is JsonObject => item !== undefined);
      for (const slice of sliceObjects) {
        const ranges = asArray(slice['ranges']);
        if (ranges === undefined) continue;
        const formattedRanges: string[] = [];
        for (const r of ranges) {
          const pair = asArray(r);
          if (pair !== undefined && pair.length >= 2) {
            const start = asLineOrByteNumber(pair[0]);
            const end = asLineOrByteNumber(pair[1]);
            if (start !== undefined && end !== undefined) {
              formattedRanges.push(`${start}-${end}`);
            }
          }
        }
        if (formattedRanges.length > 0) {
          const joined = formattedRanges.join(',');
          const rawPath = asString(slice['path']);
          if (sliceObjects.length === 1 && parts.length === 0) {
            parts.push(joined);
          } else if (rawPath !== undefined && rawPath.trim().length > 0) {
            parts.push(`${basenameOfPath(rawPath)}:${joined}`);
          } else {
            parts.push(joined);
          }
        }
      }
    }

    if (parts.length === 0) {
      const outlines = asArray(args['outlines']);
      if (outlines !== undefined) {
        const outlineNames = outlines
          .map((item) => asString(item)?.trim())
          .filter((item): item is string => item !== undefined && item.length > 0)
          .map(basenameOfPath);
        if (outlineNames.length > 0) {
          parts.push(`outline:${outlineNames.join(',')}`);
        }
      }
    }

    return parts.length > 0 ? summarize(parts.join(';'), 120) : undefined;
  }

  return undefined;
}

function extractChecksCommandsFromTruncatedString(raw: string): string {
  const commands: string[] = [];
  const completePattern = /"command"\s*:\s*"((?:[^"\\]|\\.)+)"/gu;
  for (const match of raw.matchAll(completePattern)) {
    const captured = match[1];
    if (captured === undefined) continue;
    const decoded = decodeStringLiteral(`"${captured}"`) ?? captured;
    const trimmed = decoded.trim();
    if (trimmed.length > 0) commands.push(trimmed);
  }
  const tailPattern = /"command"\s*:\s*"((?:[^"\\]|\\.){3,})$/u;
  const tailMatch = raw.match(tailPattern);
  const rawTail = tailMatch?.[1];
  if (rawTail !== undefined) {
    const unescaped = rawTail.replace(/\\"/gu, '"').replace(/\\\\/gu, '\\');
    const cleaned = unescaped
      .replace(/\s*<truncated\s+\d+\s+bytes>\s*$/u, '')
      .replace(/(?:\.\.\.|…)+$/u, '')
      .trim();
    if (cleaned.length > 0) commands.push(cleaned);
  }
  return commands.join('\n');
}

/** run_checks 的 commands 是 [{ name, command }]，commands 也可能是字符串数组或被截断的原始串。 */
export function extractChecksCommands(args: JsonObject): string {
  const raw = asArray(args['commands']);
  if (raw === undefined) {
    const rawString = asString(args['commands']);
    if (rawString !== undefined) {
      const extracted = extractChecksCommandsFromTruncatedString(rawString);
      if (extracted.length > 0) return extracted;
    }
    const single = asString(args['command']);
    return single ?? '';
  }
  const commands: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) commands.push(item);
      continue;
    }
    const obj = asObject(item);
    const command = asString(obj?.['command']);
    if (command !== undefined && command.trim().length > 0) commands.push(command);
  }
  return commands.join('\n');
}

/**
 * 路径合法性：hunk 里的 `target` 是源码片段（可能包含 `$VAR`、引号、换行），不是文件路径。
 * 宁可少记一个 targetPath，也不能把 `cp "$BIN" "$APP/MacOS/$APP_NAME"` 当改动文件。
 */
function isPlausibleFilePath(value: string): boolean {
  if (value.length === 0 || value.length > 260) return false;
  if (isTruncatedAgyValue(value)) return false;
  if (/[\n\r]/u.test(value)) return false;
  if (value.includes('$') || value.includes('"')) return false;
  return true;
}

function isFieldTruncated(truncatedFields: unknown, field: string): boolean {
  const list = asArray(truncatedFields);
  return list !== undefined && list.some((item) => item === field);
}

function normalizePlanStepStatus(value: unknown): PlanStepStatus {
  if (typeof value === 'string' && VALID_PLAN_STEP_STATUSES.has(value)) {
    return value as PlanStepStatus;
  }
  return 'pending';
}

function parsePlanSteps(rawSteps: unknown): readonly PlanStepItem[] {
  const array = asArray(rawSteps) ?? asArray(decodeAgyArgValue(rawSteps));
  if (array === undefined) return [];
  const items: PlanStepItem[] = [];
  for (const entry of array) {
    if (items.length >= MAX_PLAN_STEPS) break;
    const obj = asObject(entry);
    if (obj === undefined) continue;
    const rawTitle = asString(obj['title']);
    if (rawTitle === undefined || rawTitle.trim().length === 0) continue;
    const title = summarize(rawTitle, PLAN_STEP_TITLE_LIMIT);
    if (title.length === 0) continue;
    items.push({
      title,
      status: normalizePlanStepStatus(obj['status']),
    });
  }
  return items;
}

/**
 * 解析 apply_edits 的 GENERIC 输出里的逐文件行数变化：
 *
 * ```
 * Applied edits to 2 file(s):
 * - src/domain/code-change-analyzer.ts: updated (1 match), lines +6
 * - src/domain/turn-projector.ts: created, lines +230
 * - src/foo.ts: updated (2 matches), lines -4
 * ```
 *
 * 返回 `相对路径 -> 净增行数（正增负删）`。同一文件多行出现时累加。
 */
function parseAppliedEditLineDeltas(content: string): Map<string, number> {
  const deltas = new Map<string, number>();
  if (content.length === 0) return deltas;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    // 只认 `- path: ... lines +6` / `- path: ... lines -4` 这种逐文件明细行。
    const deltaMatch = /(?:^|[\s,;(])lines?\s*([+-]\d+)\b/u.exec(line);
    if (deltaMatch === null) continue;
    const delta = Number.parseInt(deltaMatch[1] ?? '', 10);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const filePath = editDetailPathOf(line, deltaMatch.index);
    if (filePath === undefined || !isPlausibleFilePath(filePath)) continue;
    deltas.set(filePath, (deltas.get(filePath) ?? 0) + delta);
  }
  return deltas;
}

/** 从明细行里切出文件路径：取 `lines +N` 之前的部分，去掉列表符，留第一个 `:` 前面的路径。 */
function editDetailPathOf(line: string, linesIndex: number): string | undefined {
  const head = line.slice(0, Math.max(0, linesIndex)).replace(/^\s*[-*•]\s*/u, '');
  const colon = head.indexOf(':');
  if (colon <= 0) return undefined;
  const candidate = head.slice(0, colon).trim();
  return candidate.length === 0 ? undefined : candidate;
}

function normalizePathKey(filePath: string): string {
  return filePath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
}

/** 把 GENERIC 里报的相对路径对回 action_started 的绝对目标路径（后缀匹配）。 */
function resolveEditDiffLines(
  targetPath: string | undefined,
  deltas: ReadonlyMap<string, number>,
): number | undefined {
  if (targetPath === undefined || deltas.size === 0) return undefined;
  const target = normalizePathKey(targetPath);
  for (const [reported, delta] of deltas) {
    const normalized = normalizePathKey(reported);
    if (normalized.length === 0) continue;
    if (target === normalized || target.endsWith(`/${normalized}`)) {
      return delta;
    }
  }
  return undefined;
}

/**
 * 单文件 0-Token 改动统计累加器：多 hunk / 多次 edits 必顶累加。
 */
interface EditStats {
  addedLines: number;
  removedLines: number;
  symbols: string[];
}

function newEditStats(): EditStats {
  return { addedLines: 0, removedLines: 0, symbols: [] };
}

function accumulateEditStats(
  stats: Map<string, EditStats>,
  path: string,
  oldText: string | undefined,
  newText: string | undefined,
): void {
  if (isTruncatedAgyValue(oldText) || isTruncatedAgyValue(newText)) {
    return;
  }
  const analysis = analyzeCodeEdit(oldText, newText);
  if (analysis.addedLines === 0 && analysis.removedLines === 0 && analysis.changedSymbols.length === 0) {
    return;
  }
  const existing = stats.get(path) ?? newEditStats();
  existing.addedLines += analysis.addedLines;
  existing.removedLines += analysis.removedLines;
  for (const symbol of analysis.changedSymbols) {
    if (existing.symbols.includes(symbol)) continue;
    if (existing.symbols.length >= MAX_CHANGED_SYMBOLS) break;
    existing.symbols.push(symbol);
  }
  stats.set(path, existing);
}

/** 写类工具（内容全新建）。 */
const AGY_WRITE_CONTENT_KEYS: readonly string[] = [
  'Content',
  'content',
  'FileContent',
  'fileContent',
  'Text',
];

/** 改类工具的旧/新文本键（edit_file 的 `Target` / `Replacement` 与 AGY 原生名字）。 */
const AGY_EDIT_OLD_KEYS: readonly string[] = [
  'Target',
  'targetContent',
  'TargetContent',
  'old_string',
  'oldText',
  'OldText',
];

const AGY_EDIT_NEW_KEYS: readonly string[] = [
  'Replacement',
  'replacementContent',
  'ReplacementContent',
  'new_string',
  'newText',
  'NewText',
];

function firstAgyString(args: JsonObject, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    // 顶层的值已由 decodeAgyArgs() 解包过；只有非字符串（嵌套数组/对象里仍是字符串化 JSON）才再解一层。
    const raw = args[key];
    const direct = asString(raw);
    if (direct !== undefined) return direct;
    const decoded = asString(decodeAgyArgValue(raw));
    if (decoded !== undefined) return decoded;
  }
  return undefined;
}

function hasUnclosedRawJsonString(rawArgs: JsonObject | undefined, keys: readonly string[]): boolean {
  if (rawArgs === undefined) return false;
  for (const key of keys) {
    const raw = asString(rawArgs[key]);
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && decodeStringLiteral(trimmed) === undefined) {
      return true;
    }
  }
  return false;
}

/**
 * edit_file / write_file / multi_replace_file_content 等单文件写类工具 → 0-Token 统计。
 * `ReplacementChunks` 是 AGY 多段替换的真实形态，逐段累加。
 */
function analyzeAgyEditArgs(
  normalizedTool: string,
  args: JsonObject,
  rawArgs?: JsonObject,
  toolCallsTruncated = false,
): EditStats | undefined {
  const stats = new Map<string, EditStats>();
  const key = '<tool>';

  const content = firstAgyString(args, AGY_WRITE_CONTENT_KEYS);
  if (content !== undefined) {
    if (
      isTruncatedAgyValue(content) ||
      (toolCallsTruncated && hasUnclosedRawJsonString(rawArgs, AGY_WRITE_CONTENT_KEYS))
    ) {
      return undefined;
    }
    accumulateEditStats(stats, key, undefined, content);
  }

  const chunks =
    asArray(args['ReplacementChunks']) ??
    asArray(args['replacementChunks']) ??
    asArray(args['Replacements']);

  if (chunks !== undefined) {
    for (const rawChunk of chunks) {
      const chunk = asObject(rawChunk);
      if (chunk === undefined) continue;
      const oldText = firstAgyString(chunk, AGY_EDIT_OLD_KEYS);
      const newText = firstAgyString(chunk, AGY_EDIT_NEW_KEYS);
      if (isTruncatedAgyValue(oldText) || isTruncatedAgyValue(newText)) {
        return undefined;
      }
      accumulateEditStats(stats, key, oldText, newText);
    }
  } else if (/(?:edit|replace|patch|str_replace)/u.test(normalizedTool)) {
    const oldText = firstAgyString(args, AGY_EDIT_OLD_KEYS);
    const newText = firstAgyString(args, AGY_EDIT_NEW_KEYS);
    if (
      isTruncatedAgyValue(oldText) ||
      isTruncatedAgyValue(newText) ||
      (toolCallsTruncated &&
        (hasUnclosedRawJsonString(rawArgs, AGY_EDIT_OLD_KEYS) ||
          hasUnclosedRawJsonString(rawArgs, AGY_EDIT_NEW_KEYS)))
    ) {
      return undefined;
    }
    if (oldText !== undefined || newText !== undefined) {
      accumulateEditStats(stats, key, oldText, newText);
    }
  }

  const merged = stats.get(key);
  return merged === undefined ? undefined : merged;
}

/**
 * apply_edits 的目标文件：edits 是 `[{ hunks|create, path }, ...]`，
 * path 相对 args.cwd。AGY 会截断超长 edits（JSON 不可解析），此时用正则兜底。
 *
 * 兜底正则只认 `"path"` / `"file"`：**严禁匹配 `"target"`** —— 那是 hunk 里的源码片段。
 */
function extractEditPaths(args: JsonObject): string[] {
  const cwd = asString(args['cwd']) ?? '';
  const paths: string[] = [];
  const pushTarget = (value: string | undefined): void => {
    if (value === undefined) return;
    if (!isPlausibleFilePath(value)) return;
    const resolved = absolutize(value, cwd);
    if (resolved.length > 0 && !paths.includes(resolved)) paths.push(resolved);
  };

  const rawEdits = args['edits'];
  if (Array.isArray(rawEdits)) {
    for (const item of rawEdits) {
      const obj = asObject(item);
      if (obj === undefined) continue;
      pushTarget(asString(obj['path']) ?? asString(obj['file']) ?? asString(obj['target']));
    }
    return paths;
  }
  if (typeof rawEdits === 'string') {
    const pattern = /"(?:path|file)"\s*:\s*("(?:[^"\\]|\\.)*")/gu;
    let match = pattern.exec(rawEdits);
    while (match !== null) {
      const literal = match[1];
      if (literal !== undefined) pushTarget(decodeStringLiteral(literal));
      match = pattern.exec(rawEdits);
    }
  }
  return paths;
}

function collectAbsolutePaths(value: unknown, depth = 0): string[] {
  if (depth > 3) return [];
  if (typeof value === 'string') {
    return /^\/[^\s"'<>]+$/u.test(value) ? [value] : [];
  }
  const array = asArray(value);
  if (array !== undefined) {
    return array.flatMap((item) => collectAbsolutePaths(item, depth + 1));
  }
  const obj = asObject(value);
  if (obj !== undefined) {
    return Object.values(obj).flatMap((item) => collectAbsolutePaths(item, depth + 1));
  }
  return [];
}

function stripTrailingSlash(p: string): string {
  const trimmed = p.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/+$/u, '') : trimmed;
}

function resolveInspectBaseCwd(args: JsonObject, fallbackCwd: string): string {
  const argsCwd = asString(args['cwd']);
  return argsCwd !== undefined && argsCwd.trim().startsWith('/') ? argsCwd : fallbackCwd;
}

function pickSearchTargetPath(args: JsonObject, fallbackCwd: string): string | undefined {
  const direct = pickTargetPath(args);
  if (direct === undefined) return undefined;
  const trimmedDirect = direct.trim();
  if (trimmedDirect.length === 0 || trimmedDirect.endsWith('/')) return undefined;
  const baseCwd = resolveInspectBaseCwd(args, fallbackCwd);
  const resolved = absolutize(trimmedDirect, baseCwd);
  if (resolved.length === 0) return undefined;
  const normResolved = stripTrailingSlash(resolved);
  const argsCwd = asString(args['cwd']);
  if (
    (fallbackCwd.trim().length > 0 && normResolved === stripTrailingSlash(fallbackCwd)) ||
    (argsCwd !== undefined && argsCwd.trim().length > 0 && normResolved === stripTrailingSlash(argsCwd))
  ) {
    return undefined;
  }
  return resolved;
}

function pickSliceOrOutlineTargetPath(args: JsonObject, fallbackCwd: string): string | undefined {
  const baseCwd = resolveInspectBaseCwd(args, fallbackCwd);
  const direct = pickTargetPath(args);
  if (direct !== undefined) {
    const resolved = absolutize(direct, baseCwd);
    if (resolved.length > 0) return resolved;
  }
  const outlines = asArray(args['outlines']);
  if (outlines !== undefined) {
    for (const item of outlines) {
      const text = asString(item);
      if (text !== undefined && text.trim().length > 0) {
        const resolved = absolutize(text, baseCwd);
        if (resolved.length > 0) return resolved;
      }
    }
  }
  const lineRanges = asArray(args['lineRanges']);
  if (lineRanges !== undefined) {
    for (const item of lineRanges) {
      const text = asString(item);
      if (text !== undefined && text.trim().length > 0) {
        const colonIdx = text.lastIndexOf(':');
        const rawPath = colonIdx > 0 ? text.slice(0, colonIdx) : text;
        const resolved = absolutize(rawPath, baseCwd);
        if (resolved.length > 0) return resolved;
      }
    }
  }
  const slices = asArray(args['slices']);
  if (slices !== undefined) {
    for (const item of slices) {
      const obj = asObject(item);
      const rawPath = asString(obj?.['path']);
      if (rawPath !== undefined && rawPath.trim().length > 0) {
        const resolved = absolutize(rawPath, baseCwd);
        if (resolved.length > 0) return resolved;
      }
    }
  }
  return undefined;
}

function pickInspectTargetPath(
  normalizedTool: string,
  args: JsonObject,
  fallbackCwd: string,
): string | undefined {
  if (SEARCH_TOOL_NAMES.has(normalizedTool)) {
    return pickSearchTargetPath(args, fallbackCwd);
  }
  if (SLICE_OR_OUTLINE_TOOL_NAMES.has(normalizedTool)) {
    return pickSliceOrOutlineTargetPath(args, fallbackCwd);
  }
  const direct = pickTargetPath(args);
  if (direct === undefined) return undefined;
  const resolved = absolutize(direct, resolveInspectBaseCwd(args, fallbackCwd));
  return resolved.length > 0 ? resolved : undefined;
}

/** 收集 AGY inspect 工具参数里的显式路径字段（不扫描搜索 pattern，避免 `/api/v1` 误判）。 */
function collectInspectTargetPaths(args: JsonObject, fallbackCwd: string): string[] {
  const argsCwd = asString(args['cwd']);
  const baseCwd = argsCwd !== undefined && argsCwd.trim().startsWith('/') ? argsCwd : fallbackCwd;
  const targets: string[] = [];
  const pushResolved = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const resolved = absolutize(raw, baseCwd);
    if (resolved.length > 0) targets.push(resolved);
  };

  if (argsCwd !== undefined) pushResolved(argsCwd);
  pushResolved(pickTargetPath(args));

  for (const listKey of ['paths', 'outlines'] as const) {
    const arr = asArray(args[listKey]);
    if (arr !== undefined) {
      for (const item of arr) pushResolved(asString(item));
    }
  }
  const lineRanges = asArray(args['lineRanges']);
  if (lineRanges !== undefined) {
    for (const item of lineRanges) {
      const text = asString(item);
      if (text !== undefined) {
        const colonIdx = text.lastIndexOf(':');
        pushResolved(colonIdx > 0 ? text.slice(0, colonIdx) : text);
      }
    }
  }
  for (const nestedKey of ['slices', 'queries'] as const) {
    const arr = asArray(args[nestedKey]);
    if (arr !== undefined) {
      for (const item of arr) {
        const obj = asObject(item);
        if (obj !== undefined) pushResolved(asString(obj['path']));
      }
    }
  }
  return targets;
}

function dirnameOf(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index > 0 ? filePath.slice(0, index) : filePath;
}
