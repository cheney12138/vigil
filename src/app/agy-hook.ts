// ============================================================================
// Antigravity (AGY) PreToolUse Hook 入口（v0.9 灵动岛阻塞式确认与问答）
//
// 设计红线（为什么每个分支都在"退让"）：
// 1. 零阻塞优先 & 严格对齐宿主：只有 ask_question 与命中 .agentpulse/rules.json
//    显式 commandGuards 的 run_command 才会拦截或连 Unix Socket；未命中红线
//    的 run_command 及其他未拦截工具 0ms 返回 `ask`，交回 AGY 原生权限引擎
//    决定是否弹窗（避免返回 `allow` 在未来上游尊从 allow 时静默绕过原生确认）。
// 2. 零死锁：socket 不存在 / 连接失败 / 超时 / 无 UI 订阅者 / 任何异常，
//    一律优雅退回 AGY 原生流程（返回 `ask`，交回宿主弹窗）。
// 3. 不越权写盘：安装 hook 只通过 JSONC 局部编辑读写 ~/.gemini/config/hooks.json
//    里的 "agent-pulse" 独立键，保留注释/尾逗号/其它工具配置，并穿透软链接原子写回。
// ============================================================================

import { lstatSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateCommandGuards,
  type AgentPulsePolicy,
} from '@agentpulse/policy';

import { consumeHeadlessSteeringSync } from '../adapters/headless-steering/fs-steering-store.js';
import { defaultSocketPath } from '../adapters/ipc/index.js';
import { loadMergedPolicySync } from '../adapters/policy/fs-policy-loader.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';
import { FileTraceRecorder } from '../adapters/trace-recorder/index.js';
import type {
  InteractionAnswer,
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
  formatCommandGuardReason,
  isDangerousCommand,
  isDangerousCommandGuardEnabledSync,
  shouldPromptDangerousCommand,
} from './guard-config.js';
import { evaluateEfficiencyPreToolGuard } from './efficiency-pretool-guard.js';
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
/** 走「命令确认通道」的工具名。 */
const COMMAND_TOOL_NAMES = new Set([RUN_COMMAND_TOOL, 'runCommand', 'run-command', 'run_terminal_cmd']);
/** 从工具名集合直接派生的 PreToolUse matcher，覆盖全部别名避免漏拦截。 */
export const HOOK_MATCHER = [...QUESTION_TOOL_NAMES, ...COMMAND_TOOL_NAMES].join('|');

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
  /** 可选：覆盖 guard-config.json 路径（测试隔离用）。 */
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly homeDir?: string;
  readonly steeringDir?: string;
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
  const questions = extractQuestions(parsed.args);
  if (questions.length === 0) {
    // 解析不出结构化问题：交回 AGY 原生弹窗，别浪费一次阻塞往返。
    return { decision: 'ask' };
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
  // fallback_native / 空答案 / 超时 / 离线：无缝退回 AGY 原生问答弹窗。
  return { decision: 'ask' };
}

async function handleDangerousCommand(
  payload: unknown,
  parsed: ParsedToolCall,
  command: string,
  deps: AgyHookDeps,
  reason = DANGEROUS_COMMAND_REASON,
  policyRuleLabel = DANGEROUS_COMMAND_RULE_LABEL,
): Promise<AgyHookDecision> {
  const request = resolveRequestor(deps);
  const built = buildRequest(payload, deps, parsed, 'permission', PERMISSION_TIMEOUT_MS, {
    origin: 'vigil_policy_hook',
    transport: 'protocol_hook',
    presentationMode: 'policy_gate',
    policyRuleLabel,
    command,
    reason,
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
  let parsed: ParsedToolCall;
  try {
    parsed = parseToolCall(payload);
  } catch {
    return { decision: 'ask' };
  }

  const name = parsed.name;
  if (name.length === 0) return { decision: 'ask' };

  const commandCwd = resolveCwd(payload, parsed, deps);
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

  const isQuestion = QUESTION_TOOL_NAMES.has(name);
  const isCommand = COMMAND_TOOL_NAMES.has(name);
  if (!isQuestion && !isCommand) return { decision: 'ask' };

  if (isQuestion) {
    try {
      return await handleAskQuestion(payload, parsed, deps);
    } catch {
      // 任何意外都退让：问答退回原生弹窗。
      return { decision: 'ask' };
    }
  }

  const command = pickString(parsed.args, [
    'CommandLine',
    'command',
    'commandLine',
    'command_line',
    'cmd',
    'script',
    'shell_command',
  ]);
  if (command === undefined) {
    return { decision: 'ask' };
  }

  const bypassSandboxRequested = isBypassSandboxRequested(parsed.args);
  const policy = deps.policy ?? loadMergedPolicySync(commandCwd, deps.globalPolicyPath);
  const guardHit = evaluateCommandGuards(command, policy);
  if (guardHit === undefined) {
    const dangerousGuardEnabled =
      deps.dangerousCommandGuardEnabled ??
      isDangerousCommandGuardEnabledSync(
        deps.guardConfigPath === undefined ? undefined : { configPath: deps.guardConfigPath },
      );
    if (dangerousGuardEnabled && shouldPromptDangerousCommand(command)) {
      // AGY 原生对 BypassSandbox: true 强制弹出 GUI 确认框，外部 Hook 放行也无法跳过；
      // 避免先弹 Vigil 卡片、再弹 AGY GUI 的双重确认，直接交回 AGY 单次确认。
      if (bypassSandboxRequested) {
        return { decision: 'ask' };
      }
      try {
        return await handleDangerousCommand(
          payload,
          parsed,
          command,
          deps,
          DANGEROUS_COMMAND_REASON,
        );
      } catch {
        return { decision: 'ask' };
      }
    }
    const efficiencyResult = evaluateEfficiencyPreToolGuard({
      agent: AGY_AGENT_TYPE,
      ...(callerSessionId === undefined ? {} : { sessionId: callerSessionId }),
      cwd: commandCwd,
      toolName: name,
      toolInput: parsed.args,
      commandOverride: command,
      ...(deps.now === undefined ? {} : { nowMs: deps.now() }),
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
      ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
      ...(deps.policyDbPath === undefined ? {} : { policyDbPath: deps.policyDbPath }),
      preventRepeatLargeReadEnabled: false,
      ...(deps.preventRunawayCommandEnabled === undefined
        ? {}
        : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
    });
    if (efficiencyResult.decision === 'deny' && efficiencyResult.reason !== undefined) {
      recordHookDecision(deps, {
        action: 'deny',
        ruleId: efficiencyResult.ruleId ?? 'efficiency_guard',
        reason: efficiencyResult.reason,
        command,
        cwd: commandCwd,
      });
      return {
        decision: 'deny',
        reason: efficiencyResult.reason,
      };
    }
    // 未命中显式仓库红线且未开启内置高危拦截：返回 ask 交回 AGY 原生权限模式，绝不静默绕过宿主确认。
    return { decision: 'ask' };
  }

  if (guardHit.rule.action === 'deny') {
    recordHookDecision(deps, {
      action: 'deny',
      ruleId: guardHit.rule.id,
      reason: guardHit.rule.reason,
      command,
      cwd: commandCwd,
    });
    recordPolicyHitBestEffort(
      {
        agent: AGY_AGENT_TYPE,
        ...(commandCwd ? { projectKey: basename(commandCwd) } : {}),
        ruleId: guardHit.rule.id,
        ruleKind: 'command_guard',
        decision: 'deny',
        toolName: parsed.name,
        target: command,
        ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
      },
      deps.policyDbPath,
    );
    return {
      decision: 'deny',
      reason: formatCommandGuardReason(guardHit.rule, 'deny'),
    };
  }

  if (bypassSandboxRequested) {
    // AGY 已携带 BypassSandbox: true 时宿主必然弹出原生权限确认框，
    // 对 confirm 类规则不再前置叠加灵动岛卡片（deny 规则已在上方照常秒拒）。
    recordHookDecision(deps, {
      action: 'confirm',
      ruleId: guardHit.rule.id,
      reason: guardHit.rule.reason,
      command,
      cwd: commandCwd,
    });
    recordPolicyHitBestEffort(
      {
        agent: AGY_AGENT_TYPE,
        ...(commandCwd ? { projectKey: basename(commandCwd) } : {}),
        ruleId: guardHit.rule.id,
        ruleKind: 'command_guard',
        decision: 'confirm',
        toolName: parsed.name,
        target: command,
        ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
      },
      deps.policyDbPath,
    );
    return { decision: 'ask' };
  }

  try {
    const result = await handleDangerousCommand(
      payload,
      parsed,
      command,
      deps,
      formatCommandGuardReason(guardHit.rule, 'confirm'),
      guardHit.rule.id,
    );
    if (result.decision === 'allow') {
      recordPolicyHitBestEffort(
        {
          agent: AGY_AGENT_TYPE,
          ...(commandCwd ? { projectKey: basename(commandCwd) } : {}),
          ruleId: guardHit.rule.id,
          ruleKind: 'command_guard',
          decision: 'allow',
          toolName: parsed.name,
          target: command,
          ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
        },
        deps.policyDbPath,
      );
    } else if (result.decision === 'deny') {
      recordHookDecision(deps, {
        action: 'deny',
        ruleId: guardHit.rule.id,
        reason: result.reason,
        command,
        cwd: commandCwd,
      });
      recordPolicyHitBestEffort(
        {
          agent: AGY_AGENT_TYPE,
          ...(commandCwd ? { projectKey: basename(commandCwd) } : {}),
          ruleId: guardHit.rule.id,
          ruleKind: 'command_guard',
          decision: 'deny',
          toolName: parsed.name,
          target: command,
          ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
        },
        deps.policyDbPath,
      );
    } else {
      recordHookDecision(deps, {
        action: 'confirm',
        ruleId: guardHit.rule.id,
        reason: guardHit.rule.reason,
        command,
        cwd: commandCwd,
      });
      recordPolicyHitBestEffort(
        {
          agent: AGY_AGENT_TYPE,
          ...(commandCwd ? { projectKey: basename(commandCwd) } : {}),
          ruleId: guardHit.rule.id,
          ruleKind: 'command_guard',
          decision: 'confirm',
          toolName: parsed.name,
          target: command,
          ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
        },
        deps.policyDbPath,
      );
    }
    return result;
  } catch {
    recordHookDecision(deps, {
      action: 'confirm',
      ruleId: guardHit.rule.id,
      reason: guardHit.rule.reason,
      command,
      cwd: commandCwd,
    });
    recordPolicyHitBestEffort(
      {
        agent: AGY_AGENT_TYPE,
        ...(commandCwd ? { projectKey: basename(commandCwd) } : {}),
        ruleId: guardHit.rule.id,
        ruleKind: 'command_guard',
        decision: 'confirm',
        toolName: parsed.name,
        target: command,
        ...(guardHit.rule.assetId !== undefined ? { assetId: guardHit.rule.assetId } : {}),
      },
      deps.policyDbPath,
    );
    return { decision: 'ask' };
  }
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
    ],
  };
}

function isVigilAgyCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const match =
    /^("([^"\\]|\\.)+"|\S+)\s+("([^"\\]|\\.)+"|\S+)\s+hook\s+pre-tool(?:\s|$)/u.exec(trimmed);
  if (match === null) return false;
  const rawNodeToken = match[1]!;
  const unquotedNode =
    rawNodeToken.startsWith('"') && rawNodeToken.endsWith('"')
      ? rawNodeToken.slice(1, -1).replace(/\\(["$`\\])/gu, '$1')
      : rawNodeToken;
  const nodeName = basename(unquotedNode.replace(/\\/gu, '/'));
  return /^node(?:\.exe|\d.*)?$/iu.test(nodeName);
}

/**
 * 检查 Antigravity PreToolUse hook 是否已安装（兼容 JSONC、老格式 `node ...` 与新格式 `/abs/path/node ...`）。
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
  if (entry === undefined || !Array.isArray(entry.PreToolUse)) return false;

  for (const group of entry.PreToolUse) {
    const groupRec = asRecord(group);
    if (groupRec === undefined || !Array.isArray(groupRec.hooks)) continue;
    for (const hookItem of groupRec.hooks) {
      const hookRec = asRecord(hookItem);
      if (hookRec !== undefined && isVigilAgyCommand(hookRec.command)) {
        return true;
      }
    }
  }
  return false;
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
