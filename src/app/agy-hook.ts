// ============================================================================
// Antigravity (AGY) PreToolUse Hook 入口（v0.9 灵动岛阻塞式确认与问答）
//
// 设计红线（为什么每个分支都在"退让"）：
// 1. 零阻塞优先 & 严格对齐宿主：只有 ask_question 与命中 .agentpulse/rules.json
//    显式 commandGuards 的 run_command 才会拦截或连 Unix Socket；未命中红线
//    的 run_command 及其他未拦截工具 0ms 返回 `ask`，交回 AGY 原生权限引擎
//    决定是否弹窗（避免返回 `allow` 在未来上游尊从 allow 时静默绕过原生确认）。
// 2. 零死锁：socket 不存在 / 连接失败 / 超时 / 无 UI 订阅者 / 前台退让 / 任何异常，
//    一律优雅退回 AGY 原生流程：
//    - 命令工具（run_command）返回 `ask`，交回宿主原生权限确认框；
//    - 提问工具（ask_question）返回 `allow`，放行工具本身弹出 AGY 原生问答弹窗
//      （严禁对 ask_question 返回 `ask`，否则 AGY 宿主会把该步挂进 permission check
//      状态机并在用户提交问答后抛 `unexpected user interaction type: not permission`）。
// 3. 不越权写盘：安装 hook 只通过 JSONC 局部编辑读写 ~/.gemini/config/hooks.json
//    里的 "agent-pulse" 独立键，保留注释/尾逗号/其它工具配置，并穿透软链接原子写回。
// ============================================================================

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  consumeHeadlessSteeringSync,
  isAgyIslandQuestionReplyEnabledSync,
  isHeadlessRuntimeProcess,
  normalizeSessionId,
} from '../adapters/headless-steering/fs-steering-store.js';
import { analyzeApprovalRequest } from '../domain/index.js';
import { defaultSocketPath } from '../adapters/ipc/index.js';
import { buildPrivateProjectHandbookHintSync } from '../adapters/managed-artifacts/fs-handbook-store.js';
import { computeVigilProjectSlug } from '../adapters/managed-artifacts/paths.js';
import {
  recordPolicyHitBestEffort,
  type PolicyHitRecordInput,
} from '../adapters/smartflow/policy-hit-recorder.js';
import { FileTraceRecorder } from '../adapters/trace-recorder/index.js';
import type {
  BeaconEvent,
  InteractionAnswer,
  InteractionPolicyRuleOriginScope,
  InteractionPolicyRuleSource,
  InteractionQuestionItem,
  InteractionRequest,
  InteractionResponse,
  TraceRecorderPort,
} from '../ports/index.js';
import {
  buildVigilHookCommand,
  parseJsoncObject,
  readOptionalTextFile,
  updateTopLevelJsoncProperty,
  writeTextFilePreservingSymlink,
} from './config-file-editor.js';
import {
  DANGEROUS_COMMAND_REASON,
  DANGEROUS_COMMAND_RULE_LABEL,
} from './guard-config.js';
import { consumeStagedFileHints } from './file-hint-runtime-guard.js';
import { registerDefaultExternalTaskProviders } from './external-task-providers.js';
import { isFileMutationToolName } from './policy-pretool-guard.js';
import {
  appendSkillRunCommandGuide,
  resolveUnifiedHookContext,
  runUnifiedPostToolPipeline,
  runUnifiedPreToolPipeline,
} from './hooks/unified-hook-pipeline.js';
export { isDangerousCommand } from './guard-config.js';

// ============================================================================
// 常量
// ============================================================================

export const AGY_AGENT_TYPE = 'antigravity';
/** ask_question 阻塞等待用户在灵动岛作答的客户端超时（0 表示无超时，直到用户操作或连接断开）。 */
export const QUESTION_TIMEOUT_MS = 0;
/** 高危命令确认的客户端超时（0 表示无超时，直到用户操作或连接断开）。 */
export const PERMISSION_TIMEOUT_MS = 0;

const ASK_QUESTION_TOOL = 'ask_question';
const RUN_COMMAND_TOOL = 'run_command';
const HOOK_JSON_KEY = 'agent-pulse';
/** hook 自身超时（秒）：设为 24h，避免 AGY 宿主在用户查看 Diff 期间过早强杀 Hook 进程。 */
const HOOK_TIMEOUT_SECONDS = 86400;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';

/** 走「问答通道」的工具名（兼容不同大小写/风格）。 */
const QUESTION_TOOL_NAMES = new Set([ASK_QUESTION_TOOL, 'askQuestion', 'ask-question']);
/** 走「命令确认通道」的工具名（统一小写比较）。 */
const COMMAND_TOOL_NAMES = new Set([
  RUN_COMMAND_TOOL,
  'runcommand',
  'run-command',
  'run_terminal_cmd',
  'bash',
  'shell',
  'sh',
  'zsh',
  'exec_command',
  'shell_command',
  'run_shell_command',
  'execute_command',
  'terminal',
]);
function isAgyCommandTool(name: string): boolean {
  return COMMAND_TOOL_NAMES.has(name.trim().toLowerCase());
}
/** 从工具名集合直接派生的 PreToolUse matcher，覆盖全部别名避免漏拦截。 */
export const HOOK_MATCHER = [
  ...QUESTION_TOOL_NAMES,
  RUN_COMMAND_TOOL,
  'runCommand',
  'run-command',
  'run_terminal_cmd',
  'Bash',
  'bash',
  'Shell',
  'shell',
].join('|');
/** Antigravity PreToolUse 文件修改 codeRules 硬拦截 matcher。 */
export const AGY_CODE_RULE_PRE_TOOL_MATCHER =
  'edit_file|write_file|replace_file_content|write_to_file|multi_replace_file_content|mcp_agy-fast_fast_apply_edits';
/** Antigravity PostToolUse 递纸条与命令结果追踪 matcher（读/写文件工具 + run_command 及其别名）。 */
export const AGY_FILE_HINT_POST_TOOL_MATCHER =
  'read_file|view_file|edit_file|write_file|replace_file_content|write_to_file|multi_replace_file_content|mcp_agy-fast_fast_apply_edits|mcp_agy-fast_fast_read_slices|mcp_agy-fast_fast_quick_outline|run_command|runCommand|run-command|run_terminal_cmd';
const AGY_FILE_HINT_HOOK_TIMEOUT_SECONDS = 5;
const MAX_AGY_HOOK_STDIN_BYTES = 4 * 1024 * 1024;
const AGY_PENDING_HINT_TTL_MS = 5 * 60 * 1000;
const MAX_AGY_PENDING_HINTS = 8;
const MAX_AGY_PRE_INVOCATION_CHARS = 2400;
const MAX_AGY_PRE_INVOCATION_WITH_STEERING_CHARS = 2800;
const AGY_HANDBOOK_DELIVERED_TTL_MS = 4 * 60 * 60 * 1000;
const AGY_HANDBOOK_CLEANUP_LIMIT = 24;

interface AgyPendingHintEntry {
  readonly ruleId: string;
  readonly ruleKind: 'code_rule' | 'skill_runtime';
  readonly toolName: string;
  readonly target: string;
  readonly assetId?: string;
  readonly message: string;
  readonly cwd?: string;
  readonly stagedAt: number;
}

interface AgyPendingHintLedger {
  readonly updatedAt: number;
  readonly entries: readonly AgyPendingHintEntry[];
}

function shouldBypassAgyPendingHintsInTestEnv(deps: AgyHookDeps): boolean {
  const isTestEnv =
    process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';
  if (!isTestEnv) return false;
  return (
    deps.homeDir === undefined &&
    deps.vigilRoot === undefined &&
    deps.guardStateDir === undefined
  );
}

function resolveAgyGuardStateBaseDir(deps: AgyHookDeps): string {
  if (typeof deps.guardStateDir === 'string' && deps.guardStateDir.trim().length > 0) {
    return deps.guardStateDir.trim();
  }
  if (typeof deps.homeDir === 'string' && deps.homeDir.trim().length > 0) {
    return join(deps.homeDir.trim(), '.agentpulse', 'guard-state');
  }
  if (typeof deps.vigilRoot === 'string' && deps.vigilRoot.trim().length > 0) {
    return join(deps.vigilRoot.trim(), 'guard-state');
  }
  return join(homedir(), '.agentpulse', 'guard-state');
}

function resolveAgyPendingHintPath(sessionId: string, deps: AgyHookDeps): string {
  const normSid = normalizeSessionId(sessionId) ?? 'default';
  const digest = createHash('sha256').update(normSid).digest('hex');
  return join(resolveAgyGuardStateBaseDir(deps), 'agy-pending-hints', `${digest}.json`);
}

function writeJsonAtomicSync(filePath: string, data: unknown): boolean {
  const dir = dirname(filePath);
  let tmpPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
    writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    if (tmpPath !== undefined) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
    }
    return false;
  }
}

function cleanupExpiredAgyHandbookMarkersSync(
  markerDir: string,
  nowMs: number,
  currentMarkerPath: string,
): void {
  try {
    const files = readdirSync(markerDir);
    let checked = 0;
    for (const file of files) {
      if (checked >= AGY_HANDBOOK_CLEANUP_LIMIT) break;
      if (!file.endsWith('.json') || file.startsWith('.tmp-')) continue;
      const fullPath = join(markerDir, file);
      if (fullPath === currentMarkerPath) continue;
      checked += 1;
      try {
        const parsed = asRecord(JSON.parse(readFileSync(fullPath, 'utf8')) as unknown);
        const deliveredAt = parsed?.deliveredAt;
        if (
          typeof deliveredAt !== 'number' ||
          !Number.isFinite(deliveredAt) ||
          nowMs - deliveredAt >= AGY_HANDBOOK_DELIVERED_TTL_MS
        ) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        rmSync(fullPath, { force: true });
      }
    }
  } catch {
    /* fail-open */
  }
}

/**
 * Antigravity PreInvocation 按项目首轮内联激活私密项目手册（<2ms，会话+项目级幂等去重，内容变更可重投）。
 */
function consumeFirstTurnProjectHandbookForAgy(input: {
  readonly sessionId: string;
  readonly cwd: string | undefined;
  readonly nowMs: number;
  readonly deps: AgyHookDeps;
}): string | undefined {
  const { sessionId, cwd, nowMs, deps } = input;
  if (shouldBypassAgyPendingHintsInTestEnv(deps)) return undefined;
  try {
    const normSid = normalizeSessionId(sessionId);
    const effectiveCwd = cwd?.trim() ?? '';
    if (normSid === undefined || effectiveCwd.length === 0 || effectiveCwd === '/') {
      return undefined;
    }

    const handbookHint = buildPrivateProjectHandbookHintSync(effectiveCwd, {
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
    });
    if (handbookHint === undefined) {
      return undefined;
    }

    const digest = createHash('sha1').update(handbookHint).digest('hex').slice(0, 12);
    const projectSlug = computeVigilProjectSlug(effectiveCwd);
    const sessionHash = createHash('sha1').update(normSid).digest('hex').slice(0, 16);
    const markerDir = join(resolveAgyGuardStateBaseDir(deps), 'agy-handbook-delivered');
    const markerPath = join(markerDir, `${sessionHash}-${projectSlug}.json`);

    try {
      const parsed = asRecord(JSON.parse(readFileSync(markerPath, 'utf8')) as unknown);
      const prevDigest = typeof parsed?.digest === 'string' ? parsed.digest : undefined;
      const deliveredAt = parsed?.deliveredAt;
      if (
        prevDigest === digest &&
        typeof deliveredAt === 'number' &&
        Number.isFinite(deliveredAt) &&
        nowMs - deliveredAt < AGY_HANDBOOK_DELIVERED_TTL_MS
      ) {
        return undefined;
      }
    } catch {
      // 标记不存在或损坏，按首次投递处理
    }

    const wrote = writeJsonAtomicSync(markerPath, {
      sessionId: normSid,
      projectSlug,
      digest,
      deliveredAt: nowMs,
    });
    if (!wrote) {
      return undefined;
    }
    cleanupExpiredAgyHandbookMarkersSync(markerDir, nowMs, markerPath);
    return handbookHint;
  } catch {
    return undefined;
  }
}

function readAgyPendingHintLedgerSync(
  filePath: string,
  nowMs: number,
): readonly AgyPendingHintEntry[] {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const obj = asRecord(parsed);
    if (obj === undefined || !Array.isArray(obj.entries)) return [];
    const entries: AgyPendingHintEntry[] = [];
    for (const rawItem of obj.entries) {
      const rec = asRecord(rawItem);
      if (rec === undefined) continue;
      const ruleId = typeof rec.ruleId === 'string' ? rec.ruleId.trim() : '';
      const ruleKind = rec.ruleKind;
      const toolName = typeof rec.toolName === 'string' ? rec.toolName.trim() : '';
      const target = typeof rec.target === 'string' ? rec.target.trim() : '';
      const message = typeof rec.message === 'string' ? rec.message.trim() : '';
      const stagedAt = rec.stagedAt;
      if (
        ruleId.length === 0 ||
        (ruleKind !== 'code_rule' && ruleKind !== 'skill_runtime') ||
        toolName.length === 0 ||
        message.length === 0 ||
        typeof stagedAt !== 'number' ||
        !Number.isFinite(stagedAt) ||
        nowMs - stagedAt > AGY_PENDING_HINT_TTL_MS
      ) {
        continue;
      }
      entries.push({
        ruleId,
        ruleKind,
        toolName,
        target: target.length > 0 ? target : toolName,
        ...(typeof rec.assetId === 'string' && rec.assetId.trim().length > 0
          ? { assetId: rec.assetId.trim() }
          : {}),
        message,
        ...(typeof rec.cwd === 'string' && rec.cwd.trim().length > 0
          ? { cwd: rec.cwd.trim() }
          : {}),
        stagedAt,
      });
    }
    return entries;
  } catch {
    return [];
  }
}

function writeAgyPendingHintLedgerAtomicSync(
  filePath: string,
  ledger: AgyPendingHintLedger,
): void {
  const dir = dirname(filePath);
  let tmpPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
    writeFileSync(tmpPath, JSON.stringify(ledger), 'utf8');
    renameSync(tmpPath, filePath);
  } catch {
    if (tmpPath !== undefined) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function stageAgyPendingHint(
  sessionId: string,
  entry: AgyPendingHintEntry,
  deps: AgyHookDeps,
): void {
  if (shouldBypassAgyPendingHintsInTestEnv(deps)) return;
  try {
    const filePath = resolveAgyPendingHintPath(sessionId, deps);
    const existing = readAgyPendingHintLedgerSync(filePath, entry.stagedAt);
    const deduped = existing.filter((item) => item.ruleId !== entry.ruleId);
    const next = [...deduped, entry].slice(-MAX_AGY_PENDING_HINTS);
    writeAgyPendingHintLedgerAtomicSync(filePath, {
      updatedAt: entry.stagedAt,
      entries: next,
    });
  } catch {
    /* fail-open */
  }
}

function consumeAgyPendingHints(
  sessionId: string,
  fallbackCwd: string | undefined,
  deps: AgyHookDeps,
): readonly AgyPendingHintEntry[] {
  if (shouldBypassAgyPendingHintsInTestEnv(deps)) return [];
  try {
    const filePath = resolveAgyPendingHintPath(sessionId, deps);
    if (!existsSync(filePath)) return [];
    const nowMs = (deps.now ?? (() => Date.now()))();
    const entries = readAgyPendingHintLedgerSync(filePath, nowMs);
    writeAgyPendingHintLedgerAtomicSync(filePath, {
      updatedAt: nowMs,
      entries: [],
    });
    if (entries.length === 0) return [];
    for (const entry of entries) {
      const effectiveCwd = entry.cwd ?? fallbackCwd;
      const projectKey =
        effectiveCwd !== undefined && effectiveCwd.length > 0
          ? resolveUnifiedHookContext({
              agent: AGY_AGENT_TYPE,
              cwd: effectiveCwd,
              toolName: entry.toolName,
              toolInput: {},
            }).projectKey ?? 'project'
          : undefined;
      recordPolicyHitBestEffort(
        {
          agent: AGY_AGENT_TYPE,
          ...(projectKey === undefined ? {} : { projectKey }),
          ruleId: entry.ruleId,
          ruleKind: entry.ruleKind,
          decision: 'warn',
          toolName: entry.toolName,
          target: entry.target,
          ...(entry.assetId === undefined ? {} : { assetId: entry.assetId }),
          timestamp: nowMs,
        },
        deps.policyDbPath,
      );
    }
    return entries;
  } catch {
    return [];
  }
}

function normalizeAgyMutationArgsForGuard(args: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...args };
  if (
    typeof args.TargetFile === 'string' &&
    args.TargetFile.trim().length > 0 &&
    normalized.file_path === undefined &&
    normalized.Path === undefined
  ) {
    normalized.file_path = args.TargetFile.trim();
  }
  if (
    typeof args.CodeContent === 'string' &&
    args.CodeContent.length > 0 &&
    normalized.content === undefined &&
    normalized.Content === undefined
  ) {
    normalized.content = args.CodeContent;
  }
  if (
    typeof args.ReplacementContent === 'string' &&
    args.ReplacementContent.length > 0 &&
    normalized.replacement === undefined
  ) {
    normalized.replacement = args.ReplacementContent;
  }
  return normalized;
}

const AGY_ERROR_EXIT_CODE_LINE_RE = /^Command exited with code [1-9]\d*\.?(?:\s|$)/mu;

const AGY_PRIORITY_ERROR_KEYS = [
  'error_message',
  'errorMessage',
  'error_text',
  'errorText',
  'stderr',
  'error',
  'message',
  'reason',
] as const;

const AGY_ALL_ERROR_TEXT_KEYS = [
  ...AGY_PRIORITY_ERROR_KEYS,
  'output',
  'content',
  'text',
] as const;

const AGY_RESULT_CONTAINER_KEYS = [
  'toolResult',
  'tool_result',
  'toolResponse',
  'tool_response',
  'result',
  'response',
] as const;

const AGY_RESULT_STRING_KEYS = [
  ...AGY_RESULT_CONTAINER_KEYS,
  'output',
  'content',
  'text',
  'stdout',
  'stderr',
] as const;

/**
 * Extracts bounded error text from an Antigravity PostToolUse payload for
 * downstream loop-breaker error fingerprinting.
 */
export function extractAgyPostToolErrorText(payload: unknown): string | undefined {
  const root = asRecord(payload);
  if (root === undefined) return undefined;

  const directPriority = pickString(root, AGY_PRIORITY_ERROR_KEYS);
  if (directPriority !== undefined) {
    return directPriority.slice(0, 2000);
  }

  const rootErrorObj = asRecord(root.error);
  if (rootErrorObj !== undefined) {
    const fromRootError = pickString(rootErrorObj, AGY_ALL_ERROR_TEXT_KEYS);
    if (fromRootError !== undefined) {
      return fromRootError.slice(0, 2000);
    }
  }

  for (const key of AGY_RESULT_CONTAINER_KEYS) {
    const raw = root[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim().slice(0, 2000);
    }
    const rec = asRecord(raw);
    if (rec !== undefined) {
      const fromRec = pickString(rec, AGY_ALL_ERROR_TEXT_KEYS);
      if (fromRec !== undefined) {
        return fromRec.slice(0, 2000);
      }
      const nestedErr = asRecord(rec.error);
      if (nestedErr !== undefined) {
        const fromNested = pickString(nestedErr, AGY_ALL_ERROR_TEXT_KEYS);
        if (fromNested !== undefined) {
          return fromNested.slice(0, 2000);
        }
      }
    }
  }

  for (const callKey of ['toolCall', 'tool_call'] as const) {
    const callRec = asRecord(root[callKey]);
    if (callRec === undefined) continue;
    const fromCall = pickString(callRec, AGY_ALL_ERROR_TEXT_KEYS);
    if (fromCall !== undefined) {
      return fromCall.slice(0, 2000);
    }
    const callErr = asRecord(callRec.error);
    if (callErr !== undefined) {
      const fromCallErr = pickString(callErr, AGY_ALL_ERROR_TEXT_KEYS);
      if (fromCallErr !== undefined) {
        return fromCallErr.slice(0, 2000);
      }
    }
    for (const key of [...AGY_RESULT_CONTAINER_KEYS, 'output'] as const) {
      const raw = callRec[key];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        return raw.trim().slice(0, 2000);
      }
      const nestedRec = asRecord(raw);
      if (nestedRec !== undefined) {
        const fromNestedRec = pickString(nestedRec, AGY_ALL_ERROR_TEXT_KEYS);
        if (fromNestedRec !== undefined) {
          return fromNestedRec.slice(0, 2000);
        }
      }
    }
  }

  const fallbackRootText = pickString(root, ['output', 'content', 'text']);
  return fallbackRootText?.slice(0, 2000);
}

function detectAgyPostToolError(payload: unknown): boolean {
  const root = asRecord(payload);
  if (root === undefined) return false;
  const candidates = [
    root,
    asRecord(root.toolCall),
    asRecord(root.tool_call),
    asRecord(root.toolResult),
    asRecord(root.tool_result),
    asRecord(root.toolResponse),
    asRecord(root.tool_response),
    asRecord(root.result),
    asRecord(root.response),
  ];
  for (const obj of candidates) {
    if (obj === undefined) continue;
    if (obj.isError === true || obj.is_error === true || obj.success === false) {
      return true;
    }
    const exitCode =
      typeof obj.exitCode === 'number'
        ? obj.exitCode
        : typeof obj.exit_code === 'number'
          ? obj.exit_code
          : undefined;
    if (exitCode !== undefined && exitCode !== 0) {
      return true;
    }
    const status =
      typeof obj.status === 'string'
        ? obj.status.trim().toLowerCase()
        : typeof obj.resultType === 'string'
          ? obj.resultType.trim().toLowerCase()
          : '';
    if (status === 'error' || status === 'failed' || status === 'failure') {
      return true;
    }
    if (
      (typeof obj.error === 'string' && obj.error.trim().length > 0) ||
      asRecord(obj.error) !== undefined
    ) {
      return true;
    }
    for (const key of AGY_RESULT_STRING_KEYS) {
      const raw = obj[key];
      if (typeof raw === 'string' && AGY_ERROR_EXIT_CODE_LINE_RE.test(raw)) {
        return true;
      }
    }
  }
  return false;
}

// ============================================================================
// 问答结果 → 中文反馈（回灌给 AGY 的 deny reason）
// ============================================================================

function renderAnswer(answer: InteractionAnswer | undefined): string {
  if (answer === undefined) {
    return '（用户未作答，请按你的最佳判断继续）';
  }
  const selected = (answer.selectedOptions ?? [])
    .map((option) => (typeof option === 'string' ? option.trim() : ''))
    .filter((option) => option.length > 0);
  const customText = typeof answer.customText === 'string' ? answer.customText.trim() : '';

  if (answer.skipped === true) {
    const custom = customText.length > 0 ? `（补充：${customText}）` : '';
    return `（用户在灵动岛选择了跳过，请按你的最佳判断继续）${custom}`;
  }
  if (selected.length === 0 && customText.length === 0) {
    return '（用户未作答，请按你的最佳判断继续）';
  }

  const parts: string[] = [];
  if (selected.length > 0) parts.push(selected.join('、'));
  if (customText.length > 0) parts.push(`（补充：${customText}）`);
  return parts.join('');
}

/**
 * 把灵动岛里的作答整理成 AGY 能直接读懂的中文指令。
 * 输出会被塞进 `{ decision: 'deny', reason }`，AGY 会把 reason 当作工具结果回灌给模型。
 */
export function formatAnswersReason(
  questions: readonly InteractionQuestionItem[],
  answers: readonly InteractionAnswer[] | undefined,
): string {
  const byIndex = new Map<number, InteractionAnswer>();
  for (const answer of answers ?? []) {
    if (typeof answer?.questionIndex !== 'number') continue;
    if (!byIndex.has(answer.questionIndex)) {
      byIndex.set(answer.questionIndex, answer);
    }
  }

  const lines: string[] = [
    '用户已在 Vigil 灵动岛直接回答了以下问题，请直接基于这些回答继续执行，无需再次调用 ask_question：',
  ];
  questions.forEach((question, index) => {
    const suffix = question.isMultiSelect ? '（多选）' : '';
    lines.push(`${index + 1}. 问题：${question.question}${suffix}`);
    lines.push(`   回答：${renderAnswer(byIndex.get(index))}`);
  });
  return lines.join('\n');
}

// ============================================================================
// Socket 安全校验 + 单次双向请求
// ============================================================================

function currentUid(): number {
  try {
    return typeof process.getuid === 'function' ? process.getuid() : 0;
  } catch {
    return 0;
  }
}

/**
 * socket 文件必须是「当前 uid 拥有的真 socket」，符号链接/普通文件一律拒绝。
 * 与 Pi 心跳扩展 socketIsOwnedByUser() 同一套判据（防他人放置同名 socket 劫持）。
 */
function socketFileIsTrusted(socketPath: string): boolean {
  if (typeof socketPath !== 'string' || socketPath.length === 0) return false;
  if (socketPath.startsWith(WINDOWS_PIPE_PREFIX)) return true;
  try {
    const stats = lstatSync(socketPath);
    if (stats.isSymbolicLink()) return false;
    if (!stats.isSocket()) return false;
    return Number(stats.uid) === Number(currentUid());
  } catch {
    return false;
  }
}

function fallbackResponse(requestId: string): InteractionResponse {
  return { requestId, action: 'fallback_native' };
}

function isInteractionResponse(value: unknown): value is InteractionResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { requestId?: unknown; action?: unknown };
  if (typeof candidate.requestId !== 'string') return false;
  return (
    candidate.action === 'allow' ||
    candidate.action === 'always_allow' ||
    candidate.action === 'deny' ||
    candidate.action === 'answer' ||
    candidate.action === 'fallback_native'
  );
}

/**
 * 向 Daemon 发一次阻塞式 interaction_request，并等待匹配 requestId 的
 * interaction_result。任何异常路径（socket 不存在 / 非本人 socket / 连接失败 /
 * 超时 / EOF / 坏 JSON）都 resolve 成 `fallback_native`，绝不让调用方挂住。
 */
export function sendInteractionRequest(
  socketPath: string,
  request: InteractionRequest,
  timeoutMs: number,
): Promise<InteractionResponse> {
  const fallback = fallbackResponse(request.requestId);
  return new Promise<InteractionResponse>((resolve) => {
    if (!socketFileIsTrusted(socketPath)) {
      resolve(fallback);
      return;
    }

    let socket: Socket;
    try {
      socket = connect(socketPath);
    } catch {
      resolve(fallback);
      return;
    }

    let settled = false;
    let buffer = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => finish(fallback), Math.max(1, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
    }

    function finish(response: InteractionResponse): void {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {
        /* 忽略 */
      }
      resolve(response);
    }

    socket.setEncoding('utf8');
    socket.on('error', () => finish(fallback));
    socket.on('close', () => finish(fallback));
    socket.on('end', () => finish(fallback));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (line.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof parsed !== 'object' || parsed === null) continue;
        const message = parsed as { type?: unknown; response?: unknown };
        if (message.type !== 'interaction_result') continue;
        const response = message.response;
        if (!isInteractionResponse(response)) continue;
        if (response.requestId !== request.requestId) continue;
        finish(response);
        return;
      }
    });
    socket.once('connect', () => {
      try {
        socket.write(`${JSON.stringify({ type: 'interaction_request', request })}\n`);
      } catch {
        finish(fallback);
      }
    });
  });
}

function sendAgySafetyBeaconBestEffort(
  socketPath: string,
  event: BeaconEvent,
  timeoutMs = 120,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (!socketFileIsTrusted(socketPath)) {
      resolve(false);
      return;
    }
    let socket: Socket;
    try {
      socket = connect(socketPath);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish(false), Math.max(20, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(ok);
    };
    socket.on('error', () => finish(false));
    socket.on('close', () => finish(false));
    socket.once('connect', () => {
      try {
        socket.write(`${JSON.stringify({ type: 'beacon', event })}\n`, () => finish(true));
      } catch {
        finish(false);
      }
    });
  });
}

// ============================================================================
// PreToolUse 核心决策
// ============================================================================

export type AgyHookDecision =
  | { readonly decision: 'allow' }
  | { readonly decision: 'deny'; readonly reason: string }
  | { readonly decision: 'ask' };

export interface AgyHookDeps {
  /** 覆盖 Daemon socket 路径（默认跟随 IPC 适配器解析）。 */
  readonly socketPath?: string;
  /** 注入点：单测用它替换真实 socket 往返。 */
  readonly requestInteraction?: (
    request: InteractionRequest,
    timeoutMs: number,
  ) => Promise<InteractionResponse>;
  readonly now?: () => number;
  /** 请求里携带的会话标识（AGY 未提供时用于 UI 归组）。 */
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly projectName?: string;
  /** 可选：显式注入策略集（单测或上层预加载用；缺省时同步读取全局+项目 .agentpulse/rules.json）。 */
  readonly policy?: AgentPulsePolicy;
  readonly globalPolicyPath?: string;
  readonly traceRecorder?: TraceRecorderPort;
  readonly policyDbPath?: string;
  /** 可选：显式覆盖内置高危命令拦截开关（默认读取 guard-config.json / 环境变量，默认关闭）。 */
  readonly dangerousCommandGuardEnabled?: boolean;
  /** 可选：显式覆盖防浪费慢命令/大 cat 拦截开关（测试隔离用）。 */
  readonly preventRunawayCommandEnabled?: boolean;
  /** 可选：显式覆盖防会话挂死（Watch / logs -f / 裸 REPL）拦截开关。 */
  readonly preventInteractiveHangEnabled?: boolean;
  /** 可选：显式覆盖硬编码密钥写入与凭据外发门禁开关。 */
  readonly secretGuardEnabled?: boolean;
  /** 可选：显式覆盖运行时护栏提示开关。 */
  readonly runtimeGuardrailHintsEnabled?: boolean;
  /** 可选：注入轻量非阻塞 beacon 发送器（单测或脱沙箱安全快照通知用）。 */
  readonly sendBeacon?: (event: BeaconEvent) => Promise<boolean | void> | boolean | void;
  /** 可选：显式覆盖 AGY 灵动岛接管 ask_question 开关（默认读取 guard-config.json，缺省为 true）。 */
  readonly agyIslandQuestionReplyEnabled?: boolean;
  /** 可选：覆盖 guard-config.json 路径（测试隔离用）。 */
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly steeringDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly isHeadless?: boolean;
}

interface ParsedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function pickString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** AGY 的 args 可能是 JSON 字符串（stringified），这里统一解成对象。 */
function normalizeArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return asRecord(parsed) ?? {};
    } catch {
      // 极少数情况是裸命令字符串（如 run_command 直接给了 shell 命令）
      return { command: trimmed };
    }
  }
  return asRecord(raw) ?? {};
}

function parseToolCall(payload: unknown): ParsedToolCall {
  const root = asRecord(payload) ?? {};
  const rawCall = root.toolCall ?? root.tool_call ?? root.tool ?? root;
  const call = asRecord(rawCall) ?? {};
  const name =
    pickString(call, ['name', 'toolName', 'tool_name', 'tool']) ??
    pickString(root, ['name', 'toolName', 'tool_name', 'tool']) ??
    '';
  const rawArgs =
    call.args ??
    call.arguments ??
    call.input ??
    call.tool_input ??
    call.toolInput ??
    call.parameters ??
    root.tool_input ??
    root.toolInput ??
    root.args;
  return { name, args: normalizeArgs(rawArgs) };
}

function normalizeOption(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const record = asRecord(raw);
  if (record === undefined) return undefined;
  return pickString(record, ['label', 'text', 'title', 'value', 'name', 'id']);
}

/** 把 AGY 的 questions 入参规范化成端口契约里的 InteractionQuestionItem[]。 */
export function extractQuestions(
  args: Record<string, unknown>,
): readonly InteractionQuestionItem[] {
  const raw = args.questions ?? args.question ?? args.items ?? args.prompts;
  const list: unknown[] =
    Array.isArray(raw) ? raw : typeof raw === 'string' || asRecord(raw) !== undefined ? [raw] : [];

  const questions: InteractionQuestionItem[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text.length === 0) continue;
      questions.push({ question: text, options: [], isMultiSelect: false });
      continue;
    }
    const record = asRecord(item);
    if (record === undefined) continue;
    const text = pickString(record, ['question', 'text', 'title', 'prompt', 'header']);
    if (text === undefined) continue;
    const rawOptions = record.options ?? record.choices ?? record.items ?? record.answers;
    const options: string[] = [];
    if (Array.isArray(rawOptions)) {
      for (const option of rawOptions) {
        const normalized = normalizeOption(option);
        if (normalized !== undefined) options.push(normalized);
      }
    }
    const multi =
      record.is_multi_select === true ||
      record.isMultiSelect === true ||
      record.multiSelect === true ||
      record.multi === true ||
      record.multiple === true;
    questions.push({ question: text, options, isMultiSelect: multi });
  }
  return questions;
}

function resolveRequestor(
  deps: AgyHookDeps,
): (request: InteractionRequest, timeoutMs: number) => Promise<InteractionResponse> {
  if (deps.requestInteraction !== undefined) return deps.requestInteraction;
  const socketPath = deps.socketPath ?? defaultSocketPath();
  return (request, timeoutMs) => sendInteractionRequest(socketPath, request, timeoutMs);
}

function normalizeWorkspacePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let candidate = raw.trim();
  if (candidate.length === 0) return undefined;
  if (/^file:\/\//iu.test(candidate)) {
    const stripped = candidate.replace(/^file:\/\/(?:localhost)?/iu, '');
    try {
      candidate = decodeURIComponent(stripped);
    } catch {
      candidate = stripped;
    }
    if (/^\/[A-Za-z]:[/\\]/u.test(candidate)) {
      candidate = candidate.slice(1);
    }
  }
  const normalized = candidate.length > 1 ? candidate.replace(/[/\\]+$/u, '') : candidate;
  if (!normalized.startsWith('/') && !/^[A-Za-z]:[/\\]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

function isGeminiInternalPath(filePath: string): boolean {
  const forward = filePath.replace(/\\/gu, '/');
  return forward.includes('/.gemini/') || forward.endsWith('/.gemini');
}

function usableWorkspacePath(raw: unknown): string | undefined {
  const normalized = normalizeWorkspacePath(raw);
  if (normalized === undefined || isGeminiInternalPath(normalized)) {
    return undefined;
  }
  return normalized;
}

function extractWorkspaceCandidates(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        /* 退化为单字符串 */
      }
    }
    return [trimmed];
  }
  return [];
}

function pickWorkspaceFromRecord(record: Record<string, unknown> | undefined): string | undefined {
  if (record === undefined) return undefined;
  for (const key of ['workspacePaths', 'workspace_paths', 'workspaceUris', 'workspace_uris']) {
    for (const candidate of extractWorkspaceCandidates(record[key])) {
      const usable = usableWorkspacePath(candidate);
      if (usable !== undefined) return usable;
    }
  }
  for (const key of ['cwd', 'workingDirectory', 'working_directory']) {
    const usable = usableWorkspacePath(record[key]);
    if (usable !== undefined) return usable;
  }
  return undefined;
}

function resolveCwdFromArgs(args: Record<string, unknown>): string | undefined {
  for (const key of ['cwd', 'Cwd', 'workingDirectory', 'working_directory']) {
    const usable = usableWorkspacePath(args[key]);
    if (usable !== undefined) return usable;
  }
  const command = pickString(args, ['CommandLine', 'command', 'cmd', 'script', 'commandLine']);
  if (command !== undefined) {
    const cdMatch = /(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/u.exec(command);
    const cdTarget = cdMatch?.[1] ?? cdMatch?.[2] ?? cdMatch?.[3];
    const usable = usableWorkspacePath(cdTarget);
    if (usable !== undefined) return usable;
  }
  for (const key of ['Path', 'path', 'filePath', 'file_path', 'TargetFile', 'target_file']) {
    const usable = usableWorkspacePath(args[key]);
    if (usable !== undefined) {
      return extname(usable).length > 0 ? dirname(usable) : usable;
    }
  }
  return undefined;
}

function resolveSessionId(payload: unknown, deps: AgyHookDeps): string {
  const root = asRecord(payload);
  const metadata = asRecord(root?.metadata);
  const context = asRecord(root?.context);
  const keys = ['conversationId', 'conversation_id', 'sessionId', 'session_id'] as const;
  for (const source of [root, metadata, context]) {
    if (source === undefined) continue;
    const found = pickString(source, keys);
    if (found !== undefined) return found;
  }
  if (typeof deps.sessionId === 'string' && deps.sessionId.trim().length > 0) {
    return deps.sessionId.trim();
  }
  return 'unknown';
}

function resolveCwd(payload: unknown, parsed: ParsedToolCall, deps: AgyHookDeps): string {
  if (typeof deps.cwd === 'string' && deps.cwd.trim().length > 0) {
    return normalizeWorkspacePath(deps.cwd) ?? deps.cwd.trim();
  }
  const root = asRecord(payload);
  const fromPayload =
    pickWorkspaceFromRecord(root) ??
    pickWorkspaceFromRecord(asRecord(root?.metadata)) ??
    pickWorkspaceFromRecord(asRecord(root?.context));
  if (fromPayload !== undefined) return fromPayload;

  let currentCwd = '';
  try {
    currentCwd = process.cwd();
  } catch {
    currentCwd = '';
  }
  const fromProcess = usableWorkspacePath(currentCwd);
  if (fromProcess !== undefined) return fromProcess;

  const fromArgs = resolveCwdFromArgs(parsed.args);
  if (fromArgs !== undefined) return fromArgs;

  return '';
}

function stripFileHintLineSuffix(raw: string): string {
  return raw
    .trim()
    .replace(/#L\d+(?:-L?\d+)?$/iu, '')
    .replace(/:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/u, '')
    .trim();
}

function extractExplicitCwdFromPayload(
  payload: unknown,
  args: Record<string, unknown>,
): string | undefined {
  const root = asRecord(payload);
  for (const source of [root, asRecord(root?.metadata), asRecord(root?.context)]) {
    if (source === undefined) continue;
    for (const key of ['cwd', 'workingDirectory', 'working_directory']) {
      const usable = usableWorkspacePath(source[key]);
      if (usable !== undefined) return usable;
    }
  }
  for (const key of ['cwd', 'Cwd', 'workingDirectory', 'working_directory']) {
    const usable = usableWorkspacePath(args[key]);
    if (usable !== undefined) return usable;
  }
  return undefined;
}

function collectWorkspacePathsFromPayload(payload: unknown): string[] {
  const root = asRecord(payload);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const source of [root, asRecord(root?.metadata), asRecord(root?.context)]) {
    if (source === undefined) continue;
    for (const key of ['workspacePaths', 'workspace_paths', 'workspaceUris', 'workspace_uris']) {
      for (const candidate of extractWorkspaceCandidates(source[key])) {
        const usable = usableWorkspacePath(candidate);
        if (usable !== undefined && !seen.has(usable)) {
          seen.add(usable);
          out.push(usable);
        }
      }
    }
  }
  return out;
}

function extractTargetFilePathsFromArgs(args: Record<string, unknown>): string[] {
  const rawCandidates: string[] = [];
  for (const key of [
    'Path',
    'path',
    'file_path',
    'filePath',
    'TargetFile',
    'AbsolutePath',
    'target',
    'file',
    'notebook_path',
    'target_file',
    'targetFile',
  ]) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      rawCandidates.push(val.trim());
    }
  }
  for (const key of ['paths', 'outlines']) {
    const arr = args[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim().length > 0) {
          rawCandidates.push(item.trim());
        }
      }
    }
  }
  if (Array.isArray(args.slices)) {
    for (const item of args.slices) {
      const rec = asRecord(item);
      if (rec === undefined) continue;
      const p = pickString(rec, ['path', 'Path']);
      if (p !== undefined) rawCandidates.push(p);
    }
  }
  if (Array.isArray(args.lineRanges)) {
    for (const item of args.lineRanges) {
      if (typeof item === 'string' && item.trim().length > 0) {
        const cleaned = stripFileHintLineSuffix(item);
        if (cleaned.length > 0) rawCandidates.push(cleaned);
      }
    }
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      const rec = asRecord(item);
      if (rec === undefined) continue;
      const p = pickString(rec, ['path', 'Path', 'file_path', 'filePath']);
      if (p !== undefined) rawCandidates.push(p);
    }
  }

  const normalized: string[] = [];
  for (const candidate of rawCandidates) {
    const norm = normalizeWorkspacePath(candidate);
    if (norm !== undefined) {
      normalized.push(norm);
    }
  }
  return normalized;
}

function resolveAncestorRealPathSync(targetPath: string): string {
  let current = resolve(targetPath);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : resolve(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(targetPath);
      tail.push(basename(current));
      current = parent;
    }
  }
}

function isTargetWithinWorkspacePrefix(targetPath: string, workspacePath: string): boolean {
  const normCompare = (p: string): string => {
    const slash = p.replace(/\\/gu, '/');
    return slash.length > 1 ? slash.replace(/\/+$/u, '') : slash;
  };
  const normTarget = normCompare(targetPath);
  const normWs = normCompare(workspacePath);
  if (normTarget === normWs || normTarget.startsWith(normWs === '/' ? '/' : `${normWs}/`)) {
    return true;
  }
  try {
    const realTarget = normCompare(resolveAncestorRealPathSync(targetPath));
    const realWs = normCompare(resolveAncestorRealPathSync(workspacePath));
    return realTarget === realWs || realTarget.startsWith(realWs === '/' ? '/' : `${realWs}/`);
  } catch {
    return false;
  }
}

function resolveFileHintCwd(
  payload: unknown,
  args: Record<string, unknown>,
  deps: AgyHookDeps,
): string | undefined {
  if (typeof deps.cwd === 'string' && deps.cwd.trim().length > 0) {
    return normalizeWorkspacePath(deps.cwd) ?? deps.cwd.trim();
  }
  const explicit = extractExplicitCwdFromPayload(payload, args);
  if (explicit !== undefined) return explicit;

  const workspaces = collectWorkspacePathsFromPayload(payload);
  if (workspaces.length === 0) return undefined;
  if (workspaces.length === 1) return workspaces[0];

  const targetPaths = extractTargetFilePathsFromArgs(args);
  let bestMatch: string | undefined;
  for (const ws of workspaces) {
    if (targetPaths.some((target) => isTargetWithinWorkspacePrefix(target, ws))) {
      if (bestMatch === undefined || ws.length > bestMatch.length) {
        bestMatch = ws;
      }
    }
  }
  return bestMatch ?? workspaces[0];
}

function buildRequest(
  payload: unknown,
  deps: AgyHookDeps,
  parsed: ParsedToolCall,
  kind: InteractionRequest['kind'],
  timeoutMs: number,
  extra: {
    readonly reason?: string;
    readonly command?: string;
    readonly questions?: readonly InteractionQuestionItem[];
    readonly origin?: InteractionRequest['origin'];
    readonly transport?: InteractionRequest['transport'];
    readonly presentationMode?: InteractionRequest['presentationMode'];
    readonly policyRuleLabel?: string;
    readonly policyRuleSource?: InteractionPolicyRuleSource;
    readonly policyRuleSources?: readonly string[];
    readonly policyRuleOriginScope?: InteractionPolicyRuleOriginScope;
    readonly matchedCommandSpans?: readonly { readonly start: number; readonly end: number }[];
    readonly prePushInlineMutation?: {
      readonly matched: boolean;
      readonly kind: string;
      readonly summary: string;
    };
    readonly brief?: InteractionRequest['brief'];
    readonly requiresSafetyCheckpoint?: boolean;
  },
): InteractionRequest {
  const now = (deps.now ?? (() => Date.now()))();
  const cwd = resolveCwd(payload, parsed, deps);
  const sessionId = resolveSessionId(payload, deps);
  const derivedName = cwd.length > 0 ? basename(cwd) : '';
  const projectName =
    deps.projectName ?? (derivedName.length > 0 ? derivedName : 'Antigravity');
  return {
    requestId: randomUUID(),
    kind,
    ...(extra.origin === undefined ? {} : { origin: extra.origin }),
    ...(extra.transport === undefined ? {} : { transport: extra.transport }),
    ...(extra.presentationMode === undefined ? {} : { presentationMode: extra.presentationMode }),
    ...(extra.policyRuleLabel === undefined ? {} : { policyRuleLabel: extra.policyRuleLabel }),
    ...(extra.policyRuleSource === undefined ? {} : { policyRuleSource: extra.policyRuleSource }),
    ...(extra.policyRuleSources === undefined ? {} : { policyRuleSources: extra.policyRuleSources }),
    ...(extra.policyRuleOriginScope === undefined
      ? {}
      : { policyRuleOriginScope: extra.policyRuleOriginScope }),
    ...(extra.matchedCommandSpans === undefined
      ? {}
      : { matchedCommandSpans: extra.matchedCommandSpans }),
    ...(extra.prePushInlineMutation === undefined
      ? {}
      : { prePushInlineMutation: extra.prePushInlineMutation }),
    ...(extra.brief === undefined ? {} : { brief: extra.brief }),
    ...(extra.requiresSafetyCheckpoint === true ? { requiresSafetyCheckpoint: true } : {}),
    agentType: AGY_AGENT_TYPE,
    sessionId,
    cwd,
    projectName,
    toolName: parsed.name,
    createdAt: now,
    expiresAt: Number.isFinite(timeoutMs) && timeoutMs > 0 ? now + timeoutMs : 0,
    ...(extra.command === undefined ? {} : { command: extra.command }),
    ...(extra.reason === undefined ? {} : { reason: extra.reason }),
    ...(extra.questions === undefined ? {} : { questions: extra.questions }),
  };
}

async function handleAskQuestion(
  payload: unknown,
  parsed: ParsedToolCall,
  deps: AgyHookDeps,
): Promise<AgyHookDecision> {
  const islandReplyEnabled =
    deps.agyIslandQuestionReplyEnabled ??
    isAgyIslandQuestionReplyEnabledSync(deps.homeDir, deps.guardConfigPath);
  if (!islandReplyEnabled) {
    return { decision: 'allow' };
  }

  const questions = extractQuestions(parsed.args);
  if (questions.length === 0) {
    // 解析不出结构化问题：放行交回 AGY 原生问答弹窗，别浪费阻塞往返，也绝不能返回 ask 触发 permission check 冲突。
    return { decision: 'allow' };
  }

  const request = resolveRequestor(deps);
  const built = buildRequest(payload, deps, parsed, 'question', QUESTION_TIMEOUT_MS, {
    origin: 'host_native_prompt',
    transport: 'protocol_hook',
    presentationMode: questions.some((q) => q.isMultiSelect) ? 'multi_select' : 'single_select',
    questions,
  });

  const response = await request(built, QUESTION_TIMEOUT_MS);
  if (response.action === 'answer') {
    const answers = response.answers ?? [];
    const hasAnswer = answers.some(
      (answer) =>
        (answer.selectedOptions ?? []).length > 0 ||
        (typeof answer.customText === 'string' && answer.customText.trim().length > 0) ||
        answer.skipped === true,
    );
    if (hasAnswer) {
      return { decision: 'deny', reason: formatAnswersReason(questions, answers) };
    }
  }
  if (response.action === 'deny') {
    return {
      decision: 'deny',
      reason:
        response.reason !== undefined && response.reason.trim().length > 0
          ? response.reason
          : '用户在 Vigil 灵动岛拒绝了该提问',
    };
  }
  // fallback_native / 空答案 / 超时 / 离线 / 前台退让：放行工具本身执行，由 AGY 弹出原生问答卡片。
  // 不能返回 `ask`：AGY 宿主会把 `ask` 解释为对该工具做 permission check，
  // 用户在原生问答卡提交后会因交互类型不匹配而报错 `unexpected user interaction type: not permission`。
  return { decision: 'allow' };
}

async function handleDangerousCommand(
  payload: unknown,
  parsed: ParsedToolCall,
  command: string,
  deps: AgyHookDeps,
  reason = DANGEROUS_COMMAND_REASON,
  policyRuleLabel = DANGEROUS_COMMAND_RULE_LABEL,
  requiresSafetyCheckpoint = false,
  policyRuleSource?: InteractionPolicyRuleSource,
  policyRuleOriginScope?: InteractionPolicyRuleOriginScope,
  extraMeta?: {
    readonly policyRuleSources?: readonly string[];
    readonly matchedCommandSpans?: readonly { readonly start: number; readonly end: number }[];
    readonly prePushInlineMutation?: {
      readonly matched: boolean;
      readonly kind: string;
      readonly summary: string;
    };
    readonly targetPaths?: readonly string[];
  },
): Promise<AgyHookDecision> {
  const request = resolveRequestor(deps);
  const cwd = resolveCwd(payload, parsed, deps);
  const brief =
    extraMeta?.targetPaths !== undefined && extraMeta.targetPaths.length > 0
      ? analyzeApprovalRequest({
          toolName: parsed.name,
          command,
          reason,
          cwd,
          targetPaths: extraMeta.targetPaths,
        })
      : undefined;
  const built = buildRequest(payload, deps, parsed, 'permission', PERMISSION_TIMEOUT_MS, {
    origin: 'vigil_policy_hook',
    transport: 'protocol_hook',
    presentationMode: 'policy_gate',
    policyRuleLabel,
    ...(policyRuleSource === undefined ? {} : { policyRuleSource }),
    ...(extraMeta?.policyRuleSources === undefined
      ? {}
      : { policyRuleSources: extraMeta.policyRuleSources }),
    ...(policyRuleOriginScope === undefined ? {} : { policyRuleOriginScope }),
    ...(extraMeta?.matchedCommandSpans === undefined
      ? {}
      : { matchedCommandSpans: extraMeta.matchedCommandSpans }),
    ...(extraMeta?.prePushInlineMutation === undefined
      ? {}
      : { prePushInlineMutation: extraMeta.prePushInlineMutation }),
    ...(brief === undefined ? {} : { brief }),
    command,
    reason,
    ...(requiresSafetyCheckpoint ? { requiresSafetyCheckpoint: true } : {}),
  });

  const response = await request(built, PERMISSION_TIMEOUT_MS);
  if (response.action === 'allow' || response.action === 'always_allow') {
    return { decision: 'allow' };
  }
  if (response.action === 'deny') {
    return {
      decision: 'deny',
      reason:
        response.reason !== undefined && response.reason.trim().length > 0
          ? response.reason
          : '用户在 Vigil 灵动岛拒绝了该命令执行',
    };
  }
  // fallback_native / 超时 / 离线：交回 AGY 原生确认框。
  return { decision: 'ask' };
}

function recordHookDecision(
  deps: AgyHookDeps,
  data: {
    readonly action: 'deny' | 'confirm';
    readonly ruleId: string;
    readonly reason: string;
    readonly command: string;
    readonly cwd: string;
  },
): void {
  if (
    deps.traceRecorder === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return;
  }
  try {
    const recorder = deps.traceRecorder ?? new FileTraceRecorder({ source: 'hook' });
    recorder.record('hook_decision', {
      action: data.action,
      ruleId: data.ruleId,
      reason: data.reason,
      command: data.command.slice(0, 160),
      cwd: data.cwd,
    });
  } catch {
    /* fail-safe */
  }
}

function isBypassSandboxRequested(args: Record<string, unknown>): boolean {
  for (const key of ['BypassSandbox', 'bypassSandbox', 'bypass_sandbox']) {
    const raw = args[key];
    if (raw === true || raw === 'true') {
      return true;
    }
  }
  return false;
}

/**
 * AGY PreToolUse hook 主入口。
 *
 * 快速退让通道（0ms、绝不连 socket，返回 `ask` 交由 AGY 原生权限引擎决策）：
 *   - 非 ask_question / 非 run_command 的任何工具；
 *   - run_command 但未命中 .agentpulse/rules.json 显式 commandGuards。
 */
export async function handleAgyPreToolUse(
  payload: unknown,
  deps: AgyHookDeps = {},
): Promise<AgyHookDecision> {
  registerDefaultExternalTaskProviders();
  let parsed: ParsedToolCall;
  try {
    parsed = parseToolCall(payload);
  } catch {
    return { decision: 'ask' };
  }

  const name = parsed.name;
  if (name.length === 0) return { decision: 'ask' };

  const isQuestion = QUESTION_TOOL_NAMES.has(name);
  const isCommand = isAgyCommandTool(name);
  const isFileMutation = isFileMutationToolName(name);
  const commandCwd = isFileMutation
    ? (resolveFileHintCwd(payload, parsed.args, deps) ?? resolveCwd(payload, parsed, deps))
    : resolveCwd(payload, parsed, deps);
  const callerSessionId = resolveSessionId(payload, deps);
  const steeringDir =
    deps.steeringDir ??
    (deps.homeDir !== undefined ? join(deps.homeDir, '.agentpulse', 'steering') : undefined);
  const hardBrakeDirective = consumeHeadlessSteeringSync(commandCwd, {
    callerSessionId,
    nowMs: (deps.now ?? (() => Date.now()))(),
    modes: ['hard_brake'],
    ...(steeringDir === undefined ? {} : { steeringDir }),
  });
  if (hardBrakeDirective?.mode === 'hard_brake') {
    recordHookDecision(deps, {
      action: 'deny',
      ruleId: 'headless_hard_brake',
      reason: hardBrakeDirective.formattedHookMessage,
      command: name,
      cwd: commandCwd,
    });
    return {
      decision: 'deny',
      reason: hardBrakeDirective.formattedHookMessage,
    };
  }

  if (isQuestion) {
    try {
      return await handleAskQuestion(payload, parsed, deps);
    } catch {
      // 任何意外都退让：放行交回 AGY 原生问答弹窗（绝不返回 ask 触发 permission check 冲突）。
      return { decision: 'allow' };
    }
  }

  if (!isCommand && !isFileMutation) {
    return { decision: 'ask' };
  }

  const command = isCommand
    ? pickString(parsed.args, [
        'CommandLine',
        'command',
        'commandLine',
        'command_line',
        'cmd',
        'script',
        'shell_command',
      ])
    : undefined;
  if (isCommand && command === undefined) {
    return { decision: 'ask' };
  }

  const nowMs = (deps.now ?? (() => Date.now()))();
  const resolvedIsHeadless =
    deps.isHeadless ?? isHeadlessRuntimeProcess(commandCwd, deps.env ?? process.env);
  const effectiveToolInput = isFileMutation
    ? normalizeAgyMutationArgsForGuard(parsed.args)
    : parsed.args;
  const extractedTargetPaths = isFileMutation
    ? extractTargetFilePathsFromArgs(parsed.args)
    : [];
  const pipelineResult = runUnifiedPreToolPipeline(
    {
      agent: AGY_AGENT_TYPE,
      cwd: commandCwd,
      sessionId: callerSessionId,
      toolName: name,
      toolInput: effectiveToolInput,
      ...(command === undefined ? {} : { command }),
      nowMs,
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
      ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
      ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
      ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
      ...(deps.globalPolicyPath === undefined ? {} : { globalPolicyPath: deps.globalPolicyPath }),
      ...(deps.policy === undefined ? {} : { policy: deps.policy }),
      ...(deps.dangerousCommandGuardEnabled === undefined
        ? {}
        : { dangerousCommandGuardEnabled: deps.dangerousCommandGuardEnabled }),
      preventRepeatLargeReadEnabled: false,
      ...(deps.preventRunawayCommandEnabled === undefined
        ? {}
        : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
      ...(deps.preventInteractiveHangEnabled === undefined
        ? {}
        : { preventInteractiveHangEnabled: deps.preventInteractiveHangEnabled }),
      ...(deps.secretGuardEnabled === undefined
        ? {}
        : { secretGuardEnabled: deps.secretGuardEnabled }),
      ...(deps.runtimeGuardrailHintsEnabled === undefined
        ? {}
        : { runtimeGuardrailHintsEnabled: deps.runtimeGuardrailHintsEnabled }),
      ...(deps.env === undefined ? {} : { env: deps.env }),
      isHeadless: resolvedIsHeadless,
    },
    {
      fileHintsMode: 'skip',
      deferCodeRuleWarnAudit: true,
      deferSkillBypassAudit: true,
      checkHeadlessGit: resolvedIsHeadless,
      checkDangerousCommand: true,
      evaluateEfficiency: isCommand,
    },
  );

  if (pipelineResult.decision === 'deny') {
    const blockReason = pipelineResult.blockReason ?? '命中安全拦截';
    recordHookDecision(deps, {
      action: 'deny',
      ruleId: pipelineResult.denyRuleId ?? 'policy_guard',
      reason: blockReason,
      command: command ?? name,
      cwd: commandCwd,
    });
    return { decision: 'deny', reason: blockReason };
  }

  if (
    pipelineResult.stage1CodeRules.decision === 'warn' &&
    pipelineResult.stage1CodeRules.additionalContext !== undefined
  ) {
    const primaryViolation = pipelineResult.stage1CodeRules.violations[0];
    stageAgyPendingHint(
      callerSessionId,
      {
        ruleId: primaryViolation?.ruleId ?? 'code_rule',
        ruleKind: 'code_rule',
        toolName: name,
        target: primaryViolation?.filePath ?? name,
        ...(primaryViolation?.assetId === undefined
          ? {}
          : { assetId: primaryViolation.assetId }),
        message: pipelineResult.stage1CodeRules.additionalContext,
        ...(commandCwd.length > 0 ? { cwd: commandCwd } : {}),
        stagedAt: nowMs,
      },
      deps,
    );
  }

  if (
    pipelineResult.stage4SkillRuntime.decision === 'allow' &&
    pipelineResult.stage4SkillRuntime.additionalContext !== undefined
  ) {
    stageAgyPendingHint(
      callerSessionId,
      {
        ruleId: pipelineResult.stage4SkillRuntime.ruleId ?? 'skill-bypass',
        ruleKind: 'skill_runtime',
        toolName: name,
        target: command ?? name,
        ...(pipelineResult.stage4SkillRuntime.assetId === undefined
          ? {}
          : { assetId: pipelineResult.stage4SkillRuntime.assetId }),
        message: pipelineResult.stage4SkillRuntime.additionalContext,
        ...(commandCwd.length > 0 ? { cwd: commandCwd } : {}),
        stagedAt: nowMs,
      },
      deps,
    );
  }

  const bypassSandboxRequested = isBypassSandboxRequested(parsed.args);
  const projectKey = pipelineResult.context.projectKey;
  let commandGateAllowed = false;
  let sawFallbackNative = false;
  let sentSafetyCheckpointBeacon = false;

  const emitSafetyCheckpointBeaconIfNeeded = async (ruleLabel?: string): Promise<void> => {
    if (sentSafetyCheckpointBeacon || pipelineResult.requiresSafetyCheckpoint !== true) {
      return;
    }
    sentSafetyCheckpointBeacon = true;
    const beaconEvent: BeaconEvent = {
      kind: 'tool_start',
      agentType: AGY_AGENT_TYPE,
      sessionId: callerSessionId,
      ...(commandCwd.length > 0 ? { cwd: commandCwd } : {}),
      ts: nowMs,
      toolName: parsed.name,
      ...(command === undefined ? {} : { commandSnippet: command }),
      ...(ruleLabel === undefined ? {} : { promptMessage: ruleLabel }),
      requiresSafetyCheckpoint: true,
    };
    try {
      if (deps.sendBeacon !== undefined) {
        await deps.sendBeacon(beaconEvent);
      } else {
        await sendAgySafetyBeaconBestEffort(deps.socketPath ?? defaultSocketPath(), beaconEvent);
      }
    } catch {
      /* fail-open */
    }
  };

  for (const item of pipelineResult.pendingConfirmations) {
    const itemRequiresSafetyCheckpoint =
      ('requiresSafetyCheckpoint' in item && item.requiresSafetyCheckpoint === true) ||
      pipelineResult.requiresSafetyCheckpoint === true;
    if (item.kind === 'skill_gate') {
      try {
        const result = await handleDangerousCommand(
          payload,
          parsed,
          item.command,
          deps,
          item.reason,
          item.ruleId,
          itemRequiresSafetyCheckpoint,
          'skill_gate',
        );
        if (result.decision === 'allow') {
          recordPolicyHitBestEffort(
            {
              agent: AGY_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: 'delivery_contract',
              decision: 'allow',
              toolName: parsed.name,
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
          return result;
        }
        if (result.decision === 'deny') {
          const denyReason = appendSkillRunCommandGuide(result.reason, item.runCommand);
          recordHookDecision(deps, {
            action: 'deny',
            ruleId: item.ruleId,
            reason: denyReason,
            command: item.command,
            cwd: commandCwd,
          });
          recordPolicyHitBestEffort(
            {
              agent: AGY_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: 'delivery_contract',
              decision: 'deny',
              toolName: parsed.name,
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
          return { decision: 'deny', reason: denyReason };
        }
        recordHookDecision(deps, {
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.reason,
          command: item.command,
          cwd: commandCwd,
        });
        return result;
      } catch {
        return { decision: 'ask' };
      }
    }

    if (bypassSandboxRequested) {
      // AGY 已携带 BypassSandbox: true 时宿主必然弹出原生权限确认框，
      // 对 commandGuards confirm / dangerousCommand 不再前置叠加灵动岛卡片（但绝不跳过后续 skill-gate）。
      // 若命中安全快照需求（如脱沙箱 / 破坏性 Git），best-effort 通知 Daemon 拍一次 pre_immune_action 快照。
      await emitSafetyCheckpointBeaconIfNeeded(item.ruleId);
      const ruleKind: PolicyHitRecordInput['ruleKind'] =
        item.kind === 'security_guard' ? 'security_guard' : 'command_guard';
      if (item.kind === 'command_guard' || item.kind === 'security_guard') {
        recordHookDecision(deps, {
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.rawReason,
          command: item.command,
          cwd: commandCwd,
        });
        recordPolicyHitBestEffort(
          {
            agent: AGY_AGENT_TYPE,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: item.ruleId,
            ruleKind,
            decision: 'confirm',
            toolName: parsed.name,
            target: item.command,
            ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
          },
          deps.policyDbPath,
        );
      }
      continue;
    }

    const hitRuleKind: PolicyHitRecordInput['ruleKind'] =
      item.kind === 'security_guard' ? 'security_guard' : 'command_guard';
    const shouldAuditRule = item.kind === 'command_guard' || item.kind === 'security_guard';

    try {
      const result = await handleDangerousCommand(
        payload,
        parsed,
        item.command,
        deps,
        item.reason,
        item.ruleId,
        itemRequiresSafetyCheckpoint,
        item.kind,
        item.kind === 'command_guard' ? item.matchedRule?.originScope : undefined,
        {
          ...('policyRuleSources' in item && item.policyRuleSources !== undefined
            ? { policyRuleSources: item.policyRuleSources }
            : {}),
          ...('matchedCommandSpans' in item && item.matchedCommandSpans !== undefined
            ? { matchedCommandSpans: item.matchedCommandSpans }
            : {}),
          ...('prePushInlineMutation' in item && item.prePushInlineMutation !== undefined
            ? { prePushInlineMutation: item.prePushInlineMutation }
            : {}),
          ...(extractedTargetPaths.length > 0 ? { targetPaths: extractedTargetPaths } : {}),
        },
      );
      if (result.decision === 'allow') {
        commandGateAllowed = true;
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: AGY_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'allow',
              toolName: parsed.name,
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
        continue;
      }
      if (result.decision === 'deny') {
        if (shouldAuditRule) {
          recordHookDecision(deps, {
            action: 'deny',
            ruleId: item.ruleId,
            reason: result.reason,
            command: item.command,
            cwd: commandCwd,
          });
          recordPolicyHitBestEffort(
            {
              agent: AGY_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'deny',
              toolName: parsed.name,
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
        return result;
      }
      if (shouldAuditRule) {
        recordHookDecision(deps, {
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.rawReason,
          command: item.command,
          cwd: commandCwd,
        });
        recordPolicyHitBestEffort(
          {
            agent: AGY_AGENT_TYPE,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: item.ruleId,
            ruleKind: hitRuleKind,
            decision: 'confirm',
            toolName: parsed.name,
            target: item.command,
            ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
          },
          deps.policyDbPath,
        );
      }
      sawFallbackNative = true;
    } catch {
      sawFallbackNative = true;
      if (shouldAuditRule) {
        recordHookDecision(deps, {
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.rawReason,
          command: item.command,
          cwd: commandCwd,
        });
        recordPolicyHitBestEffort(
          {
            agent: AGY_AGENT_TYPE,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: item.ruleId,
            ruleKind: hitRuleKind,
            decision: 'confirm',
            toolName: parsed.name,
            target: item.command,
            ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
          },
          deps.policyDbPath,
        );
      }
    }
  }

  if (bypassSandboxRequested && pipelineResult.requiresSafetyCheckpoint === true) {
    await emitSafetyCheckpointBeaconIfNeeded('sandbox_escape');
  }

  return commandGateAllowed && !sawFallbackNative ? { decision: 'allow' } : { decision: 'ask' };
}

// ============================================================================
// PostToolUse -> PreInvocation 两段式非阻塞文件触达递纸条
// ============================================================================

/**
 * Antigravity PostToolUse 入口：
 * - 命令工具（run_command 及其别名）：调用共享 PostToolUse 管线推进/失效技能验收台账；
 * - 读/改文件工具：命中项目 `file-hints.json` 规则时暂存纸条到会话台账；
 * 永远返回 `{}`（绝不返回 `overwriteResult` 破坏工具读取结果，全程 fail-open）。
 */
export function handleAgyPostToolUse(
  payload: unknown,
  deps: AgyHookDeps = {},
): Record<string, unknown> {
  registerDefaultExternalTaskProviders();
  try {
    const parsed = parseToolCall(payload);
    const toolName = parsed.name;
    if (toolName.length === 0) {
      return {};
    }

    const sessionId = resolveSessionId(payload, deps);
    const isCommand = isAgyCommandTool(toolName);
    const cwd =
      resolveFileHintCwd(payload, parsed.args, deps) ??
      (isCommand ? resolveCwd(payload, parsed, deps) : '');
    if (cwd.length === 0) {
      return {};
    }

    const command = isCommand
      ? pickString(parsed.args, [
          'CommandLine',
          'command',
          'commandLine',
          'command_line',
          'cmd',
          'script',
          'shell_command',
        ])
      : undefined;

    const isError = detectAgyPostToolError(payload);
    const errorText = isError ? extractAgyPostToolErrorText(payload) : undefined;

    runUnifiedPostToolPipeline(
      {
        agent: AGY_AGENT_TYPE,
        cwd,
        sessionId,
        toolName,
        toolInput: isFileMutationToolName(toolName)
          ? normalizeAgyMutationArgsForGuard(parsed.args)
          : parsed.args,
        ...(command === undefined ? {} : { command }),
        isError,
        ...(errorText === undefined ? {} : { errorText }),
        ...(deps.now === undefined ? {} : { nowMs: deps.now() }),
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
        ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
        ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
        ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
        ...(deps.preventRunawayCommandEnabled === undefined
          ? {}
          : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
      },
      {
        fileHintsMode: 'stage',
        recordEfficiency: isCommand || isFileMutationToolName(toolName),
      },
    );
    return {};
  } catch {
    return {};
  }
}

/**
 * Antigravity PreInvocation 入口：
 * 极速消费无窗/交互式 `soft_inject` 实时纠偏指令、会话台账中暂存的文件避坑纸条与 PreToolUse 轻推/amber 提醒，
 * 命中时严格按 `PreInvocationHookResult` 协议返回
 * `{ injectSteps: [{ systemMessage: { systemMessage } }], terminationBehavior: '' }`；
 * 无待投递内容或任何异常时返回 `{}`。
 */
export function handleAgyPreInvocation(
  payload: unknown,
  deps: AgyHookDeps = {},
): Record<string, unknown> {
  registerDefaultExternalTaskProviders();
  try {
    const sessionId = resolveSessionId(payload, deps);
    const cwd = resolveFileHintCwd(payload, {}, deps);
    const nowMs = (deps.now ?? (() => Date.now()))();
    const fileHintResult = consumeStagedFileHints({
      agent: AGY_AGENT_TYPE,
      sessionId,
      ...(cwd === undefined || cwd.length === 0 ? {} : { cwd }),
      ...(deps.now === undefined ? {} : { nowMs }),
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
      ...(deps.policyDbPath === undefined ? {} : { policyDbPath: deps.policyDbPath }),
    });
    const pendingHints = consumeAgyPendingHints(sessionId, cwd, deps);
    const steeringDir =
      deps.steeringDir ??
      (deps.homeDir !== undefined ? join(deps.homeDir, '.agentpulse', 'steering') : undefined);
    const steeringCwd =
      cwd !== undefined && cwd.length > 0
        ? cwd
        : resolveCwd(payload, { name: '', args: {} }, deps);
    const shouldCheckSteering =
      !shouldBypassAgyPendingHintsInTestEnv(deps) || deps.steeringDir !== undefined;
    const softInjectDirective =
      shouldCheckSteering && steeringCwd.length > 0
        ? consumeHeadlessSteeringSync(steeringCwd, {
            callerSessionId: sessionId,
            nowMs,
            modes: ['soft_inject'],
            ...(steeringDir === undefined ? {} : { steeringDir }),
          })
        : undefined;
    const effectiveHandbookCwd =
      cwd !== undefined && cwd.length > 0 ? cwd : steeringCwd;
    const projectHandbookHint = consumeFirstTurnProjectHandbookForAgy({
      sessionId,
      cwd: effectiveHandbookCwd,
      nowMs,
      deps,
    });

    const parts: string[] = [];
    if (softInjectDirective !== undefined) {
      parts.push(softInjectDirective.formattedHookMessage);
    }
    if (projectHandbookHint !== undefined) {
      parts.push(projectHandbookHint);
    }
    if (fileHintResult.hasHints && fileHintResult.systemMessage !== undefined) {
      parts.push(fileHintResult.systemMessage);
    }
    for (const hint of pendingHints) {
      parts.push(hint.message);
    }
    if (parts.length > 0) {
      const baseMaxChars =
        projectHandbookHint !== undefined
          ? Math.max(MAX_AGY_PRE_INVOCATION_CHARS, 2400)
          : MAX_AGY_PRE_INVOCATION_CHARS;
      const maxChars =
        softInjectDirective !== undefined
          ? Math.max(
              MAX_AGY_PRE_INVOCATION_WITH_STEERING_CHARS,
              softInjectDirective.formattedHookMessage.length,
              baseMaxChars,
            )
          : baseMaxChars;
      const joined = parts.join('\n');
      const systemMessage =
        joined.length <= maxChars
          ? joined
          : `${joined.slice(0, maxChars - 1).trimEnd()}…`;
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage,
            },
          },
        ],
        terminationBehavior: '',
      };
    }
    return {};
  } catch {
    return {};
  }
}

async function readAgyHookStdinText(): Promise<string> {
  if (process.stdin.isTTY === true) {
    return '';
  }
  const chunks: string[] = [];
  let total = 0;
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    total += text.length;
    if (total > MAX_AGY_HOOK_STDIN_BYTES) break;
    chunks.push(text);
  }
  return chunks.join('');
}

async function runAgyJsonHookFromStdin(
  handler: (payload: unknown, deps: AgyHookDeps) => Record<string, unknown>,
  deps: AgyHookDeps = {},
): Promise<number> {
  let output: Record<string, unknown> = {};
  try {
    const raw = await readAgyHookStdinText();
    const payload: unknown = raw.trim().length > 0 ? JSON.parse(raw) : {};
    output = handler(payload, deps);
  } catch {
    output = {};
  }
  try {
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    /* stdout 已关闭：忽略 */
  }
  return 0;
}

export async function runAgyPostToolHookFromStdin(deps: AgyHookDeps = {}): Promise<number> {
  return runAgyJsonHookFromStdin(handleAgyPostToolUse, deps);
}

export async function runAgyPreInvocationHookFromStdin(deps: AgyHookDeps = {}): Promise<number> {
  return runAgyJsonHookFromStdin(handleAgyPreInvocation, deps);
}

// ============================================================================
// Hook 安装 / 卸载（~/.gemini/config/hooks.json）
// ============================================================================

export interface InstallAgyHookOptions {
  readonly hooksJsonPath?: string;
  readonly cliDistPath?: string;
  readonly nodeExecutable?: string;
  readonly uninstall?: boolean;
}

export interface InstallAgyHookResult {
  readonly hooksJsonPath: string;
  readonly cliDistPath: string;
  readonly hookCommand: string;
  readonly installed: boolean;
  readonly changed: boolean;
}

export interface IsAgyHookInstalledOptions {
  readonly hooksJsonPath?: string;
}

function defaultHooksJsonPath(): string {
  return join(homedir(), '.gemini', 'config', 'hooks.json');
}

/** 编译产物 dist/app/cli.js 的绝对路径（src/app 与 dist/app 同深度，均可上溯两级）。 */
export function defaultCliDistPath(): string {
  return fileURLToPath(new URL('../../dist/app/cli.js', import.meta.url));
}

export function buildHookCommand(cliDistPath: string, nodeExecutable?: string): string {
  return buildVigilHookCommand(cliDistPath, 'hook pre-tool', nodeExecutable);
}

function buildAgentPulseHookEntry(
  cliDistPath: string,
  nodeExecutable?: string,
): Record<string, unknown> {
  return {
    PreToolUse: [
      {
        matcher: HOOK_MATCHER,
        hooks: [
          {
            type: 'command',
            timeout: HOOK_TIMEOUT_SECONDS,
            command: buildHookCommand(cliDistPath, nodeExecutable),
          },
        ],
      },
      {
        matcher: AGY_CODE_RULE_PRE_TOOL_MATCHER,
        hooks: [
          {
            type: 'command',
            // 文件修改也会触发阻塞式人工确认（如受保护裁判/规则路径防篡改），必须使用长超时避免 5 秒超时 fail-open 放行
            timeout: HOOK_TIMEOUT_SECONDS,
            command: buildHookCommand(cliDistPath, nodeExecutable),
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: AGY_FILE_HINT_POST_TOOL_MATCHER,
        hooks: [
          {
            type: 'command',
            timeout: AGY_FILE_HINT_HOOK_TIMEOUT_SECONDS,
            command: buildVigilHookCommand(cliDistPath, 'hook agy-post-tool', nodeExecutable),
          },
        ],
      },
    ],
    PreInvocation: [
      {
        type: 'command',
        timeout: AGY_FILE_HINT_HOOK_TIMEOUT_SECONDS,
        command: buildVigilHookCommand(cliDistPath, 'hook agy-pre-invocation', nodeExecutable),
      },
    ],
  };
}

function isVigilAgyCommand(command: unknown, subcommand = 'pre-tool'): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const escapedSub = subcommand.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(
    `^("([^"\\\\]|\\\\.)+"|\\S+)\\s+("([^"\\\\]|\\\\.)+"|\\S+)\\s+hook\\s+${escapedSub}(?:\\s|$)`,
    'u',
  );
  const match = pattern.exec(trimmed);
  if (match === null) return false;
  const rawNodeToken = match[1]!;
  const unquotedNode =
    rawNodeToken.startsWith('"') && rawNodeToken.endsWith('"')
      ? rawNodeToken.slice(1, -1).replace(/\\(["$`\\])/gu, '$1')
      : rawNodeToken;
  const nodeName = basename(unquotedNode.replace(/\\/gu, '/'));
  return /^node(?:\.exe|\d.*)?$/iu.test(nodeName);
}

function matcherCoversRequiredTokens(matcher: unknown, requiredMatcher: string): boolean {
  if (typeof matcher !== 'string' || matcher.trim().length === 0) return false;
  const actualTokens = new Set(
    matcher
      .split('|')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
  for (const required of requiredMatcher.split('|')) {
    if (!actualTokens.has(required)) {
      return false;
    }
  }
  return true;
}

function hookMeetsMinTimeout(hookRec: Record<string, unknown>, minTimeoutSeconds?: number): boolean {
  if (minTimeoutSeconds === undefined) return true;
  if (typeof hookRec.timeout === 'number') {
    return Number.isFinite(hookRec.timeout) && hookRec.timeout >= minTimeoutSeconds;
  }
  return true;
}

function groupHasVigilCommand(
  group: unknown,
  subcommand: string,
  minTimeoutSeconds?: number,
): boolean {
  const groupRec = asRecord(group);
  if (groupRec === undefined) return false;
  if (Array.isArray(groupRec.hooks)) {
    return groupRec.hooks.some((hookItem) => {
      const hookRec = asRecord(hookItem);
      return (
        hookRec !== undefined &&
        isVigilAgyCommand(hookRec.command, subcommand) &&
        hookMeetsMinTimeout(hookRec, minTimeoutSeconds)
      );
    });
  }
  return (
    isVigilAgyCommand(groupRec.command, subcommand) &&
    hookMeetsMinTimeout(groupRec, minTimeoutSeconds)
  );
}

/**
 * 检查 Antigravity Hook 是否完整安装且为最新版本：
 * 必须同时具备：
 * 1. `PreToolUse` commandGuards 条目（覆盖 `HOOK_MATCHER`）；
 * 2. `PreToolUse` codeRules 条目（覆盖最新 `AGY_CODE_RULE_PRE_TOOL_MATCHER`）；
 * 3. `PostToolUse` 递纸条与命令追踪条目（覆盖最新 `AGY_FILE_HINT_POST_TOOL_MATCHER`）；
 * 4. `PreInvocation` 注入条目（`hook agy-pre-invocation`）。
 */
export function isAgyHookInstalled(options: IsAgyHookInstalledOptions = {}): boolean {
  const hooksJsonPath = options.hooksJsonPath ?? defaultHooksJsonPath();
  let raw: string;
  try {
    raw = readFileSync(hooksJsonPath, 'utf8');
  } catch {
    return false;
  }
  if (raw.trim().length === 0) return false;

  let config: Record<string, unknown>;
  try {
    config = parseJsoncObject(raw, hooksJsonPath);
  } catch {
    return false;
  }

  const entry = asRecord(config[HOOK_JSON_KEY]);
  if (
    entry === undefined ||
    !Array.isArray(entry.PreToolUse) ||
    !Array.isArray(entry.PostToolUse) ||
    !Array.isArray(entry.PreInvocation)
  ) {
    return false;
  }

  const hasCommandGuardPreTool = entry.PreToolUse.some((group) => {
    const rec = asRecord(group);
    return (
      rec !== undefined &&
      matcherCoversRequiredTokens(rec.matcher, HOOK_MATCHER) &&
      groupHasVigilCommand(rec, 'pre-tool', HOOK_TIMEOUT_SECONDS)
    );
  });
  if (!hasCommandGuardPreTool) return false;

  const hasCodeRulePreTool = entry.PreToolUse.some((group) => {
    const rec = asRecord(group);
    return (
      rec !== undefined &&
      matcherCoversRequiredTokens(rec.matcher, AGY_CODE_RULE_PRE_TOOL_MATCHER) &&
      groupHasVigilCommand(rec, 'pre-tool', HOOK_TIMEOUT_SECONDS)
    );
  });
  if (!hasCodeRulePreTool) return false;

  const hasPostTool = entry.PostToolUse.some((group) => {
    const rec = asRecord(group);
    return (
      rec !== undefined &&
      matcherCoversRequiredTokens(rec.matcher, AGY_FILE_HINT_POST_TOOL_MATCHER) &&
      groupHasVigilCommand(rec, 'agy-post-tool')
    );
  });
  if (!hasPostTool) return false;

  const hasPreInvocation = entry.PreInvocation.some((item) =>
    groupHasVigilCommand(item, 'agy-pre-invocation'),
  );
  return hasPreInvocation;
}

/**
 * 安装 / 卸载 Antigravity PreToolUse hook。
 * 使用 JSONC 局部编辑仅增删顶层 `"agent-pulse"` 键；保留注释、尾逗号、`codeisland` 等其它配置与软链接。
 */
export async function installAgyHook(
  options: InstallAgyHookOptions = {},
): Promise<InstallAgyHookResult> {
  const hooksJsonPath = options.hooksJsonPath ?? defaultHooksJsonPath();
  const cliDistPath = options.cliDistPath ?? defaultCliDistPath();
  const hookCommand = buildHookCommand(cliDistPath, options.nodeExecutable);

  const raw = await readOptionalTextFile(hooksJsonPath);

  let config: Record<string, unknown> = {};
  if (raw !== undefined && raw.trim().length > 0) {
    try {
      config = parseJsoncObject(raw, hooksJsonPath);
    } catch (error) {
      if (error instanceof Error && error.message.includes('顶层不是 JSON 对象')) {
        throw new Error(`${hooksJsonPath} 顶层不是 JSON 对象，已中止以免破坏其它工具的 hooks`);
      }
      throw new Error(`无法解析 ${hooksJsonPath}（不是合法 JSON），已中止以免破坏其它工具的 hooks`);
    }
  }

  if (options.uninstall === true) {
    if (!(HOOK_JSON_KEY in config)) {
      return { hooksJsonPath, cliDistPath, hookCommand, installed: false, changed: false };
    }
    const nextRaw = updateTopLevelJsoncProperty(raw ?? '{}', HOOK_JSON_KEY, undefined);
    await writeTextFilePreservingSymlink(hooksJsonPath, nextRaw);
    return { hooksJsonPath, cliDistPath, hookCommand, installed: false, changed: true };
  }

  const entry = buildAgentPulseHookEntry(cliDistPath, options.nodeExecutable);
  const changed = JSON.stringify(config[HOOK_JSON_KEY]) !== JSON.stringify(entry);
  if (!changed && raw !== undefined) {
    return { hooksJsonPath, cliDistPath, hookCommand, installed: true, changed: false };
  }
  const nextRaw = updateTopLevelJsoncProperty(raw ?? '', HOOK_JSON_KEY, entry);
  await writeTextFilePreservingSymlink(hooksJsonPath, nextRaw);
  return { hooksJsonPath, cliDistPath, hookCommand, installed: true, changed: true };
}
