// ============================================================================
// OpenAI Codex Hook 入口与原子安装器（v1.0 非阻塞心跳 + 灵动岛确认/问答）
//
// 设计红线：
// 1. 绝不拖慢 Codex：生命周期事件通过 <=250ms 超时短连接发 beacon；
//    Daemon 未启动 / socket 不可信 / 超时一律静默放行，stdout 留空并 exit 0。
// 2. 支持解包 Codex 的壳命令入参（如 `['zsh', '-lc', 'rm -rf /tmp/foo']`），
//    PreToolUse 仅拦截 `request_user_input` 与显式 `.agentpulse/rules.json` 门禁，
//    其余命令 0ms 放行，交由 Codex 原生权限策略决定是否触发 PermissionRequest。
// 3. 安装/卸载只增删包含 `'hook codex'` / `'vigil-codex-hook'` 的条目，原子写回
//    ~/.codex/hooks.json，绝不破坏其它配置或第三方 hooks。
// ============================================================================

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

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
  InteractionRequest,
  InteractionResponse,
  RuntimeGuardrailHint,
  TerminalRoutingHint,
  TraceRecorderPort,
} from '../ports/index.js';
import {
  QUESTION_TIMEOUT_MS,
  defaultCliDistPath,
  formatAnswersReason,
  sendInteractionRequest,
} from './agy-hook.js';
import {
  BEACON_TIMEOUT_MS,
  HINT_BEACON_TIMEOUT_MS,
  asRecord,
  clipSnippet,
  extractHookErrorText,
  extractStructuredQuestions,
  hasVigilHookInMap,
  isVigilHookCommand,
  pickString,
  projectNameFromCwd,
  sendBeaconFast,
  sendBeaconWithHint,
  stripVigilEntriesFromHooksMap,
} from './claude-hook.js';
import {
  buildVigilHookCommand,
  parseJsoncObject,
  readOptionalTextFile,
  updateTopLevelJsoncProperty,
  writeTextFilePreservingSymlink,
} from './config-file-editor.js';
import { isDestructiveGitWorktreeCommand } from './guard-config.js';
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
  evaluateCommandPreToolGuard,
  evaluateEfficiencyGuardForContext,
  isSandboxEscapeToolInput,
  resolveUnifiedHookContext,
  runUnifiedPostToolPipeline,
  runUnifiedPreToolPipeline,
} from './hooks/unified-hook-pipeline.js';
export { combineAdditionalContext } from './hooks/unified-hook-pipeline.js';

export const CODEX_AGENT_TYPE = 'codex';
/** 交互等待客户端超时（0 表示无超时，直到用户操作、宿主中止或连接断开）。 */
export const CODEX_PERMISSION_TIMEOUT_MS = 0;

const HOOK_MARKER_SUBSTRINGS: readonly string[] = ['hook codex', 'vigil-codex-hook'];
const BLOCKING_HOOK_TIMEOUT_SECONDS = 86400;
const BEACON_HOOK_TIMEOUT_SECONDS = 5;
const SHORT_HOOK_TIMEOUT_SECONDS = 3;

const CODEX_HOOK_EVENTS: readonly { readonly name: string; readonly timeoutSeconds: number }[] = [
  { name: 'SessionStart', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'SessionEnd', timeoutSeconds: SHORT_HOOK_TIMEOUT_SECONDS },
  { name: 'UserPromptSubmit', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'PreToolUse', timeoutSeconds: BLOCKING_HOOK_TIMEOUT_SECONDS },
  { name: 'PostToolUse', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'PermissionRequest', timeoutSeconds: BLOCKING_HOOK_TIMEOUT_SECONDS },
  { name: 'PreCompact', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'PostCompact', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'SubagentStart', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'SubagentStop', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'Stop', timeoutSeconds: BEACON_HOOK_TIMEOUT_SECONDS },
  { name: 'Interrupt', timeoutSeconds: SHORT_HOOK_TIMEOUT_SECONDS },
];

const CODEX_BEACON_EVENT_MAP: Readonly<Record<string, BeaconEventKind>> = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'user_prompt_submit',
  PreToolUse: 'tool_start',
  PostToolUse: 'tool_end',
  PreCompact: 'compact_start',
  PostCompact: 'compact_end',
  Stop: 'agent_settled',
  Interrupt: 'agent_settled',
  SessionEnd: 'session_end',
};

const SHELL_BINARIES = new Set([
  'zsh',
  'bash',
  'sh',
  'dash',
  'fish',
  'ksh',
  'pwsh',
  'powershell',
  'cmd',
  'cmd.exe',
]);

const CODEX_SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'shell_command',
  'exec_command',
  'local_shell',
  'run_command',
  'container.exec',
  'functions.exec_command',
]);

const CODEX_QUESTION_TOOL_NAMES = new Set([
  'request_user_input',
  'askuserquestion',
  'ask_user_question',
  'ask_question',
]);

const CODEX_MUTATING_FILE_TOOLS = new Set([
  'apply_patch',
  'edit_file',
  'write_file',
  'edit',
  'write',
]);

/**
 * 解包 Codex 壳命令参数（支持字符串与 `['zsh', '-lc', 'cmd']` 数组形式）。
 */
export function unwrapCodexShellCommand(toolInput: Record<string, unknown>): string | undefined {
  for (const key of ['command', 'cmd', 'shell_command', 'script', 'args', 'argv']) {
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
      if (SHELL_BINARIES.has(shellBin) && parts.length >= 3) {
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

function isCodexShellTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return CODEX_SHELL_TOOL_NAMES.has(normalized);
}

function isCodexQuestionTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return CODEX_QUESTION_TOOL_NAMES.has(normalized);
}

// ============================================================================
// Codex Hook 主处理器
// ============================================================================

export interface CodexHookDeps {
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
  readonly codexRoot?: string;
  readonly configTomlPath?: string;
  readonly rulesPath?: string;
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

export interface CodexHookResult {
  readonly stdoutJson?: Record<string, unknown>;
}

function resolveBeaconSender(deps: CodexHookDeps): (event: BeaconEvent) => Promise<void> {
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
  deps: CodexHookDeps,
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
  deps: CodexHookDeps,
): (request: InteractionRequest, timeoutMs: number) => Promise<InteractionResponse> {
  if (deps.requestInteraction !== undefined) return deps.requestInteraction;
  const socketPath = deps.socketPath ?? defaultSocketPath();
  return (request, timeoutMs) => sendInteractionRequest(socketPath, request, timeoutMs);
}

function recordCodexDecision(
  deps: CodexHookDeps,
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
      agentType: CODEX_AGENT_TYPE,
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

function buildCodexBeaconEvent(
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
  const commandSnippet = clipSnippet(unwrapCodexShellCommand(toolInput));
  let targetPath = clipSnippet(
    pickString(toolInput, [
      'file_path',
      'path',
      'notebook_path',
      'target_file',
      'filePath',
      'TargetFile',
      'targetFile',
      'file',
    ]),
  );
  if (targetPath === undefined && toolName?.trim().toLowerCase() === 'apply_patch') {
    const patchText = pickString(toolInput, ['input', 'patch', 'diff']);
    const match =
      patchText === undefined
        ? null
        : /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/mu.exec(patchText);
    if (match?.[1] !== undefined) {
      targetPath = clipSnippet(match[1]);
    }
  }
  const agentId = pickString(root, ['agent_id', 'agentId']);
  const stopReason =
    root.hook_event_name === 'Interrupt'
      ? 'aborted'
      : pickString(root, ['stop_reason', 'stopReason']);
  const isError = root.is_error === true ? true : undefined;

  return {
    kind,
    agentType: CODEX_AGENT_TYPE,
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
    ...(agentId === undefined ? {} : { agentId }),
    ...(terminal === undefined ? {} : { terminal }),
    ...extra,
  };
}

function buildPreToolUseContextResult(additionalContext: string | undefined): CodexHookResult {
  if (additionalContext === undefined || additionalContext.length === 0) {
    return {};
  }
  return {
    stdoutJson: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext,
      },
    },
  };
}

function buildCodexDecisionStdout(
  hookEventName: 'PermissionRequest' | 'PreToolUse',
  behavior: 'allow' | 'deny',
  reason?: string,
  additionalContext?: string,
): Record<string, unknown> {
  if (hookEventName === 'PermissionRequest') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior,
          ...(reason === undefined ? {} : { message: reason }),
        },
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: behavior,
      ...(reason === undefined ? {} : { permissionDecisionReason: reason }),
      ...(additionalContext === undefined || additionalContext.length === 0
        ? {}
        : { additionalContext }),
    },
  };
}

function looksLikeEnvironmentAssignment(token: string): boolean {
  const eqIndex = token.indexOf('=');
  if (eqIndex <= 0) return false;
  const varName = token.slice(0, eqIndex);
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(varName);
}

function tokenizeSimpleShellCommand(command: string): readonly string[] | undefined {
  const trimmed = command.trim();
  if (trimmed.length === 0) return undefined;

  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (escaped) {
      if (ch === '\r' || ch === '\n') {
        return undefined;
      }
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else if (ch === '$' && (next === '(' || next === '{')) {
        return undefined;
      } else if (ch === '`' || ch === '\r' || ch === '\n') {
        return undefined;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      hasToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (
      ch === ';' ||
      ch === '|' ||
      ch === '&' ||
      ch === '<' ||
      ch === '>' ||
      ch === '`' ||
      ch === '\r' ||
      ch === '\n'
    ) {
      return undefined;
    }

    if (ch === '$' && (next === '(' || next === '{')) {
      return undefined;
    }

    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null || escaped) {
    return undefined;
  }

  if (hasToken) {
    tokens.push(current);
  }

  return tokens.length > 0 ? tokens : undefined;
}

/**
 * 从单条非复合 Shell 命令中提取前 1..3 个稳定安全前缀词，用于写入 `rules/vigil.rules`。
 * - 拒绝 `;` / `&&` / `||` / `|` / `>` / `<` / `$(` / 反引号 / 换行等复合控制操作符；
 * - 拒绝前置环境变量赋值（如 `FOO=bar cmd`）；
 * - 遇到 flag（`-xxx`）或路径参数（含 `/` / `\` 或 `.` / `~` 开头）或赋值等非子命令词时在其前截断，
 *   不再因总词数 > 3 而整体放弃。
 */
export function extractSafePrefixTokens(command: string): readonly string[] | undefined {
  const tokens = tokenizeSimpleShellCommand(command);
  if (tokens === undefined || tokens.length === 0) return undefined;

  const first = tokens[0]!;
  if (first.length === 0 || first.startsWith('-') || looksLikeEnvironmentAssignment(first)) {
    return undefined;
  }
  if (!/^[A-Za-z0-9_./:@+-]+$/u.test(first)) {
    return undefined;
  }
  if (basename(first) === 'env' && tokens.length > 1 && looksLikeEnvironmentAssignment(tokens[1]!)) {
    return undefined;
  }

  const prefix: string[] = [first];
  for (let i = 1; i < tokens.length && prefix.length < 3; i += 1) {
    const token = tokens[i]!;
    if (
      token.length === 0 ||
      token.startsWith('-') ||
      token.startsWith('.') ||
      token.startsWith('~') ||
      token.includes('/') ||
      token.includes('\\') ||
      token.includes('=') ||
      !/^[A-Za-z0-9_.:@+-]+$/u.test(token)
    ) {
      break;
    }
    prefix.push(token);
  }

  return prefix;
}

const VIGIL_CODEX_RULES_HEADER = '# vigil-managed: codex-prefix-rule';

async function appendCodexPrefixRule(
  command: string,
  rulesPath: string,
): Promise<boolean> {
  const tokens = extractSafePrefixTokens(command);
  if (tokens === undefined) return false;
  const ruleLine = `prefix_rule(pattern = [${tokens.map((t) => JSON.stringify(t)).join(', ')}], decision = "allow")`;

  const existing = (await readOptionalTextFile(rulesPath)) ?? '';
  const lines = existing.split(/\r?\n/u);
  if (lines.some((line) => line.trim() === ruleLine)) {
    return false;
  }
  const hasManagedHeader = lines.some((line) =>
    line.trim().startsWith('# vigil-managed:'),
  );
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  let body = existing;
  if (!hasManagedHeader) {
    body =
      body.length === 0
        ? `${VIGIL_CODEX_RULES_HEADER}${eol}`
        : `${VIGIL_CODEX_RULES_HEADER}${eol}${body}`;
  }
  if (!body.endsWith('\n')) {
    body += eol;
  }
  await writeTextFilePreservingSymlink(rulesPath, `${body}${ruleLine}${eol}`);
  return true;
}

// ============================================================================
// TOML 词法扫描与保留注释的局部编辑（config.toml）
// ============================================================================

interface TomlStatementSpan {
  readonly start: number;
  readonly lineBreakStart: number;
  readonly end: number;
}

type ParsedTomlStatement =
  | {
      readonly kind: 'blank_or_comment';
      readonly span: TomlStatementSpan;
    }
  | {
      readonly kind: 'table_header';
      readonly span: TomlStatementSpan;
      readonly path: readonly string[];
    }
  | {
      readonly kind: 'array_table_header';
      readonly span: TomlStatementSpan;
      readonly path: readonly string[];
    }
  | {
      readonly kind: 'key_value';
      readonly span: TomlStatementSpan;
      readonly keyPath: readonly string[];
      readonly keyStart: number;
      readonly keyEnd: number;
      readonly valueStart: number;
      readonly valueEnd: number;
    }
  | {
      readonly kind: 'unknown';
      readonly span: TomlStatementSpan;
    };

function skipTomlBasicString(raw: string, start: number, limit: number): number {
  const isTriple = raw.startsWith('"""', start) && start + 3 <= limit;
  let i = start + (isTriple ? 3 : 1);

  while (i < limit) {
    const ch = raw[i]!;
    if (ch === '\\') {
      if (isTriple && (raw[i + 1] === ' ' || raw[i + 1] === '\t' || raw[i + 1] === '\r' || raw[i + 1] === '\n')) {
        i += 1;
        while (i < limit && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\r' || raw[i] === '\n')) {
          i += 1;
        }
        continue;
      }
      i = Math.min(limit, i + 2);
      continue;
    }
    if (ch === '"') {
      if (!isTriple) {
        return i + 1;
      }
      let qCount = 0;
      while (i + qCount < limit && raw[i + qCount] === '"') {
        qCount += 1;
      }
      if (qCount >= 3) {
        return i + Math.min(qCount, 5);
      }
      i += qCount;
      continue;
    }
    if (!isTriple && (ch === '\n' || ch === '\r')) {
      return i;
    }
    i += 1;
  }
  return limit;
}

function skipTomlLiteralString(raw: string, start: number, limit: number): number {
  const isTriple = raw.startsWith("'''", start) && start + 3 <= limit;
  let i = start + (isTriple ? 3 : 1);

  while (i < limit) {
    const ch = raw[i]!;
    if (ch === "'") {
      if (!isTriple) {
        return i + 1;
      }
      let qCount = 0;
      while (i + qCount < limit && raw[i + qCount] === "'") {
        qCount += 1;
      }
      if (qCount >= 3) {
        return i + Math.min(qCount, 5);
      }
      i += qCount;
      continue;
    }
    if (!isTriple && (ch === '\n' || ch === '\r')) {
      return i;
    }
    i += 1;
  }
  return limit;
}

function splitTomlStatements(raw: string): readonly TomlStatementSpan[] {
  const spans: TomlStatementSpan[] = [];
  const stack: Array<'[' | '{'> = [];
  let start = 0;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') {
      i = skipTomlBasicString(raw, i, raw.length);
      continue;
    }
    if (ch === "'") {
      i = skipTomlLiteralString(raw, i, raw.length);
      continue;
    }
    if (ch === '#') {
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch);
      i += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (stack[stack.length - 1] === expected) {
        stack.pop();
      }
      i += 1;
      continue;
    }
    if (ch === '\n' && stack.length === 0) {
      const lineBreakStart = i > start && raw[i - 1] === '\r' ? i - 1 : i;
      spans.push({ start, lineBreakStart, end: i + 1 });
      start = i + 1;
    }
    i += 1;
  }

  if (start < raw.length) {
    const lineBreakStart = raw[raw.length - 1] === '\r' ? raw.length - 1 : raw.length;
    spans.push({ start, lineBreakStart, end: raw.length });
  }
  return spans;
}

function skipTomlHorizontalWs(raw: string, start: number, limit: number): number {
  let i = start;
  while (i < limit && (raw[i] === ' ' || raw[i] === '\t')) {
    i += 1;
  }
  return i;
}

function parseTomlQuotedKeySegment(
  raw: string,
  start: number,
  limit: number,
): { readonly value: string; readonly end: number } | undefined {
  const quote = raw[start];
  if (quote !== '"' && quote !== "'") return undefined;
  if (quote === '"') {
    if (raw.startsWith('"""', start)) return undefined;
    const end = skipTomlBasicString(raw, start, limit);
    if (end <= start + 1 || raw[end - 1] !== '"') return undefined;
    try {
      const value = JSON.parse(raw.slice(start, end)) as string;
      return { value, end };
    } catch {
      return { value: raw.slice(start + 1, end - 1), end };
    }
  }
  if (raw.startsWith("'''", start)) return undefined;
  const end = skipTomlLiteralString(raw, start, limit);
  if (end <= start + 1 || raw[end - 1] !== "'") return undefined;
  return { value: raw.slice(start + 1, end - 1), end };
}

function parseTomlDottedKey(
  raw: string,
  start: number,
  limit: number,
): { readonly path: readonly string[]; readonly keyEnd: number; readonly next: number } | undefined {
  const path: string[] = [];
  let i = start;

  for (;;) {
    i = skipTomlHorizontalWs(raw, i, limit);
    if (i >= limit) return undefined;
    const ch = raw[i]!;
    let keyEnd: number;

    if (ch === '"' || ch === "'") {
      const parsed = parseTomlQuotedKeySegment(raw, i, limit);
      if (parsed === undefined) return undefined;
      path.push(parsed.value);
      i = parsed.end;
      keyEnd = i;
    } else {
      const begin = i;
      while (i < limit && /[A-Za-z0-9_-]/u.test(raw[i]!)) {
        i += 1;
      }
      if (i === begin) return undefined;
      path.push(raw.slice(begin, i));
      keyEnd = i;
    }

    i = skipTomlHorizontalWs(raw, i, limit);
    if (i >= limit || raw[i] !== '.') {
      return { path, keyEnd, next: i };
    }
    i += 1;
  }
}

function findTomlValueEnd(raw: string, valueStart: number, limit: number): number {
  let i = valueStart;
  let lastNonWs = valueStart;

  while (i < limit) {
    const ch = raw[i]!;
    if (ch === '"') {
      i = skipTomlBasicString(raw, i, limit);
      lastNonWs = i;
      continue;
    }
    if (ch === "'") {
      i = skipTomlLiteralString(raw, i, limit);
      lastNonWs = i;
      continue;
    }
    if (ch === '#') {
      break;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      lastNonWs = i + 1;
    }
    i += 1;
  }

  return lastNonWs;
}

function parseTomlStatement(raw: string, span: TomlStatementSpan): ParsedTomlStatement {
  const limit = span.lineBreakStart;
  const first = skipTomlHorizontalWs(raw, span.start, limit);
  if (first >= limit || raw[first] === '#') {
    return { kind: 'blank_or_comment', span };
  }

  if (raw[first] === '[') {
    const isArray = first + 1 < limit && raw[first + 1] === '[';
    const parsedKey = parseTomlDottedKey(raw, first + (isArray ? 2 : 1), limit);
    if (parsedKey === undefined) {
      return { kind: 'unknown', span };
    }
    const closePos = parsedKey.next;
    if (closePos >= limit || raw[closePos] !== ']') {
      return { kind: 'unknown', span };
    }
    if (isArray && (closePos + 1 >= limit || raw[closePos + 1] !== ']')) {
      return { kind: 'unknown', span };
    }
    const afterClose = skipTomlHorizontalWs(raw, closePos + (isArray ? 2 : 1), limit);
    if (afterClose < limit && raw[afterClose] !== '#') {
      return { kind: 'unknown', span };
    }
    return {
      kind: isArray ? 'array_table_header' : 'table_header',
      span,
      path: parsedKey.path,
    };
  }

  const parsedKey = parseTomlDottedKey(raw, first, limit);
  if (parsedKey === undefined) {
    return { kind: 'unknown', span };
  }
  const eqPos = parsedKey.next;
  if (eqPos >= limit || raw[eqPos] !== '=') {
    return { kind: 'unknown', span };
  }
  const valueStart = skipTomlHorizontalWs(raw, eqPos + 1, limit);
  const valueEnd = findTomlValueEnd(raw, valueStart, limit);
  if (valueEnd <= valueStart) {
    return { kind: 'unknown', span };
  }

  return {
    kind: 'key_value',
    span,
    keyPath: parsedKey.path,
    keyStart: first,
    keyEnd: parsedKey.keyEnd,
    valueStart,
    valueEnd,
  };
}

function parseTomlStatements(raw: string): readonly ParsedTomlStatement[] {
  return splitTomlStatements(raw).map((span) => parseTomlStatement(raw, span));
}

function unquoteTomlScalarValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function formatTomlKeySegment(segment: string): string {
  if (/^[A-Za-z0-9_-]+$/u.test(segment)) {
    return segment;
  }
  return JSON.stringify(segment);
}

function formatTomlKeyPath(path: readonly string[]): string {
  return path.map(formatTomlKeySegment).join('.');
}

function samePath(left: readonly string[] | undefined, right: readonly string[]): boolean {
  if (left === undefined || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

// ============================================================================
// MCP 工具审批持久化（config.toml [mcp_servers.<id>.tools.<tool>]）
// ============================================================================

export function parseCodexMcpToolName(
  toolName: string,
): { readonly namespace: string; readonly toolName: string } | undefined {
  if (!toolName.startsWith('mcp__')) return undefined;
  const rest = toolName.slice('mcp__'.length);
  const sep = rest.indexOf('__');
  if (sep <= 0) return undefined;
  const namespace = rest.slice(0, sep);
  const mcpToolName = rest.slice(sep + 2);
  if (namespace.length === 0 || mcpToolName.length === 0) return undefined;
  return { namespace, toolName: mcpToolName };
}

function sanitizeMcpToolNamespace(serverId: string): string {
  return serverId.replace(/[^A-Za-z0-9_]/gu, '_');
}

export function findDeclaredCodexMcpServerId(
  configTomlContent: string,
  namespace: string,
): string | undefined {
  const statements = parseTomlStatements(configTomlContent);
  const declaredIds: string[] = [];
  const withTransport = new Set<string>();
  let currentSection: readonly string[] | undefined;

  for (const stmt of statements) {
    if (stmt.kind === 'table_header' || stmt.kind === 'array_table_header') {
      currentSection = stmt.path;
      continue;
    }
    if (stmt.kind !== 'key_value') continue;

    let serverId: string | undefined;
    let leafKey: string | undefined;

    if (
      currentSection !== undefined &&
      currentSection.length === 2 &&
      currentSection[0] === 'mcp_servers' &&
      stmt.keyPath.length === 1
    ) {
      serverId = currentSection[1]!;
      leafKey = stmt.keyPath[0]!;
    } else if (
      currentSection === undefined &&
      stmt.keyPath.length === 3 &&
      stmt.keyPath[0] === 'mcp_servers'
    ) {
      serverId = stmt.keyPath[1]!;
      leafKey = stmt.keyPath[2]!;
    }

    if (serverId !== undefined && (leafKey === 'command' || leafKey === 'url')) {
      if (!withTransport.has(serverId)) {
        withTransport.add(serverId);
        declaredIds.push(serverId);
      }
    }
  }

  if (withTransport.has(namespace)) {
    return namespace;
  }

  const candidates = declaredIds.filter((id) => sanitizeMcpToolNamespace(id) === namespace);
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function updateCodexConfigTomlMcpToolApproval(
  raw: string,
  serverId: string,
  mcpToolName: string,
): { readonly content: string; readonly changed: boolean } {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const targetTablePath = ['mcp_servers', serverId, 'tools', mcpToolName];
  const statements = parseTomlStatements(raw);
  let currentSection: readonly string[] | undefined;
  let targetHeader: ParsedTomlStatement | undefined;
  let approvalStmt: Extract<ParsedTomlStatement, { kind: 'key_value' }> | undefined;

  for (const stmt of statements) {
    if (stmt.kind === 'table_header' || stmt.kind === 'array_table_header') {
      currentSection = stmt.kind === 'table_header' ? stmt.path : undefined;
      if (stmt.kind === 'table_header' && samePath(stmt.path, targetTablePath) && targetHeader === undefined) {
        targetHeader = stmt;
      }
      continue;
    }
    if (stmt.kind === 'key_value' && samePath(currentSection, targetTablePath)) {
      if (samePath(stmt.keyPath, ['approval_mode']) && approvalStmt === undefined) {
        approvalStmt = stmt;
      }
    }
  }

  if (approvalStmt !== undefined) {
    const currentValue = unquoteTomlScalarValue(raw.slice(approvalStmt.valueStart, approvalStmt.valueEnd));
    if (currentValue === 'approve') {
      return { content: raw, changed: false };
    }
    let next = `${raw.slice(0, approvalStmt.valueStart)}"approve"${raw.slice(approvalStmt.valueEnd)}`;
    if (!next.endsWith('\n')) next += eol;
    return { content: next, changed: true };
  }

  if (targetHeader !== undefined) {
    const insertAt = targetHeader.span.end;
    const needsLeadingEol = insertAt > 0 && raw[insertAt - 1] !== '\n';
    const insertion = `${needsLeadingEol ? eol : ''}approval_mode = "approve"${eol}`;
    let next = `${raw.slice(0, insertAt)}${insertion}${raw.slice(insertAt)}`;
    if (!next.endsWith('\n')) next += eol;
    return { content: next, changed: true };
  }

  const headerText = `[${formatTomlKeyPath(targetTablePath)}]`;
  let prefix = raw;
  if (prefix.length > 0 && !prefix.endsWith('\n')) {
    prefix += eol;
  }
  if (prefix.length > 0 && !prefix.endsWith(`${eol}${eol}`) && !prefix.endsWith('\n\n')) {
    prefix += eol;
  }
  const block = `${headerText}${eol}approval_mode = "approve"${eol}`;
  return { content: `${prefix}${block}`, changed: true };
}

async function persistCodexMcpToolApproval(
  rawToolName: string,
  configTomlPath: string,
): Promise<boolean> {
  const parsed = parseCodexMcpToolName(rawToolName);
  if (parsed === undefined) return false;

  const existing = await readOptionalTextFile(configTomlPath);
  if (existing === undefined) return false;

  const declaredId = findDeclaredCodexMcpServerId(existing, parsed.namespace);
  if (declaredId === undefined) return false;

  const { content, changed } = updateCodexConfigTomlMcpToolApproval(
    existing,
    declaredId,
    parsed.toolName,
  );
  if (!changed) return true;
  await writeTextFilePreservingSymlink(configTomlPath, content);
  return true;
}

// ============================================================================
// approvals_reviewer 严格优先级解析（Payload -> Rollout -> Profile -> Top-level）
// ============================================================================

const TURN_CONTEXT_MARKER = Buffer.from('"turn_context"');
const TURN_CONTEXT_MAX_BYTES = 32 * 1024 * 1024;
const TURN_CONTEXT_CHUNK_BYTES = 256 * 1024;
const TURN_CONTEXT_LINE_LIMIT = 64 * 1024;

function readTurnContextLineAround(
  fd: number,
  offset: number,
  floor: number,
  fileSize: number,
): string | undefined {
  const start = Math.max(floor, offset - TURN_CONTEXT_LINE_LIMIT);
  const stop = Math.min(fileSize, offset + TURN_CONTEXT_LINE_LIMIT);
  const len = stop - start;
  if (len <= 0) return undefined;

  const buf = Buffer.allocUnsafe(len);
  let totalRead = 0;
  while (totalRead < len) {
    const n = readSync(fd, buf, totalRead, len - totalRead, start + totalRead);
    if (n <= 0) break;
    totalRead += n;
  }
  const hitPos = offset - start;
  if (hitPos < 0 || hitPos >= totalRead) return undefined;

  const slice = buf.subarray(0, totalRead);
  const prevNl = slice.lastIndexOf(0x0a, hitPos);
  let lineStart: number;
  if (prevNl >= 0) {
    lineStart = prevNl + 1;
  } else if (start === 0) {
    lineStart = 0;
  } else {
    return undefined;
  }

  const nextNl = slice.indexOf(0x0a, hitPos);
  let lineEnd: number;
  if (nextNl >= 0) {
    lineEnd = nextNl;
  } else if (stop === fileSize) {
    lineEnd = totalRead;
  } else {
    return undefined;
  }

  return slice.subarray(lineStart, lineEnd).toString('utf8').trim();
}

function readLatestTurnContextReviewer(
  transcriptPath: string,
  expectedTurnId: string | undefined,
): { readonly foundTurnContext: boolean; readonly reviewer?: string } {
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, 'r');
    const fileSize = fstatSync(fd).size;
    if (fileSize <= 0) return { foundTurnContext: false };

    const floor = Math.max(0, fileSize - TURN_CONTEXT_MAX_BYTES);
    let upper = fileSize;

    while (upper > floor) {
      const lower = Math.max(floor, upper - TURN_CONTEXT_CHUNK_BYTES);
      const readEnd = Math.min(fileSize, upper + TURN_CONTEXT_MARKER.length - 1);
      const chunkLen = readEnd - lower;
      if (chunkLen <= 0) break;

      const chunk = Buffer.allocUnsafe(chunkLen);
      let totalRead = 0;
      while (totalRead < chunkLen) {
        const n = readSync(fd, chunk, totalRead, chunkLen - totalRead, lower + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      if (totalRead <= 0) break;

      const validChunk = chunk.subarray(0, totalRead);
      let searchFrom = totalRead;

      while (searchFrom > 0) {
        const hit = validChunk.subarray(0, searchFrom).lastIndexOf(TURN_CONTEXT_MARKER);
        if (hit < 0) break;
        searchFrom = hit;

        const offset = lower + hit;
        if (offset >= upper) continue;

        const line = readTurnContextLineAround(fd, offset, floor, fileSize);
        if (line === undefined || line.length === 0) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const record = asRecord(parsed);
        if (record === undefined || record.type !== 'turn_context') continue;

        const payload = asRecord(record.payload) ?? record;
        if (expectedTurnId !== undefined) {
          const ctxTurnId =
            pickString(payload, ['turn_id', 'turnId']) ??
            pickString(record, ['turn_id', 'turnId']);
          if (ctxTurnId !== undefined && ctxTurnId !== expectedTurnId) {
            return { foundTurnContext: true, reviewer: undefined };
          }
        }

        const reviewer =
          pickString(payload, ['approvals_reviewer', 'approvalsReviewer', '_approvals_reviewer']) ??
          pickString(record, ['approvals_reviewer', 'approvalsReviewer', '_approvals_reviewer']);
        return { foundTurnContext: true, reviewer };
      }

      upper = lower;
    }
  } catch {
    return { foundTurnContext: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return { foundTurnContext: false };
}

export function readCodexApprovalsReviewerFromToml(raw: string): string | undefined {
  const statements = parseTomlStatements(raw);
  let currentSection: readonly string[] | undefined;
  let selectedProfile: string | undefined;
  let topLevelReviewer: string | undefined;
  const profileReviewers = new Map<string, string>();

  for (const stmt of statements) {
    if (stmt.kind === 'table_header' || stmt.kind === 'array_table_header') {
      currentSection = stmt.kind === 'table_header' ? stmt.path : undefined;
      continue;
    }
    if (stmt.kind !== 'key_value') continue;

    const value = unquoteTomlScalarValue(raw.slice(stmt.valueStart, stmt.valueEnd));
    if (value.length === 0) continue;

    if (currentSection === undefined) {
      if (samePath(stmt.keyPath, ['profile'])) {
        selectedProfile = value;
      } else if (samePath(stmt.keyPath, ['approvals_reviewer'])) {
        topLevelReviewer = value;
      } else if (
        stmt.keyPath.length === 3 &&
        stmt.keyPath[0] === 'profiles' &&
        stmt.keyPath[2] === 'approvals_reviewer'
      ) {
        profileReviewers.set(stmt.keyPath[1]!, value);
      }
    } else if (
      currentSection.length === 2 &&
      currentSection[0] === 'profiles' &&
      samePath(stmt.keyPath, ['approvals_reviewer'])
    ) {
      profileReviewers.set(currentSection[1]!, value);
    } else if (
      currentSection.length === 1 &&
      currentSection[0] === 'profiles' &&
      stmt.keyPath.length === 2 &&
      stmt.keyPath[1] === 'approvals_reviewer'
    ) {
      profileReviewers.set(stmt.keyPath[0]!, value);
    }
  }

  if (selectedProfile !== undefined && profileReviewers.has(selectedProfile)) {
    return profileReviewers.get(selectedProfile);
  }
  return topLevelReviewer;
}

export function readCodexApprovalsReviewer(
  configTomlPath: string,
  root?: Record<string, unknown>,
): string | undefined {
  if (root !== undefined) {
    const fromPayload = pickString(root, [
      'approvals_reviewer',
      'approvalsReviewer',
      '_approvals_reviewer',
    ]);
    if (fromPayload !== undefined) {
      return unquoteTomlScalarValue(fromPayload);
    }

    const transcriptPath = pickString(root, [
      'transcript_path',
      'transcriptPath',
      'rollout_path',
      'rolloutPath',
    ]);
    if (transcriptPath !== undefined) {
      const turnId = pickString(root, ['turn_id', 'turnId']);
      const fromRollout = readLatestTurnContextReviewer(transcriptPath, turnId);
      if (fromRollout.foundTurnContext && fromRollout.reviewer !== undefined) {
        return unquoteTomlScalarValue(fromRollout.reviewer);
      }
    }
  }

  let raw: string;
  try {
    raw = readFileSync(configTomlPath, 'utf8');
  } catch {
    return undefined;
  }
  return readCodexApprovalsReviewerFromToml(raw);
}

function isAutoReviewReviewer(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = unquoteTomlScalarValue(value).trim().toLowerCase();
  return normalized === 'auto_review' || normalized === 'guardian_subagent';
}

function summarizeCodexInput(toolName: string, toolInput: Record<string, unknown>): string {
  const shellCmd = unwrapCodexShellCommand(toolInput);
  if (shellCmd !== undefined) return shellCmd;
  const primary = pickString(toolInput, ['file_path', 'path', 'url']);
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

function parseCodexToolInput(raw: unknown): Record<string, unknown> {
  const direct = asRecord(raw);
  if (direct !== undefined) {
    return direct;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = asRecord(JSON.parse(trimmed));
        if (parsed !== undefined) {
          return parsed;
        }
      } catch {
        // Ignore malformed JSON string; fall back to empty record
      }
    }
  }
  return {};
}

/**
 * Codex Hook 主处理函数。
 */
export async function handleCodexHook(
  payload: unknown,
  deps: CodexHookDeps = {},
): Promise<CodexHookResult> {
  registerDefaultExternalTaskProviders(deps.env === undefined ? undefined : { env: deps.env });
  const root = asRecord(payload);
  if (root === undefined) return {};

  const hookEventName = pickString(root, ['hook_event_name', 'hookEventName']);
  if (hookEventName === undefined) return {};

  const cwd = pickString(root, ['cwd', 'working_directory']) ?? '';
  const transcriptPath = pickString(root, [
    'transcript_path',
    'transcriptPath',
    'rollout_path',
    'rolloutPath',
  ]);
  if (cwd === '/' && transcriptPath === undefined) {
    return {};
  }

  const toolName = pickString(root, ['tool_name', 'toolName']) ?? '';
  const rawToolInput = root.tool_input ?? root.toolInput;
  const toolInput = parseCodexToolInput(rawToolInput);
  const fileGuardToolInput = Object.keys(toolInput).length > 0 ? toolInput : (rawToolInput ?? toolInput);
  const sessionId = pickString(root, ['session_id', 'sessionId']) ?? 'unknown';
  const projectName = projectNameFromCwd(cwd, 'Codex');
  const toolUseId = pickString(root, ['tool_use_id', 'toolUseId', 'tool_call_id']);
  const agentId = pickString(root, ['agent_id', 'agentId']);
  const terminal = deps.terminal ?? captureTerminalRoutingHint();
  const nowFn = deps.now ?? (() => Date.now());
  const sendBeacon = resolveBeaconSender(deps);
  const sendHintedBeacon = resolveHintBeaconSender(deps);
  const requestInteraction = resolveInteractionRequestor(deps);

  const mappedKind = CODEX_BEACON_EVENT_MAP[hookEventName];
  let runtimeHint: RuntimeGuardrailHint | undefined;
  if (mappedKind !== undefined && hookEventName !== 'PreToolUse') {
    const nowMs = nowFn();
    const beaconEvent = buildCodexBeaconEvent(mappedKind, root, toolInput, nowMs, terminal);
    const isFailedPostToolGate = hookEventName === 'PostToolUse' && beaconEvent.isError === true;
    if (isFailedPostToolGate) {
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
          agent: CODEX_AGENT_TYPE,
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
    if (hookEventName === 'PostToolUse') {
      const outcomeCommand = unwrapCodexShellCommand(toolInput);
      const isError = root.is_error === true || root.isError === true || root.success === false;
      const errorText = isError ? extractHookErrorText(root) : undefined;
      runUnifiedPostToolPipeline(
        {
          agent: CODEX_AGENT_TYPE,
          cwd,
          sessionId,
          toolName,
          toolInput: fileGuardToolInput,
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
          recordEfficiency: true,
        },
      );
    }
  }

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

  if (hookEventName === 'PostToolUse' && root.is_error === true && runtimeHint !== undefined) {
    return {
      stdoutJson: {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: runtimeHint.message,
        },
      },
    };
  }

  const isPermissionRequest = hookEventName === 'PermissionRequest';
  const isPreToolUse = hookEventName === 'PreToolUse';
  if (!isPermissionRequest && !isPreToolUse) {
    return {};
  }

  const hookEventKind: 'PermissionRequest' | 'PreToolUse' = isPermissionRequest
    ? 'PermissionRequest'
    : 'PreToolUse';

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
  let preToolStartEmitted = false;
  let preToolFileGuardDenied = false;
  const emitPreToolStart = async (): Promise<void> => {
    if (preToolStartEmitted || !isPreToolUse) return;
    preToolStartEmitted = true;
    const beaconEvent = buildCodexBeaconEvent('tool_start', root, toolInput, nowFn(), terminal);
    const isMutatingPreToolGate =
      !preToolFileGuardDenied &&
      (CODEX_MUTATING_FILE_TOOLS.has(toolName.trim().toLowerCase()) ||
        isFileMutationToolName(toolName)) &&
      beaconEvent.targetPath !== undefined &&
      beaconEvent.targetPath.length > 0;
    if (isMutatingPreToolGate || deps.sendBeaconWithHint !== undefined) {
      runtimeHint = await sendHintedBeacon(beaconEvent);
    } else {
      await sendBeacon(beaconEvent);
    }
  };
  let softSteeringContext: string | undefined;
  const buildHardBrakeDenyResult = (formattedHookMessage: string): CodexHookResult => {
    recordCodexDecision(deps, {
      action: 'deny',
      ruleId: 'headless_hard_brake',
      reason: formattedHookMessage,
      command: toolName || 'tool',
      cwd,
    });
    return {
      stdoutJson: buildCodexDecisionStdout('PreToolUse', 'deny', formattedHookMessage),
    };
  };

  if (isPreToolUse) {
    const hardBrakeDirective = consumePreToolSteering(['hard_brake']);
    if (hardBrakeDirective?.mode === 'hard_brake') {
      return buildHardBrakeDenyResult(hardBrakeDirective.formattedHookMessage);
    }
  }

  const configTomlPath =
    deps.configTomlPath ?? defaultCodexConfigTomlPath(deps.codexRoot);
  const approvalsReviewer = readCodexApprovalsReviewer(configTomlPath, root);
  const isAutoReview = isAutoReviewReviewer(approvalsReviewer);

  // 1) request_user_input / 问答通道（非原生权限弹窗，不受 auto_review 让渡）
  if (isCodexQuestionTool(toolName)) {
    const extracted = extractStructuredQuestions(toolInput);
    if (extracted.questions.length === 0) {
      if (isPreToolUse) {
        const steeringDirective = consumePreToolSteering();
        if (steeringDirective !== undefined) {
          if (steeringDirective.mode === 'hard_brake') {
            return buildHardBrakeDenyResult(steeringDirective.formattedHookMessage);
          }
          softSteeringContext = steeringDirective.formattedHookMessage;
        }
        await emitPreToolStart();
        return buildPreToolUseContextResult(combineAdditionalContext(softSteeringContext, runtimeHint?.message));
      }
      return {};
    }
    if (isPermissionRequest) {
      await sendBeacon(
        buildCodexBeaconEvent('ui_prompt_start', root, toolInput, nowFn(), terminal, {
          promptMessage: 'Codex 正在等待你回答问题',
        }),
      );
    }
    try {
      const createdAt = nowFn();
      const request: InteractionRequest = {
        requestId: randomUUID(),
        kind: 'question',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: extracted.questions.some((q) => q.isMultiSelect)
          ? 'multi_select'
          : 'single_select',
        agentType: CODEX_AGENT_TYPE,
        sessionId,
        cwd,
        projectName,
        toolName: toolName || 'request_user_input',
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

      if (response.action === 'answer') {
        const answers = response.answers ?? [];
        const hasAnswer = answers.some(
          (answer) =>
            (answer.selectedOptions ?? []).length > 0 ||
            (typeof answer.customText === 'string' && answer.customText.trim().length > 0) ||
            answer.skipped === true,
        );
        if (hasAnswer) {
          return {
            stdoutJson: buildCodexDecisionStdout(
              hookEventKind,
              'deny',
              formatAnswersReason(extracted.questions, answers),
            ),
          };
        }
      }

      if (response.action === 'deny') {
        return {
          stdoutJson: buildCodexDecisionStdout(
            hookEventKind,
            'deny',
            response.reason?.trim() || '用户在 Vigil 灵动岛跳过了提问',
          ),
        };
      }

      if (isPreToolUse) {
        const steeringDirective = consumePreToolSteering();
        if (steeringDirective !== undefined) {
          if (steeringDirective.mode === 'hard_brake') {
            return buildHardBrakeDenyResult(steeringDirective.formattedHookMessage);
          }
          softSteeringContext = steeringDirective.formattedHookMessage;
        }
        await emitPreToolStart();
        return buildPreToolUseContextResult(combineAdditionalContext(softSteeringContext, runtimeHint?.message));
      }

      return {};
    } finally {
      if (isPermissionRequest) {
        await sendBeacon(
          buildCodexBeaconEvent('ui_prompt_end', root, toolInput, nowFn(), terminal),
        ).catch(() => false);
      }
    }
  }

  const isHeadlessSession = isHeadlessRuntimeProcess(cwd, deps.env ?? process.env);
  const resolvedIsHeadless = deps.isHeadless ?? isHeadlessSession;
  const unwrappedShell = isCodexShellTool(toolName) ? unwrapCodexShellCommand(toolInput) : undefined;
  const shellCommandForRules = unwrappedShell ?? unwrapCodexShellCommand(toolInput);

  // 2) PreToolUse：统一 4 阶段确定性管线（Stage 1..4 顺序执行，绝不因非 deny 分支早退旁路）
  if (isPreToolUse) {
    const pipelineResult = runUnifiedPreToolPipeline(
      {
        agent: CODEX_AGENT_TYPE,
        cwd,
        sessionId,
        toolName,
        toolInput: fileGuardToolInput,
        ...(unwrappedShell === undefined ? {} : { command: unwrappedShell }),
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
        checkHeadlessGit: resolvedIsHeadless,
        checkDangerousCommand: true,
        evaluateEfficiency: true,
      },
    );

    if (pipelineResult.decision === 'deny') {
      if (pipelineResult.denySource === 'code_rule') {
        preToolFileGuardDenied = true;
      }
      const denyReason = pipelineResult.blockReason ?? '命中安全拦截';
      recordCodexDecision(deps, {
        action: 'deny',
        ruleId: pipelineResult.denyRuleId ?? 'policy_guard',
        reason: denyReason,
        command: pipelineResult.denyTarget ?? toolName,
        cwd,
      });
      return {
        stdoutJson: buildCodexDecisionStdout('PreToolUse', 'deny', denyReason),
      };
    }

    const projectKey = pipelineResult.context.projectKey;
    const commandSummary = shellCommandForRules ?? summarizeCodexInput(toolName || 'tool', toolInput);
    let commandGateAllowDecision = false;
    let sawFallbackNative = false;

    const buildAllowAdditionalContext = (): string | undefined =>
      combineAdditionalContext(
        softSteeringContext,
        ...pipelineResult.additionalContexts,
        runtimeHint?.message,
      );

    for (const item of pipelineResult.pendingConfirmations) {
      if (item.kind === 'skill_gate') {
        const createdAt = nowFn();
        const skillRequest: InteractionRequest = {
          requestId: randomUUID(),
          kind: 'permission',
          origin: 'vigil_policy_hook',
          transport: 'protocol_hook',
          presentationMode: 'policy_gate',
          policyRuleLabel: item.ruleId,
          policyRuleSource: 'skill_gate',
          agentType: CODEX_AGENT_TYPE,
          sessionId,
          cwd,
          projectName,
          toolName: toolName || 'shell',
          createdAt,
          expiresAt: CODEX_PERMISSION_TIMEOUT_MS > 0 ? createdAt + CODEX_PERMISSION_TIMEOUT_MS : 0,
          ...(toolUseId === undefined ? {} : { toolUseId }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(terminal === undefined ? {} : { terminal }),
          command: commandSummary,
          reason: item.reason,
        };
        const skillResponse = await requestInteraction(
          skillRequest,
          CODEX_PERMISSION_TIMEOUT_MS,
        ).catch(
          (): InteractionResponse => ({ requestId: skillRequest.requestId, action: 'fallback_native' }),
        );

        if (skillResponse.action === 'deny') {
          const baseDenyReason =
            skillResponse.reason?.trim() || '用户在 Vigil 灵动岛拒绝了该操作';
          const denyReason = appendSkillRunCommandGuide(baseDenyReason, item.runCommand);
          recordCodexDecision(deps, {
            action: 'deny',
            ruleId: item.ruleId,
            reason: denyReason,
            command: commandSummary,
            cwd,
          });
          recordPolicyHitBestEffort(
            {
              agent: CODEX_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: 'delivery_contract',
              decision: 'deny',
              toolName: toolName || 'shell',
              target: commandSummary,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
          return {
            stdoutJson: buildCodexDecisionStdout('PreToolUse', 'deny', denyReason),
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

        if (skillResponse.action === 'always_allow' || skillResponse.action === 'allow') {
          recordPolicyHitBestEffort(
            {
              agent: CODEX_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: 'delivery_contract',
              decision: 'allow',
              toolName: toolName || 'shell',
              target: commandSummary,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
          if (sawFallbackNative) {
            return buildPreToolUseContextResult(buildAllowAdditionalContext());
          }
          return {
            stdoutJson: buildCodexDecisionStdout(
              'PreToolUse',
              'allow',
              undefined,
              buildAllowAdditionalContext(),
            ),
          };
        }

        sawFallbackNative = true;
        recordCodexDecision(deps, {
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.reason,
          command: commandSummary,
          cwd,
        });
        return buildPreToolUseContextResult(buildAllowAdditionalContext());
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
        agentType: CODEX_AGENT_TYPE,
        sessionId,
        cwd,
        projectName,
        toolName: toolName || 'shell',
        createdAt,
        expiresAt: CODEX_PERMISSION_TIMEOUT_MS > 0 ? createdAt + CODEX_PERMISSION_TIMEOUT_MS : 0,
        ...(toolUseId === undefined ? {} : { toolUseId }),
        ...(agentId === undefined ? {} : { agentId }),
        ...(terminal === undefined ? {} : { terminal }),
        command: commandSummary,
        reason: item.reason,
        ...(itemRequiresSafetyCheckpoint ? { requiresSafetyCheckpoint: true } : {}),
      };
      const response = await requestInteraction(request, CODEX_PERMISSION_TIMEOUT_MS).catch(
        (): InteractionResponse => ({ requestId: request.requestId, action: 'fallback_native' }),
      );

      if (response.action === 'deny') {
        const denyReason = response.reason?.trim() || '用户在 Vigil 灵动岛拒绝了该操作';
        recordCodexDecision(deps, {
          action: 'deny',
          ruleId: item.ruleId,
          reason: denyReason,
          command: commandSummary,
          cwd,
        });
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: CODEX_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'deny',
              toolName: toolName || 'shell',
              target: commandSummary,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
        return {
          stdoutJson: buildCodexDecisionStdout('PreToolUse', 'deny', denyReason),
        };
      }

      if (response.action === 'always_allow' || response.action === 'allow') {
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: CODEX_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'allow',
              toolName: toolName || 'shell',
              target: commandSummary,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
        // 安全铁律：Vigil 会话级 policy_gate (command_guard) 的 always_allow 绝不静默持久化为永久 Codex prefix/MCP 规则；
        // 由 Daemon InteractionBroker 持有唯一且可撤销的窄化会话白名单。
        commandGateAllowDecision = true;
      } else {
        sawFallbackNative = true;
        recordCodexDecision(deps, {
          action: 'confirm',
          ruleId: item.ruleId,
          reason: item.reason,
          command: commandSummary,
          cwd,
        });
        if (shouldAuditRule) {
          recordPolicyHitBestEffort(
            {
              agent: CODEX_AGENT_TYPE,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: item.ruleId,
              ruleKind: hitRuleKind,
              decision: 'confirm',
              toolName: toolName || 'shell',
              target: commandSummary,
              ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
            },
            deps.policyDbPath,
          );
        }
      }

      // Stage 3 confirm 放行后补跑效率守卫
      if (unwrappedShell !== undefined) {
        const deferredEfficiency = evaluateEfficiencyGuardForContext(pipelineResult.context);
        if (deferredEfficiency.decision === 'deny' && deferredEfficiency.reason !== undefined) {
          recordCodexDecision(deps, {
            action: 'deny',
            ruleId: deferredEfficiency.ruleId ?? 'efficiency_guard',
            reason: deferredEfficiency.reason,
            command: unwrappedShell,
            cwd,
          });
          return {
            stdoutJson: buildCodexDecisionStdout('PreToolUse', 'deny', deferredEfficiency.reason),
          };
        }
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
    if (commandGateAllowDecision && !sawFallbackNative) {
      return {
        stdoutJson: buildCodexDecisionStdout(
          'PreToolUse',
          'allow',
          undefined,
          buildAllowAdditionalContext(),
        ),
      };
    }
    return buildPreToolUseContextResult(buildAllowAdditionalContext());
  }

  // 3) PermissionRequest：先检查共享 Stage 3 命令门禁（不受 auto_review 旁路），其余让渡给 auto_review 或灵动岛确认
  const permCtx = resolveUnifiedHookContext({
    agent: CODEX_AGENT_TYPE,
    cwd,
    sessionId,
    toolName,
    toolInput: fileGuardToolInput,
    ...(unwrappedShell === undefined ? {} : { command: unwrappedShell }),
    nowMs: nowFn(),
    ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
    ...(deps.vigilRoot === undefined ? {} : { vigilRoot: deps.vigilRoot }),
    ...(deps.policyDbPath === undefined ? {} : { dbPath: deps.policyDbPath }),
    ...(deps.guardConfigPath === undefined ? {} : { guardConfigPath: deps.guardConfigPath }),
    ...(deps.globalPolicyPath === undefined ? {} : { globalPolicyPath: deps.globalPolicyPath }),
    ...(deps.policy === undefined ? {} : { policy: deps.policy }),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    isHeadless: resolvedIsHeadless,
  });
  const permStage3 = evaluateCommandPreToolGuard(permCtx, {
    checkHeadlessGit: resolvedIsHeadless,
    checkDangerousCommand: true,
    recordPolicyHitOnDeny: true,
  });

  if (permStage3.decision === 'deny') {
    const denyReason = permStage3.reason ?? '命中命令安全拦截';
    recordCodexDecision(deps, {
      action: 'deny',
      ruleId: permStage3.ruleId ?? 'command_guard',
      reason: denyReason,
      command: unwrappedShell ?? toolName,
      cwd,
    });
    return {
      stdoutJson: buildCodexDecisionStdout('PermissionRequest', 'deny', denyReason),
    };
  }

  const hasStage3Confirm = permStage3.decision === 'confirm';
  if (!hasStage3Confirm && isAutoReview) {
    return {};
  }

  const guardRuleId = hasStage3Confirm ? permStage3.ruleId : undefined;
  const guardAssetId = hasStage3Confirm ? permStage3.assetId : undefined;
  const isPolicyCommandGuard = hasStage3Confirm && permStage3.source === 'command_guard';
  const isHeadlessGitGate = hasStage3Confirm && permStage3.source === 'headless_git';
  const permissionReason =
    (hasStage3Confirm ? permStage3.reason : undefined) ?? 'Codex 正在等待操作授权确认';

  await sendBeacon(
    buildCodexBeaconEvent('ui_prompt_start', root, toolInput, nowFn(), terminal, {
      promptMessage: `Codex 请求授权：${toolName || '工具调用'}`,
    }),
  );

  try {
    const commandSummary = shellCommandForRules ?? summarizeCodexInput(toolName || 'tool', toolInput);
    const createdAt = nowFn();
    const permRequiresSafetyCheckpoint =
      isSandboxEscapeToolInput(fileGuardToolInput) ||
      (unwrappedShell !== undefined && isDestructiveGitWorktreeCommand(unwrappedShell));
    const request: InteractionRequest = {
      requestId: randomUUID(),
      kind: 'permission',
      origin: guardRuleId !== undefined ? 'vigil_policy_hook' : 'host_native_prompt',
      transport: 'protocol_hook',
      presentationMode: guardRuleId !== undefined ? 'policy_gate' : 'host_permission',
      ...(guardRuleId === undefined ? {} : { policyRuleLabel: guardRuleId }),
      ...(hasStage3Confirm && permStage3.source !== undefined
        ? { policyRuleSource: permStage3.source }
        : {}),
      ...(hasStage3Confirm && permStage3.policyRuleSources !== undefined
        ? { policyRuleSources: permStage3.policyRuleSources }
        : {}),
      ...(hasStage3Confirm &&
      permStage3.source === 'command_guard' &&
      permStage3.matchedRule?.originScope !== undefined
        ? { policyRuleOriginScope: permStage3.matchedRule.originScope }
        : {}),
      ...(hasStage3Confirm && permStage3.prePushInlineMutation !== undefined
        ? { prePushInlineMutation: permStage3.prePushInlineMutation }
        : {}),
      agentType: CODEX_AGENT_TYPE,
      sessionId,
      cwd,
      projectName,
      toolName: toolName || 'shell',
      createdAt,
      expiresAt: CODEX_PERMISSION_TIMEOUT_MS > 0 ? createdAt + CODEX_PERMISSION_TIMEOUT_MS : 0,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      ...(agentId === undefined ? {} : { agentId }),
      ...(terminal === undefined ? {} : { terminal }),
      command: commandSummary,
      reason: permissionReason,
      ...(permRequiresSafetyCheckpoint ? { requiresSafetyCheckpoint: true } : {}),
    };

    const response = await requestInteraction(request, CODEX_PERMISSION_TIMEOUT_MS).catch(
      (): InteractionResponse => ({ requestId: request.requestId, action: 'fallback_native' }),
    );

    if (response.action === 'deny') {
      const denyReason = response.reason?.trim() || '用户在 Vigil 灵动岛拒绝了该操作';
      recordCodexDecision(deps, {
        action: 'deny',
        ruleId: guardRuleId ?? 'permission_denied',
        reason: denyReason,
        command: commandSummary,
        cwd,
      });
      if (isPolicyCommandGuard && guardRuleId !== undefined) {
        recordPolicyHitBestEffort(
          {
            agent: CODEX_AGENT_TYPE,
            ...(permCtx.projectKey === undefined ? {} : { projectKey: permCtx.projectKey }),
            ruleId: guardRuleId,
            ruleKind: 'command_guard',
            decision: 'deny',
            toolName: toolName || 'shell',
            target: commandSummary,
            ...(guardAssetId !== undefined ? { assetId: guardAssetId } : {}),
          },
          deps.policyDbPath,
        );
      }
      return {
        stdoutJson: buildCodexDecisionStdout('PermissionRequest', 'deny', denyReason),
      };
    }

    if (response.action === 'always_allow' || response.action === 'allow') {
      if (isPolicyCommandGuard && guardRuleId !== undefined) {
        recordPolicyHitBestEffort(
          {
            agent: CODEX_AGENT_TYPE,
            ...(permCtx.projectKey === undefined ? {} : { projectKey: permCtx.projectKey }),
            ruleId: guardRuleId,
            ruleKind: 'command_guard',
            decision: 'allow',
            toolName: toolName || 'shell',
            target: commandSummary,
            ...(guardAssetId !== undefined ? { assetId: guardAssetId } : {}),
          },
          deps.policyDbPath,
        );
      }
      if (
        response.action === 'always_allow' &&
        !isHeadlessGitGate &&
        !isPolicyCommandGuard &&
        guardRuleId === undefined &&
        shellCommandForRules !== undefined
      ) {
        const rulesPath = deps.rulesPath ?? defaultCodexRulesPath(deps.codexRoot);
        await appendCodexPrefixRule(shellCommandForRules, rulesPath).catch(() => false);
      } else if (
        response.action === 'always_allow' &&
        !isHeadlessGitGate &&
        !isPolicyCommandGuard &&
        guardRuleId === undefined &&
        parseCodexMcpToolName(toolName) !== undefined
      ) {
        await persistCodexMcpToolApproval(toolName, configTomlPath).catch(() => false);
      }
      return {
        stdoutJson: buildCodexDecisionStdout('PermissionRequest', 'allow'),
      };
    }

    if (guardRuleId !== undefined) {
      recordCodexDecision(deps, {
        action: 'confirm',
        ruleId: guardRuleId,
        reason: permissionReason,
        command: commandSummary,
        cwd,
      });
      if (isPolicyCommandGuard) {
        recordPolicyHitBestEffort(
          {
            agent: CODEX_AGENT_TYPE,
            ...(permCtx.projectKey === undefined ? {} : { projectKey: permCtx.projectKey }),
            ruleId: guardRuleId,
            ruleKind: 'command_guard',
            decision: 'confirm',
            toolName: toolName || 'shell',
            target: commandSummary,
            ...(guardAssetId !== undefined ? { assetId: guardAssetId } : {}),
          },
          deps.policyDbPath,
        );
      }
    }

    return {};
  } finally {
    await sendBeacon(
      buildCodexBeaconEvent('ui_prompt_end', root, toolInput, nowFn(), terminal),
    ).catch(() => false);
  }
}

// ============================================================================
// Codex Hook 安装 / 卸载 / 状态检查（~/.codex/hooks.json + config.toml）
// ============================================================================

export interface InstallCodexHookOptions {
  readonly hooksPath?: string;
  readonly configTomlPath?: string;
  readonly rulesPath?: string;
  readonly codexRoot?: string;
  readonly cliDistPath?: string;
  readonly nodeExecutable?: string;
  readonly uninstall?: boolean;
  readonly removeManagedRulesFile?: boolean;
  readonly rollbackFeaturesHooks?: boolean;
}

export interface InstallCodexHookResult {
  readonly hooksPath: string;
  readonly configTomlPath: string;
  readonly rulesPath: string;
  readonly cliDistPath: string;
  readonly hookCommand: string;
  readonly installed: boolean;
  readonly changed: boolean;
  readonly rulesFileRemoved?: boolean;
  readonly featuresHooksRolledBack?: boolean;
}

export function defaultCodexRootDir(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env['CODEX_HOME']?.trim();
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : join(homeDir, '.codex');
}

export function defaultCodexHooksPath(codexRoot = defaultCodexRootDir()): string {
  return join(codexRoot, 'hooks.json');
}

export function defaultCodexConfigTomlPath(codexRoot = defaultCodexRootDir()): string {
  return join(codexRoot, 'config.toml');
}

export function defaultCodexRulesPath(codexRoot = defaultCodexRootDir()): string {
  return join(codexRoot, 'rules', 'vigil.rules');
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function applyTextEdits(raw: string, edits: readonly TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = raw;
  for (const edit of sorted) {
    out = `${out.slice(0, edit.start)}${edit.replacement}${out.slice(edit.end)}`;
  }
  return out;
}

function isSimpleBoolTrue(rawValue: string): boolean {
  return rawValue.trim() === 'true';
}

export function updateCodexConfigTomlFeaturesHooks(
  raw: string,
): { readonly content: string; readonly changed: boolean } {
  if (raw.trim().length === 0) {
    return { content: '[features]\nhooks = true\n', changed: true };
  }

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const statements = parseTomlStatements(raw);

  const featuresHeaders: Array<{
    readonly stmtIndex: number;
    readonly stmt: Extract<ParsedTomlStatement, { kind: 'table_header' }>;
  }> = [];
  const rootDottedFeatures: Array<{
    readonly stmtIndex: number;
    readonly stmt: Extract<ParsedTomlStatement, { kind: 'key_value' }>;
  }> = [];
  const sectionsBody = new Map<
    number,
    Array<{ readonly stmtIndex: number; readonly stmt: ParsedTomlStatement }>
  >();

  let currentSection: readonly string[] | undefined;
  let activeFeaturesHeaderIdx = -1;

  for (let i = 0; i < statements.length; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind === 'table_header' || stmt.kind === 'array_table_header') {
      currentSection = stmt.kind === 'table_header' ? stmt.path : undefined;
      if (stmt.kind === 'table_header' && samePath(stmt.path, ['features'])) {
        featuresHeaders.push({ stmtIndex: i, stmt });
        activeFeaturesHeaderIdx = i;
        sectionsBody.set(i, []);
      } else {
        activeFeaturesHeaderIdx = -1;
      }
      continue;
    }

    if (activeFeaturesHeaderIdx >= 0) {
      sectionsBody.get(activeFeaturesHeaderIdx)?.push({ stmtIndex: i, stmt });
    } else if (
      currentSection === undefined &&
      stmt.kind === 'key_value' &&
      stmt.keyPath.length >= 2 &&
      stmt.keyPath[0] === 'features'
    ) {
      rootDottedFeatures.push({ stmtIndex: i, stmt });
    }
  }

  // Case A: 历史损坏修复 —— 顶层存在 `features.*` 的同时还存在一个或多个 `[features]` 表头。
  //         TOML 规范严禁顶层 dotted key 与显式 `[features]` 表并存，须合并回顶层 `features.*`。
  if (rootDottedFeatures.length > 0 && featuresHeaders.length > 0) {
    const edits: TextEdit[] = [];
    const seenRootSubkeys = new Set<string>(
      rootDottedFeatures.map((entry) => entry.stmt.keyPath.slice(1).join('.')),
    );
    const rescuedLines: string[] = [];

    for (const hdr of featuresHeaders) {
      const body = sectionsBody.get(hdr.stmtIndex) ?? [];
      let removeStart = hdr.stmt.span.start;
      if (hdr.stmtIndex > 0 && statements[hdr.stmtIndex - 1]!.kind === 'blank_or_comment') {
        const prevRaw = raw.slice(
          statements[hdr.stmtIndex - 1]!.span.start,
          statements[hdr.stmtIndex - 1]!.span.end,
        );
        if (prevRaw.trim().length === 0) {
          removeStart = statements[hdr.stmtIndex - 1]!.span.start;
        }
      }
      const removeEnd =
        body.length > 0 ? body[body.length - 1]!.stmt.span.end : hdr.stmt.span.end;
      edits.push({ start: removeStart, end: removeEnd, replacement: '' });

      for (const item of body) {
        if (item.stmt.kind !== 'key_value') continue;
        const subKey = item.stmt.keyPath.slice(0).join('.');
        if (subKey === 'hooks' || seenRootSubkeys.has(subKey)) continue;
        seenRootSubkeys.add(subKey);
        const valText = raw.slice(item.stmt.valueStart, item.stmt.span.lineBreakStart).trimEnd();
        rescuedLines.push(`features.${formatTomlKeyPath(item.stmt.keyPath)} = ${valText}`);
      }
    }

    const rootHooks = rootDottedFeatures.find((entry) => samePath(entry.stmt.keyPath, ['features', 'hooks']));
    if (rootHooks !== undefined) {
      if (!isSimpleBoolTrue(raw.slice(rootHooks.stmt.valueStart, rootHooks.stmt.valueEnd))) {
        edits.push({
          start: rootHooks.stmt.valueStart,
          end: rootHooks.stmt.valueEnd,
          replacement: 'true',
        });
      }
      if (rescuedLines.length > 0) {
        const insertAt = rootDottedFeatures[rootDottedFeatures.length - 1]!.stmt.span.end;
        const needLeadingEol = insertAt > 0 && raw[insertAt - 1] !== '\n';
        edits.push({
          start: insertAt,
          end: insertAt,
          replacement: `${needLeadingEol ? eol : ''}${rescuedLines.join(eol)}${eol}`,
        });
      }
    } else {
      const insertAt = rootDottedFeatures[rootDottedFeatures.length - 1]!.stmt.span.end;
      const needLeadingEol = insertAt > 0 && raw[insertAt - 1] !== '\n';
      const linesToAdd = [...rescuedLines, 'features.hooks = true'];
      edits.push({
        start: insertAt,
        end: insertAt,
        replacement: `${needLeadingEol ? eol : ''}${linesToAdd.join(eol)}${eol}`,
      });
    }

    let next = applyTextEdits(raw, edits).replace(/(?:\r?\n){3,}$/u, eol);
    if (next.length > 0 && !next.endsWith('\n')) next += eol;
    return { content: next, changed: next !== raw };
  }

  // Case B: 仅存在顶层 `features.*`（如 `features.shell_tool = true`），绝不追加 `[features]` 表头！
  if (rootDottedFeatures.length > 0 && featuresHeaders.length === 0) {
    const hooksEntries = rootDottedFeatures.filter((entry) =>
      samePath(entry.stmt.keyPath, ['features', 'hooks']),
    );
    if (hooksEntries.length > 0) {
      const primary = hooksEntries[0]!;
      const primaryVal = raw.slice(primary.stmt.valueStart, primary.stmt.valueEnd);
      if (hooksEntries.length === 1 && isSimpleBoolTrue(primaryVal)) {
        return { content: raw, changed: false };
      }
      const edits: TextEdit[] = [];
      if (!isSimpleBoolTrue(primaryVal)) {
        edits.push({
          start: primary.stmt.valueStart,
          end: primary.stmt.valueEnd,
          replacement: 'true',
        });
      }
      for (let idx = 1; idx < hooksEntries.length; idx += 1) {
        edits.push({
          start: hooksEntries[idx]!.stmt.span.start,
          end: hooksEntries[idx]!.stmt.span.end,
          replacement: '',
        });
      }
      let next = applyTextEdits(raw, edits);
      if (!next.endsWith('\n')) next += eol;
      return { content: next, changed: next !== raw };
    }

    const lastRoot = rootDottedFeatures[rootDottedFeatures.length - 1]!;
    const insertAt = lastRoot.stmt.span.end;
    const needLeadingEol = insertAt > 0 && raw[insertAt - 1] !== '\n';
    const next = `${raw.slice(0, insertAt)}${needLeadingEol ? eol : ''}features.hooks = true${eol}${raw.slice(insertAt)}`;
    return { content: next, changed: true };
  }

  // Case C: 存在一个或多个 `[features]` 表头（多于 1 个时安全合并为单个 `[features]`）
  if (featuresHeaders.length > 0) {
    const firstHeader = featuresHeaders[0]!;
    const firstBody = sectionsBody.get(firstHeader.stmtIndex) ?? [];
    const firstHooksEntries = firstBody.filter(
      (item): item is { stmtIndex: number; stmt: Extract<ParsedTomlStatement, { kind: 'key_value' }> } =>
        item.stmt.kind === 'key_value' && samePath(item.stmt.keyPath, ['hooks']),
    );

    if (featuresHeaders.length === 1) {
      if (firstHooksEntries.length > 0) {
        const primary = firstHooksEntries[0]!;
        const primaryVal = raw.slice(primary.stmt.valueStart, primary.stmt.valueEnd);
        if (firstHooksEntries.length === 1 && isSimpleBoolTrue(primaryVal)) {
          return { content: raw, changed: false };
        }
        const edits: TextEdit[] = [];
        if (!isSimpleBoolTrue(primaryVal)) {
          edits.push({
            start: primary.stmt.valueStart,
            end: primary.stmt.valueEnd,
            replacement: 'true',
          });
        }
        for (let idx = 1; idx < firstHooksEntries.length; idx += 1) {
          edits.push({
            start: firstHooksEntries[idx]!.stmt.span.start,
            end: firstHooksEntries[idx]!.stmt.span.end,
            replacement: '',
          });
        }
        let next = applyTextEdits(raw, edits);
        if (!next.endsWith('\n')) next += eol;
        return { content: next, changed: next !== raw };
      }

      const insertAt = firstHeader.stmt.span.end;
      const needLeadingEol = insertAt > 0 && raw[insertAt - 1] !== '\n';
      let next = `${raw.slice(0, insertAt)}${needLeadingEol ? eol : ''}hooks = true${eol}${raw.slice(insertAt)}`;
      if (!next.endsWith('\n')) next += eol;
      return { content: next, changed: true };
    }

    // 多个 `[features]` 表头：合并后续重复 `[features]` 的唯一键到首个 `[features]`，移除重复表头
    const edits: TextEdit[] = [];
    const seenKeysInFirst = new Set<string>(
      firstBody
        .filter(
          (item): item is { stmtIndex: number; stmt: Extract<ParsedTomlStatement, { kind: 'key_value' }> } =>
            item.stmt.kind === 'key_value',
        )
        .map((item) => formatTomlKeyPath(item.stmt.keyPath)),
    );
    const rescuedLines: string[] = [];

    for (let h = 1; h < featuresHeaders.length; h += 1) {
      const dupHeader = featuresHeaders[h]!;
      const dupBody = sectionsBody.get(dupHeader.stmtIndex) ?? [];
      let removeStart = dupHeader.stmt.span.start;
      if (dupHeader.stmtIndex > 0 && statements[dupHeader.stmtIndex - 1]!.kind === 'blank_or_comment') {
        const prevRaw = raw.slice(
          statements[dupHeader.stmtIndex - 1]!.span.start,
          statements[dupHeader.stmtIndex - 1]!.span.end,
        );
        if (prevRaw.trim().length === 0) {
          removeStart = statements[dupHeader.stmtIndex - 1]!.span.start;
        }
      }
      const removeEnd =
        dupBody.length > 0 ? dupBody[dupBody.length - 1]!.stmt.span.end : dupHeader.stmt.span.end;
      edits.push({ start: removeStart, end: removeEnd, replacement: '' });

      for (const item of dupBody) {
        if (item.stmt.kind !== 'key_value') continue;
        const keyStr = formatTomlKeyPath(item.stmt.keyPath);
        if (keyStr === 'hooks' || seenKeysInFirst.has(keyStr)) continue;
        seenKeysInFirst.add(keyStr);
        rescuedLines.push(raw.slice(item.stmt.keyStart, item.stmt.span.lineBreakStart).trimEnd());
      }
    }

    const extraInsertions: string[] = [];
    if (firstHooksEntries.length > 0) {
      const primary = firstHooksEntries[0]!;
      if (!isSimpleBoolTrue(raw.slice(primary.stmt.valueStart, primary.stmt.valueEnd))) {
        edits.push({
          start: primary.stmt.valueStart,
          end: primary.stmt.valueEnd,
          replacement: 'true',
        });
      }
      for (let idx = 1; idx < firstHooksEntries.length; idx += 1) {
        edits.push({
          start: firstHooksEntries[idx]!.stmt.span.start,
          end: firstHooksEntries[idx]!.stmt.span.end,
          replacement: '',
        });
      }
    } else {
      extraInsertions.push('hooks = true');
    }
    extraInsertions.push(...rescuedLines);

    if (extraInsertions.length > 0) {
      const insertAt = firstHeader.stmt.span.end;
      const needLeadingEol = insertAt > 0 && raw[insertAt - 1] !== '\n';
      edits.push({
        start: insertAt,
        end: insertAt,
        replacement: `${needLeadingEol ? eol : ''}${extraInsertions.join(eol)}${eol}`,
      });
    }

    let next = applyTextEdits(raw, edits).replace(/(?:\r?\n){3,}$/u, eol);
    if (next.length > 0 && !next.endsWith('\n')) next += eol;
    return { content: next, changed: next !== raw };
  }

  // Case D: 完全没有 `[features]` 也没有顶层 `features.*` -> 安全追加 `[features]` 节
  let prefix = raw;
  if (prefix.length > 0 && !prefix.endsWith('\n')) {
    prefix += eol;
  }
  const trimmedTail = prefix.replace(/[ \t\r\n]+$/u, '');
  const sep = trimmedTail.length === 0 ? '' : `${prefix.endsWith(`${eol}${eol}`) || prefix.endsWith('\n\n') ? '' : eol}`;
  return { content: `${prefix}${sep}[features]${eol}hooks = true${eol}`, changed: true };
}

/**
 * 确保 `<codexRoot>/config.toml` 中 `[features] hooks = true` 已启用，
 * 保留所有注释、已有字段及 `[features]` 既有条目，不产生重复表头。
 */
export async function ensureCodexHooksFeatureEnabled(
  configTomlPath: string,
): Promise<boolean> {
  const raw = (await readOptionalTextFile(configTomlPath)) ?? '';
  const { content, changed } = updateCodexConfigTomlFeaturesHooks(raw);
  if (!changed) return false;
  await writeTextFilePreservingSymlink(configTomlPath, content);
  return true;
}

/**
 * 安全移除 `<codexRoot>/config.toml` 中 `[features]` 下的 `hooks = true`（或顶层 `features.hooks = true`）。
 * 保留所有其他 `[features]` 配置项与所有注释；若 `[features]` 仅含 `hooks = true` 且无注释，则一并移除空表头。
 */
export function removeCodexConfigTomlFeaturesHooks(
  raw: string,
): { readonly content: string; readonly changed: boolean } {
  if (raw.trim().length === 0) {
    return { content: raw, changed: false };
  }

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const statements = parseTomlStatements(raw);
  const featuresHeaders: Array<{
    readonly stmtIndex: number;
    readonly stmt: Extract<ParsedTomlStatement, { kind: 'table_header' }>;
  }> = [];
  const rootDottedHooks: Array<Extract<ParsedTomlStatement, { kind: 'key_value' }>> = [];
  const sectionsBody = new Map<
    number,
    Array<{ readonly stmtIndex: number; readonly stmt: ParsedTomlStatement }>
  >();

  let currentSection: readonly string[] | undefined;
  let activeFeaturesHeaderIdx = -1;

  for (let i = 0; i < statements.length; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind === 'table_header' || stmt.kind === 'array_table_header') {
      currentSection = stmt.kind === 'table_header' ? stmt.path : undefined;
      if (stmt.kind === 'table_header' && samePath(stmt.path, ['features'])) {
        featuresHeaders.push({ stmtIndex: i, stmt });
        activeFeaturesHeaderIdx = i;
        sectionsBody.set(i, []);
      } else {
        activeFeaturesHeaderIdx = -1;
      }
      continue;
    }

    if (activeFeaturesHeaderIdx >= 0) {
      sectionsBody.get(activeFeaturesHeaderIdx)?.push({ stmtIndex: i, stmt });
    } else if (
      currentSection === undefined &&
      stmt.kind === 'key_value' &&
      samePath(stmt.keyPath, ['features', 'hooks'])
    ) {
      rootDottedHooks.push(stmt);
    }
  }

  const edits: TextEdit[] = [];

  for (const stmt of rootDottedHooks) {
    const valText = raw.slice(stmt.valueStart, stmt.valueEnd);
    if (isSimpleBoolTrue(valText)) {
      edits.push({ start: stmt.span.start, end: stmt.span.end, replacement: '' });
    }
  }

  for (const hdr of featuresHeaders) {
    const body = sectionsBody.get(hdr.stmtIndex) ?? [];
    const hooksTrueStmts = body.filter(
      (item): item is { stmtIndex: number; stmt: Extract<ParsedTomlStatement, { kind: 'key_value' }> } =>
        item.stmt.kind === 'key_value' &&
        samePath(item.stmt.keyPath, ['hooks']) &&
        isSimpleBoolTrue(raw.slice(item.stmt.valueStart, item.stmt.valueEnd)),
    );
    if (hooksTrueStmts.length === 0) continue;

    const hasOtherContentInBody = body.some((item) => {
      if (item.stmt.kind === 'key_value') {
        return !(
          samePath(item.stmt.keyPath, ['hooks']) &&
          isSimpleBoolTrue(raw.slice(item.stmt.valueStart, item.stmt.valueEnd))
        );
      }
      if (item.stmt.kind === 'blank_or_comment') {
        const text = raw.slice(item.stmt.span.start, item.stmt.span.end).trim();
        return text.startsWith('#');
      }
      return true;
    });
    const headerHasComment = raw
      .slice(hdr.stmt.span.start, hdr.stmt.span.lineBreakStart)
      .includes('#');

    if (!hasOtherContentInBody && !headerHasComment) {
      const removeEnd =
        body.length > 0 ? body[body.length - 1]!.stmt.span.end : hdr.stmt.span.end;
      const endsWithBlankLine =
        body.length > 0 &&
        body[body.length - 1]!.stmt.kind === 'blank_or_comment' &&
        raw.slice(body[body.length - 1]!.stmt.span.start, body[body.length - 1]!.stmt.span.end).trim().length === 0;
      let removeStart = hdr.stmt.span.start;
      if (
        (!endsWithBlankLine || removeEnd === raw.length) &&
        hdr.stmtIndex > 0 &&
        statements[hdr.stmtIndex - 1]!.kind === 'blank_or_comment'
      ) {
        const prevRaw = raw.slice(
          statements[hdr.stmtIndex - 1]!.span.start,
          statements[hdr.stmtIndex - 1]!.span.end,
        );
        if (prevRaw.trim().length === 0) {
          removeStart = statements[hdr.stmtIndex - 1]!.span.start;
        }
      }
      edits.push({ start: removeStart, end: removeEnd, replacement: '' });
    } else {
      for (const item of hooksTrueStmts) {
        edits.push({ start: item.stmt.span.start, end: item.stmt.span.end, replacement: '' });
      }
    }
  }

  if (edits.length === 0) {
    return { content: raw, changed: false };
  }

  let next = applyTextEdits(raw, edits).replace(/(?:\r?\n){3,}$/u, eol);
  if (next.trim().length === 0) {
    next = '';
  } else if (!next.endsWith('\n')) {
    next += eol;
  }
  return { content: next, changed: next !== raw };
}

export async function rollbackCodexHooksFeatureEnabled(
  configTomlPath: string,
): Promise<boolean> {
  const raw = await readOptionalTextFile(configTomlPath);
  if (raw === undefined) return false;
  const { content, changed } = removeCodexConfigTomlFeaturesHooks(raw);
  if (!changed) return false;
  await writeTextFilePreservingSymlink(configTomlPath, content);
  return true;
}

async function removeManagedCodexRulesFile(rulesPath: string): Promise<boolean> {
  const existing = await readOptionalTextFile(rulesPath);
  if (existing === undefined) {
    return false;
  }
  const isVigilManaged =
    existing.includes('# vigil-managed:') || existing.includes('prefix_rule(');
  if (!isVigilManaged) {
    return false;
  }
  try {
    await unlink(rulesPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export function buildCodexHookCommand(cliDistPath: string, nodeExecutable?: string): string {
  return buildVigilHookCommand(cliDistPath, 'hook codex', nodeExecutable);
}

// ============================================================================
// Codex 0.180+ Hook Trust Gate（config.toml [hooks.state."..."] trusted_hash）
// ============================================================================

const CODEX_HOOK_EVENT_SNAKE_MAP: Readonly<Record<string, string>> = {
  PreToolUse: 'pre_tool_use',
  PermissionRequest: 'permission_request',
  PostToolUse: 'post_tool_use',
  PostToolUseFailure: 'post_tool_use_failure',
  PreCompact: 'pre_compact',
  PostCompact: 'post_compact',
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Stop: 'stop',
  Interrupt: 'interrupt',
};

const CODEX_SHORT_TIMEOUT_EVENTS = new Set(['SessionEnd', 'Interrupt']);
const CODEX_MATCHERLESS_EVENTS = new Set(['UserPromptSubmit', 'Stop']);
const CODEX_ADDITIONAL_CONTEXT_LIMIT_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'SessionStart',
  'UserPromptSubmit',
  'SubagentStart',
]);

const VIGIL_HOOK_TRUST_BEGIN_MARKER = '# BEGIN vigil-codex-hook trust';
const VIGIL_HOOK_TRUST_END_MARKER = '# END vigil-codex-hook trust';

export interface CodexHookTrustEntry {
  readonly key: string;
  readonly hash: string;
}

function sortJsonValueKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValueKeys);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValueKeys(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * 计算与 Codex 0.180+ `HookTrustStatus` 完全一致的 handler 级 `trusted_hash`。
 */
export function computeCodexHookTrustedHash(
  eventName: string,
  group: Record<string, unknown>,
  handlerIndex = 0,
): string | undefined {
  const eventSnake = CODEX_HOOK_EVENT_SNAKE_MAP[eventName];
  if (eventSnake === undefined) {
    return undefined;
  }
  if (!Array.isArray(group.hooks)) {
    return undefined;
  }
  const handler = asRecord(group.hooks[handlerIndex]);
  if (handler === undefined) {
    return undefined;
  }
  if (handler.type !== undefined && handler.type !== 'command') {
    return undefined;
  }
  const commandRaw =
    process.platform === 'win32'
      ? (handler.commandWindows ?? handler.command_windows ?? handler.command)
      : handler.command;
  if (typeof commandRaw !== 'string' || commandRaw.length === 0) {
    return undefined;
  }
  const rawTimeout =
    typeof handler.timeout === 'number' && Number.isFinite(handler.timeout)
      ? handler.timeout
      : undefined;
  const clampedTimeout = CODEX_SHORT_TIMEOUT_EVENTS.has(eventName)
    ? Math.min(SHORT_HOOK_TIMEOUT_SECONDS, Math.max(1, rawTimeout ?? 1))
    : Math.max(1, rawTimeout ?? 600);

  const canonicalHandler: Record<string, unknown> = {
    type: 'command',
    command: commandRaw,
    timeout: clampedTimeout,
    async: typeof handler.async === 'boolean' ? handler.async : false,
    ...(typeof handler.statusMessage === 'string' ? { statusMessage: handler.statusMessage } : {}),
    ...(CODEX_ADDITIONAL_CONTEXT_LIMIT_EVENTS.has(eventName) &&
    typeof handler.additionalContextLimit === 'number' &&
    handler.additionalContextLimit !== 2500
      ? { additionalContextLimit: handler.additionalContextLimit }
      : {}),
  };

  const canonicalGroup: Record<string, unknown> = {
    event_name: eventSnake,
    ...(!CODEX_MATCHERLESS_EVENTS.has(eventName) && typeof group.matcher === 'string'
      ? { matcher: group.matcher }
      : {}),
    hooks: [canonicalHandler],
  };

  const serialized = JSON.stringify(sortJsonValueKeys(canonicalGroup));
  return `sha256:${createHash('sha256').update(serialized, 'utf8').digest('hex')}`;
}

export function buildCodexHookTrustKey(
  hooksPath: string,
  eventName: string,
  groupIndex: number,
  handlerIndex = 0,
): string | undefined {
  const eventSnake = CODEX_HOOK_EVENT_SNAKE_MAP[eventName];
  if (eventSnake === undefined) {
    return undefined;
  }
  return `${resolve(hooksPath)}:${eventSnake}:${groupIndex}:${handlerIndex}`;
}

export function collectVigilCodexHookTrustEntries(
  hooksPath: string,
  hooksMap: Record<string, unknown> | undefined,
): readonly CodexHookTrustEntry[] {
  if (hooksMap === undefined) {
    return [];
  }
  const entries: CodexHookTrustEntry[] = [];
  for (const [eventName, rawGroups] of Object.entries(hooksMap)) {
    if (!Array.isArray(rawGroups)) continue;
    for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
      const group = asRecord(rawGroups[groupIndex]);
      if (group === undefined || !Array.isArray(group.hooks)) continue;
      for (let handlerIndex = 0; handlerIndex < group.hooks.length; handlerIndex += 1) {
        const handler = asRecord(group.hooks[handlerIndex]);
        if (handler === undefined) continue;
        if (!isVigilHookCommand(handler.command, HOOK_MARKER_SUBSTRINGS)) continue;
        const key = buildCodexHookTrustKey(hooksPath, eventName, groupIndex, handlerIndex);
        const hash = computeCodexHookTrustedHash(eventName, group, handlerIndex);
        if (key !== undefined && hash !== undefined) {
          entries.push({ key, hash });
        }
      }
    }
  }
  return entries;
}

function formatVigilCodexHookTrustBlock(
  entries: readonly CodexHookTrustEntry[],
  eol: string,
): string {
  const lines: string[] = [VIGIL_HOOK_TRUST_BEGIN_MARKER];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (i > 0) {
      lines.push('');
    }
    lines.push(`[hooks.state.${JSON.stringify(entry.key)}]`);
    lines.push(`trusted_hash = ${JSON.stringify(entry.hash)}`);
  }
  lines.push(VIGIL_HOOK_TRUST_END_MARKER);
  return `${lines.join(eol)}${eol}`;
}

function findMarkerRanges(
  raw: string,
  statements: readonly ParsedTomlStatement[],
): ReadonlyArray<{ readonly beginIdx: number; readonly endIdx: number }> {
  const ranges: Array<{ readonly beginIdx: number; readonly endIdx: number }> = [];
  let activeBeginIdx = -1;
  for (let i = 0; i < statements.length; i += 1) {
    const stmt = statements[i]!;
    if (stmt.kind !== 'blank_or_comment') continue;
    const trimmed = raw.slice(stmt.span.start, stmt.span.lineBreakStart).trim();
    if (trimmed === VIGIL_HOOK_TRUST_BEGIN_MARKER && activeBeginIdx < 0) {
      activeBeginIdx = i;
    } else if (trimmed === VIGIL_HOOK_TRUST_END_MARKER && activeBeginIdx >= 0) {
      ranges.push({ beginIdx: activeBeginIdx, endIdx: i });
      activeBeginIdx = -1;
    }
  }
  return ranges;
}

function isStatementInRanges(
  stmtIdx: number,
  ranges: ReadonlyArray<{ readonly beginIdx: number; readonly endIdx: number }>,
): boolean {
  return ranges.some((r) => stmtIdx >= r.beginIdx && stmtIdx <= r.endIdx);
}

function isTomlMarkerComment(raw: string, stmt: ParsedTomlStatement): boolean {
  if (stmt.kind !== 'blank_or_comment') return false;
  const trimmed = raw.slice(stmt.span.start, stmt.span.lineBreakStart).trim();
  return trimmed.startsWith('# BEGIN ') || trimmed.startsWith('# END ');
}

function isHooksStateTableHeader(
  stmt: ParsedTomlStatement,
): stmt is Extract<ParsedTomlStatement, { kind: 'table_header' }> {
  return (
    stmt.kind === 'table_header' &&
    stmt.path.length === 3 &&
    stmt.path[0] === 'hooks' &&
    stmt.path[1] === 'state'
  );
}

function resolveHooksStateDottedKey(
  currentSection: readonly string[] | undefined,
  stmt: Extract<ParsedTomlStatement, { kind: 'key_value' }>,
): string | undefined {
  if (
    currentSection !== undefined &&
    samePath(currentSection, ['hooks', 'state']) &&
    stmt.keyPath.length === 2 &&
    stmt.keyPath[1] === 'trusted_hash'
  ) {
    return stmt.keyPath[0];
  }
  if (
    currentSection !== undefined &&
    samePath(currentSection, ['hooks']) &&
    stmt.keyPath.length === 3 &&
    stmt.keyPath[0] === 'state' &&
    stmt.keyPath[2] === 'trusted_hash'
  ) {
    return stmt.keyPath[1];
  }
  if (
    currentSection === undefined &&
    stmt.keyPath.length === 4 &&
    stmt.keyPath[0] === 'hooks' &&
    stmt.keyPath[1] === 'state' &&
    stmt.keyPath[3] === 'trusted_hash'
  ) {
    return stmt.keyPath[2];
  }
  return undefined;
}

function cleanupTomlSpacingAfterRemoval(raw: string, eol: string): string {
  let next = raw.replace(/(?:\r?\n){3,}/gu, `${eol}${eol}`);
  next = next.replace(/^(?:\r?\n)+/u, '');
  next = next.replace(/(?:\r?\n){2,}$/u, eol);
  if (next.trim().length === 0) {
    return '';
  }
  if (!next.endsWith('\n')) {
    next += eol;
  }
  return next;
}

function removeVigilTrustBlockEntries(
  raw: string,
  statements: readonly ParsedTomlStatement[],
  range: { readonly beginIdx: number; readonly endIdx: number },
  shouldRemoveKey: (key: string) => boolean,
  eol: string,
): { readonly replacement: string; readonly removedAny: boolean; readonly emptied: boolean } {
  const keptEntries: CodexHookTrustEntry[] = [];
  let removedAny = false;
  let i = range.beginIdx + 1;
  while (i < range.endIdx) {
    const stmt = statements[i]!;
    if (isHooksStateTableHeader(stmt)) {
      const key = stmt.path[2]!;
      let bodyEnd = i + 1;
      let trustedHash: string | undefined;
      while (bodyEnd < range.endIdx) {
        const bodyStmt = statements[bodyEnd]!;
        if (bodyStmt.kind === 'table_header' || bodyStmt.kind === 'array_table_header') {
          break;
        }
        if (bodyStmt.kind === 'key_value' && samePath(bodyStmt.keyPath, ['trusted_hash'])) {
          trustedHash = unquoteTomlScalarValue(raw.slice(bodyStmt.valueStart, bodyStmt.valueEnd));
        }
        bodyEnd += 1;
      }
      if (shouldRemoveKey(key)) {
        removedAny = true;
      } else if (trustedHash !== undefined) {
        keptEntries.push({ key, hash: trustedHash });
      }
      i = bodyEnd;
      continue;
    }
    i += 1;
  }

  if (keptEntries.length === 0) {
    return { replacement: '', removedAny: true, emptied: true };
  }
  if (!removedAny) {
    return {
      replacement: raw.slice(
        statements[range.beginIdx]!.span.start,
        statements[range.endIdx]!.span.end,
      ),
      removedAny: false,
      emptied: false,
    };
  }
  return {
    replacement: formatVigilCodexHookTrustBlock(keptEntries, eol),
    removedAny: true,
    emptied: false,
  };
}

/**
 * 安全移除 `config.toml` 中 Vigil 托管的 `# BEGIN vigil-codex-hook trust` 信任块条目。
 * 绝不触碰第三方 `[hooks.state."..."]` 信任表或注释。
 */
export function removeCodexConfigTomlHookTrust(
  raw: string,
  hooksPath: string,
): { readonly content: string; readonly changed: boolean } {
  if (raw.trim().length === 0) {
    return { content: raw, changed: false };
  }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const statements = parseTomlStatements(raw);
  const ranges = findMarkerRanges(raw, statements);
  if (ranges.length === 0) {
    return { content: raw, changed: false };
  }

  const resolvedPrefix = `${resolve(hooksPath)}:`;
  const rawPrefix = `${hooksPath}:`;
  const matchesTargetPath = (key: string): boolean =>
    key.startsWith(resolvedPrefix) || key.startsWith(rawPrefix);

  const edits: TextEdit[] = [];
  for (const range of ranges) {
    const res = removeVigilTrustBlockEntries(raw, statements, range, matchesTargetPath, eol);
    if (!res.removedAny) continue;
    let removeStart = statements[range.beginIdx]!.span.start;
    const removeEnd = statements[range.endIdx]!.span.end;
    if (
      res.emptied &&
      range.beginIdx > 0 &&
      statements[range.beginIdx - 1]!.kind === 'blank_or_comment'
    ) {
      const prevRaw = raw.slice(
        statements[range.beginIdx - 1]!.span.start,
        statements[range.beginIdx - 1]!.span.end,
      );
      if (prevRaw.trim().length === 0) {
        removeStart = statements[range.beginIdx - 1]!.span.start;
      }
    }
    edits.push({ start: removeStart, end: removeEnd, replacement: res.replacement });
  }

  if (edits.length === 0) {
    return { content: raw, changed: false };
  }

  const next = cleanupTomlSpacingAfterRemoval(applyTextEdits(raw, edits), eol);
  return { content: next, changed: next !== raw };
}

/**
 * 将 Vigil 的 Codex Hook 信任哈希写入 `# BEGIN vigil-codex-hook trust` 托管块，
 * 并清理块外匹配相同 key 的重复/过期 `[hooks.state."<key>"]` 表或 dotted key，
 * 绝不触碰第三方信任块或注释。
 */
export function updateCodexConfigTomlHookTrust(
  raw: string,
  hooksPath: string,
  entries: readonly CodexHookTrustEntry[],
): { readonly content: string; readonly changed: boolean } {
  if (entries.length === 0) {
    return removeCodexConfigTomlHookTrust(raw, hooksPath);
  }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const targetKeys = new Set(entries.map((entry) => entry.key));
  const newBlock = formatVigilCodexHookTrustBlock(entries, eol);

  if (raw.trim().length === 0) {
    return { content: newBlock, changed: raw !== newBlock };
  }

  const statements = parseTomlStatements(raw);
  const markerRanges = findMarkerRanges(raw, statements);
  const edits: TextEdit[] = [];

  // 清理块外与本次写入 key 完全一致的重复/过期 [hooks.state."<key>"] 表或 dotted key
  let currentSection: readonly string[] | undefined;
  let i = 0;
  while (i < statements.length) {
    if (isStatementInRanges(i, markerRanges)) {
      currentSection = undefined;
      i += 1;
      continue;
    }
    const stmt = statements[i]!;
    if (stmt.kind === 'table_header') {
      if (isHooksStateTableHeader(stmt) && targetKeys.has(stmt.path[2]!)) {
        let removeEndIdx = i;
        let scan = i + 1;
        while (scan < statements.length && !isStatementInRanges(scan, markerRanges)) {
          const scanStmt = statements[scan]!;
          if (
            scanStmt.kind === 'table_header' ||
            scanStmt.kind === 'array_table_header' ||
            isTomlMarkerComment(raw, scanStmt)
          ) {
            break;
          }
          removeEndIdx = scan;
          scan += 1;
        }
        edits.push({
          start: stmt.span.start,
          end: statements[removeEndIdx]!.span.end,
          replacement: '',
        });
        currentSection = undefined;
        i = scan;
        continue;
      }
      currentSection = stmt.path;
      i += 1;
      continue;
    }
    if (stmt.kind === 'array_table_header') {
      currentSection = undefined;
      i += 1;
      continue;
    }
    if (stmt.kind === 'key_value') {
      const dottedKey = resolveHooksStateDottedKey(currentSection, stmt);
      if (dottedKey !== undefined && targetKeys.has(dottedKey)) {
        edits.push({ start: stmt.span.start, end: stmt.span.end, replacement: '' });
      }
    }
    i += 1;
  }

  if (markerRanges.length > 0) {
    const firstRange = markerRanges[0]!;
    const firstStart = statements[firstRange.beginIdx]!.span.start;
    const firstEnd = statements[firstRange.endIdx]!.span.end;
    const currentBlock = raw.slice(firstStart, firstEnd);
    if (currentBlock !== newBlock) {
      edits.push({ start: firstStart, end: firstEnd, replacement: newBlock });
    }
    for (let r = 1; r < markerRanges.length; r += 1) {
      const dupRange = markerRanges[r]!;
      let dupStart = statements[dupRange.beginIdx]!.span.start;
      if (dupRange.beginIdx > 0 && statements[dupRange.beginIdx - 1]!.kind === 'blank_or_comment') {
        const prevRaw = raw.slice(
          statements[dupRange.beginIdx - 1]!.span.start,
          statements[dupRange.beginIdx - 1]!.span.end,
        );
        if (prevRaw.trim().length === 0) {
          dupStart = statements[dupRange.beginIdx - 1]!.span.start;
        }
      }
      edits.push({
        start: dupStart,
        end: statements[dupRange.endIdx]!.span.end,
        replacement: '',
      });
    }

    if (edits.length === 0) {
      return { content: raw, changed: false };
    }
    const next = cleanupTomlSpacingAfterRemoval(applyTextEdits(raw, edits), eol);
    return { content: next, changed: next !== raw };
  }

  const base =
    edits.length > 0
      ? cleanupTomlSpacingAfterRemoval(applyTextEdits(raw, edits), eol)
      : raw;
  let prefix = base;
  if (prefix.length > 0 && !prefix.endsWith('\n')) {
    prefix += eol;
  }
  const trimmedTail = prefix.replace(/[ \t\r\n]+$/u, '');
  const sep =
    trimmedTail.length === 0
      ? ''
      : prefix.endsWith(`${eol}${eol}`) || prefix.endsWith('\n\n')
        ? ''
        : eol;
  const next = `${prefix}${sep}${newBlock}`;
  return { content: next, changed: next !== raw };
}

function readCodexHookTrustMapFromToml(raw: string): Map<string, string> {
  const trustMap = new Map<string, string>();
  if (raw.trim().length === 0) {
    return trustMap;
  }
  const statements = parseTomlStatements(raw);
  let currentSection: readonly string[] | undefined;
  for (const stmt of statements) {
    if (stmt.kind === 'table_header') {
      currentSection = stmt.path;
      continue;
    }
    if (stmt.kind === 'array_table_header') {
      currentSection = undefined;
      continue;
    }
    if (stmt.kind !== 'key_value') continue;
    const value = unquoteTomlScalarValue(raw.slice(stmt.valueStart, stmt.valueEnd));
    if (
      currentSection !== undefined &&
      currentSection.length === 3 &&
      currentSection[0] === 'hooks' &&
      currentSection[1] === 'state' &&
      samePath(stmt.keyPath, ['trusted_hash'])
    ) {
      trustMap.set(currentSection[2]!, value);
    } else {
      const dottedKey = resolveHooksStateDottedKey(currentSection, stmt);
      if (dottedKey !== undefined) {
        trustMap.set(dottedKey, value);
      }
    }
  }
  return trustMap;
}

export function areCodexVigilHooksTrustedSync(
  hooksPath: string,
  configTomlPath: string,
): boolean {
  let hooksRaw: string;
  let tomlRaw: string;
  try {
    hooksRaw = readFileSync(hooksPath, 'utf8');
    tomlRaw = readFileSync(configTomlPath, 'utf8');
  } catch {
    return false;
  }
  let hooksObj: Record<string, unknown>;
  try {
    hooksObj = parseJsoncObject(hooksRaw, hooksPath);
  } catch {
    return false;
  }
  const entries = collectVigilCodexHookTrustEntries(hooksPath, asRecord(hooksObj.hooks));
  if (entries.length === 0) {
    return false;
  }
  const trustMap = readCodexHookTrustMapFromToml(tomlRaw);
  return entries.every((entry) => trustMap.get(entry.key) === entry.hash);
}

function isCodexFeaturesHooksEnabledSync(configTomlPath: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(configTomlPath, 'utf8');
  } catch {
    return false;
  }
  const statements = parseTomlStatements(raw);
  let currentSection: readonly string[] | undefined;
  let hooksEnabled = false;
  for (const stmt of statements) {
    if (stmt.kind === 'table_header') {
      currentSection = stmt.path;
      continue;
    }
    if (stmt.kind === 'array_table_header') {
      currentSection = undefined;
      continue;
    }
    if (stmt.kind !== 'key_value') continue;
    const valText = raw.slice(stmt.valueStart, stmt.valueEnd).trim();
    if (currentSection === undefined && samePath(stmt.keyPath, ['features', 'hooks'])) {
      hooksEnabled = isSimpleBoolTrue(valText);
    } else if (
      currentSection !== undefined &&
      samePath(currentSection, ['features']) &&
      samePath(stmt.keyPath, ['hooks'])
    ) {
      hooksEnabled = isSimpleBoolTrue(valText);
    } else if (currentSection === undefined && samePath(stmt.keyPath, ['features'])) {
      if (/\bhooks\s*=\s*true\b/u.test(valText)) {
        hooksEnabled = true;
      } else if (/\bhooks\s*=\s*false\b/u.test(valText)) {
        hooksEnabled = false;
      }
    }
  }
  return hooksEnabled;
}

export function isCodexHookInstalled(
  options: {
    readonly hooksPath?: string;
    readonly codexRoot?: string;
    readonly configTomlPath?: string;
  } = {},
): boolean {
  const hooksPath = options.hooksPath ?? defaultCodexHooksPath(options.codexRoot);
  const configTomlPath =
    options.configTomlPath ??
    (options.hooksPath !== undefined
      ? join(dirname(options.hooksPath), 'config.toml')
      : defaultCodexConfigTomlPath(options.codexRoot));
  try {
    const raw = readFileSync(hooksPath, 'utf8');
    const parsed = parseJsoncObject(raw, hooksPath);
    if (!hasVigilHookInMap(asRecord(parsed.hooks), HOOK_MARKER_SUBSTRINGS)) {
      return false;
    }
    if (existsSync(configTomlPath) && !isCodexFeaturesHooksEnabledSync(configTomlPath)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 原子安装或卸载 OpenAI Codex Hooks（~/.codex/hooks.json），
 * 并在安装时同步确保 config.toml 启用 `[features] hooks = true`。
 */
export async function installCodexHook(
  options: InstallCodexHookOptions = {},
): Promise<InstallCodexHookResult> {
  const hooksPath = options.hooksPath ?? defaultCodexHooksPath(options.codexRoot);
  const configTomlPath =
    options.configTomlPath ??
    (options.hooksPath !== undefined
      ? join(dirname(options.hooksPath), 'config.toml')
      : defaultCodexConfigTomlPath(options.codexRoot));
  const rulesPath =
    options.rulesPath ??
    (options.hooksPath !== undefined
      ? join(dirname(options.hooksPath), 'rules', 'vigil.rules')
      : defaultCodexRulesPath(options.codexRoot));
  const cliDistPath = options.cliDistPath ?? defaultCliDistPath();
  const hookCommand = buildCodexHookCommand(cliDistPath, options.nodeExecutable);

  const raw = await readOptionalTextFile(hooksPath);

  let config: Record<string, unknown> = {};
  if (raw !== undefined && raw.trim().length > 0) {
    try {
      config = parseJsoncObject(raw, hooksPath);
    } catch (error) {
      if (error instanceof Error && error.message.includes('顶层不是 JSON 对象')) {
        throw new Error(`${hooksPath} 顶层不是 JSON 对象，已中止以免破坏现有配置`);
      }
      throw new Error(`无法解析 ${hooksPath}（不是合法 JSON/JSONC），已中止以免破坏现有配置`);
    }
  }

  const existingHooks = asRecord(config.hooks) ?? {};
  const cleanedHooks = stripVigilEntriesFromHooksMap(existingHooks, HOOK_MARKER_SUBSTRINGS);

  if (options.uninstall === true) {
    const hadVigil = hasVigilHookInMap(existingHooks, HOOK_MARKER_SUBSTRINGS);
    let hooksChanged = false;
    if (hadVigil) {
      const nextHooksValue = Object.keys(cleanedHooks).length === 0 ? undefined : cleanedHooks;
      const nextRaw = updateTopLevelJsoncProperty(raw ?? '', 'hooks', nextHooksValue);
      await writeTextFilePreservingSymlink(hooksPath, nextRaw);
      hooksChanged = true;
    }

    const shouldRemoveRules = options.removeManagedRulesFile !== false;
    const rulesFileRemoved = shouldRemoveRules
      ? await removeManagedCodexRulesFile(rulesPath)
      : false;

    const tomlRaw = await readOptionalTextFile(configTomlPath);
    let trustRemoved = false;
    let featuresHooksRolledBack = false;
    if (tomlRaw !== undefined) {
      const trustRes = removeCodexConfigTomlHookTrust(tomlRaw, hooksPath);
      trustRemoved = trustRes.changed;
      let nextToml = trustRes.content;
      if (options.rollbackFeaturesHooks === true) {
        const featuresRes = removeCodexConfigTomlFeaturesHooks(nextToml);
        featuresHooksRolledBack = featuresRes.changed;
        nextToml = featuresRes.content;
      }
      if (trustRemoved || featuresHooksRolledBack) {
        await writeTextFilePreservingSymlink(configTomlPath, nextToml);
      }
    }

    return {
      hooksPath,
      configTomlPath,
      rulesPath,
      cliDistPath,
      hookCommand,
      installed: false,
      changed: hooksChanged || rulesFileRemoved || trustRemoved || featuresHooksRolledBack,
      rulesFileRemoved,
      featuresHooksRolledBack,
    };
  }

  const nextHooks: Record<string, unknown> = { ...cleanedHooks };
  for (const spec of CODEX_HOOK_EVENTS) {
    const prevGroups = Array.isArray(nextHooks[spec.name]) ? [...(nextHooks[spec.name] as unknown[])] : [];
    prevGroups.push({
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

  const hooksChanged = JSON.stringify(config.hooks) !== JSON.stringify(nextHooks) || raw === undefined;
  if (hooksChanged) {
    const nextRaw = updateTopLevelJsoncProperty(raw ?? '', 'hooks', nextHooks);
    await writeTextFilePreservingSymlink(hooksPath, nextRaw);
  }
  const tomlRaw = (await readOptionalTextFile(configTomlPath)) ?? '';
  const featuresRes = updateCodexConfigTomlFeaturesHooks(tomlRaw);
  const trustEntries = collectVigilCodexHookTrustEntries(hooksPath, nextHooks);
  const trustRes = updateCodexConfigTomlHookTrust(featuresRes.content, hooksPath, trustEntries);
  const tomlChanged = featuresRes.changed || trustRes.changed;
  if (tomlChanged) {
    await writeTextFilePreservingSymlink(configTomlPath, trustRes.content);
  }
  return {
    hooksPath,
    configTomlPath,
    rulesPath,
    cliDistPath,
    hookCommand,
    installed: true,
    changed: hooksChanged || tomlChanged,
  };
}
