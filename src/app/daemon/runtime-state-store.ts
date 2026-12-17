// ============================================================================
// Daemon 运行时轻量状态持久化（RuntimeStateStore）
//
// 职责：
// - 在 Daemon 重启间隙保留活跃会话的终端路由提示（tmuxPane / cmuxSurfaceId /
//   zellijPaneId / itermSessionId / tty 等）、标题、最近活跃时间与已关闭完成工作区记录；
// - 默认落盘 ~/.agentpulse/runtime-sessions.json（0o600 原子写入，2s 防抖）；
// - 超过 maxAgeMs（默认 30 分钟）的陈旧条目自动丢弃，JSON 损坏容错返回空状态。
// ============================================================================

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { TerminalRoutingHint } from '../../ports/index.js';

export const DEFAULT_RUNTIME_STATE_MAX_AGE_MS = 30 * 60 * 1000;
export const DEFAULT_RUNTIME_STATE_DEBOUNCE_MS = 2_000;

export interface PersistedRuntimeSessionEntry {
  readonly terminal?: TerminalRoutingHint;
  readonly title?: string;
  readonly lastActivityAt: number;
  readonly source: string;
  readonly cwd?: string;
}

export interface RuntimeStateSnapshot {
  readonly version: 1;
  readonly savedAt: number;
  readonly sessions: Record<string, PersistedRuntimeSessionEntry>;
  readonly dismissedCompletedWorkspaces: Record<string, number>;
  readonly pinnedWorkspaceIds?: readonly string[];
}

export interface RuntimeStateInput {
  readonly version?: 1;
  readonly savedAt?: number;
  readonly sessions: Readonly<Record<string, PersistedRuntimeSessionEntry>>;
  readonly dismissedCompletedWorkspaces: Readonly<Record<string, number>>;
  readonly pinnedWorkspaceIds?: readonly string[];
}

export interface RuntimeStateStoreOptions {
  readonly filePath?: string;
  readonly debounceMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

export function defaultRuntimeStatePath(homeDir = homedir()): string {
  return join(homeDir, '.agentpulse', 'runtime-sessions.json');
}

function emptyRuntimeStateSnapshot(): RuntimeStateSnapshot {
  return {
    version: 1,
    savedAt: 0,
    sessions: {},
    dismissedCompletedWorkspaces: {},
  };
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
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

function sanitizePinnedWorkspaceIds(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of raw) {
    const clean = nonEmptyString(entry);
    if (clean === undefined || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    ids.push(clean);
  }
  return ids.length > 0 ? ids : undefined;
}

function sanitizeTerminalHint(raw: unknown): TerminalRoutingHint | undefined {
  const src = asPlainObject(raw);
  if (src === undefined) return undefined;

  const termProgram = nonEmptyString(src.termProgram);
  const termBundleId = nonEmptyString(src.termBundleId);
  const tty = nonEmptyString(src.tty);
  const tmuxPane = nonEmptyString(src.tmuxPane);
  const tmuxClientTty = nonEmptyString(src.tmuxClientTty);
  const itermSessionId = nonEmptyString(src.itermSessionId);
  const weztermPane = nonEmptyString(src.weztermPane);
  const kittyWindowId = nonEmptyString(src.kittyWindowId);
  const zellijPaneId = nonEmptyString(src.zellijPaneId);
  const cmuxSurfaceId = nonEmptyString(src.cmuxSurfaceId);
  const hostPid =
    typeof src.hostPid === 'number' && Number.isFinite(src.hostPid) && src.hostPid > 0
      ? src.hostPid
      : undefined;

  const hasAny =
    termProgram !== undefined ||
    termBundleId !== undefined ||
    tty !== undefined ||
    tmuxPane !== undefined ||
    tmuxClientTty !== undefined ||
    itermSessionId !== undefined ||
    weztermPane !== undefined ||
    kittyWindowId !== undefined ||
    zellijPaneId !== undefined ||
    cmuxSurfaceId !== undefined ||
    hostPid !== undefined;

  if (!hasAny) return undefined;

  return {
    ...(termProgram === undefined ? {} : { termProgram }),
    ...(termBundleId === undefined ? {} : { termBundleId }),
    ...(tty === undefined ? {} : { tty }),
    ...(tmuxPane === undefined ? {} : { tmuxPane }),
    ...(tmuxClientTty === undefined ? {} : { tmuxClientTty }),
    ...(itermSessionId === undefined ? {} : { itermSessionId }),
    ...(weztermPane === undefined ? {} : { weztermPane }),
    ...(kittyWindowId === undefined ? {} : { kittyWindowId }),
    ...(zellijPaneId === undefined ? {} : { zellijPaneId }),
    ...(cmuxSurfaceId === undefined ? {} : { cmuxSurfaceId }),
    ...(hostPid === undefined ? {} : { hostPid }),
  };
}

function sanitizeSessionEntry(raw: unknown): PersistedRuntimeSessionEntry | undefined {
  const obj = asPlainObject(raw);
  if (obj === undefined) return undefined;

  const source = nonEmptyString(obj.source);
  const lastActivityAt = obj.lastActivityAt;
  if (
    source === undefined ||
    typeof lastActivityAt !== 'number' ||
    !Number.isFinite(lastActivityAt)
  ) {
    return undefined;
  }

  const terminal = sanitizeTerminalHint(obj.terminal);
  const title = nonEmptyString(obj.title);
  const cwd = nonEmptyString(obj.cwd);

  return {
    source,
    lastActivityAt,
    ...(terminal === undefined ? {} : { terminal }),
    ...(title === undefined ? {} : { title }),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

export class RuntimeStateStore {
  readonly filePath: string;

  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;

  private saveTimer: NodeJS.Timeout | null = null;
  private pendingSnapshot: RuntimeStateSnapshot | undefined;

  constructor(options: RuntimeStateStoreOptions = {}) {
    this.filePath = options.filePath ?? defaultRuntimeStatePath();
    const rawDebounce = options.debounceMs ?? DEFAULT_RUNTIME_STATE_DEBOUNCE_MS;
    this.debounceMs = Number.isFinite(rawDebounce) && rawDebounce >= 0 ? rawDebounce : DEFAULT_RUNTIME_STATE_DEBOUNCE_MS;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
  }

  /**
   * 调度一次防抖持久化（默认 2s）。多次连续调用会合并为最后一次快照。
   */
  scheduleSave(snapshot: RuntimeStateInput): void {
    this.pendingSnapshot = this.normalizeInput(snapshot);
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const timer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSave();
    }, this.debounceMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.saveTimer = timer;
  }

  /**
   * 立即同步刷盘（Daemon 退出或测试验证前调用）。若传入快照则先更新待写快照再落盘。
   */
  flushSave(snapshotOverride?: RuntimeStateInput): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (snapshotOverride !== undefined) {
      this.pendingSnapshot = this.normalizeInput(snapshotOverride);
    }
    const snapshot = this.pendingSnapshot;
    if (snapshot === undefined) {
      return;
    }
    this.pendingSnapshot = undefined;
    this.writeAtomicallySync(snapshot);
  }

  /**
   * 取消挂起的防抖定时器而不写入磁盘（清理资源用）。
   */
  dispose(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.pendingSnapshot = undefined;
  }

  /**
   * 读取持久化状态并过滤掉超过 `maxAgeMs`（默认 30 分钟）的过期条目。
   * 文件不存在、JSON 损坏或结构非法时一律容错返回空状态，绝不抛出异常。
   */
  loadFresh(maxAgeMs = DEFAULT_RUNTIME_STATE_MAX_AGE_MS): RuntimeStateSnapshot {
    let rawText: string;
    try {
      rawText = readFileSync(this.filePath, 'utf8');
    } catch {
      return emptyRuntimeStateSnapshot();
    }

    let parsedUnknown: unknown;
    try {
      parsedUnknown = JSON.parse(rawText);
    } catch {
      return emptyRuntimeStateSnapshot();
    }

    const root = asPlainObject(parsedUnknown);
    if (root === undefined || root.version !== 1) {
      return emptyRuntimeStateSnapshot();
    }

    const nowMs = this.now();
    const effectiveMaxAge = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : DEFAULT_RUNTIME_STATE_MAX_AGE_MS;

    const sessions: Record<string, PersistedRuntimeSessionEntry> = {};
    const rawSessions = asPlainObject(root.sessions);
    if (rawSessions !== undefined) {
      for (const [sessionKey, rawEntry] of Object.entries(rawSessions)) {
        const entry = sanitizeSessionEntry(rawEntry);
        if (entry === undefined) continue;
        if (nowMs - entry.lastActivityAt > effectiveMaxAge) continue;
        sessions[sessionKey] = entry;
      }
    }

    const dismissedCompletedWorkspaces: Record<string, number> = {};
    const rawDismissed = asPlainObject(root.dismissedCompletedWorkspaces);
    if (rawDismissed !== undefined) {
      for (const [wsId, rawTs] of Object.entries(rawDismissed)) {
        if (typeof rawTs !== 'number' || !Number.isFinite(rawTs)) continue;
        if (nowMs - rawTs > effectiveMaxAge) continue;
        dismissedCompletedWorkspaces[wsId] = rawTs;
      }
    }

    const pinnedWorkspaceIds = sanitizePinnedWorkspaceIds(root.pinnedWorkspaceIds);

    const savedAt =
      typeof root.savedAt === 'number' && Number.isFinite(root.savedAt) ? root.savedAt : 0;

    return {
      version: 1,
      savedAt,
      sessions,
      dismissedCompletedWorkspaces,
      ...(pinnedWorkspaceIds === undefined ? {} : { pinnedWorkspaceIds }),
    };
  }

  private normalizeInput(input: RuntimeStateInput): RuntimeStateSnapshot {
    const sessions: Record<string, PersistedRuntimeSessionEntry> = {};
    for (const [key, entry] of Object.entries(input.sessions)) {
      const sanitized = sanitizeSessionEntry(entry);
      if (sanitized !== undefined) {
        sessions[key] = sanitized;
      }
    }

    const dismissedCompletedWorkspaces: Record<string, number> = {};
    for (const [wsId, ts] of Object.entries(input.dismissedCompletedWorkspaces)) {
      if (typeof ts === 'number' && Number.isFinite(ts)) {
        dismissedCompletedWorkspaces[wsId] = ts;
      }
    }

    const pinnedWorkspaceIds = sanitizePinnedWorkspaceIds(input.pinnedWorkspaceIds);

    const savedAt =
      typeof input.savedAt === 'number' && Number.isFinite(input.savedAt)
        ? input.savedAt
        : this.now();

    return {
      version: 1,
      savedAt,
      sessions,
      dismissedCompletedWorkspaces,
      ...(pinnedWorkspaceIds === undefined ? {} : { pinnedWorkspaceIds }),
    };
  }

  private writeAtomicallySync(snapshot: RuntimeStateSnapshot): void {
    const dir = dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, this.filePath);
      chmodSync(this.filePath, 0o600);
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* 忽略临时文件清理失败 */
      }
      this.onError?.(error);
    }
  }
}
