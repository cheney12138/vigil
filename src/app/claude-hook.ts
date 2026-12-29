// ============================================================================
// Claude Code Hook 入口与原子安装器（v1.0 非阻塞心跳 + 灵动岛确认/问答）
//
// 设计红线：
// 1. 绝不拖慢 Claude Code：生命周期事件通过 <=250ms 超时短连接发 beacon；
//    Daemon 未启动 / socket 不可信 / 超时一律静默放行，stdout 留空并 exit 0。
// 2. 只有 PermissionRequest（全部工具 + AskUserQuestion）和 PreToolUse（显式 rules.json 门禁 Bash）
//    才可能打开阻塞式灵动岛交互；未命中显式红线的 PreToolUse 0ms 放行，一旦离线/超时/fallback_native，
//    输出空 stdout 让 Claude 无缝退回原生 TUI 弹窗。
// 3. 安装/卸载只增删包含 `'hook claude'` / `'vigil-claude-hook'` 标识的条目，原子写回
//    ~/.claude/settings.json，绝不破坏其它配置或第三方 hooks。
// ============================================================================

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { defaultSocketPath } from '../adapters/ipc/index.js';
import {
  consumeHeadlessSteeringSync,
  isHeadlessRuntimeProcess,
} from '../adapters/headless-steering/fs-steering-store.js';
import { buildPrivateProjectHandbookHintSync } from '../adapters/managed-artifacts/fs-handbook-store.js';
import {
  recordPolicyHitBestEffort,
  type PolicyHitRecordInput,
} from '../adapters/smartflow/policy-hit-recorder.js';
import { FileTraceRecorder } from '../adapters/trace-recorder/index.js';
import type { HeadlessSteeringMode } from '../domain/headless-control.js';
import type {
  BeaconEvent,
  BeaconEventKind,
  InteractionAnswer,
  InteractionQuestionItem,
  InteractionRequest,
  InteractionResponse,
  RuntimeGuardrailHint,
  TerminalRoutingHint,
  TraceRecorderPort,
} from '../ports/index.js';
import {
  QUESTION_TIMEOUT_MS,
  defaultCliDistPath,
  sendInteractionRequest,
} from './agy-hook.js';
import {
  buildVigilHookCommand,
  parseJsoncObject,
  readOptionalTextFile,
  updateTopLevelJsoncProperty,
  writeTextFilePreservingSymlink,
} from './config-file-editor.js';
import { captureTerminalRoutingHint } from './terminal-env.js';
import { registerDefaultExternalTaskProviders } from './external-task-providers.js';
import {
  recordImmuneShadowUserPromptHook,
  runImmuneShadowStopHook,
} from './immune-shadow-hook.js';
import { isFileMutationToolName } from './policy-pretool-guard.js';
import {
  appendSkillRunCommandGuide,
  combineAdditionalContext,
  evaluateEfficiencyGuardForContext,
  runUnifiedPostToolPipeline,
  runUnifiedPreToolPipeline,
} from './hooks/unified-hook-pipeline.js';

export const CLAUDE_CODE_AGENT_TYPE = 'claude-code';
export const BEACON_TIMEOUT_MS = 250;
export const HINT_BEACON_TIMEOUT_MS = 150;
/** 交互等待客户端超时（0 表示无超时，直到用户操作、宿主中止或连接断开）。 */
export const CLAUDE_PERMISSION_TIMEOUT_MS = 0;

const CLAUDE_MUTATING_FILE_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'multi_edit',
  'str_replace',
  'patch_file',
  'apply_patch',
  'create_file',
  'delete_file',
]);

const MCP_READ_ONLY_TAIL_RE =
  /(?:^|_)(?:read|get|list|search|find|grep|glob|view|cat|head|tail|stat|inspect|outline)(?:_|$)/u;

const MCP_PATH_KEYS: readonly string[] = [
  'file_path',
  'path',
  'Path',
  'AbsolutePath',
  'target_file',
  'TargetFile',
  'notebook_path',
  'filePath',
  'targetFile',
  'file',
];

const MCP_WRITE_CONTENT_KEYS: readonly string[] = [
  'content',
  'Content',
  'new_string',
  'new_str',
  'newText',
  'replacement',
  'Replacement',
  'ReplacementContent',
  'CodeContent',
  'new_source',
  'file_text',
  'code',
  'patch',
  'diff',
  'edits',
  'Edits',
  'hunks',
  'create',
];

function hasNonEmptyKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return true;
    if (Array.isArray(val) && val.length > 0) return true;
  }
  return false;
}

function normalizeClaudeCodeRuleToolCall(
  toolName: string,
  rawToolInput: unknown,
  toolInput: Record<string, unknown>,
): {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly isMutating: boolean;
} {
  const lower = toolName.trim().toLowerCase();
  const normalizedInput =
    typeof toolInput.CodeContent === 'string' &&
    toolInput.CodeContent.length > 0 &&
    toolInput.content === undefined &&
    toolInput.Content === undefined
      ? { ...toolInput, content: toolInput.CodeContent }
      : (rawToolInput ?? toolInput);

  if (isFileMutationToolName(lower)) {
    return { toolName, toolInput: normalizedInput, isMutating: true };
  }
  if (lower === 'delete_file' || lower === 'deletefile' || lower === 'remove_file') {
    return { toolName: 'write_file', toolInput: normalizedInput, isMutating: true };
  }
  if (lower.startsWith('mcp__')) {
    const sepIdx = lower.lastIndexOf('__');
    const tail = sepIdx >= 0 ? lower.slice(sepIdx + 2) : lower;
    if (
      isFileMutationToolName(tail) ||
      tail === 'delete_file' ||
      tail === 'deletefile' ||
      tail === 'remove_file'
    ) {
      const mapped =
        tail === 'delete_file' || tail === 'deletefile' || tail === 'remove_file'
          ? 'write_file'
          : tail;
      return { toolName: mapped, toolInput: normalizedInput, isMutating: true };
    }
    if (
      !MCP_READ_ONLY_TAIL_RE.test(tail) &&
      (hasNonEmptyKey(toolInput, MCP_PATH_KEYS) || Array.isArray(toolInput.edits)) &&
      hasNonEmptyKey(toolInput, MCP_WRITE_CONTENT_KEYS)
    ) {
      const mapped =
        typeof toolInput.patch === 'string' || typeof toolInput.diff === 'string'
          ? 'apply_patch'
          : 'write_file';
      return { toolName: mapped, toolInput: normalizedInput, isMutating: true };
    }
  }
  return { toolName, toolInput: normalizedInput, isMutating: false };
}

const CLAUDE_SHELL_BINARIES: ReadonlySet<string> = new Set([
  'zsh',
  'bash',
  'sh',
  'dash',
  'fish',
  'ksh',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
]);

function extractClaudeShellCommand(
  toolInput: Record<string, unknown>,
): string | undefined {
  for (const key of [
    'command',
    'cmd',
    'script',
    'shell_command',
    'commandLine',
    'CommandLine',
    'command_line',
    'args',
    'argv',
  ]) {
    const raw = toolInput[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
      continue;
    }
    if (Array.isArray(raw)) {
      const parts = raw
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (parts.length === 0) continue;
      const shellBin = basename(parts[0]!).toLowerCase();
      if (CLAUDE_SHELL_BINARIES.has(shellBin) && parts.length >= 3) {
        for (let i = 1; i < parts.length - 1; i += 1) {
          const flag = parts[i]!.toLowerCase();
          if (flag === '/c' || /^-[a-z]*c[a-z]*$/u.test(flag)) {
            const inner = parts[i + 1]!.trim();
            if (inner.length > 0) return inner;
          }
        }
      }
      return parts.join(' ');
    }
  }
  return undefined;
}

const CLAUDE_SHELL_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'exec_command',
  'run_command',
  'shell',
  'shell_command',
  'terminal',
  'run_shell_command',
  'execute_command',
]);

const CLAUDE_QUESTION_TOOLS: ReadonlySet<string> = new Set([
  'askuserquestion',
  'ask_user_question',
  'ask_question',
]);

const HOOK_MARKER_SUBSTRINGS: readonly string[] = ['hook claude', 'vigil-claude-hook'];
const BLOCKING_HOOK_TIMEOUT_SECONDS = 86400;
const BEACON_HOOK_TIMEOUT_SECONDS = 5;
const MAX_SNIPPET_LENGTH = 512;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
const LATE_PERMISSION_NOTIFICATION_SUPPRESS_MS = 5_000;
const LATE_SETTLE_NOTIFICATION_SUPPRESS_MS = 2_000;

const inFlightInteractionCounts = new Map<string, number>();
const recentResolvedInteractionAt = new Map<string, number>();
const recentSettledActivityAt = new Map<string, number>();

export interface ClaudeCompatibleHookProfile {
  readonly agentType: string;
  readonly displayName: string;
  readonly hookSubcommand: string;
  readonly markers: readonly string[];
  readonly defaultSettingsPath: () => string;
}

const CLAUDE_HOOK_PROFILE: ClaudeCompatibleHookProfile = {
  agentType: CLAUDE_CODE_AGENT_TYPE,
  displayName: 'Claude Code',
  hookSubcommand: 'claude',
  markers: HOOK_MARKER_SUBSTRINGS,
  defaultSettingsPath: () => defaultClaudeSettingsPath(),
};

const CLAUDE_HOOK_EVENTS: readonly {
  readonly name: string;
  readonly timeoutSeconds: number;
  readonly matcher?: string;
}[] = [
  { name: 'SessionStart', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'UserPromptSubmit', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'PreToolUse', timeoutSeconds: BLOCKING_HOOK_TIMEOUT_SECONDS, matcher: '*' },
  { name: 'PermissionRequest', timeoutSeconds: BLOCKING_HOOK_TIMEOUT_SECONDS, matcher: '*' },
  { name: 'PostToolUse', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS, matcher: '*' },
  { name: 'PostToolUseFailure', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS, matcher: '*' },
  { name: 'Notification', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'SubagentStart', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'SubagentStop', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'PreCompact', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'Stop', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'StopFailure', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'SessionEnd', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
];

const CLAUDE_BEACON_EVENT_MAP: Readonly<Record<string, BeaconEventKind>> = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'user_prompt_submit',
  PreToolUse: 'tool_start',
  PostToolUse: 'tool_end',
  PostToolUseFailure: 'tool_end',
  PreCompact: 'compact_start',
  Stop: 'agent_settled',
  StopFailure: 'agent_settled',
  SessionEnd: 'session_end',
};

// ============================================================================
// 通用辅助函数（同时导出供 codex-hook / source-registry 复用）
// ============================================================================

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function pickString(
  source: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (source === undefined) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export function clipSnippet(value: string | undefined, maxLen = MAX_SNIPPET_LENGTH): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

export function extractHookErrorText(root: Record<string, unknown>): string | undefined {
  const direct = pickString(root, [
    'error_message',
    'errorMessage',
    'error_text',
    'errorText',
    'stderr',
    'error',
    'message',
    'reason',
  ]);
  if (direct !== undefined) {
    return direct.slice(0, 2000);
  }
  const errorObj = asRecord(root.error);
  const fromErrorObj = pickString(errorObj, ['message', 'error', 'stderr', 'text', 'output']);
  if (fromErrorObj !== undefined) {
    return fromErrorObj.slice(0, 2000);
  }
  for (const key of ['tool_response', 'toolResponse', 'tool_result', 'toolResult', 'output']) {
    const raw = root[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim().slice(0, 2000);
    }
    const rec = asRecord(raw);
    const fromRec = pickString(rec, ['stderr', 'error', 'message', 'output', 'content', 'text']);
    if (fromRec !== undefined) {
      return fromRec.slice(0, 2000);
    }
  }
  return undefined;
}

function currentUid(): number {
  try {
    return typeof process.getuid === 'function' ? process.getuid() : 0;
  } catch {
    return 0;
  }
}

/**
 * 校验 Unix Socket 归属当前 uid 且不是符号链接，防止其它用户放置同名 socket 劫持。
 */
export function socketFileIsTrusted(socketPath: string): boolean {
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

/**
 * 快速非阻塞 Beacon 发送（<= 250ms 超时兜底，绝不拖慢宿主 Agent）。
 */
export function sendBeaconFast(
  socketPath: string,
  event: BeaconEvent,
  timeoutMs = BEACON_TIMEOUT_MS,
): Promise<boolean> {
  const effectiveTimeout = Math.max(10, Math.min(BEACON_TIMEOUT_MS, timeoutMs));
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
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {
        /* 忽略 */
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), effectiveTimeout);
    if (typeof timer.unref === 'function') timer.unref();

    socket.on('error', () => finish(false));
    socket.on('close', () => finish(false));
    socket.once('connect', () => {
      try {
        socket.write(`${JSON.stringify({ type: 'beacon', event })}\n`, () => {
          finish(true);
        });
        socket.end();
      } catch {
        finish(false);
      }
    });
  });
}

function parseRuntimeGuardrailHint(raw: unknown): RuntimeGuardrailHint | undefined {
  const rec = asRecord(raw);
  if (rec === undefined) return undefined;
  const kind = rec.kind;
  const message = rec.message;
  if (kind !== 'file_conflict' && kind !== 'trap_recall') return undefined;
  if (typeof message !== 'string') return undefined;
  const trimmed = message.trim();
  if (trimmed.length === 0) return undefined;
  return { kind, message: trimmed };
}

/**
 * 发送 Beacon 并等待 Daemon ack 中的可选 `runtimeHint`（严格 <= 150ms 超时兜底，失败静默放行）。
 */
export function sendBeaconWithHint(
  socketPath: string,
  event: BeaconEvent,
  timeoutMs = HINT_BEACON_TIMEOUT_MS,
): Promise<RuntimeGuardrailHint | undefined> {
  const effectiveTimeout = Math.max(10, Math.min(HINT_BEACON_TIMEOUT_MS, timeoutMs));
  return new Promise<RuntimeGuardrailHint | undefined>((resolve) => {
    if (!socketFileIsTrusted(socketPath)) {
      resolve(undefined);
      return;
    }

    let socket: Socket;
    try {
      socket = connect(socketPath);
    } catch {
      resolve(undefined);
      return;
    }

    let settled = false;
    let buffer = '';
    const finish = (hint: RuntimeGuardrailHint | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {
        /* 忽略 */
      }
      resolve(hint);
    };

    const timer = setTimeout(() => finish(undefined), effectiveTimeout);
    if (typeof timer.unref === 'function') timer.unref();

    socket.setEncoding('utf8');
    socket.on('error', () => finish(undefined));
    socket.on('close', () => finish(undefined));
    socket.on('end', () => finish(undefined));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) return;
      const line = buffer.slice(0, newlineIndex).trim();
      if (line.length === 0) {
        finish(undefined);
        return;
      }
      try {
        const parsed = asRecord(JSON.parse(line));
        if (parsed?.type === 'ack') {
          finish(parseRuntimeGuardrailHint(parsed.runtimeHint));
          return;
        }
      } catch {
        /* ignore malformed reply */
      }
      finish(undefined);
    });
    socket.once('connect', () => {
      try {
        socket.write(`${JSON.stringify({ type: 'beacon', event })}\n`);
      } catch {
        finish(undefined);
      }
    });
  });
}

export function stripJsoncComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    const next = raw[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') {
        i += 1;
      }
      if (i < raw.length) {
        out += raw[i]!;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length) {
        const cur = raw[i]!;
        if (cur === '*' && raw[i + 1] === '/') {
          i += 1;
          break;
        }
        if (cur === '\n' || cur === '\r') {
          out += cur;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
  }

  return out;
}

export async function writeJsonFileAtomically(filePath: string, value: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export function isVigilCommandEntry(command: unknown, markers: readonly string[]): boolean {
  if (typeof command !== 'string') return false;
  const normalized = command.trim().replace(/\s+/gu, ' ');
  if (normalized.length === 0) return false;
  return markers.some((marker) => normalized.includes(marker));
}

export function isVigilHookCommand(
  command: unknown,
  markers: readonly string[] = HOOK_MARKER_SUBSTRINGS,
): boolean {
  return isVigilCommandEntry(command, markers);
}

/**
 * 从 Claude/Codex 风格的 `hooks` 对象中剥离 Vigil 自身条目，原样保留全部第三方 hooks。
 * 同时兼容带 `matcher` 与不带 `matcher` 的条目。
 */
export function stripVigilEntriesFromHooksMap(
  hooksMap: Record<string, unknown>,
  markers: readonly string[],
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [eventName, rawGroups] of Object.entries(hooksMap)) {
    if (!Array.isArray(rawGroups)) {
      cleaned[eventName] = rawGroups;
      continue;
    }
    const keptGroups: unknown[] = [];
    for (const group of rawGroups) {
      const groupRec = asRecord(group);
      if (groupRec === undefined) {
        keptGroups.push(group);
        continue;
      }
      if (!Array.isArray(groupRec.hooks)) {
        if (!isVigilCommandEntry(groupRec.command, markers)) {
          keptGroups.push(group);
        }
        continue;
      }
      const remainingHooks = groupRec.hooks.filter((hookItem) => {
        const hookRec = asRecord(hookItem);
        if (hookRec === undefined) return true;
        return !isVigilCommandEntry(hookRec.command, markers);
      });
      if (remainingHooks.length > 0) {
        keptGroups.push({ ...groupRec, hooks: remainingHooks });
      }
    }
    if (keptGroups.length > 0) {
      cleaned[eventName] = keptGroups;
    }
  }
  return cleaned;
}

export function hasVigilHookInMap(
  hooksMap: Record<string, unknown> | undefined,
  markers: readonly string[],
): boolean {
  if (hooksMap === undefined) return false;
  for (const rawGroups of Object.values(hooksMap)) {
    if (!Array.isArray(rawGroups)) continue;
    for (const group of rawGroups) {
      const groupRec = asRecord(group);
      if (groupRec === undefined) continue;
      if (!Array.isArray(groupRec.hooks)) {
        if (isVigilCommandEntry(groupRec.command, markers)) {
          return true;
        }
        continue;
      }
      for (const hookItem of groupRec.hooks) {
        const hookRec = asRecord(hookItem);
        if (hookRec !== undefined && isVigilCommandEntry(hookRec.command, markers)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function projectNameFromCwd(cwd: string, fallback: string): string {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return fallback;
  const tail = basename(trimmed);
  return tail.length > 0 ? tail : fallback;
}

// ============================================================================
// Claude AskUserQuestion 问题解析与答案回填
// ============================================================================

export interface ExtractedQuestionMapping {
  readonly questions: readonly InteractionQuestionItem[];
  /** 每个问题 index 对应的「展示文案 -> 原始 opt.label」映射。 */
  readonly labelMaps: readonly ReadonlyMap<string, string>[];
}

export function extractStructuredQuestions(
  toolInput: Record<string, unknown>,
): ExtractedQuestionMapping {
  const rawQuestions = Array.isArray(toolInput.questions)
    ? toolInput.questions
    : asRecord(toolInput.question) !== undefined
      ? [toolInput.question]
      : pickString(toolInput, ['question', 'text', 'title', 'prompt', 'header']) !== undefined
        ? [toolInput]
        : undefined;
  if (rawQuestions === undefined) {
    return { questions: [], labelMaps: [] };
  }

  const questions: InteractionQuestionItem[] = [];
  const labelMaps: Map<string, string>[] = [];
  const seenQuestionTexts = new Map<string, number>();

  for (const rawItem of rawQuestions) {
    const item = asRecord(rawItem);
    if (item === undefined) continue;
    const rawQuestionText = pickString(item, ['question', 'text', 'title', 'prompt', 'header']);
    if (rawQuestionText === undefined) continue;

    const occurrence = (seenQuestionTexts.get(rawQuestionText) ?? 0) + 1;
    seenQuestionTexts.set(rawQuestionText, occurrence);
    const questionText = occurrence === 1 ? rawQuestionText : `${rawQuestionText}_${occurrence}`;

    const options: string[] = [];
    const labelMap = new Map<string, string>();
    if (Array.isArray(item.options)) {
      for (const rawOpt of item.options) {
        if (typeof rawOpt === 'string') {
          const trimmed = rawOpt.trim();
          if (trimmed.length > 0) {
            options.push(trimmed);
            labelMap.set(trimmed, trimmed);
          }
          continue;
        }
        const optRec = asRecord(rawOpt);
        if (optRec === undefined) continue;
        const label = pickString(optRec, ['label', 'text', 'title', 'value', 'name', 'id']);
        if (label === undefined) continue;
        const description = pickString(optRec, ['description', 'desc']);
        const display = description !== undefined ? `${label} — ${description}` : label;
        options.push(display);
        labelMap.set(display, label);
      }
    }

    const isMultiSelect =
      item.multiSelect === true ||
      item.isMultiSelect === true ||
      item.is_multi_select === true ||
      item.multi === true;

    questions.push({ question: questionText, options, isMultiSelect });
    labelMaps.push(labelMap);
  }

  return { questions, labelMaps };
}

function buildClaudeAnswersRecord(
  extracted: ExtractedQuestionMapping,
  answers: readonly InteractionAnswer[] | undefined,
): { readonly answersRecord: Record<string, string>; readonly anySkipped: boolean } {
  const byIndex = new Map<number, InteractionAnswer>();
  for (const answer of answers ?? []) {
    if (typeof answer?.questionIndex !== 'number') continue;
    if (!byIndex.has(answer.questionIndex)) {
      byIndex.set(answer.questionIndex, answer);
    }
  }

  const answersRecord: Record<string, string> = {};
  let anySkipped = false;

  extracted.questions.forEach((question, index) => {
    const answer = byIndex.get(index);
    if (answer === undefined) return;
    if (answer.skipped === true) {
      anySkipped = true;
    }
    const labelMap = extracted.labelMaps[index];
    const selectedRaw = (answer.selectedOptions ?? [])
      .map((opt) => {
        if (typeof opt !== 'string') return '';
        const trimmed = opt.trim();
        return labelMap?.get(trimmed) ?? trimmed;
      })
      .filter((label) => label.length > 0);
    const customText = typeof answer.customText === 'string' ? answer.customText.trim() : '';

    if (selectedRaw.length > 0 && customText.length > 0) {
      answersRecord[question.question] = [...selectedRaw, customText].join(', ');
    } else if (selectedRaw.length > 0) {
      answersRecord[question.question] = selectedRaw.join(', ');
    } else if (customText.length > 0) {
      answersRecord[question.question] = customText;
    }
  });

  return { answersRecord, anySkipped };
}

// ============================================================================
// Claude Code Hook 主处理器
// ============================================================================

export interface ClaudeHookDeps {
  readonly socketPath?: string;
  readonly sendBeacon?: (event: BeaconEvent) => Promise<boolean | void> | boolean | void;
  readonly sendBeaconWithHint?: (
    event: BeaconEvent,
  ) => Promise<RuntimeGuardrailHint | undefined> | RuntimeGuardrailHint | undefined;
  readonly requestInteraction?: (
    request: InteractionRequest,
    timeoutMs: number,
  ) => Promise<InteractionResponse>;
  readonly now?: () => number;
  readonly policy?: AgentPulsePolicy;
  readonly globalPolicyPath?: string;
  readonly traceRecorder?: TraceRecorderPort;
  readonly beaconTimeoutMs?: number;
  readonly terminal?: TerminalRoutingHint;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly policyDbPath?: string;
  readonly steeringDir?: string;
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly dangerousCommandGuardEnabled?: boolean;
  /** @deprecated 「重复通读大文件」护栏已正式退场，保留字段仅用于向后兼容。 */
  readonly preventRepeatLargeReadEnabled?: boolean;
  readonly preventRunawayCommandEnabled?: boolean;
  readonly preventInteractiveHangEnabled?: boolean;
  readonly secretGuardEnabled?: boolean;
  readonly runtimeGuardrailHintsEnabled?: boolean;
  readonly isHeadless?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ClaudeHookResult {
  readonly stdoutJson?: Record<string, unknown>;
}

function resolveBeaconSender(deps: ClaudeHookDeps): (event: BeaconEvent) => Promise<void> {
  if (deps.sendBeacon !== undefined) {
    const sender = deps.sendBeacon;
    return async (event) => {
      try {
        await sender(event);
      } catch {
        /* fail-safe */
      }
    };
  }
  const socketPath = deps.socketPath ?? defaultSocketPath();
  const timeoutMs = deps.beaconTimeoutMs ?? BEACON_TIMEOUT_MS;
  return async (event) => {
    await sendBeaconFast(socketPath, event, timeoutMs);
  };
}

function resolveHintBeaconSender(
  deps: ClaudeHookDeps,
): (event: BeaconEvent) => Promise<RuntimeGuardrailHint | undefined> {
  if (deps.sendBeaconWithHint !== undefined) {
    const sender = deps.sendBeaconWithHint;
    return async (event) => {
      try {
        return await sender(event);
      } catch {
        return undefined;
      }
    };
  }
  if (deps.sendBeacon !== undefined) {
    const sender = deps.sendBeacon;
    return async (event) => {
      try {
        await sender(event);
      } catch {
        /* fail-safe */
      }
      return undefined;
    };
  }
  const socketPath = deps.socketPath ?? defaultSocketPath();
  const timeoutMs = Math.min(HINT_BEACON_TIMEOUT_MS, deps.beaconTimeoutMs ?? HINT_BEACON_TIMEOUT_MS);
  return (event) => sendBeaconWithHint(socketPath, event, timeoutMs);
}

function resolveInteractionRequestor(
  deps: ClaudeHookDeps,
): (request: InteractionRequest, timeoutMs: number) => Promise<InteractionResponse> {
  if (deps.requestInteraction !== undefined) return deps.requestInteraction;
  const socketPath = deps.socketPath ?? defaultSocketPath();
  return (request, timeoutMs) => sendInteractionRequest(socketPath, request, timeoutMs);
}

function recordClaudeDecision(
  deps: ClaudeHookDeps,
  data: {
    readonly agentType?: string;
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
      agentType: data.agentType ?? CLAUDE_CODE_AGENT_TYPE,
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

function parseToolInputRecord(raw: unknown): Record<string, unknown> {
  const direct = asRecord(raw);
  if (direct !== undefined) return direct;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        return asRecord(JSON.parse(trimmed)) ?? {};
      } catch {
        return {};
      }
    }
  }
  return {};
}

function isClaudeShellTool(toolName: string): boolean {
  return CLAUDE_SHELL_TOOLS.has(toolName.trim().toLowerCase());
}

function isClaudeMutatingFileTool(toolName: string): boolean {
  return CLAUDE_MUTATING_FILE_TOOLS.has(toolName.trim().toLowerCase());
}

function isClaudeQuestionTool(toolName: string): boolean {
  return CLAUDE_QUESTION_TOOLS.has(toolName.trim().toLowerCase());
}

function interactionGuardKey(agentType: string, sessionId: string): string | undefined {
  const cleanSession = sessionId.trim();
  if (cleanSession.length === 0 || cleanSession === 'unknown') return undefined;
  return `${agentType}::${cleanSession}`;
}

function promptGuardFilePath(socketPath: string | undefined, guardKey: string): string {
  const digest = createHash('sha1')
    .update(`${socketPath ?? 'default'}::${guardKey}`)
    .digest('hex')
    .slice(0, 16);
  return join(tmpdir(), `vigil-prompt-guard-${currentUid()}`, `${digest}.json`);
}

function shouldUseDiskPromptGuard(deps: ClaudeHookDeps): boolean {
  return deps.sendBeacon === undefined && deps.requestInteraction === undefined;
}

function recordDiskPromptResolution(
  deps: ClaudeHookDeps,
  guardKey: string,
  nowMs: number,
): void {
  if (!shouldUseDiskPromptGuard(deps)) return;
  try {
    const filePath = promptGuardFilePath(deps.socketPath, guardKey);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify({ resolvedAt: nowMs }), 'utf8');
  } catch {
    /* fail-safe */
  }
}

function hasRecentDiskPromptResolution(
  deps: ClaudeHookDeps,
  guardKey: string,
  nowMs: number,
): boolean {
  if (!shouldUseDiskPromptGuard(deps)) return false;
  try {
    const filePath = promptGuardFilePath(deps.socketPath, guardKey);
    const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')));
    const resolvedAt = parsed?.resolvedAt;
    if (typeof resolvedAt !== 'number' || !Number.isFinite(resolvedAt)) return false;
    const elapsed = nowMs - resolvedAt;
    return elapsed >= 0 && elapsed <= LATE_PERMISSION_NOTIFICATION_SUPPRESS_MS;
  } catch {
    return false;
  }
}

function beginInteractionGuard(guardKey: string | undefined): void {
  if (guardKey === undefined) return;
  inFlightInteractionCounts.set(guardKey, (inFlightInteractionCounts.get(guardKey) ?? 0) + 1);
  recentResolvedInteractionAt.delete(guardKey);
}

function endInteractionGuard(
  guardKey: string | undefined,
  response: InteractionResponse | undefined,
  nowMs: number,
  deps: ClaudeHookDeps,
): void {
  if (guardKey === undefined) return;
  const nextCount = (inFlightInteractionCounts.get(guardKey) ?? 0) - 1;
  if (nextCount <= 0) {
    inFlightInteractionCounts.delete(guardKey);
  } else {
    inFlightInteractionCounts.set(guardKey, nextCount);
  }
  const settledByVigil =
    response !== undefined &&
    (response.action !== 'fallback_native' ||
      response.reason === 'resolved_in_terminal' ||
      response.reason === 'superseded');
  if (settledByVigil) {
    recentResolvedInteractionAt.set(guardKey, nowMs);
    recordDiskPromptResolution(deps, guardKey, nowMs);
  }
}

function shouldSuppressLatePermissionNotification(
  agentType: string,
  sessionId: string,
  nowMs: number,
  deps: ClaudeHookDeps,
): boolean {
  const guardKey = interactionGuardKey(agentType, sessionId);
  if (guardKey === undefined) return false;
  if ((inFlightInteractionCounts.get(guardKey) ?? 0) > 0) {
    return true;
  }
  const resolvedAt = recentResolvedInteractionAt.get(guardKey);
  if (resolvedAt !== undefined) {
    const elapsed = nowMs - resolvedAt;
    if (elapsed >= 0 && elapsed <= LATE_PERMISSION_NOTIFICATION_SUPPRESS_MS) {
      return true;
    }
    if (elapsed > LATE_PERMISSION_NOTIFICATION_SUPPRESS_MS) {
      recentResolvedInteractionAt.delete(guardKey);
    }
  }
  const settledAt = recentSettledActivityAt.get(guardKey);
  if (settledAt !== undefined) {
    const elapsed = nowMs - settledAt;
    if (elapsed >= 0 && elapsed <= LATE_SETTLE_NOTIFICATION_SUPPRESS_MS) {
      return true;
    }
    if (elapsed > LATE_SETTLE_NOTIFICATION_SUPPRESS_MS) {
      recentSettledActivityAt.delete(guardKey);
    }
  }
  return hasRecentDiskPromptResolution(deps, guardKey, nowMs);
}

function buildClaudeBeaconEvent(
  agentType: string,
  kind: BeaconEventKind,
  root: Record<string, unknown>,
  toolInput: Record<string, unknown>,
  now: number,
  terminal: TerminalRoutingHint | undefined,
  extra?: Partial<BeaconEvent>,
): BeaconEvent {
  const sessionId = pickString(root, ['session_id', 'sessionId']) ?? 'unknown';
  const sessionPath = pickString(root, ['transcript_path', 'transcriptPath']);
  const cwd = pickString(root, ['cwd', 'working_directory']);
  const toolName = pickString(root, ['tool_name', 'toolName']);
  const toolCallId = pickString(root, ['tool_use_id', 'toolUseId', 'tool_call_id']);
  const commandSnippet = clipSnippet(extractClaudeShellCommand(toolInput));
  const targetPath = clipSnippet(
    pickString(toolInput, [
      'file_path',
      'filePath',
      'path',
      'notebook_path',
      'target_file',
      'targetFile',
      'file',
    ]),
  );
  const stopReason = pickString(root, ['stop_reason', 'stopReason']);
  const subagentType = pickString(root, ['agent_type', 'agentType']);
  const agentId = pickString(root, ['agent_id', 'agentId']);
  const isError =
    root.hook_event_name === 'PostToolUseFailure' || root.is_error === true ? true : undefined;

  return {
    kind,
    agentType,
    sessionId,
    ts: now,
    ...(sessionPath === undefined ? {} : { sessionPath }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(toolName === undefined ? {} : { toolName }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(commandSnippet === undefined ? {} : { commandSnippet }),
    ...(targetPath === undefined ? {} : { targetPath }),
    ...(isError === undefined ? {} : { isError }),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(subagentType === undefined ? {} : { subagentType }),
    ...(agentId === undefined ? {} : { agentId }),
    ...(terminal === undefined ? {} : { terminal }),
    ...extra,
  };
}

function summarizeToolInput(toolName: string, toolInput: Record<string, unknown>): string {
  const primary = pickString(toolInput, [
    'command',
    'cmd',
    'script',
    'shell_command',
    'file_path',
    'filePath',
    'path',
    'target_file',
    'file',
    'url',
  ]);
  if (primary !== undefined) return primary;
  if (Object.keys(toolInput).length > 0) {
    try {
      return clipSnippet(JSON.stringify(toolInput), 400) ?? toolName;
    } catch {
      return toolName;
    }
  }
  return toolName;
}

/**
 * Claude Code Hook 主处理函数：
 * - 发送快速非阻塞 Beacon；
 * - 必要时打开灵动岛交互卡并回传 `hookSpecificOutput`；
 * - 离线/超时/不需拦截时返回 `{}`（stdout 留空，exit 0）。
 */
export async function handleClaudeHook(
  payload: unknown,
  deps: ClaudeHookDeps = {},
): Promise<ClaudeHookResult> {
  return handleClaudeCompatibleHook(payload, deps, CLAUDE_HOOK_PROFILE);
}

/**
 * Claude Code / WorkBuddy 共用 Hook 主处理函数：
 * - 发送快速非阻塞 Beacon；
 * - 必要时打开灵动岛交互卡并回传 `hookSpecificOutput`；
 * - 离线/超时/不需拦截时返回 `{}`（stdout 留空，exit 0）。
 */
export async function handleClaudeCompatibleHook(
  payload: unknown,
  deps: ClaudeHookDeps = {},
  profile: ClaudeCompatibleHookProfile = CLAUDE_HOOK_PROFILE,
): Promise<ClaudeHookResult> {
  registerDefaultExternalTaskProviders(deps.env === undefined ? undefined : { env: deps.env });
  const root = asRecord(payload);
  if (root === undefined) return {};

  const hookEventName = pickString(root, ['hook_event_name', 'hookEventName']);
  if (hookEventName === undefined) return {};

  const toolName = pickString(root, ['tool_name', 'toolName']) ?? '';
  const rawToolInput = root.tool_input ?? root.toolInput;
  const toolInput = parseToolInputRecord(rawToolInput);
  const sessionId = pickString(root, ['session_id', 'sessionId']) ?? 'unknown';
  const cwd = pickString(root, ['cwd', 'working_directory']) ?? '';
  const projectName = projectNameFromCwd(cwd, profile.displayName);
  const toolUseId = pickString(root, ['tool_use_id', 'toolUseId', 'tool_call_id']);
  const agentId = pickString(root, ['agent_id', 'agentId']);
  const terminal = deps.terminal ?? captureTerminalRoutingHint();
  const nowFn = deps.now ?? (() => Date.now());
  const sendBeacon = resolveBeaconSender(deps);
  const sendHintedBeacon = resolveHintBeaconSender(deps);
  const requestInteraction = resolveInteractionRequestor(deps);
  const guardKey = interactionGuardKey(profile.agentType, sessionId);

  // SubagentStart / SubagentStop 携带父会话 session_id，且 BeaconEventKind 无专用子代理枚举，
  // 严禁把子代理启停误映射为主会话 session_start / session_end / agent_settled。
  if (hookEventName === 'SubagentStart' || hookEventName === 'SubagentStop') {
    return {};
  }

  // 0) Notification：auth_* 静默忽略；permission_prompt 防竞态；idle_prompt 结算
  if (hookEventName === 'Notification') {
    const notifType = (
      pickString(root, ['notification_type', 'notificationType']) ?? ''
    ).toLowerCase();
    if (notifType.startsWith('auth')) {
      return {};
    }
    if (notifType === 'permission_prompt') {
      const nowMs = nowFn();
      if (shouldSuppressLatePermissionNotification(profile.agentType, sessionId, nowMs, deps)) {
        return {};
      }
      const promptMessage =
        pickString(root, ['message', 'title']) ?? `${profile.displayName} 正在等待操作授权确认`;
      await sendBeacon(
        buildClaudeBeaconEvent(profile.agentType, 'ui_prompt_start', root, toolInput, nowMs, terminal, {
          promptMessage,
        }),
      );
    } else if (notifType === 'idle_prompt') {
      const nowMs = nowFn();
      if (guardKey !== undefined) {
        recentSettledActivityAt.set(guardKey, nowMs);
      }
      await sendBeacon(
        buildClaudeBeaconEvent(profile.agentType, 'agent_settled', root, toolInput, nowMs, terminal),
      );
    }
    return {};
  }

  // 1) 普通非阻塞生命周期事件（PreToolUse 的 tool_start 延迟到确定放行后再发送，避免本地拦截留下幽灵 executing_tool）
  //    仅对「写文件工具 PreToolUse」与「PostToolUseFailure」两个窄门查询可选软提醒，零污染 prompt cache。
  const mappedKind = CLAUDE_BEACON_EVENT_MAP[hookEventName];
  let runtimeHint: RuntimeGuardrailHint | undefined;
  if (mappedKind !== undefined && hookEventName !== 'PreToolUse') {
    const nowMs = nowFn();
    if (guardKey !== undefined) {
      if (hookEventName === 'UserPromptSubmit') {
        recentSettledActivityAt.delete(guardKey);
      } else if (
        hookEventName === 'PostToolUse' ||
        hookEventName === 'PostToolUseFailure' ||
        hookEventName === 'Stop' ||
        hookEventName === 'StopFailure' ||
        hookEventName === 'SessionEnd'
      ) {
        recentSettledActivityAt.set(guardKey, nowMs);
      }
    }
    const beaconEvent = buildClaudeBeaconEvent(
      profile.agentType,
      mappedKind,
      root,
      toolInput,
      nowMs,
      terminal,
    );
    const isFailureGate = hookEventName === 'PostToolUseFailure';
    if (isFailureGate) {
      runtimeHint = await sendHintedBeacon(beaconEvent);
    } else {
      await sendBeacon(beaconEvent);
    }
    if (hookEventName === 'UserPromptSubmit') {
      recordImmuneShadowUserPromptHook({
        sessionId,
        cwd,
        nowMs,
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
      });
    }
    if (hookEventName === 'Stop') {
      try {
        const stopReason = pickString(root, ['stop_reason', 'stopReason'])?.toLowerCase();
        const isUserAborted =
          root.is_user_aborted === true ||
          stopReason === 'aborted' ||
          stopReason === 'user_aborted' ||
          stopReason === 'interrupted';
        const stopResult = runImmuneShadowStopHook({
          agent: profile.agentType,
          sessionId,
          cwd,
          ...(isUserAborted ? { isUserAborted: true } : {}),
          nowMs,
          ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
          ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
          ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
          ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
        });
        if (stopResult?.softBlock?.action === 'stop_block') {
          return {
            stdoutJson: {
              decision: 'block',
              reason: stopResult.softBlock.feedbackPrompt,
            },
          };
        }
      } catch {
        /* fail-open */
      }
    }
    if (hookEventName === 'PostToolUse' || hookEventName === 'PostToolUseFailure') {
      const isError = hookEventName === 'PostToolUseFailure' || root.is_error === true;
      const errorText = isError ? extractHookErrorText(root) : undefined;
      const outcomeCommand = isClaudeShellTool(toolName)
        ? extractClaudeShellCommand(toolInput)
        : undefined;
      const postToolCall = normalizeClaudeCodeRuleToolCall(toolName, rawToolInput, toolInput);
      runUnifiedPostToolPipeline(
        {
          agent: profile.agentType,
          cwd,
          sessionId,
          toolName: postToolCall.toolName,
          toolInput: postToolCall.toolInput,
          ...(outcomeCommand === undefined ? {} : { command: outcomeCommand }),
          isError,
          ...(errorText === undefined ? {} : { errorText }),
          nowMs,
          ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
          ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
          ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
          ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
          ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
          ...(deps.preventRunawayCommandEnabled === undefined
            ? {}
            : { preventRunawayCommandEnabled: deps.preventRunawayCommandEnabled }),
        },
        {
          fileHintsMode: 'skip',
          efficiencyToolInput: rawToolInput ?? toolInput,
          recordEfficiency: true,
        },
      );
    }
  }

  // SessionStart 首轮轻量注入项目私密手册提示（<1ms 只读检查，无规则时零输出）
  if (hookEventName === 'SessionStart' && cwd.length > 0) {
    const handbookHint = buildPrivateProjectHandbookHintSync(cwd, {
      ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
      ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
    });
    if (handbookHint !== undefined) {
      return {
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: handbookHint,
          },
        },
      };
    }
  }

  // 2) PermissionRequest：全部工具授权 + AskUserQuestion 问答（严格成对发送 ui_prompt_start / ui_prompt_end）
  if (hookEventName === 'PermissionRequest') {
    const isQuestionTool = isClaudeQuestionTool(toolName);
    const extracted = isQuestionTool ? extractStructuredQuestions(toolInput) : undefined;
    if (isQuestionTool && (extracted === undefined || extracted.questions.length === 0)) {
      return {};
    }

    const promptMessage = isQuestionTool
      ? `${profile.displayName} 正在等待你回答问题`
      : `${profile.displayName} 请求授权：${toolName || '工具调用'}`;
    beginInteractionGuard(guardKey);
    await sendBeacon(
      buildClaudeBeaconEvent(profile.agentType, 'ui_prompt_start', root, toolInput, nowFn(), terminal, {
        promptMessage,
      }),
    );

    let interactionResponse: InteractionResponse | undefined;
    try {
      if (isQuestionTool && extracted !== undefined) {
        const createdAt = nowFn();
        const request: InteractionRequest = {
          requestId: randomUUID(),
          kind: 'question',
          origin: 'host_native_prompt',
          transport: 'protocol_hook',
          presentationMode: extracted.questions.some((q) => q.isMultiSelect)
            ? 'multi_select'
            : 'single_select',
          agentType: profile.agentType,
          sessionId,
          cwd,
          projectName,
          toolName: toolName || 'AskUserQuestion',
          createdAt,
          expiresAt: QUESTION_TIMEOUT_MS > 0 ? createdAt + QUESTION_TIMEOUT_MS : 0,
          ...(toolUseId === undefined ? {} : { toolUseId }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(terminal === undefined ? {} : { terminal }),
          questions: extracted.questions,
        };
        const response = await requestInteraction(request, QUESTION_TIMEOUT_MS).catch(
          (): InteractionResponse => ({ requestId: request.requestId, action: 'fallback_native' }),
        );
        interactionResponse = response;

        if (response.action === 'answer') {
          const { answersRecord, anySkipped } = buildClaudeAnswersRecord(extracted, response.answers);
          if (Object.keys(answersRecord).length > 0) {
            return {
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PermissionRequest',
                  decision: {
                    behavior: 'allow',
                    updatedInput: { ...toolInput, answers: answersRecord },
                  },
                },
              },
            };
          }
          if (anySkipped) {
            return {
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PermissionRequest',
                  decision: {
                    behavior: 'deny',
                    message: response.reason?.trim() || '用户在 Vigil 灵动岛跳过了提问',
                  },
                },
              },
            };
          }
          return {};
        }

        if (response.action === 'deny') {
          return {
            stdoutJson: {
              hookSpecificOutput: {
                hookEventName: 'PermissionRequest',
                decision: {
                  behavior: 'deny',
                  message: response.reason?.trim() || '用户在 Vigil 灵动岛跳过了提问',
                },
              },
            },
          };
        }

        return {};
      }

      const effectiveToolName = toolName || 'tool';
      const isExitPlanTool = effectiveToolName.trim().toLowerCase().replace(/_/g, '') === 'exitplanmode';
      const summary = summarizeToolInput(effectiveToolName, toolInput);
      const createdAt = nowFn();
      const request: InteractionRequest = {
        requestId: randomUUID(),
        kind: 'permission',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: isExitPlanTool ? 'plan_review' : 'host_permission',
        agentType: profile.agentType,
        sessionId,
        cwd,
        projectName,
        toolName: effectiveToolName,
        createdAt,
        expiresAt: CLAUDE_PERMISSION_TIMEOUT_MS > 0 ? createdAt + CLAUDE_PERMISSION_TIMEOUT_MS : 0,
        ...(toolUseId === undefined ? {} : { toolUseId }),
        ...(agentId === undefined ? {} : { agentId }),
        ...(terminal === undefined ? {} : { terminal }),
        command: summary,
        reason: `${profile.displayName} 正在等待操作授权确认`,
      };
      const response = await requestInteraction(request, CLAUDE_PERMISSION_TIMEOUT_MS).catch(
        (): InteractionResponse => ({ requestId: request.requestId, action: 'fallback_native' }),
      );
      interactionResponse = response;

      if (response.action === 'always_allow') {
        if (effectiveToolName.startsWith('mcp__')) {
          return {
            stdoutJson: {
              hookSpecificOutput: {
                hookEventName: 'PermissionRequest',
                decision: {
                  behavior: 'allow',
                  updatedPermissions: [
                    {
                      type: 'addRules',
                      rules: [{ toolName: effectiveToolName }],
                      behavior: 'allow',
                      destination: 'session',
                    },
                  ],
                },
              },
            },
          };
        }
        // 安全铁律：绝不向 Claude Code 下发 `Bash(*)` 或任何裸 `'*'` 通配符规则；
        // 省略 updatedPermissions，由 Daemon InteractionBroker 持有唯一且可撤销的窄化会话白名单。
        return {
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: 'PermissionRequest',
              decision: { behavior: 'allow' },
            },
          },
        };
      }

      if (response.action === 'allow') {
        return {
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: 'PermissionRequest',
              decision: { behavior: 'allow' },
            },
          },
        };
      }

      if (response.action === 'deny') {
        return {
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: 'PermissionRequest',
              decision: {
                behavior: 'deny',
                message: response.reason?.trim() || '用户在 Vigil 灵动岛拒绝了该操作',
              },
            },
          },
        };
      }

      return {};
    } finally {
      const finishedAt = nowFn();
      endInteractionGuard(guardKey, interactionResponse, finishedAt, deps);
      await sendBeacon(
        buildClaudeBeaconEvent(profile.agentType, 'ui_prompt_end', root, toolInput, finishedAt, terminal),
      );
    }
  }

  // 3) Phase 6A + 统一 4 阶段确定性裁决管线（所有 PreToolUse 会话均生效）：
  //    - hard_brake 优先拦截；
  //    - Stage 1..4 由 runUnifiedPreToolPipeline 顺序执行，绝不因非 deny 分支早退旁路 skill-gate；
  //    - soft_inject 与 tool_start 仅在确认不被本地红线/交互拒绝时再消费与发送，避免被 deny 吞掉。
  if (hookEventName === 'PreToolUse') {
    const isHeadlessSession = isHeadlessRuntimeProcess(cwd, deps.env ?? process.env);
    const resolvedIsHeadless = deps.isHeadless ?? isHeadlessSession;
    const steeringDir =
      deps.steeringDir ??
      (deps.homeDir !== undefined ? join(deps.homeDir, '.agentpulse', 'steering') : undefined);
    const consumePreToolSteering = (modes?: readonly HeadlessSteeringMode[]) =>
      consumeHeadlessSteeringSync(cwd, {
        callerSessionId: sessionId,
        nowMs: nowFn(),
        ...(steeringDir === undefined ? {} : { steeringDir }),
        ...(modes === undefined ? {} : { modes }),
      });

    const buildHardBrakeDenyResult = (formattedHookMessage: string): ClaudeHookResult => {
      recordClaudeDecision(deps, {
        agentType: profile.agentType,
        action: 'deny',
        ruleId: 'headless_hard_brake',
        reason: formattedHookMessage,
        command: toolName || 'tool',
        cwd,
      });
      return {
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: formattedHookMessage,
          },
        },
      };
    };

    const hardBrakeDirective = consumePreToolSteering(['hard_brake']);
    if (hardBrakeDirective?.mode === 'hard_brake') {
      return buildHardBrakeDenyResult(hardBrakeDirective.formattedHookMessage);
    }

    const codeRuleCall = normalizeClaudeCodeRuleToolCall(toolName, rawToolInput, toolInput);
    const shellCommand = isClaudeShellTool(toolName)
      ? extractClaudeShellCommand(toolInput)
      : undefined;

    const pipelineResult = runUnifiedPreToolPipeline(
      {
        agent: profile.agentType,
        cwd,
        sessionId,
        toolName,
        toolInput: rawToolInput ?? toolInput,
        ...(shellCommand === undefined ? {} : { command: shellCommand }),
        nowMs: nowFn(),
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
        ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
        ...(deps.guardStateDir === undefined ? {} : { guardStateDir: deps.guardStateDir }),
        ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
        ...(deps.globalPolicyPath === undefined
          ? {}
          : { globalPolicyPath: deps.globalPolicyPath }),
        ...(deps.policy === undefined ? {} : { policy: deps.policy }),
        ...(deps.env === undefined ? {} : { env: deps.env }),
        ...(deps.dangerousCommandGuardEnabled === undefined
          ? {}
          : { dangerousCommandGuardEnabled: deps.dangerousCommandGuardEnabled }),
        ...(deps.preventRepeatLargeReadEnabled === undefined
          ? {}
          : { preventRepeatLargeReadEnabled: deps.preventRepeatLargeReadEnabled }),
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
        isHeadless: resolvedIsHeadless,
      },
      {
        fileHintsMode: 'sync',
        codeRuleToolName: codeRuleCall.toolName,
        codeRuleToolInput: codeRuleCall.toolInput,
        skillToolName: codeRuleCall.toolName,
        skillToolInput: codeRuleCall.toolInput,
        checkHeadlessGit: resolvedIsHeadless,
        checkDangerousCommand: true,
        evaluateEfficiency: true,
      },
    );

    if (pipelineResult.decision === 'deny') {
      const denyReason = pipelineResult.blockReason ?? '命中安全拦截';
      recordClaudeDecision(deps, {
        agentType: profile.agentType,
        action: 'deny',
        ruleId: pipelineResult.denyRuleId ?? 'policy_guard',
        reason: denyReason,
        command: pipelineResult.denyTarget ?? toolName,
        cwd,
      });
      return {
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: denyReason,
          },
        },
      };
    }

    let preToolStartEmitted = false;
    const emitPreToolStart = async (): Promise<void> => {
      if (preToolStartEmitted) return;
      preToolStartEmitted = true;
      const nowMs = nowFn();
      if (guardKey !== undefined) {
        recentSettledActivityAt.delete(guardKey);
      }
      const beaconEvent = buildClaudeBeaconEvent(
        profile.agentType,
        'tool_start',
        root,
        toolInput,
        nowMs,
        terminal,
      );
      const isMutatingPreToolGate =
        pipelineResult.stage1CodeRules.decision !== 'deny' &&
        (isClaudeMutatingFileTool(toolName) ||
          isFileMutationToolName(toolName) ||
          codeRuleCall.isMutating) &&
        beaconEvent.targetPath !== undefined &&
        beaconEvent.targetPath.length > 0;
      if (isMutatingPreToolGate) {
        runtimeHint = await sendHintedBeacon(beaconEvent);
      } else {
        await sendBeacon(beaconEvent);
      }
    };

    let softSteeringContext: string | undefined;
    let commandGateDecision: 'allow' | undefined;
    let commandGateContext: string | undefined;
    let sawFallbackNative = false;
    const projectKey = pipelineResult.context.projectKey;

    for (const item of pipelineResult.pendingConfirmations) {
      if (item.kind === 'skill_gate') {
        const targetCommand = shellCommand ?? (toolName || 'Bash');
        const createdAt = nowFn();
        const request: InteractionRequest = {
          requestId: randomUUID(),
          kind: 'permission',
          origin: 'vigil_policy_hook',
          transport: 'protocol_hook',
          presentationMode: 'policy_gate',
          policyRuleLabel: item.ruleId,
          policyRuleSource: 'skill_gate',
          agentType: profile.agentType,
          sessionId,
          cwd,
          projectName,
          toolName: toolName || 'Bash',
          createdAt,
          expiresAt: CLAUDE_PERMISSION_TIMEOUT_MS > 0 ? createdAt + CLAUDE_PERMISSION_TIMEOUT_MS : 0,
          ...(toolUseId === undefined ? {} : { toolUseId }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(terminal === undefined ? {} : { terminal }),
          command: targetCommand,
          reason: item.reason,
        };

        beginInteractionGuard(guardKey);
        let response: InteractionResponse | undefined;
        try {
          response = await requestInteraction(request, CLAUDE_PERMISSION_TIMEOUT_MS).catch(
            (): InteractionResponse => ({ requestId: request.requestId, action: 'fallback_native' }),
          );
        } finally {
          endInteractionGuard(guardKey, response, nowFn(), deps);
        }

        if (response.action === 'deny') {
          const denyReason = appendSkillRunCommandGuide(
            response.reason?.trim() || '用户在 Vigil 灵动岛拒绝了该命令执行',
            item.runCommand,
          );
          recordClaudeDecision(deps, {
            agentType: profile.agentType,
            action: 'deny',
            ruleId: item.ruleId,
            reason: denyReason,
            command: targetCommand,
            cwd,
          });
          recordPolicyHitBestEffort(
            {
              agent: profile.agentType,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: 'delivery_contract',
              decision: 'deny',
              toolName: toolName || 'Bash',
              target: targetCommand,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
          return {
            stdoutJson: {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: denyReason,
              },
            },
          };
        }

        const steeringDirective = consumePreToolSteering();
        if (steeringDirective !== undefined) {
          if (steeringDirective.mode === 'hard_brake') {
            return buildHardBrakeDenyResult(steeringDirective.formattedHookMessage);
          }
          softSteeringContext = steeringDirective.formattedHookMessage;
        }

        await emitPreToolStart();

        if (response.action === 'always_allow' || response.action === 'allow') {
          recordPolicyHitBestEffort(
            {
              agent: profile.agentType,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: 'delivery_contract',
              decision: 'allow',
              toolName: toolName || 'Bash',
              target: targetCommand,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
          const allowContext = combineAdditionalContext(
            softSteeringContext,
            commandGateContext,
            ...pipelineResult.additionalContexts,
            response.action === 'always_allow'
              ? `用户已在 Vigil 灵动岛选择本次会话永久放行（always_allow）：${item.ruleId}`
              : undefined,
          );
          if (sawFallbackNative) {
            return allowContext !== undefined
              ? {
                  stdoutJson: {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      additionalContext: allowContext,
                    },
                  },
                }
              : {};
          }
          return {
            stdoutJson: {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'allow',
                ...(allowContext === undefined ? {} : { additionalContext: allowContext }),
              },
            },
          };
        }

        sawFallbackNative = true;
        recordClaudeDecision(deps, {
          agentType: profile.agentType,
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.reason,
          command: targetCommand,
          cwd,
        });
        const fallbackContext = combineAdditionalContext(
          softSteeringContext,
          commandGateContext,
          ...pipelineResult.additionalContexts,
        );
        return fallbackContext !== undefined
          ? {
              stdoutJson: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  additionalContext: fallbackContext,
                },
              },
            }
          : {};
      }

      // Stage 3: command_guard / headless_git / dangerous_command / security_guard / immune_guard 交互确认
      const itemRequiresSafetyCheckpoint =
        ('requiresSafetyCheckpoint' in item && item.requiresSafetyCheckpoint === true) ||
        pipelineResult.requiresSafetyCheckpoint === true;
      const hitRuleKind: PolicyHitRecordInput['ruleKind'] =
        item.kind === 'security_guard' ? 'security_guard' : 'command_guard';
      const shouldAuditRule = item.kind === 'command_guard' || item.kind === 'security_guard';
      const createdAt = nowFn();
      const request: InteractionRequest = {
        requestId: randomUUID(),
        kind: 'permission',
        origin: 'vigil_policy_hook',
        transport: 'protocol_hook',
        presentationMode: 'policy_gate',
        policyRuleLabel: item.ruleId,
        policyRuleSource: item.kind,
        ...(item.kind === 'command_guard' && item.matchedRule?.originScope !== undefined
          ? { policyRuleOriginScope: item.matchedRule.originScope }
          : {}),
        ...('policyRuleSources' in item && item.policyRuleSources !== undefined
          ? { policyRuleSources: item.policyRuleSources }
          : {}),
        ...('matchedCommandSpans' in item && item.matchedCommandSpans !== undefined
          ? { matchedCommandSpans: item.matchedCommandSpans }
          : {}),
        ...('prePushInlineMutation' in item && item.prePushInlineMutation !== undefined
          ? { prePushInlineMutation: item.prePushInlineMutation }
          : {}),
        agentType: profile.agentType,
        sessionId,
        cwd,
        projectName,
        toolName: toolName || 'Bash',
        createdAt,
        expiresAt: CLAUDE_PERMISSION_TIMEOUT_MS > 0 ? createdAt + CLAUDE_PERMISSION_TIMEOUT_MS : 0,
        ...(toolUseId === undefined ? {} : { toolUseId }),
        ...(agentId === undefined ? {} : { agentId }),
        ...(terminal === undefined ? {} : { terminal }),
        command: item.command,
        reason: item.reason,
        ...(itemRequiresSafetyCheckpoint ? { requiresSafetyCheckpoint: true } : {}),
      };

      beginInteractionGuard(guardKey);
      let response: InteractionResponse | undefined;
      try {
        response = await requestInteraction(request, CLAUDE_PERMISSION_TIMEOUT_MS).catch(
          (): InteractionResponse => ({ requestId: request.requestId, action: 'fallback_native' }),
        );
      } finally {
        endInteractionGuard(guardKey, response, nowFn(), deps);
      }

      if (response.action === 'deny') {
        const denyReason = response.reason?.trim() || '用户在 Vigil 灵动岛拒绝了该命令执行';
        recordClaudeDecision(deps, {
          agentType: profile.agentType,
          action: 'deny',
          ruleId: item.ruleId,
          reason: denyReason,
          command: item.command,
          cwd,
        });
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: profile.agentType,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'deny',
              toolName: toolName || 'Bash',
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
        return {
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: denyReason,
            },
          },
        };
      }

      if (response.action === 'always_allow') {
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: profile.agentType,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'allow',
              toolName: toolName || 'Bash',
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
        commandGateDecision = 'allow';
        commandGateContext = `用户已在 Vigil 灵动岛选择本次会话永久放行（always_allow）：${item.ruleId}`;
      } else if (response.action === 'allow') {
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: profile.agentType,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'allow',
              toolName: toolName || 'Bash',
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
        commandGateDecision = 'allow';
      } else {
        sawFallbackNative = true;
        recordClaudeDecision(deps, {
          agentType: profile.agentType,
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.reason,
          command: item.command,
          cwd,
        });
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: profile.agentType,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'confirm',
              toolName: toolName || 'Bash',
              target: item.command,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
      }

      // Stage 3 confirm 放行后补跑效率守卫（确保报错死循环/失控命令不被放过）
      const deferredEfficiency = evaluateEfficiencyGuardForContext(pipelineResult.context);
      if (deferredEfficiency.decision === 'deny' && deferredEfficiency.reason !== undefined) {
        recordClaudeDecision(deps, {
          agentType: profile.agentType,
          action: 'deny',
          ruleId: deferredEfficiency.ruleId ?? 'efficiency_guard',
          reason: deferredEfficiency.reason,
          command: deferredEfficiency.targetEncoded ?? toolName,
          cwd,
        });
        return {
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: deferredEfficiency.reason,
            },
          },
        };
      }
    }

    const steeringDirective = consumePreToolSteering();
    if (steeringDirective !== undefined) {
      if (steeringDirective.mode === 'hard_brake') {
        return buildHardBrakeDenyResult(steeringDirective.formattedHookMessage);
      }
      softSteeringContext = steeringDirective.formattedHookMessage;
    }

    await emitPreToolStart();

    const runtimeHintContext =
      runtimeHint !== undefined &&
      (pipelineResult.stage1CodeRules.decision === 'warn' ||
        isClaudeMutatingFileTool(toolName) ||
        isFileMutationToolName(toolName) ||
        codeRuleCall.isMutating)
        ? runtimeHint.message
        : undefined;
    const combinedContext = combineAdditionalContext(
      softSteeringContext,
      commandGateContext,
      ...pipelineResult.additionalContexts,
      runtimeHintContext,
    );
    if (commandGateDecision === 'allow' && !sawFallbackNative) {
      return {
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            ...(combinedContext === undefined ? {} : { additionalContext: combinedContext }),
          },
        },
      };
    }
    if (combinedContext !== undefined) {
      return {
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: combinedContext,
          },
        },
      };
    }

    return {};
  }

  if (runtimeHint !== undefined && hookEventName === 'PostToolUseFailure') {
    return {
      stdoutJson: {
        hookSpecificOutput: {
          hookEventName: 'PostToolUseFailure',
          additionalContext: runtimeHint.message,
        },
      },
    };
  }

  return {};
}

// ============================================================================
// Claude Code / WorkBuddy Hook 安装 / 卸载 / 状态检查（settings.json）
// ============================================================================

export interface InstallClaudeHookOptions {
  readonly settingsPath?: string;
  readonly claudeRoot?: string;
  readonly cliDistPath?: string;
  readonly uninstall?: boolean;
  readonly nodeExecutable?: string;
}

export interface InstallClaudeHookResult {
  readonly settingsPath: string;
  readonly cliDistPath: string;
  readonly hookCommand: string;
  readonly installed: boolean;
  readonly changed: boolean;
}

export function defaultClaudeConfigDir(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env['CLAUDE_CONFIG_DIR']?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  const candidates = [
    join(homeDir, '.claude'),
    join(homeDir, '.config', 'claude'),
    join(homeDir, '.config', 'claude-code'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'settings.json'))) {
      return candidate;
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

export function defaultClaudeSettingsPath(claudeRoot?: string): string {
  return join(claudeRoot ?? defaultClaudeConfigDir(), 'settings.json');
}

export function buildClaudeHookCommand(
  cliDistPath: string,
  hookSubcommand = 'claude',
  nodeExecutable?: string,
): string {
  return buildVigilHookCommand(cliDistPath, `hook ${hookSubcommand}`, nodeExecutable);
}

export function isClaudeCompatibleHookInstalled(
  options: { readonly settingsPath?: string; readonly rootDir?: string },
  profile: ClaudeCompatibleHookProfile,
): boolean {
  const settingsPath =
    options.settingsPath ??
    (options.rootDir !== undefined ? join(options.rootDir, 'settings.json') : profile.defaultSettingsPath());
  try {
    const raw = readFileSync(settingsPath, 'utf8');
    if (raw.trim().length === 0) return false;
    const parsed = parseJsoncObject(raw, settingsPath);
    return hasVigilHookInMap(asRecord(parsed.hooks), profile.markers);
  } catch {
    return false;
  }
}

export function isClaudeHookInstalled(
  options: { readonly settingsPath?: string; readonly claudeRoot?: string } = {},
): boolean {
  return isClaudeCompatibleHookInstalled(
    {
      ...(options.settingsPath === undefined ? {} : { settingsPath: options.settingsPath }),
      ...(options.claudeRoot === undefined ? {} : { rootDir: options.claudeRoot }),
    },
    CLAUDE_HOOK_PROFILE,
  );
}

/**
 * 原子安装或卸载 Claude Code / WorkBuddy Hooks（settings.json）。
 * 完整保留原有全部字段、JSONC 注释/尾逗号、dotfiles 软链接与第三方 hooks。
 */
export async function installClaudeCompatibleHook(
  options: {
    readonly settingsPath?: string;
    readonly rootDir?: string;
    readonly cliDistPath?: string;
    readonly uninstall?: boolean;
    readonly nodeExecutable?: string;
  },
  profile: ClaudeCompatibleHookProfile,
): Promise<InstallClaudeHookResult> {
  const settingsPath =
    options.settingsPath ??
    (options.rootDir !== undefined ? join(options.rootDir, 'settings.json') : profile.defaultSettingsPath());
  const cliDistPath = options.cliDistPath ?? defaultCliDistPath();
  const hookCommand = buildClaudeHookCommand(
    cliDistPath,
    profile.hookSubcommand,
    options.nodeExecutable,
  );

  const raw = await readOptionalTextFile(settingsPath);

  let config: Record<string, unknown> = {};
  if (raw !== undefined && raw.trim().length > 0) {
    try {
      config = parseJsoncObject(raw, settingsPath);
    } catch (error) {
      if (error instanceof Error && error.message.includes('顶层不是 JSON 对象')) {
        throw new Error(`${settingsPath} 顶层不是 JSON 对象，已中止以免破坏现有配置`);
      }
      throw new Error(`无法解析 ${settingsPath}（不是合法 JSON），已中止以免破坏现有配置`);
    }
  }

  const existingHooks = asRecord(config.hooks) ?? {};
  const cleanedHooks = stripVigilEntriesFromHooksMap(existingHooks, profile.markers);

  if (options.uninstall === true) {
    const hadVigil = hasVigilHookInMap(existingHooks, profile.markers);
    if (!hadVigil) {
      return { settingsPath, cliDistPath, hookCommand, installed: false, changed: false };
    }
    const nextHooksValue = Object.keys(cleanedHooks).length === 0 ? undefined : cleanedHooks;
    const nextContent = updateTopLevelJsoncProperty(raw ?? '', 'hooks', nextHooksValue);
    await writeTextFilePreservingSymlink(settingsPath, nextContent);
    return { settingsPath, cliDistPath, hookCommand, installed: false, changed: true };
  }

  const nextHooks: Record<string, unknown> = { ...cleanedHooks };
  for (const spec of CLAUDE_HOOK_EVENTS) {
    const prevGroups = Array.isArray(nextHooks[spec.name]) ? [...(nextHooks[spec.name] as unknown[])] : [];
    prevGroups.push({
      ...(spec.matcher === undefined ? {} : { matcher: spec.matcher }),
      hooks: [
        {
          type: 'command',
          command: hookCommand,
          timeout: spec.timeoutSeconds,
        },
      ],
    });
    nextHooks[spec.name] = prevGroups;
  }

  const changed = JSON.stringify(config.hooks) !== JSON.stringify(nextHooks);
  if (!changed && raw !== undefined) {
    return { settingsPath, cliDistPath, hookCommand, installed: true, changed: false };
  }
  const nextContent = updateTopLevelJsoncProperty(raw ?? '', 'hooks', nextHooks);
  await writeTextFilePreservingSymlink(settingsPath, nextContent);
  return { settingsPath, cliDistPath, hookCommand, installed: true, changed: true };
}

export async function installClaudeHook(
  options: InstallClaudeHookOptions = {},
): Promise<InstallClaudeHookResult> {
  return installClaudeCompatibleHook(
    {
      ...(options.settingsPath === undefined ? {} : { settingsPath: options.settingsPath }),
      ...(options.claudeRoot === undefined ? {} : { rootDir: options.claudeRoot }),
      ...(options.cliDistPath === undefined ? {} : { cliDistPath: options.cliDistPath }),
      ...(options.uninstall === undefined ? {} : { uninstall: options.uninstall }),
      ...(options.nodeExecutable === undefined ? {} : { nodeExecutable: options.nodeExecutable }),
    },
    CLAUDE_HOOK_PROFILE,
  );
}
