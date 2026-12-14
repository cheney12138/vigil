// ============================================================================
// Codex Desktop (`com.openai.codex`) app-server JSON-RPC 2.0 桥接适配器
//
// 要点：
// 1. 仅在 Codex Desktop 运行时按需拉起 `codex app-server` 子进程，执行
//    `initialize` -> `initialized` -> `thread/list` 握手；Desktop 退出时优雅关闭；
// 2. 子进程异常退出时采用 capped 指数退避重连，防止空转刷 CPU；
// 3. 所有 Desktop 线程统一隔离到 `codexapp:<threadId>` 命名空间，并携带
//    `{ termProgram: 'Codex', termBundleId: 'com.openai.codex' }` 路由提示；
// 4. 转换 `thread/started` / `thread/status/changed` / `thread/closed` /
//    `serverRequest/resolved` 与双向 `item/tool/requestUserInput`、
//    `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`。
// ============================================================================

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type {
  BeaconEvent,
  InteractionAnswer,
  InteractionQuestionItem,
  InteractionRequest,
  InteractionResponse,
  TerminalRoutingHint,
} from '../../ports/live.js';
import { reportAdapterHealthFailure, reportAdapterHealthSuccess } from '../shared/adapter-health.js';
import { defaultCodexRoot } from './db-reader.js';
import { CODEX_AGENT_TYPE } from './parser.js';

const execFileAsync = promisify(execFile);

export const CODEX_APP_SESSION_PREFIX = 'codexapp:';
export const CODEX_APP_BUNDLE_ID = 'com.openai.codex';
export const CODEX_DESKTOP_TERMINAL_HINT: TerminalRoutingHint = {
  termProgram: 'Codex',
  termBundleId: CODEX_APP_BUNDLE_ID,
};

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_UNINSTALLED_BACKOFF_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 0;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 10_000;
const PROCESS_PROBE_TIMEOUT_MS = 1_500;
const BUNDLED_CODEX_CLI_RELATIVE_PATH =
  'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

type JsonRpcId = string | number;

export interface CodexAppServerProcess {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr?: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export type CodexAppServerSpawnFn = (
  binary: string,
  args: readonly string[],
) => CodexAppServerProcess;

export interface CodexAppServerBridgeOptions {
  readonly codexRoot?: string;
  readonly codexBinary?: string;
  readonly pollIntervalMs?: number;
  readonly uninstalledBackoffMs?: number;
  readonly detectInstalled?: () => boolean;
  readonly requestTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly now?: () => number;
  readonly isDesktopRunning?: () => Promise<boolean>;
  readonly spawnProcess?: CodexAppServerSpawnFn;
  readonly onBeacon: (event: BeaconEvent) => void;
  readonly onInteractionRequest: (request: InteractionRequest) => Promise<InteractionResponse>;
  readonly onInteractionResolvedExternally?: (requestId: string, sessionId: string) => void;
  readonly onLog?: (message: string) => void;
}

interface KnownThreadState {
  readonly threadId: string;
  readonly sessionId: string;
  cwd?: string;
  sessionPath?: string;
  title?: string;
}

interface PendingServerRequest {
  readonly vigilRequestId: string;
  readonly rpcId: JsonRpcId;
  readonly threadId: string;
  readonly sessionId: string;
  resolved: boolean;
}

interface ActiveConnection {
  readonly id: number;
  readonly process: CodexAppServerProcess;
  buffer: string;
  handshakeDone: boolean;
  initializeRequestId: number;
  threadListRequestId?: number;
  closed: boolean;
}

interface QuestionParseResult {
  readonly questions: readonly InteractionQuestionItem[];
  readonly answerKeys: readonly string[];
  readonly labelMaps: readonly ReadonlyMap<string, string>[];
}

export function toCodexAppSessionId(threadId: string): string {
  const trimmed = threadId.trim();
  if (trimmed.startsWith(CODEX_APP_SESSION_PREFIX)) {
    return trimmed;
  }
  return `${CODEX_APP_SESSION_PREFIX}${trimmed}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pickString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = nonEmptyString(record[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

function normalizeJsonRpcId(value: unknown): JsonRpcId | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function projectNameFromCwd(cwd: string, fallback: string): string {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return fallback;
  const base = path.basename(trimmed);
  return base.length > 0 ? base : fallback;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCodexBinary(explicitBinary?: string): string | undefined {
  const explicit = nonEmptyString(explicitBinary);
  if (explicit !== undefined) {
    if (explicit.includes('/') || explicit.includes('\\')) {
      return isExecutableFile(explicit) ? explicit : undefined;
    }
    const pathEntries = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
    for (const dir of pathEntries) {
      const candidate = path.join(dir, explicit);
      if (isExecutableFile(candidate)) return candidate;
    }
    return undefined;
  }

  const home = os.homedir();
  const candidates: string[] = [
    '/Applications/Codex.app/Contents/Resources/codex',
    `/Applications/Codex.app/${BUNDLED_CODEX_CLI_RELATIVE_PATH}`,
    path.join(home, 'Applications/Codex.app/Contents/Resources/codex'),
    '/Applications/ChatGPT.app/Contents/Resources/codex',
    `/Applications/ChatGPT.app/${BUNDLED_CODEX_CLI_RELATIVE_PATH}`,
    path.join(home, 'Applications/ChatGPT.app/Contents/Resources/codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ];

  const pathEntries = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    candidates.push(path.join(dir, 'codex'));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export async function defaultIsCodexDesktopRunning(): Promise<boolean> {
  if (process.platform !== 'darwin') {
    return false;
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'command'], {
      timeout: PROCESS_PROBE_TIMEOUT_MS,
    });
    for (const line of stdout.split(/\r?\n/u)) {
      // Match only the Codex Desktop GUI binary, never our own `codex app-server` child.
      if (/\/Codex\.app\/Contents\/MacOS\/Codex(?:\s|$)/u.test(line)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function defaultDetectCodexInstalled(codexRoot: string): boolean {
  try {
    if (existsSync(codexRoot)) return true;
    if (existsSync('/Applications/Codex.app')) return true;
    if (existsSync(path.join(os.homedir(), 'Applications', 'Codex.app'))) return true;
    return false;
  } catch {
    return false;
  }
}

function defaultSpawnProcess(binary: string, args: readonly string[]): CodexAppServerProcess {
  const child = spawn(binary, [...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return child as unknown as CodexAppServerProcess;
}

function parseRequestUserInputQuestions(rawQuestions: unknown): QuestionParseResult {
  if (!Array.isArray(rawQuestions)) {
    return { questions: [], answerKeys: [], labelMaps: [] };
  }

  const questions: InteractionQuestionItem[] = [];
  const answerKeys: string[] = [];
  const labelMaps: Map<string, string>[] = [];
  const usedKeys = new Set<string>();

  for (const entry of rawQuestions) {
    const item = asRecord(entry);
    if (item === undefined) continue;

    const questionText =
      pickString(item, ['question', 'text', 'title', 'prompt', 'header']) ?? 'Question';

    let answerKey = nonEmptyString(item['id']) ?? questionText;
    if (usedKeys.has(answerKey)) {
      let suffix = 2;
      while (usedKeys.has(`${answerKey}_${suffix}`)) {
        suffix += 1;
      }
      answerKey = `${answerKey}_${suffix}`;
    }
    usedKeys.add(answerKey);

    const options: string[] = [];
    const labelMap = new Map<string, string>();
    if (Array.isArray(item['options'])) {
      for (const rawOpt of item['options']) {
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
      item['multiSelect'] === true ||
      item['isMultiSelect'] === true ||
      item['is_multi_select'] === true ||
      item['multi'] === true;

    questions.push({
      question: questionText,
      options,
      isMultiSelect,
    });
    answerKeys.push(answerKey);
    labelMaps.push(labelMap);
  }

  return { questions, answerKeys, labelMaps };
}

function buildUserInputAnswersPayload(
  parsed: QuestionParseResult,
  answers: readonly InteractionAnswer[] | undefined,
): Record<string, { readonly answers: readonly string[] }> {
  const byIndex = new Map<number, InteractionAnswer>();
  for (const answer of answers ?? []) {
    if (typeof answer?.questionIndex !== 'number') continue;
    if (!byIndex.has(answer.questionIndex)) {
      byIndex.set(answer.questionIndex, answer);
    }
  }

  const out: Record<string, { readonly answers: readonly string[] }> = {};
  parsed.answerKeys.forEach((answerKey, index) => {
    const answer = byIndex.get(index);
    if (answer === undefined || answer.skipped === true) {
      return;
    }

    const labelMap = parsed.labelMaps[index];
    const values: string[] = [];
    for (const rawSelected of answer.selectedOptions ?? []) {
      if (typeof rawSelected !== 'string') continue;
      const trimmed = rawSelected.trim();
      if (trimmed.length === 0) continue;
      values.push(labelMap?.get(trimmed) ?? trimmed);
    }

    const customText = nonEmptyString(answer.customText);
    if (customText !== undefined) {
      values.push(customText);
    }

    if (values.length > 0) {
      out[answerKey] = { answers: values };
    }
  });

  return out;
}

function extractCommandText(params: Record<string, unknown>): string | undefined {
  const rawCommand = params['command'] ?? params['cmd'] ?? params['parsedCmd'];
  if (typeof rawCommand === 'string') {
    return nonEmptyString(rawCommand);
  }
  if (Array.isArray(rawCommand)) {
    const parts = rawCommand
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (parts.length > 0) return parts.join(' ');
  }
  return pickString(params, ['commandText', 'summary', 'description']);
}

function extractFileChangeSummary(params: Record<string, unknown>): string {
  const grantRoot = nonEmptyString(params['grantRoot']);
  if (grantRoot !== undefined) return grantRoot;

  const rawFiles = params['files'] ?? params['paths'] ?? params['changes'];
  if (Array.isArray(rawFiles)) {
    const items: string[] = [];
    for (const entry of rawFiles) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed.length > 0) items.push(trimmed);
      } else {
        const rec = asRecord(entry);
        const p = rec !== undefined ? pickString(rec, ['path', 'file', 'targetPath']) : undefined;
        if (p !== undefined) items.push(p);
      }
      if (items.length >= 3) break;
    }
    if (items.length > 0) return items.join(', ');
  }

  return 'file changes';
}

function isNativeDeferralReason(reason: string | undefined): boolean {
  if (reason === undefined) return false;
  return (
    reason === 'no_ui_subscribers' ||
    reason.startsWith('foreground_host:') ||
    reason === 'resolved_in_terminal' ||
    reason === 'superseded' ||
    reason === 'daemon_stopped'
  );
}

/**
 * Codex Desktop (`com.openai.codex`) `app-server` JSON-RPC 2.0 桥接适配器。
 */
export class CodexAppServerBridge {
  private readonly options: CodexAppServerBridgeOptions;
  private readonly codexRoot: string;
  private readonly pollIntervalMs: number;
  private readonly uninstalledBackoffMs: number;
  private readonly detectInstalled: (() => boolean) | undefined;
  private readonly requestTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly now: () => number;
  private readonly isDesktopRunning: () => Promise<boolean>;
  private readonly spawnProcess: CodexAppServerSpawnFn;

  private running = false;
  private polling = false;
  private lastPollWasUninstalled = false;
  private wakePending = false;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelayMs: number;
  private connectionSeq = 0;
  private nextRpcId = 1;
  private activeConnection: ActiveConnection | undefined;

  private readonly knownThreads = new Map<string, KnownThreadState>();
  private readonly pendingRequests = new Map<string, PendingServerRequest>();

  constructor(options: CodexAppServerBridgeOptions) {
    this.options = options;
    this.codexRoot = nonEmptyString(options.codexRoot) ?? defaultCodexRoot();
    this.pollIntervalMs =
      options.pollIntervalMs !== undefined && options.pollIntervalMs > 0
        ? Math.floor(options.pollIntervalMs)
        : DEFAULT_POLL_INTERVAL_MS;
    this.uninstalledBackoffMs =
      options.uninstalledBackoffMs !== undefined && options.uninstalledBackoffMs > 0
        ? Math.floor(options.uninstalledBackoffMs)
        : DEFAULT_UNINSTALLED_BACKOFF_MS;
    if (options.detectInstalled !== undefined) {
      this.detectInstalled = options.detectInstalled;
    } else if (options.isDesktopRunning === undefined && options.spawnProcess === undefined) {
      this.detectInstalled = () => defaultDetectCodexInstalled(this.codexRoot);
    } else {
      this.detectInstalled = undefined;
    }
    this.requestTimeoutMs =
      options.requestTimeoutMs !== undefined && options.requestTimeoutMs > 0
        ? Math.floor(options.requestTimeoutMs)
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.reconnectBaseDelayMs =
      options.reconnectBaseDelayMs !== undefined && options.reconnectBaseDelayMs > 0
        ? Math.floor(options.reconnectBaseDelayMs)
        : DEFAULT_RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs =
      options.reconnectMaxDelayMs !== undefined && options.reconnectMaxDelayMs > 0
        ? Math.max(this.reconnectBaseDelayMs, Math.floor(options.reconnectMaxDelayMs))
        : DEFAULT_RECONNECT_MAX_DELAY_MS;
    this.reconnectDelayMs = this.reconnectBaseDelayMs;
    this.now = options.now ?? (() => Date.now());
    this.isDesktopRunning = options.isDesktopRunning ?? defaultIsCodexDesktopRunning;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
  }

  isConnected(): boolean {
    return this.activeConnection !== undefined && this.activeConnection.handshakeDone;
  }

  hasProcess(): boolean {
    return this.activeConnection !== undefined;
  }

  getActiveThreadIds(): readonly string[] {
    return [...this.knownThreads.keys()];
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.reconnectDelayMs = this.reconnectBaseDelayMs;

    await this.pollCycle();
    if (!this.running) return;
    this.scheduleNextPoll();
  }

  async stop(): Promise<void> {
    if (!this.running && this.activeConnection === undefined) return;
    this.running = false;
    this.wakePending = false;
    this.clearTimers();
    this.clearPendingRequests(true);
    this.knownThreads.clear();
    this.teardownActiveConnection();
  }

  /**
   * 收到外部 Codex Hook 事件时立即取消退避定时器并在 0ms 内触发探测。
   */
  wakeNow(): void {
    if (!this.running) return;
    this.clearPollTimer();
    this.lastPollWasUninstalled = false;
    if (this.polling) {
      this.wakePending = true;
      return;
    }
    void this.runScheduledPoll();
  }

  async pollCycle(): Promise<void> {
    if (!this.running || this.polling) return;
    this.polling = true;
    try {
      if (this.detectInstalled !== undefined) {
        let installed = false;
        try {
          installed = this.detectInstalled() === true;
        } catch {
          installed = false;
        }
        if (!installed) {
          this.lastPollWasUninstalled = true;
          this.clearReconnectTimer();
          this.reconnectDelayMs = this.reconnectBaseDelayMs;
          if (this.activeConnection !== undefined || this.knownThreads.size > 0) {
            this.handleDesktopStopped();
          }
          return;
        }
      }
      this.lastPollWasUninstalled = false;

      let desktopAlive = false;
      try {
        desktopAlive = (await this.isDesktopRunning()) === true;
      } catch {
        desktopAlive = false;
      }

      if (!this.running) return;

      if (!desktopAlive) {
        this.clearReconnectTimer();
        this.reconnectDelayMs = this.reconnectBaseDelayMs;
        if (this.activeConnection !== undefined || this.knownThreads.size > 0) {
          this.handleDesktopStopped();
        }
        return;
      }

      if (this.activeConnection === undefined && this.reconnectTimer === undefined) {
        this.connect();
      } else if (this.isConnected()) {
        reportAdapterHealthSuccess('codex', this.now());
      }
    } finally {
      this.polling = false;
    }
  }

  private async runScheduledPoll(): Promise<void> {
    do {
      this.wakePending = false;
      await this.pollCycle();
    } while (this.running && this.wakePending);

    if (this.running && this.pollTimer === undefined) {
      this.scheduleNextPoll();
    }
  }

  private scheduleNextPoll(): void {
    if (!this.running) return;
    this.clearPollTimer();
    const delay = this.lastPollWasUninstalled ? this.uninstalledBackoffMs : this.pollIntervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      if (!this.running) return;
      void this.runScheduledPoll();
    }, delay);
    (this.pollTimer as { unref?: () => void }).unref?.();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearPollTimer();
    this.clearReconnectTimer();
  }

  private resolveSpawnBinary(): string | undefined {
    const resolved = resolveCodexBinary(this.options.codexBinary);
    if (resolved !== undefined) return resolved;
    if (this.options.spawnProcess !== undefined) {
      return nonEmptyString(this.options.codexBinary) ?? 'codex';
    }
    return undefined;
  }

  private connect(): void {
    if (!this.running || this.activeConnection !== undefined) return;

    const binary = this.resolveSpawnBinary();
    if (binary === undefined) {
      this.options.onLog?.('未找到 codex 可执行文件，跳过 Codex Desktop app-server 连接');
      this.scheduleReconnect();
      return;
    }

    let proc: CodexAppServerProcess;
    try {
      proc = this.spawnProcess(binary, ['app-server']);
    } catch (error) {
      const msg = `启动 codex app-server 失败: ${(error as Error).message}`;
      this.options.onLog?.(msg);
      reportAdapterHealthFailure('codex', {
        state: 'degraded',
        code: 'RPC_PROTOCOL_MISMATCH',
        message: msg,
        immediate: false,
        nowMs: this.now(),
      });
      this.scheduleReconnect();
      return;
    }

    this.connectionSeq += 1;
    const initId = this.nextRpcId;
    this.nextRpcId += 1;

    const conn: ActiveConnection = {
      id: this.connectionSeq,
      process: proc,
      buffer: '',
      handshakeDone: false,
      initializeRequestId: initId,
      closed: false,
    };
    this.activeConnection = conn;

    proc.stdout.on('data', (chunk: Buffer | string) => {
      if (conn.closed || this.activeConnection !== conn) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.ingestStdout(conn, text);
    });

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      if (conn.closed) return;
      const text = (typeof chunk === 'string' ? chunk : chunk.toString('utf8')).trim();
      if (text.length > 0) {
        this.options.onLog?.(`codex app-server stderr: ${text}`);
      }
    });

    proc.on('error', (error: Error) => {
      this.options.onLog?.(`codex app-server 进程异常: ${error.message}`);
      void this.handleProcessExit(conn);
    });

    proc.on('exit', () => {
      void this.handleProcessExit(conn);
    });

    const sent = this.writeMessage(conn, {
      jsonrpc: '2.0',
      id: initId,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'vigil',
          version: '0.1.0',
        },
        capabilities: null,
      },
    });
    if (!sent) {
      void this.handleProcessExit(conn);
    }
  }

  private teardownActiveConnection(): void {
    const conn = this.activeConnection;
    if (conn === undefined) return;
    this.activeConnection = undefined;
    conn.closed = true;
    try {
      conn.process.stdin.end();
    } catch {
      // Ignore write-end errors on shutdown.
    }
    try {
      conn.process.kill('SIGTERM');
    } catch {
      // Ignore kill errors if already exited.
    }
  }

  private handleDesktopStopped(): void {
    this.clearPendingRequests(true);
    for (const thread of [...this.knownThreads.values()]) {
      this.emitThreadBeacon('session_end', thread);
    }
    this.knownThreads.clear();
    this.teardownActiveConnection();
  }

  private async handleProcessExit(conn: ActiveConnection): Promise<void> {
    if (conn.closed || this.activeConnection !== conn) return;
    conn.closed = true;
    this.activeConnection = undefined;
    this.clearPendingRequests(true);

    if (!this.running) return;

    let desktopAlive = false;
    try {
      desktopAlive = (await this.isDesktopRunning()) === true;
    } catch {
      desktopAlive = false;
    }

    if (!this.running) return;
    if (desktopAlive) {
      if (!conn.handshakeDone) {
        reportAdapterHealthFailure('codex', {
          state: 'degraded',
          code: 'RPC_PROTOCOL_MISMATCH',
          message: 'codex app-server 在完成初始化握手前异常退出',
          immediate: false,
          nowMs: this.now(),
        });
      }
      this.scheduleReconnect();
    } else {
      for (const thread of [...this.knownThreads.values()]) {
        this.emitThreadBeacon('session_end', thread);
      }
      this.knownThreads.clear();
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer !== undefined) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, this.reconnectMaxDelayMs);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.running || this.activeConnection !== undefined) return;
      void this.pollCycle();
    }, delay);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private writeMessage(conn: ActiveConnection, payload: Record<string, unknown>): boolean {
    if (conn.closed || this.activeConnection !== conn) return false;
    try {
      conn.process.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch (error) {
      this.options.onLog?.(`写入 codex app-server stdin 失败: ${(error as Error).message}`);
      return false;
    }
  }

  private ingestStdout(conn: ActiveConnection, chunk: string): void {
    conn.buffer += chunk;
    let newlineIndex = conn.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const rawLine = conn.buffer.slice(0, newlineIndex).replace(/\r$/u, '');
      conn.buffer = conn.buffer.slice(newlineIndex + 1);
      if (rawLine.trim().length > 0) {
        this.handleRawLine(conn, rawLine);
      }
      if (conn.closed || this.activeConnection !== conn) return;
      newlineIndex = conn.buffer.indexOf('\n');
    }
  }

  private handleRawLine(conn: ActiveConnection, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.options.onLog?.(`忽略无效的 codex app-server JSON 行: ${line.slice(0, 120)}`);
      return;
    }

    const msg = asRecord(parsed);
    if (msg === undefined) return;

    const method = nonEmptyString(msg['method']);
    const id = normalizeJsonRpcId(msg['id']);
    const errorObj = asRecord(msg['error']);

    // 1. Response / Error to our outbound requests (`initialize`, `thread/list`, etc.)
    if (method === undefined) {
      if (id !== undefined) {
        this.handleRpcResponse(conn, id, msg['result'], errorObj);
      }
      return;
    }

    const params = asRecord(msg['params']) ?? {};

    // 2. Server -> Client Request (has both `method` and `id`)
    if (id !== undefined) {
      this.handleServerRequest(conn, method, id, params);
      return;
    }

    // 3. Server -> Client Notification (has `method`, no `id`)
    this.handleServerNotification(method, params);
  }

  private handleRpcResponse(
    conn: ActiveConnection,
    id: JsonRpcId,
    result: unknown,
    errorObj: Record<string, unknown> | undefined,
  ): void {
    if (id === conn.initializeRequestId) {
      if (errorObj !== undefined) {
        const message = nonEmptyString(errorObj['message']) ?? 'initialize failed';
        this.options.onLog?.(`codex app-server initialize 失败: ${message}`);
        reportAdapterHealthFailure('codex', {
          state: 'degraded',
          code: 'RPC_PROTOCOL_MISMATCH',
          message: `Codex app-server JSON-RPC 协议握手失败：${message}`,
          immediate: true,
          nowMs: this.now(),
        });
        this.teardownActiveConnection();
        this.scheduleReconnect();
        return;
      }

      conn.handshakeDone = true;
      this.reconnectDelayMs = this.reconnectBaseDelayMs;
      reportAdapterHealthSuccess('codex', this.now());

      this.writeMessage(conn, {
        jsonrpc: '2.0',
        method: 'initialized',
      });

      const listId = this.nextRpcId;
      this.nextRpcId += 1;
      conn.threadListRequestId = listId;
      this.writeMessage(conn, {
        jsonrpc: '2.0',
        id: listId,
        method: 'thread/list',
        params: { limit: 50 },
      });
      return;
    }

    if (conn.threadListRequestId !== undefined && id === conn.threadListRequestId) {
      if (errorObj !== undefined) {
        const message = nonEmptyString(errorObj['message']) ?? 'thread/list unsupported';
        this.options.onLog?.(`codex app-server thread/list 返回错误（已忽略）: ${message}`);
        return;
      }
      this.hydrateThreadList(result);
    }
  }

  private hydrateThreadList(result: unknown): void {
    const resObj = asRecord(result);
    const rawThreads = Array.isArray(result)
      ? result
      : Array.isArray(resObj?.['data'])
        ? resObj['data']
        : Array.isArray(resObj?.['threads'])
          ? resObj['threads']
          : [];

    for (const entry of rawThreads) {
      const thread = asRecord(entry);
      if (thread === undefined) continue;
      if (thread['archived'] === true) continue;
      const threadId = nonEmptyString(thread['id']);
      if (threadId === undefined) continue;
      const isNew = !this.knownThreads.has(threadId);
      const state = this.upsertKnownThread(threadId, thread);
      if (isNew) {
        this.emitThreadBeacon('session_start', state);
        this.emitThreadStatusIfPresent(state, thread['status'], { skipIdle: true });
      }
    }
  }

  private handleServerNotification(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'thread/started':
        this.handleThreadStarted(params);
        break;
      case 'thread/status/changed':
        this.handleThreadStatusChanged(params);
        break;
      case 'thread/closed':
        this.handleThreadClosed(params);
        break;
      case 'serverRequest/resolved':
        this.handleServerRequestResolved(params);
        break;
      default:
        break;
    }
  }

  private upsertKnownThread(threadId: string, threadObj: Record<string, unknown>): KnownThreadState {
    const existing = this.knownThreads.get(threadId);
    const cwd = nonEmptyString(threadObj['cwd']) ?? existing?.cwd;
    const sessionPath =
      pickString(threadObj, ['path', 'rollout_path', 'rolloutPath']) ?? existing?.sessionPath;
    const title = pickString(threadObj, ['name', 'title', 'preview']) ?? existing?.title;

    const state: KnownThreadState = {
      threadId,
      sessionId: toCodexAppSessionId(threadId),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(sessionPath !== undefined ? { sessionPath } : {}),
      ...(title !== undefined ? { title } : {}),
    };
    this.knownThreads.set(threadId, state);
    return state;
  }

  private handleThreadStarted(params: Record<string, unknown>): void {
    const thread = asRecord(params['thread']) ?? params;
    const threadId = nonEmptyString(thread['id']) ?? nonEmptyString(params['threadId']);
    if (threadId === undefined) return;

    const state = this.upsertKnownThread(threadId, thread);
    this.emitThreadBeacon('session_start', state);
    this.emitThreadStatusIfPresent(state, thread['status'], { skipIdle: true });
  }

  private handleThreadStatusChanged(params: Record<string, unknown>): void {
    const threadObj = asRecord(params['thread']);
    const threadId =
      nonEmptyString(params['threadId']) ??
      (threadObj !== undefined ? nonEmptyString(threadObj['id']) : undefined);
    if (threadId === undefined) return;

    const state =
      threadObj !== undefined
        ? this.upsertKnownThread(threadId, threadObj)
        : (this.knownThreads.get(threadId) ?? this.upsertKnownThread(threadId, params));

    const statusPayload = params['status'] ?? threadObj?.['status'];
    this.emitThreadStatusIfPresent(state, statusPayload);
  }

  private emitThreadStatusIfPresent(
    state: KnownThreadState,
    rawStatus: unknown,
    options?: { readonly skipIdle?: boolean },
  ): void {
    let statusType: string | undefined;
    let activeFlags: string[] = [];

    if (typeof rawStatus === 'string') {
      statusType = nonEmptyString(rawStatus);
    } else {
      const statusObj = asRecord(rawStatus);
      if (statusObj === undefined) return;
      statusType = nonEmptyString(statusObj['type']);
      if (Array.isArray(statusObj['activeFlags'])) {
        activeFlags = statusObj['activeFlags']
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
      }
    }

    if (statusType === undefined) return;

    if (statusType === 'active' || statusType === 'running') {
      if (activeFlags.includes('waitingOnApproval')) {
        this.emitThreadBeacon('ui_prompt_start', state, {
          promptMessage: 'Codex Desktop 正在等待操作授权确认',
        });
      } else if (activeFlags.includes('waitingOnUserInput')) {
        this.emitThreadBeacon('ui_prompt_start', state, {
          promptMessage: 'Codex Desktop 正在等待你回答问题',
        });
      } else {
        this.emitThreadBeacon('user_prompt_submit', state);
      }
      return;
    }

    if (statusType === 'waitingOnApproval') {
      this.emitThreadBeacon('ui_prompt_start', state, {
        promptMessage: 'Codex Desktop 正在等待操作授权确认',
      });
      return;
    }

    if (statusType === 'waitingOnUserInput') {
      this.emitThreadBeacon('ui_prompt_start', state, {
        promptMessage: 'Codex Desktop 正在等待你回答问题',
      });
      return;
    }

    if (
      statusType === 'idle' ||
      statusType === 'completed' ||
      statusType === 'systemError' ||
      statusType === 'notLoaded'
    ) {
      if (options?.skipIdle === true && statusType !== 'systemError') {
        return;
      }
      this.emitThreadBeacon('agent_settled', state, {
        ...(statusType === 'systemError' ? { stopReason: 'error' } : {}),
      });
    }
  }

  private handleThreadClosed(params: Record<string, unknown>): void {
    const threadObj = asRecord(params['thread']);
    const threadId =
      nonEmptyString(params['threadId']) ??
      (threadObj !== undefined ? nonEmptyString(threadObj['id']) : undefined);
    if (threadId === undefined) return;

    this.resolvePendingForThread(threadId, true);
    const state = this.knownThreads.get(threadId) ?? {
      threadId,
      sessionId: toCodexAppSessionId(threadId),
    };
    this.emitThreadBeacon('session_end', state);
    this.knownThreads.delete(threadId);
  }

  private handleServerRequestResolved(params: Record<string, unknown>): void {
    const threadId = nonEmptyString(params['threadId']);
    const rpcRequestId = normalizeJsonRpcId(params['requestId']);

    for (const [vigilId, pending] of [...this.pendingRequests.entries()]) {
      if (threadId !== undefined && pending.threadId !== threadId) {
        continue;
      }
      if (rpcRequestId !== undefined && String(pending.rpcId) !== String(rpcRequestId)) {
        continue;
      }
      if (threadId === undefined && rpcRequestId === undefined) {
        continue;
      }
      pending.resolved = true;
      this.pendingRequests.delete(vigilId);
      this.options.onInteractionResolvedExternally?.(pending.vigilRequestId, pending.sessionId);
    }
  }

  private handleServerRequest(
    conn: ActiveConnection,
    method: string,
    rpcId: JsonRpcId,
    params: Record<string, unknown>,
  ): void {
    if (method === 'item/tool/requestUserInput') {
      void this.handleRequestUserInput(conn, rpcId, params);
      return;
    }
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      void this.handleRequestApproval(conn, method, rpcId, params);
      return;
    }

    this.writeMessage(conn, {
      jsonrpc: '2.0',
      id: rpcId,
      error: {
        code: -32601,
        message: `Method not supported: ${method}`,
      },
    });
  }

  private resolveThreadContext(params: Record<string, unknown>): {
    readonly threadId: string;
    readonly state: KnownThreadState;
    readonly cwd: string;
    readonly projectName: string;
  } {
    const threadId = nonEmptyString(params['threadId']) ?? 'unknown';
    const existing = this.knownThreads.get(threadId);
    const cwd = nonEmptyString(params['cwd']) ?? existing?.cwd ?? '';
    const sessionPath = existing?.sessionPath;
    const state: KnownThreadState = existing ?? {
      threadId,
      sessionId: toCodexAppSessionId(threadId),
      ...(cwd.length > 0 ? { cwd } : {}),
      ...(sessionPath !== undefined ? { sessionPath } : {}),
    };
    if (existing === undefined && threadId !== 'unknown') {
      this.knownThreads.set(threadId, state);
    }
    return {
      threadId,
      state,
      cwd,
      projectName: projectNameFromCwd(cwd, 'codex'),
    };
  }

  private async dispatchServerInteraction(
    conn: ActiveConnection,
    threadId: string,
    state: KnownThreadState,
    rpcId: JsonRpcId,
    promptMessage: string,
    buildRequest: (vigilRequestId: string, createdAt: number) => InteractionRequest,
    buildResult: (response: InteractionResponse) => Record<string, unknown>,
  ): Promise<void> {
    const vigilRequestId = `codex-rpc:${randomUUID()}`;
    const createdAt = this.now();

    const pending: PendingServerRequest = {
      vigilRequestId,
      rpcId,
      threadId,
      sessionId: state.sessionId,
      resolved: false,
    };
    this.pendingRequests.set(vigilRequestId, pending);

    this.emitThreadBeacon('ui_prompt_start', state, { promptMessage });

    let response: InteractionResponse;
    try {
      response = await this.options.onInteractionRequest(buildRequest(vigilRequestId, createdAt));
    } catch {
      response = { requestId: vigilRequestId, action: 'fallback_native', reason: 'error' };
    }

    if (pending.resolved || conn.closed || this.activeConnection !== conn) {
      return;
    }

    if (response.action === 'fallback_native' && isNativeDeferralReason(response.reason)) {
      if (
        response.reason === 'resolved_in_terminal' ||
        response.reason === 'superseded' ||
        response.reason === 'daemon_stopped'
      ) {
        pending.resolved = true;
        this.pendingRequests.delete(vigilRequestId);
      }
      // 前台退让或无 UI 订阅时交回 Codex Desktop 原生窗口处理，等待 `serverRequest/resolved`。
      return;
    }

    pending.resolved = true;
    this.pendingRequests.delete(vigilRequestId);

    this.writeMessage(conn, {
      jsonrpc: '2.0',
      id: rpcId,
      result: buildResult(response),
    });
    this.emitThreadBeacon('ui_prompt_end', state);
  }

  private async handleRequestUserInput(
    conn: ActiveConnection,
    rpcId: JsonRpcId,
    params: Record<string, unknown>,
  ): Promise<void> {
    const parsed = parseRequestUserInputQuestions(params['questions']);
    if (parsed.questions.length === 0) {
      this.writeMessage(conn, {
        jsonrpc: '2.0',
        id: rpcId,
        result: { answers: {} },
      });
      return;
    }

    const { threadId, state, cwd, projectName } = this.resolveThreadContext(params);
    const toolUseId = pickString(params, ['itemId', 'callId', 'turnId']);

    await this.dispatchServerInteraction(
      conn,
      threadId,
      state,
      rpcId,
      'Codex Desktop 正在等待你回答问题',
      (vigilRequestId, createdAt) => ({
        requestId: vigilRequestId,
        kind: 'question',
        agentType: CODEX_AGENT_TYPE,
        sessionId: state.sessionId,
        cwd,
        projectName,
        toolName: 'request_user_input',
        createdAt,
        expiresAt: this.requestTimeoutMs > 0 ? createdAt + this.requestTimeoutMs : 0,
        ...(toolUseId !== undefined ? { toolUseId } : {}),
        terminal: CODEX_DESKTOP_TERMINAL_HINT,
        questions: parsed.questions,
      }),
      (response) => ({
        answers:
          response.action === 'answer' ? buildUserInputAnswersPayload(parsed, response.answers) : {},
      }),
    );
  }

  private async handleRequestApproval(
    conn: ActiveConnection,
    method: string,
    rpcId: JsonRpcId,
    params: Record<string, unknown>,
  ): Promise<void> {
    const isCommand = method === 'item/commandExecution/requestApproval';
    const { threadId, state, cwd, projectName } = this.resolveThreadContext(params);
    const toolUseId = pickString(params, ['itemId', 'approvalId', 'callId']);
    const command = isCommand
      ? (extractCommandText(params) ?? 'command')
      : extractFileChangeSummary(params);
    const reason =
      pickString(params, ['reason', 'message']) ??
      (isCommand ? 'Codex Desktop 请求执行命令授权' : 'Codex Desktop 请求修改文件授权');

    await this.dispatchServerInteraction(
      conn,
      threadId,
      state,
      rpcId,
      reason,
      (vigilRequestId, createdAt) => ({
        requestId: vigilRequestId,
        kind: 'permission',
        agentType: CODEX_AGENT_TYPE,
        sessionId: state.sessionId,
        cwd,
        projectName,
        toolName: isCommand ? 'exec_command' : 'apply_patch',
        createdAt,
        expiresAt: this.requestTimeoutMs > 0 ? createdAt + this.requestTimeoutMs : 0,
        ...(toolUseId !== undefined ? { toolUseId } : {}),
        terminal: CODEX_DESKTOP_TERMINAL_HINT,
        command,
        reason,
      }),
      (response) => ({
        decision:
          response.action === 'allow'
            ? 'accept'
            : response.action === 'always_allow'
              ? 'acceptForSession'
              : 'decline',
      }),
    );
  }

  private resolvePendingForThread(threadId: string, notifyExternally: boolean): void {
    for (const [vigilId, pending] of [...this.pendingRequests.entries()]) {
      if (pending.threadId !== threadId) continue;
      pending.resolved = true;
      this.pendingRequests.delete(vigilId);
      if (notifyExternally) {
        this.options.onInteractionResolvedExternally?.(pending.vigilRequestId, pending.sessionId);
      }
    }
  }

  private clearPendingRequests(notifyExternally: boolean): void {
    for (const [vigilId, pending] of [...this.pendingRequests.entries()]) {
      pending.resolved = true;
      this.pendingRequests.delete(vigilId);
      if (notifyExternally) {
        this.options.onInteractionResolvedExternally?.(pending.vigilRequestId, pending.sessionId);
      }
    }
  }

  private emitThreadBeacon(
    kind: BeaconEvent['kind'],
    state: KnownThreadState,
    extra?: Partial<Pick<BeaconEvent, 'promptMessage' | 'stopReason'>>,
  ): void {
    this.options.onBeacon({
      kind,
      agentType: CODEX_AGENT_TYPE,
      sessionId: state.sessionId,
      ...(state.sessionPath !== undefined ? { sessionPath: state.sessionPath } : {}),
      ...(state.cwd !== undefined ? { cwd: state.cwd } : {}),
      terminal: CODEX_DESKTOP_TERMINAL_HINT,
      ts: this.now(),
      ...(extra?.promptMessage !== undefined ? { promptMessage: extra.promptMessage } : {}),
      ...(extra?.stopReason !== undefined ? { stopReason: extra.stopReason } : {}),
    });
  }
}
