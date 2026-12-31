// ============================================================================
// Pi v3 JSONL → canonical FactEvent[] 适配器（入站端口的纯解析内核）
//
// 设计要点：
// 1. Pi v3 会话文件是「树形 append-only 日志」：每行带 id / parentId，
//    文件末尾追加新节点。必须从最后一个节点（leaf）沿 parentId 回溯重建
//    active branch，过滤掉被废弃的旧分支。
// 2. 容错优先：任何单行损坏、父子断链、未知 entry type 都只记 warnings，
//    绝不抛异常，保证「零模型底线可用」。
// 3. 动作分类与错误指纹归一是确定性领域能力，由调用方注入（Track A 的
//    action-classifier）；未注入时使用本文件内的轻量确定性回退实现，
//    以避免适配器对尚未落地的领域文件产生编译期依赖。
// ============================================================================

import type { CodeEditAnalysis } from '../../domain/code-change-analyzer.js';
import {
  analyzeCodeEdit,
  extractVerificationSummary,
} from '../../domain/code-change-analyzer.js';
import type {
  ActionCategory,
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  BranchSwitchedFact,
  CompactionFact,
  FactEvent,
  PlanStepItem,
  PlanStepStatus,
  PlanUpdatedFact,
  SessionMetaFact,
  UserPromptFact,
} from '../../domain/types.js';
import type { IngestedSessionData } from '../../ports/index.js';

// ============================================================================
// 公共契约
// ============================================================================

export interface PiParserOptions {
  classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  normalizeErrorFingerprint?: (text: string) => string;
  resolveModelContextWindow?: (model: string, provider?: string) => number | undefined;
}

export interface PiIngestedSessionData extends IngestedSessionData {
  readonly sessionTitle?: string;
  readonly model?: string;
  readonly provider?: string;
}

const PI_AGENT_TYPE = 'pi';

/** 错误摘要最大长度（spec: 前 240 字符）。 */
const ERROR_SUMMARY_LIMIT = 240;
/** Assistant 文本摘要最大长度。 */
const NOTE_TEXT_LIMIT = 600;
/** `outputSummary` 单行摘录最大长度。 */
const OUTPUT_SUMMARY_LIMIT = 88;
/** subagentTask 首行最大长度。 */
const SUBAGENT_TASK_LIMIT = 100;
/** 阶段计划单步标题最大长度与步数上限。 */
const PLAN_STEP_TITLE_LIMIT = 120;
const MAX_PLAN_STEPS = 12;

const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'update_steps',
  'todowrite',
  'todo_write',
  'update_plan',
]);

// ============================================================================
// 轻量确定性回退实现（仅在调用方未注入时使用）
// ============================================================================

const INSPECT_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'readfile',
  'grep',
  'rg',
  'glob',
  'list',
  'ls',
  'find',
  'search',
  'code_search',
  'file_search',
  'view_image',
  'view',
]);

const MUTATE_TOOL_NAMES = new Set([
  'edit',
  'write',
  'write_file',
  'apply_patch',
  'patch',
  'multi_edit',
  'multiedit',
  'notebook_edit',
  'create_file',
  'delete_file',
  'str_replace',
]);

/** Pi 内置 subagent 工具名。 */
const SUBAGENT_TOOL_NAME = 'subagent';

/** 会改动文本的工具（用于 0 Token 行数/符号统计）。 */
const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'edit',
  'str_replace',
  'edit_file',
  'multi_edit',
  'multiedit',
]);

const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'write',
  'write_file',
  'create_file',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'sh',
  'zsh',
  'terminal',
  'execute_command',
  'run_command',
  'exec',
]);

const VERIFY_COMMAND_PATTERN =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|type-check|lint|build|check)\b|\b(?:vitest|jest|pytest|mocha|tsc|swiftc|xcodebuild|go\s+test|cargo\s+(?:test|check|clippy)|mvn|gradle|make(?:\s+test)?|tox|phpunit|rspec)\b|\bswift\s+(?:build|test)\b/;

const MUTATE_COMMAND_PATTERN =
  /(?:^|[\s;&|])(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|tee|patch|truncate|dd)\s|(?:^|[\s;&|])sed\s+-i\b|(?:^|[\s;&|])git\s+(?:add|commit|checkout|switch|merge|rebase|reset|stash|push|pull|cherry-pick)\b|(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall)\b|>>?\s*[^\s|&]/;

const INSPECT_COMMAND_PATTERN =
  /(?:^|[\s;&|])(?:rg|grep|egrep|fgrep|find|fd|ls|cat|head|tail|wc|file|stat|tree|sed\s+-n|awk|jq|git\s+(?:status|log|diff|show|branch)|npm\s+(?:ls|view|info))\b/;

function classifyShellCommand(command: string): ActionCategory {
  const segments = command
    .split(/&&|\|\||[;|\n]/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const scoped = segments.length > 0 ? segments : [command.trim()];

  let sawInspect = false;
  for (const segment of scoped) {
    // `cd path && ...` 这类前置导航不算动作意图，跳过。
    if (/^cd\s/.test(segment) || /^pushd\s/.test(segment)) continue;
    if (VERIFY_COMMAND_PATTERN.test(segment)) return 'verify';
    if (MUTATE_COMMAND_PATTERN.test(segment)) return 'mutate';
    if (INSPECT_COMMAND_PATTERN.test(segment)) sawInspect = true;
  }
  if (sawInspect) return 'inspect';
  return 'probe';
}

/** 未注入 classifier 时的确定性动作分类回退（保守、无 I/O、无模型）。 */
export function fallbackClassifyAction(
  tool: string,
  args?: Record<string, unknown>,
): ActionCategory {
  const name = tool.trim().toLowerCase();
  if (INSPECT_TOOL_NAMES.has(name)) return 'inspect';
  if (MUTATE_TOOL_NAMES.has(name)) return 'mutate';
  if (SHELL_TOOL_NAMES.has(name)) {
    const command = asString(args?.['command']);
    return typeof command === 'string' && command.length > 0
      ? classifyShellCommand(command)
      : 'probe';
  }
  if (name.includes('read') || name.includes('grep') || name.includes('search')) return 'inspect';
  if (name.includes('edit') || name.includes('write')) return 'mutate';
  return 'other';
}

/** 未注入归一化器时的确定性错误指纹回退：抹掉路径/数字/随机 id 与空白差异。 */
export function fallbackNormalizeErrorFingerprint(text: string): string {
  const withoutAnsi = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, ' ');
  const withoutUuid = withoutAnsi.replace(
    /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g,
    '<uuid>',
  );
  const withoutHex = withoutUuid.replace(/0x[0-9a-fA-F]+/g, '<hex>');
  const withoutPaths = withoutHex.replace(
    /(?:[A-Za-z]:)?(?:[\w.@+-]*\/)+[\w.@+-]+/g,
    (match) => match.slice(match.lastIndexOf('/') + 1),
  );
  const withoutNumbers = withoutPaths.replace(/\d+/g, '<n>');
  return withoutNumbers.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 160);
}

// ============================================================================
// 宽松 JSON 访问器（JSON.parse 的结果是 unknown）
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

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function positiveRoundedNumber(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function summarize(text: string, limit: number): string {
  const collapsed = collapseWhitespace(text);
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

function toEpochMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/** 从 `<timestamp>_<sessionId>.jsonl` 或路径中兜底提取 sessionId。 */
function sessionIdFromHint(sourceHint: string | undefined): string {
  if (!sourceHint) return 'unknown-session';
  const base = sourceHint.split(/[\\/]/).pop() ?? '';
  const stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
  const underscore = stem.lastIndexOf('_');
  const candidate = underscore >= 0 ? stem.slice(underscore + 1) : stem;
  return candidate.length > 0 ? candidate : 'unknown-session';
}

/** 从 `--Users-foo-bar--` 目录名兜底还原 cwd（- 与 / 本身不可区分，仅尽力而为）。 */
function cwdFromHint(sourceHint: string | undefined): string {
  if (!sourceHint) return '';
  const parts = sourceHint.split(/[\\/]/);
  const dir = parts.length >= 2 ? parts[parts.length - 2] : undefined;
  if (!dir || !dir.startsWith('--') || !dir.endsWith('--') || dir.length <= 4) return '';
  const inner = dir.slice(2, -2);
  return inner.length > 0 ? `/${inner.replace(/-/g, '/')}` : '';
}

// ============================================================================
// 树形重建
// ============================================================================

interface RawEntry {
  readonly lineNo: number;
  readonly type: string;
  readonly id: string;
  /** undefined = 该行没有 parentId 字段（v1 线性文件）；null = 明确是根。 */
  readonly parentId: string | null | undefined;
  readonly ts: number;
  readonly raw: JsonObject;
}

interface ChainWalk {
  readonly chain: RawEntry[]; // leaf → root
  readonly brokenAt: RawEntry | undefined;
  readonly missingParentId: string | undefined;
}

function walkToRoot(leaf: RawEntry, byId: ReadonlyMap<string, RawEntry>): ChainWalk {
  const chain: RawEntry[] = [];
  const seen = new Set<string>();
  let cursor: RawEntry | undefined = leaf;
  let brokenAt: RawEntry | undefined;
  let missingParentId: string | undefined;

  while (cursor) {
    if (seen.has(cursor.id)) {
      brokenAt = cursor;
      break;
    }
    seen.add(cursor.id);
    chain.push(cursor);
    const parentId = cursor.parentId;
    if (parentId === undefined || parentId === null) break;
    const parent = byId.get(parentId);
    if (!parent) {
      brokenAt = cursor;
      missingParentId = parentId;
      break;
    }
    cursor = parent;
  }

  return { chain, brokenAt, missingParentId };
}

/**
 * 从文件末尾的树节点回溯出 active branch（root → leaf 顺序）。
 * 兼容三种真实形态：
 * - 标准 v3 树：最后一个 entry 即 leaf；
 * - v1 线性日志：全部没有 parentId → 按文件顺序全量保留；
 * - 尾部孤立节点：最后一次写入的 parent 缺失 → 向前回退到链最长的候选节点。
 */
function buildActiveBranch(entries: readonly RawEntry[], warnings: string[]): RawEntry[] {
  if (entries.length === 0) return [];

  const hasAnyParent = entries.some((entry) => entry.parentId !== undefined && entry.parentId !== null);
  if (!hasAnyParent) return entries.slice();

  const byId = new Map<string, RawEntry>();
  for (const entry of entries) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }

  const maxCandidates = Math.min(entries.length, 20);
  let best: ChainWalk | undefined;
  let skippedBroken: { entry: RawEntry; missingParentId: string | undefined } | undefined;
  for (let i = entries.length - 1; i >= entries.length - maxCandidates; i -= 1) {
    const candidate = entries[i];
    if (!candidate) continue;
    const walk = walkToRoot(candidate, byId);
    if (walk.brokenAt && !skippedBroken) {
      skippedBroken = { entry: candidate, missingParentId: walk.missingParentId };
    }
    if (!best || walk.chain.length > best.chain.length) best = walk;
    // 首个候选就已经解析到根（或覆盖全部节点）时无需继续回退。
    if (!walk.brokenAt || walk.chain.length >= entries.length) break;
  }

  if (!best) return [];

  if (best.brokenAt) {
    // 选中链自身就是断的：在断点处告警并截断。
    const missing = best.missingParentId ? `父节点 ${best.missingParentId}` : '祖先节点';
    warnings.push(
      `第 ${best.brokenAt.lineNo} 行条目 ${best.brokenAt.id} 的 ${missing} 缺失，active branch 已在该处截断`,
    );
  } else if (skippedBroken) {
    // 回退到了更早的可解析链：说明尾部存在孤立节点，明确记一条告警。
    const { entry, missingParentId } = skippedBroken;
    const missing = missingParentId ? `父节点 ${missingParentId}` : '祖先节点';
    warnings.push(
      `第 ${entry.lineNo} 行条目 ${entry.id} 的 ${missing} 缺失，已回退到可解析的最长 active branch`,
    );
  }

  return best.chain.slice().reverse();
}

// ============================================================================
// 内容抽取
// ============================================================================

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  const parts = asArray(content);
  if (!parts) return '';
  const chunks: string[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      chunks.push(part);
      continue;
    }
    const obj = asObject(part);
    if (!obj) continue;
    const type = asString(obj['type']);
    if (type === 'text') {
      const text = asString(obj['text']);
      if (text !== undefined) chunks.push(text);
    } else if (type === 'image') {
      chunks.push('[图片内容]');
    }
  }
  return chunks.join('\n');
}

function countImageParts(content: unknown): number {
  const parts = asArray(content);
  if (!parts) return 0;
  let count = 0;
  for (const part of parts) {
    const obj = asObject(part);
    if (obj && asString(obj['type']) === 'image') {
      count += 1;
    }
  }
  return count;
}

function hasThinkingPart(content: readonly unknown[] | undefined): boolean {
  if (!content) return false;
  return content.some((part) => asString(asObject(part)?.['type']) === 'thinking');
}

function pickTargetPath(args: JsonObject | undefined): string | undefined {
  if (!args) return undefined;
  for (const key of ['path', 'file_path', 'filePath', 'file', 'filename', 'target_file']) {
    const value = asString(args[key]);
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function pickReadRange(args: JsonObject | undefined): string | undefined {
  if (!args) return undefined;
  const offset = asNumber(args['offset'] ?? args['start_line'] ?? args['line_start']);
  const limit = asNumber(args['limit'] ?? args['max_lines'] ?? args['count']);
  if (offset !== undefined && limit !== undefined) return `L${offset}-${offset + Math.max(limit - 1, 0)}`;
  if (offset !== undefined) return `L${offset}+`;
  if (limit !== undefined) return `L1-${limit}`;
  return undefined;
}

function pickCommand(args: JsonObject | undefined): string | undefined {
  const command = asString(args?.['command']);
  return command !== undefined && command.length > 0 ? command : undefined;
}

// ============================================================================
// 0-Token 代码改动统计 / subagent 元信息 / 结果摘要
// ============================================================================

function firstString(args: JsonObject | undefined, keys: readonly string[]): string | undefined {
  if (!args) return undefined;
  for (const key of keys) {
    const value = asString(args[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function nonEmptyString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function firstLineOf(text: string): string {
  const head = text.replace(/\r\n?/g, '\n').split('\n')[0] ?? '';
  return collapseWhitespace(head);
}

function clipLine(text: string, max = OUTPUT_SUMMARY_LIMIT): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * `edit` / `write` 的真实载荷 → 纯确定性行数增量与触达符号。
 * Pi 的 edit 既有 `{ path, edits: [{ oldText, newText }, ...] }` 数组形态，
 * 也有顶层 `oldText`/`newText` 或 snake_case 别名形态。
 */
function analyzeMutationStats(
  tool: string,
  args: JsonObject | undefined,
): CodeEditAnalysis | undefined {
  if (args === undefined) return undefined;
  const name = tool.trim().toLowerCase();
  if (EDIT_TOOL_NAMES.has(name)) {
    const rawEdits = asArray(args['edits']);
    if (rawEdits !== undefined && rawEdits.length > 0) {
      let addedLines = 0;
      let removedLines = 0;
      const symbols: string[] = [];
      let matched = false;
      for (const item of rawEdits) {
        const hunk = asObject(item);
        if (hunk === undefined) continue;
        const oldText = firstString(hunk, ['oldText', 'old_text', 'old_string', 'old_str', 'target']);
        const newText = firstString(hunk, ['newText', 'new_text', 'new_string', 'new_str', 'replacement']);
        if (oldText === undefined && newText === undefined) continue;
        matched = true;
        const part = analyzeCodeEdit(oldText, newText);
        addedLines += part.addedLines;
        removedLines += part.removedLines;
        for (const sym of part.changedSymbols) {
          if (!symbols.includes(sym) && symbols.length < 6) {
            symbols.push(sym);
          }
        }
      }
      if (matched) {
        return { addedLines, removedLines, changedSymbols: symbols };
      }
    }
    const oldText = firstString(args, ['oldText', 'old_text', 'old_string', 'old_str']);
    const newText = firstString(args, ['newText', 'new_text', 'new_string', 'new_str']);
    if (oldText === undefined && newText === undefined) return undefined;
    return analyzeCodeEdit(oldText, newText);
  }
  if (WRITE_TOOL_NAMES.has(name)) {
    const content = firstString(args, ['content', 'file_text', 'contents', 'text']);
    if (content === undefined) return undefined;
    return analyzeCodeEdit(undefined, content);
  }
  return undefined;
}

interface SubagentMeta {
  readonly subagentName?: string;
  readonly subagentTask?: string;
  readonly subagentId?: string;
  readonly command?: string;
}

/**
 * Pi 内置 `subagent` 工具的参数 → 结构化元信息。
 *
 * - 派发：`{ agent: 'worker', task: '...' }` → subagentName / subagentTask
 * - 查询：`{ action: 'status', id: 'f5a7565f' }` → subagentId + command `subagent status f5a7565f`
 *   （只有 id 也要能追踪进度，否则领域层会把 status 调用当成无关动作）
 */
function extractSubagentMeta(
  tool: string,
  args: JsonObject | undefined,
): SubagentMeta | undefined {
  if (args === undefined) return undefined;
  if (tool.trim().toLowerCase() !== SUBAGENT_TOOL_NAME) return undefined;

  const nestedArgs = asObject(args['args']);
  const action = nonEmptyString(
    asString(args['action']) ??
      (nestedArgs !== undefined ? asString(nestedArgs['action']) : undefined),
  );
  let subagentName =
    nonEmptyString(firstString(args, ['agent', 'subagentName', 'agentName', 'subagent'])) ??
    nonEmptyString(firstString(nestedArgs, ['agent', 'subagentName', 'agentName', 'subagent']));
  const subagentId =
    nonEmptyString(firstString(args, ['id', 'subagentId', 'subagent_id'])) ??
    nonEmptyString(firstString(nestedArgs, ['id', 'subagentId', 'subagent_id']));
  const rawTask =
    nonEmptyString(firstString(args, ['task', 'subagentTask', 'prompt'])) ??
    nonEmptyString(firstString(nestedArgs, ['task', 'subagentTask', 'prompt']));
  let subagentTask =
    rawTask === undefined
      ? undefined
      : nonEmptyString(firstLineOf(rawTask).slice(0, SUBAGENT_TASK_LIMIT));

  const batchItems =
    asArray(args['tasks']) ??
    asArray(args['agents']) ??
    (nestedArgs !== undefined
      ? (asArray(nestedArgs['tasks']) ?? asArray(nestedArgs['agents']))
      : undefined);
  if (subagentName === undefined && batchItems !== undefined && batchItems.length > 0) {
    const names: string[] = [];
    const seenNames = new Set<string>();
    let firstItemTask: string | undefined;
    for (const item of batchItems) {
      const obj = asObject(item);
      if (obj === undefined) {
        const strName = nonEmptyString(asString(item));
        if (strName !== undefined && !seenNames.has(strName)) {
          seenNames.add(strName);
          names.push(strName);
        }
        continue;
      }
      const itemName = nonEmptyString(
        firstString(obj, ['agent', 'subagent', 'subagentName', 'name', 'role']),
      );
      if (itemName !== undefined && !seenNames.has(itemName)) {
        seenNames.add(itemName);
        names.push(itemName);
      }
      if (firstItemTask === undefined) {
        const itemRawTask = firstString(obj, ['task', 'prompt']);
        if (itemRawTask !== undefined) {
          firstItemTask = nonEmptyString(firstLineOf(itemRawTask).slice(0, SUBAGENT_TASK_LIMIT));
        }
      }
    }
    if (names.length === 1) {
      subagentName = names[0];
    } else if (names.length >= 2 && names.length <= 3) {
      subagentName = names.join(' · ');
    } else {
      subagentName = `并行 ${batchItems.length} 个子任务`;
    }
    if (subagentTask === undefined && firstItemTask !== undefined) {
      subagentTask = firstItemTask;
    }
  }

  const parts: string[] = [SUBAGENT_TOOL_NAME];
  if (action !== undefined) {
    parts.push(action);
    if (subagentId !== undefined) parts.push(subagentId);
  } else if (subagentName !== undefined) {
    parts.push(subagentName);
    if (subagentId !== undefined) parts.push(subagentId);
  }
  const explicitCommand = nonEmptyString(asString(args['command']));
  const command =
    explicitCommand ?? (parts.length > 1 ? parts.join(' ') : undefined);

  return {
    ...(subagentName === undefined ? {} : { subagentName }),
    ...(subagentTask === undefined ? {} : { subagentTask }),
    ...(subagentId === undefined ? {} : { subagentId }),
    ...(command === undefined ? {} : { command }),
  };
}

const SUBAGENT_STATUS_PATTERN =
  /\b(running|in_?progress|pending|queued|completed?|done|succeeded|failed|error|cancelled|canceled|timed?_?out|timeout)\b/iu;

/**
 * subagent 的 toolResult → 一行状态摘要（`running` / `completed` / 首行有效文本）。
 * 优先用 `details.status`（Pi 的结构化返回），其次是正文里的状态词。
 */
function summarizeSubagentResult(
  resultText: string,
  details: JsonObject | undefined,
  isError: boolean,
): string | undefined {
  const detailStatus = nonEmptyString(
    firstString(details, ['status', 'state', 'phase', 'subagentStatus']),
  );
  if (detailStatus !== undefined) return clipLine(collapseWhitespace(detailStatus).toLowerCase());

  if (isError) {
    // 失败时具体错误行比「failed」这个词有用。
    const failureLine = extractVerificationSummary(resultText, true);
    if (failureLine !== undefined) return failureLine;
  }

  const firstLine = firstLineOf(resultText);
  const statusHit = SUBAGENT_STATUS_PATTERN.exec(firstLine) ?? SUBAGENT_STATUS_PATTERN.exec(resultText);
  const statusWord = statusHit?.[1];
  if (statusWord !== undefined) return statusWord.toLowerCase();

  const verified = extractVerificationSummary(resultText, isError);
  if (verified !== undefined) return verified;
  return firstLine.length === 0 ? undefined : clipLine(firstLine);
}

/** `toolResult` → 具象一行摘要（测试数 / 构建成功 / 编译错误首行）。 */
function summarizeToolOutput(
  tool: string,
  resultText: string,
  details: JsonObject | undefined,
  isError: boolean,
): string | undefined {
  if (tool.trim().toLowerCase() === SUBAGENT_TOOL_NAME) {
    return summarizeSubagentResult(resultText, details, isError);
  }
  return extractVerificationSummary(resultText, isError);
}

/** 统计 `details.diff` 中真实的新增/删除行数（忽略 patch 风格的文件头）。 */
function countDiffLines(diff: string): number | undefined {
  let count = 0;
  let touched = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+') || line.startsWith('-')) {
      count += 1;
      touched = true;
    }
  }
  return touched ? count : 0;
}

function mapPlanStatus(raw: string | undefined): PlanStepStatus {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'in_progress' || normalized === 'running') return 'in_progress';
  if (normalized === 'skipped') return 'skipped';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return 'pending';
}

function parsePlanSteps(args: JsonObject | undefined): PlanStepItem[] {
  if (args === undefined) return [];
  const rawList =
    asArray(args['steps']) ?? asArray(args['todos']) ?? asArray(args['plan']);
  if (rawList === undefined) return [];
  const steps: PlanStepItem[] = [];
  for (const item of rawList) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    const obj = asObject(item);
    if (obj === undefined) continue;
    const rawTitle =
      nonEmptyString(asString(obj['title'])) ??
      nonEmptyString(asString(obj['content'])) ??
      nonEmptyString(asString(obj['step']));
    if (rawTitle === undefined) continue;
    steps.push({
      title: summarize(rawTitle, PLAN_STEP_TITLE_LIMIT),
      status: mapPlanStatus(asString(obj['status'])),
    });
  }
  return steps;
}

// ============================================================================
// 主入口
// ============================================================================

export function parsePiSessionJsonl(
  content: string,
  sourceHint?: string,
  options?: PiParserOptions,
): PiIngestedSessionData {
  const warnings: string[] = [];
  const classifyAction = options?.classifyAction ?? fallbackClassifyAction;
  const normalizeFingerprint =
    options?.normalizeErrorFingerprint ?? fallbackNormalizeErrorFingerprint;

  const entries: RawEntry[] = [];
  let header: JsonObject | undefined;
  const headerLocation = sourceHint ?? '<memory>';

  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      warnings.push(`第 ${index + 1} 行 JSON 解析失败，已跳过（${headerLocation}）`);
      continue;
    }

    const obj = asObject(parsed);
    if (!obj) {
      warnings.push(`第 ${index + 1} 行不是 JSON 对象，已跳过（${headerLocation}）`);
      continue;
    }

    const type = asString(obj['type']);
    if (type === 'session') {
      if (!header) header = obj;
      continue;
    }
    if (!type) {
      warnings.push(`第 ${index + 1} 行缺少 type 字段，已跳过（${headerLocation}）`);
      continue;
    }

    const id = asString(obj['id']);
    if (id === undefined || id.length === 0) {
      // 没有 id 的行无法参与树形重建（如旧版 supplement 行），安全跳过。
      continue;
    }

    const parentRaw = obj['parentId'];
    const parentId =
      parentRaw === null ? null : typeof parentRaw === 'string' ? parentRaw : undefined;

    entries.push({
      lineNo: index + 1,
      type,
      id,
      parentId,
      ts: toEpochMs(obj['timestamp'] ?? obj['ts'], 0),
      raw: obj,
    });
  }

  const sessionId = asString(header?.['id']) ?? sessionIdFromHint(sourceHint);
  const cwd = asString(header?.['cwd']) ?? cwdFromHint(sourceHint);
  const parentSession = asString(header?.['parentSession']) ?? asString(header?.['parent_session']);

  const events: FactEvent[] = [];
  let previousFactId: string | null = null;
  const pushFact = (fact: FactEvent): void => {
    events.push(fact);
    previousFactId = fact.id;
  };

  const headerTs = toEpochMs(header?.['timestamp'] ?? header?.['ts'], entries[0]?.ts ?? 0);
  const sessionMeta: SessionMetaFact = {
    kind: 'session_meta',
    id: `${sessionId}:meta`,
    parentId: null,
    ts: headerTs,
    sessionId,
    cwd,
    agentType: PI_AGENT_TYPE,
    ...(parentSession ? { parentSession } : {}),
  };
  pushFact(sessionMeta);

  if (!header) {
    warnings.push(`未找到 session 头行，已按文件名推断 sessionId=${sessionId}（${headerLocation}）`);
  }

  const branch = buildActiveBranch(entries, warnings);
  if (entries.length > 0 && branch.length < entries.length) {
    warnings.push(`已过滤 ${entries.length - branch.length} 条非 active branch 的废弃分支条目`);
  }

  // callId → 工具发起信息，用于 toolResult 缺失 toolName 时补齐。
  const callIndex = new Map<string, { tool: string; args: JsonObject | undefined }>();
  const silentStateToolCallIds = new Set<string>();
  let lastTs = headerTs;
  let sessionTitle: string | undefined;
  let currentModel: string | undefined;
  let currentProvider: string | undefined;

  for (const entry of branch) {
    const ts = entry.ts > 0 ? entry.ts : lastTs;
    lastTs = ts;
    const raw = entry.raw;

    switch (entry.type) {
      case 'message': {
        const message = asObject(raw['message']);
        if (!message) {
          warnings.push(`第 ${entry.lineNo} 行 message 条目缺少 message 对象，已跳过`);
          continue;
        }
        const role = asString(message['role']) ?? 'unknown';
        const messageTs = toEpochMs(message['timestamp'], ts);
        const factTs = messageTs > 0 ? messageTs : ts;
        const messageContent = message['content'];

        if (role === 'user') {
          const text = extractText(messageContent).trim();
          const imageCount = countImageParts(messageContent);
          const prompt: UserPromptFact = {
            kind: 'user_prompt',
            id: `${entry.id}:prompt`,
            parentId: previousFactId,
            ts: factTs,
            text,
            ...(imageCount > 0 ? { imageCount } : {}),
          };
          pushFact(prompt);
          continue;
        }

        if (role === 'assistant') {
          const parts = asArray(messageContent);
          const textChunks: string[] = [];
          const queuedToolFacts: Array<
            Omit<PlanUpdatedFact, 'parentId'> | Omit<ActionStartedFact, 'parentId'>
          > = [];
          let actionSeq = 0;
          let planSeq = 0;
          let thinkingLength = 0;
          let hasThinkingInParts = false;

          if (parts) {
            for (const part of parts) {
              const obj = asObject(part);
              if (!obj) continue;
              const partType = asString(obj['type']);
              if (partType === 'text') {
                const text = asString(obj['text']);
                if (text !== undefined && text.length > 0) textChunks.push(text);
                continue;
              }
              if (partType === 'thinking') {
                hasThinkingInParts = true;
                const thinkingText = asString(obj['thinking']);
                if (thinkingText !== undefined) {
                  thinkingLength += thinkingText.trim().length;
                }
                continue;
              }
              if (partType !== 'toolCall' && partType !== 'tool_use') continue;

              const tool = asString(obj['name']) ?? 'unknown';
              const toolLower = tool.trim().toLowerCase();
              const args = asObject(obj['arguments']) ?? asObject(obj['input']);
              const rawCallId = asString(obj['id']);

              if (PLAN_TOOL_NAMES.has(toolLower)) {
                planSeq += 1;
                const callId = rawCallId ?? `${entry.id}:plan-call-${planSeq}`;
                silentStateToolCallIds.add(callId);
                const steps = parsePlanSteps(args);
                if (steps.length > 0) {
                  queuedToolFacts.push({
                    kind: 'plan_updated',
                    id: `${entry.id}:plan-${planSeq}`,
                    ts: factTs,
                    steps,
                    sourceTool: tool,
                  });
                }
                continue;
              }

              actionSeq += 1;
              const callId = rawCallId ?? `${entry.id}:call-${actionSeq}`;
              callIndex.set(callId, { tool, args });

              const targetPath = pickTargetPath(args);
              const readRange = pickReadRange(args);
              const command = pickCommand(args);
              const subagent = extractSubagentMeta(tool, args);
              const editStats = analyzeMutationStats(tool, args);
              // subagent 的 status/resume 调用没有 command 参数，合成一条便于领域层追进度。
              const effectiveCommand = command ?? subagent?.command;

              queuedToolFacts.push({
                kind: 'action_started',
                id: `${entry.id}:call-${actionSeq}`,
                ts: factTs,
                callId,
                tool,
                category: classifyAction(tool, args),
                ...(targetPath !== undefined ? { targetPath } : {}),
                ...(readRange !== undefined ? { readRange } : {}),
                ...(effectiveCommand !== undefined ? { command: effectiveCommand } : {}),
                ...(editStats === undefined
                  ? {}
                  : {
                      addedLines: editStats.addedLines,
                      removedLines: editStats.removedLines,
                      changedSymbols: editStats.changedSymbols,
                    }),
                ...(subagent?.subagentName === undefined
                  ? {}
                  : { subagentName: subagent.subagentName }),
                ...(subagent?.subagentTask === undefined
                  ? {}
                  : { subagentTask: subagent.subagentTask }),
                ...(subagent?.subagentId === undefined
                  ? {}
                  : { subagentId: subagent.subagentId }),
              });
            }
          } else if (typeof messageContent === 'string' && messageContent.length > 0) {
            textChunks.push(messageContent);
          }

          if (!hasThinkingInParts) {
            thinkingLength = asString(message['thinking'])?.trim().length ?? 0;
          }

          const stopReason = asString(message['stopReason']);
          const explicitModel = nonEmptyString(asString(message['model']));
          const explicitProvider = nonEmptyString(asString(message['provider']));
          if (explicitModel !== undefined) currentModel = explicitModel;
          if (explicitProvider !== undefined) currentProvider = explicitProvider;
          const model = explicitModel ?? currentModel;
          const provider = explicitProvider ?? currentProvider;
          const rawErrorMessage = asString(message['errorMessage'])?.trim();
          const errorMessage =
            rawErrorMessage !== undefined && rawErrorMessage.length > 0
              ? summarize(rawErrorMessage, ERROR_SUMMARY_LIMIT)
              : undefined;
          const usage = asObject(message['usage']);
          const outputTokens = asNumber(usage?.['output']);
          const totalTokens = asNumber(usage?.['totalTokens']);
          const inputTokensRaw = asNumber(usage?.['input']);
          const cacheReadRaw = asNumber(usage?.['cacheRead']);
          const cacheWriteRaw = asNumber(usage?.['cacheWrite']);
          const hasPromptTokens =
            inputTokensRaw !== undefined ||
            cacheReadRaw !== undefined ||
            cacheWriteRaw !== undefined;
          const uncachedInputTokens = hasPromptTokens
            ? Math.max(0, Math.round((inputTokensRaw ?? 0) + (cacheWriteRaw ?? 0)))
            : undefined;
          const cacheReadTokens = hasPromptTokens
            ? Math.max(0, Math.round(cacheReadRaw ?? 0))
            : undefined;
          const cacheWriteTokens =
            cacheWriteRaw !== undefined ? Math.max(0, Math.round(cacheWriteRaw)) : undefined;
          const explicitContextWindow = positiveRoundedNumber(
            asNumber(message['contextWindow'] ?? message['modelContextWindow']),
          );
          const modelContextWindow =
            explicitContextWindow ??
            (model !== undefined
              ? positiveRoundedNumber(options?.resolveModelContextWindow?.(model, provider))
              : undefined);
          const note: AssistantNoteFact = {
            kind: 'assistant_note',
            id: `${entry.id}:note`,
            parentId: previousFactId,
            ts: factTs,
            text: summarize(textChunks.join('\n'), NOTE_TEXT_LIMIT),
            hasThinking: hasThinkingPart(parts) || typeof message['thinking'] === 'string',
            ...(stopReason !== undefined ? { stopReason } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(provider !== undefined ? { provider } : {}),
            ...(errorMessage !== undefined ? { errorMessage } : {}),
            thinkingLength,
            toolCallCount: actionSeq,
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
          };
          pushFact(note);
          for (const queuedFact of queuedToolFacts) {
            pushFact({
              ...queuedFact,
              parentId: previousFactId,
            });
          }
          continue;
        }

        if (role === 'toolResult') {
          const callId = asString(message['toolCallId']) ?? '';
          const explicitTool = asString(message['toolName']);
          if (
            (callId.length > 0 && silentStateToolCallIds.has(callId)) ||
            (explicitTool !== undefined && PLAN_TOOL_NAMES.has(explicitTool.trim().toLowerCase()))
          ) {
            continue;
          }
          const known = callIndex.get(callId);
          const tool = explicitTool ?? known?.tool ?? 'unknown';
          const isError = asBoolean(message['isError']) ?? false;
          const durationMs = asNumber(message['durationMs']);
          const resultText = extractText(messageContent);
          const details = asObject(message['details']);
          const diff = asString(details?.['diff']);
          const diffLines = diff !== undefined ? countDiffLines(diff) : undefined;

          const errorSummary = isError
            ? summarize(resultText.length > 0 ? resultText : `工具 ${tool} 执行失败`, ERROR_SUMMARY_LIMIT)
            : undefined;
          const errorFingerprint =
            isError && errorSummary !== undefined ? normalizeFingerprint(errorSummary) : undefined;
          const outputSummary = summarizeToolOutput(tool, resultText, details, isError);

          const finished: ActionFinishedFact = {
            kind: 'action_finished',
            id: `${entry.id}:result`,
            parentId: previousFactId,
            ts: factTs,
            callId,
            tool,
            isError,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(errorSummary !== undefined ? { errorSummary } : {}),
            ...(errorFingerprint !== undefined ? { errorFingerprint } : {}),
            ...(diffLines !== undefined ? { diffLines } : {}),
            ...(outputSummary !== undefined ? { outputSummary } : {}),
          };
          pushFact(finished);
          continue;
        }

        // system / bashExecution / 其他角色：不构成事实，安全跳过。
        continue;
      }

      case 'compaction': {
        const tokensBefore = asNumber(raw['tokensBefore']);
        const summaryText = asString(raw['summary']);
        const compaction: CompactionFact = {
          kind: 'compaction',
          id: `${entry.id}:compaction`,
          parentId: previousFactId,
          ts,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          ...(summaryText !== undefined
            ? { summarySnippet: summarize(summaryText, ERROR_SUMMARY_LIMIT) }
            : {}),
        };
        pushFact(compaction);
        continue;
      }

      case 'branch_summary': {
        const fromId = asString(raw['fromId']) ?? asString(raw['from_id']);
        if (fromId === undefined) {
          warnings.push(`第 ${entry.lineNo} 行 branch_summary 缺少 fromId，已跳过`);
          continue;
        }
        const summaryText = asString(raw['summary']);
        const branchFact: BranchSwitchedFact = {
          kind: 'branch_switched',
          id: `${entry.id}:branch`,
          parentId: previousFactId,
          ts,
          fromId,
          ...(summaryText !== undefined
            ? { summarySnippet: summarize(summaryText, ERROR_SUMMARY_LIMIT) }
            : {}),
        };
        pushFact(branchFact);
        continue;
      }

      case 'session_info': {
        const nextTitle = nonEmptyString(asString(raw['name']) ?? asString(raw['title']));
        if (nextTitle !== undefined) {
          sessionTitle = nextTitle;
        }
        continue;
      }

      case 'model_change': {
        const nextModel = nonEmptyString(asString(raw['modelId']) ?? asString(raw['model']));
        const nextProvider = nonEmptyString(asString(raw['provider']));
        if (nextModel !== undefined) currentModel = nextModel;
        if (nextProvider !== undefined) currentProvider = nextProvider;
        continue;
      }

      case 'usage': {
        if (raw['kind'] !== 'cache_warm') {
          continue;
        }
        const usage = asObject(raw['usage']);
        const inputRaw = asNumber(usage?.['input']);
        const cacheReadRaw = asNumber(usage?.['cacheRead']);
        const cacheWriteRaw = asNumber(usage?.['cacheWrite']);
        const provider = nonEmptyString(asString(raw['provider'])) ?? currentProvider;
        const model = nonEmptyString(asString(raw['model'])) ?? currentModel;
        const uncachedInputTokens = Math.max(
          0,
          Math.round((inputRaw ?? 0) + (cacheWriteRaw ?? 0)),
        );
        const cacheReadTokens = Math.max(0, Math.round(cacheReadRaw ?? 0));
        const cacheWriteTokens =
          cacheWriteRaw !== undefined ? Math.max(0, Math.round(cacheWriteRaw)) : undefined;
        const totalTokens = uncachedInputTokens + cacheReadTokens;
        const note: AssistantNoteFact = {
          kind: 'assistant_note',
          id: `${entry.id}:cache_warm`,
          parentId: previousFactId,
          ts,
          text: '',
          hasThinking: false,
          synthetic: 'cache_keepalive',
          stopReason: 'cache_warm',
          ...(model !== undefined ? { model } : {}),
          ...(provider !== undefined ? { provider } : {}),
          uncachedInputTokens,
          cacheReadTokens,
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          ...(totalTokens > 0 ? { totalTokens } : {}),
        };
        pushFact(note);
        continue;
      }

      default:
        // thinking_level_change / non-cache_warm usage / custom / label /
        // context_edit / custom_message 等非核心行：安全跳过。
        continue;
    }
  }

  return {
    sessionId,
    cwd,
    agentType: PI_AGENT_TYPE,
    ...(sessionTitle !== undefined ? { sessionTitle } : {}),
    ...(currentModel !== undefined ? { model: currentModel } : {}),
    ...(currentProvider !== undefined ? { provider: currentProvider } : {}),
    events,
    warnings,
  };
}
