// ============================================================================
// FsAutoCompactStateStore — `~/.agentpulse/auto-compact-state.json` 跨进程状态账本
//
// 实现 `AutoCompactStateStorePort`：
// - 与 `extensions/pi/agent-pulse-beacon.ts` 共享相同磁盘格式：
//   `{ schemaVersion: 1, sessions: Record<string, SessionAutoCompactStatus> }`；
// - 支持按 `updatedAt` LRU 最多保留 256 条 + 14 天 TTL 过期清理；
// - 基于 `mtimeMs` 自动感知其它短生命周期进程（如 `pi -p`）写入的最新状态；
// - VITEST / test 环境下未显式传 `homeDir` / `filePath` 时自动隔离为纯内存模式。
// ============================================================================

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type {
  AutoCompactCircuitReason,
  AutoCompactCircuitState,
  SessionAutoCompactStatus,
} from '../../domain/types.js';
import type { AutoCompactStateStorePort } from '../../ports/context-policy.js';
import { writeTextFileAtomicSync } from '../shared/surgical-config-editor.js';

export const MAX_AUTO_COMPACT_STATE_ENTRIES = 256;
export const DEFAULT_AUTO_COMPACT_STATE_TTL_MS = 14 * 86_400_000;

export interface FsAutoCompactStateStoreOptions {
  readonly filePath?: string;
  readonly homeDir?: string;
  readonly memoryOnly?: boolean;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

interface PersistedAutoCompactStateFile {
  readonly schemaVersion: 1;
  readonly sessions: Record<string, SessionAutoCompactStatus>;
}

const VALID_CIRCUIT_STATES: ReadonlySet<AutoCompactCircuitState> = new Set([
  'armed',
  'cooldown',
  'backoff',
  'circuit_broken',
]);

const VALID_CIRCUIT_REASONS: ReadonlySet<AutoCompactCircuitReason> = new Set([
  'floor_saturated',
  'repeated_failure',
]);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function optionalNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function optionalFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

export function sanitizeSessionAutoCompactStatus(
  rawSessionId: string,
  rawValue: unknown,
): SessionAutoCompactStatus | undefined {
  const obj = asPlainObject(rawValue);
  if (obj === undefined) return undefined;

  const sessionId = nonEmptyString(obj.sessionId) ?? nonEmptyString(rawSessionId);
  if (sessionId === undefined) return undefined;

  const rawCircuitState = nonEmptyString(obj.circuitState);
  const circuitState: AutoCompactCircuitState =
    rawCircuitState !== undefined &&
    VALID_CIRCUIT_STATES.has(rawCircuitState as AutoCompactCircuitState)
      ? (rawCircuitState as AutoCompactCircuitState)
      : 'armed';

  const rawReason = nonEmptyString(obj.circuitReason);
  const circuitReason =
    rawReason !== undefined && VALID_CIRCUIT_REASONS.has(rawReason as AutoCompactCircuitReason)
      ? (rawReason as AutoCompactCircuitReason)
      : undefined;

  const circuitBroken =
    typeof obj.circuitBroken === 'boolean'
      ? obj.circuitBroken
      : circuitState === 'circuit_broken';

  const updatedAt = optionalFiniteNumber(obj.updatedAt) ?? 0;
  const attemptCount = optionalNonNegativeInt(obj.attemptCount) ?? 0;
  const consecutiveLowYieldCount = optionalNonNegativeInt(obj.consecutiveLowYieldCount) ?? 0;
  const consecutiveFailureCount = optionalNonNegativeInt(obj.consecutiveFailureCount) ?? 0;
  const currentTurnIndex = optionalNonNegativeInt(obj.currentTurnIndex) ?? 0;
  const lastAttemptTurnIndex = optionalNonNegativeInt(obj.lastAttemptTurnIndex);
  const lastAttemptAt = optionalFiniteNumber(obj.lastAttemptAt);
  const lastSucceededAt = optionalFiniteNumber(obj.lastSucceededAt);
  const lastTokensBefore = optionalNonNegativeInt(obj.lastTokensBefore);
  const lastTokensAfter = optionalNonNegativeInt(obj.lastTokensAfter);
  const lastThresholdTokens = optionalNonNegativeInt(obj.lastThresholdTokens);
  const backoffUntilTurn = optionalNonNegativeInt(obj.backoffUntilTurn);

  return {
    sessionId,
    circuitState: circuitBroken ? 'circuit_broken' : circuitState,
    ...(circuitReason === undefined ? {} : { circuitReason }),
    circuitBroken,
    attemptCount,
    consecutiveLowYieldCount,
    consecutiveFailureCount,
    currentTurnIndex,
    ...(lastAttemptTurnIndex === undefined ? {} : { lastAttemptTurnIndex }),
    ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
    ...(lastSucceededAt === undefined ? {} : { lastSucceededAt }),
    ...(lastTokensBefore === undefined ? {} : { lastTokensBefore }),
    ...(lastTokensAfter === undefined ? {} : { lastTokensAfter }),
    ...(lastThresholdTokens === undefined ? {} : { lastThresholdTokens }),
    ...(backoffUntilTurn === undefined ? {} : { backoffUntilTurn }),
    updatedAt,
  };
}

export function defaultAutoCompactStatePath(homeDir?: string): string {
  const trimmedHome = nonEmptyString(homeDir);
  return join(trimmedHome ?? homedir(), '.agentpulse', 'auto-compact-state.json');
}

export class FsAutoCompactStateStore implements AutoCompactStateStorePort {
  readonly filePath: string;
  readonly memoryOnly: boolean;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private readonly sessions = new Map<string, SessionAutoCompactStatus>();
  private cachedMtimeMs: number | undefined;

  constructor(options: FsAutoCompactStateStoreOptions = {}) {
    const explicitFilePath = nonEmptyString(options.filePath);
    const explicitHomeDir = nonEmptyString(options.homeDir);
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    this.memoryOnly =
      options.memoryOnly === true ||
      (explicitFilePath === undefined && explicitHomeDir === undefined && isTestEnv);
    this.filePath = explicitFilePath ?? defaultAutoCompactStatePath(explicitHomeDir);
    this.maxEntries =
      typeof options.maxEntries === 'number' &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : MAX_AUTO_COMPACT_STATE_ENTRIES;
    this.ttlMs =
      typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
        ? options.ttlMs
        : DEFAULT_AUTO_COMPACT_STATE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }

    if (!this.memoryOnly) {
      this.syncFromDiskIfChanged(true);
    }
  }

  getSessionStatus(sessionId: string): SessionAutoCompactStatus | undefined {
    const cleanId = nonEmptyString(sessionId);
    if (cleanId === undefined) return undefined;
    if (!this.memoryOnly) {
      this.syncFromDiskIfChanged(false);
    }
    const status = this.sessions.get(cleanId);
    if (status === undefined) return undefined;
    const nowMs = this.now();
    if (nowMs - status.updatedAt > this.ttlMs) {
      this.sessions.delete(cleanId);
      if (!this.memoryOnly) {
        this.persistToDisk();
      }
      return undefined;
    }
    return status;
  }

  getAllSessionStatuses(): ReadonlyMap<string, SessionAutoCompactStatus> {
    if (!this.memoryOnly) {
      this.syncFromDiskIfChanged(false);
    }
    this.applyRetentionInMemory(this.now());
    return new Map(this.sessions);
  }

  saveSessionStatus(status: SessionAutoCompactStatus): void {
    const sanitized = sanitizeSessionAutoCompactStatus(status.sessionId, status);
    if (sanitized === undefined) return;
    if (!this.memoryOnly) {
      this.syncFromDiskIfChanged(false);
    }
    const nowMs = this.now();
    const stamped: SessionAutoCompactStatus =
      sanitized.updatedAt > 0 ? sanitized : { ...sanitized, updatedAt: nowMs };
    this.sessions.set(stamped.sessionId, stamped);
    this.applyRetentionInMemory(nowMs);
    if (!this.memoryOnly) {
      this.persistToDisk();
    }
  }

  clearSessionStatus(sessionId: string): boolean {
    const cleanId = nonEmptyString(sessionId);
    if (cleanId === undefined) return false;
    if (!this.memoryOnly) {
      this.syncFromDiskIfChanged(false);
    }
    const deleted = this.sessions.delete(cleanId);
    if (deleted && !this.memoryOnly) {
      this.persistToDisk();
    }
    return deleted;
  }

  pruneExpired(nowMs = this.now()): number {
    if (!this.memoryOnly) {
      this.syncFromDiskIfChanged(false);
    }
    const removed = this.applyRetentionInMemory(nowMs);
    if (removed > 0 && !this.memoryOnly) {
      this.persistToDisk();
    }
    return removed;
  }

  private applyRetentionInMemory(nowMs: number): number {
    let removed = 0;
    for (const [sid, entry] of this.sessions.entries()) {
      if (nowMs - entry.updatedAt > this.ttlMs) {
        this.sessions.delete(sid);
        removed += 1;
      }
    }

    if (this.sessions.size > this.maxEntries) {
      const sorted = [...this.sessions.entries()].sort(
        (left, right) => right[1].updatedAt - left[1].updatedAt || left[0].localeCompare(right[0]),
      );
      this.sessions.clear();
      for (let i = 0; i < sorted.length; i += 1) {
        const [sid, entry] = sorted[i]!;
        if (i < this.maxEntries) {
          this.sessions.set(sid, entry);
        } else {
          removed += 1;
        }
      }
    }
    return removed;
  }

  private syncFromDiskIfChanged(force: boolean): void {
    let mtimeMs: number | undefined;
    try {
      mtimeMs = statSync(this.filePath).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.cachedMtimeMs !== undefined || force) {
          this.cachedMtimeMs = undefined;
          this.sessions.clear();
        }
        return;
      }
      this.onError?.(error);
      return;
    }

    if (!force && this.cachedMtimeMs === mtimeMs) {
      return;
    }

    try {
      const raw = readFileSync(this.filePath, 'utf8');
      this.sessions.clear();
      if (raw.trim().length > 0) {
        const parsed = asPlainObject(JSON.parse(raw) as unknown);
        const rawSessions = parsed?.schemaVersion === 1 ? asPlainObject(parsed.sessions) : undefined;
        if (rawSessions !== undefined) {
          for (const [key, val] of Object.entries(rawSessions)) {
            const sanitized = sanitizeSessionAutoCompactStatus(key, val);
            if (sanitized !== undefined) {
              this.sessions.set(sanitized.sessionId, sanitized);
            }
          }
        }
      }
      this.cachedMtimeMs = mtimeMs;
    } catch (error) {
      this.onError?.(error);
      this.sessions.clear();
      this.cachedMtimeMs = mtimeMs;
    }
  }

  private persistToDisk(): void {
    const sessionsObj: Record<string, SessionAutoCompactStatus> = {};
    for (const [sid, entry] of this.sessions.entries()) {
      sessionsObj[sid] = entry;
    }
    const payloadObj: PersistedAutoCompactStateFile = {
      schemaVersion: 1,
      sessions: sessionsObj,
    };
    const payload = `${JSON.stringify(payloadObj, null, 2)}\n`;
    try {
      writeTextFileAtomicSync(this.filePath, payload, {
        defaultMode: 0o600,
        dirMode: 0o700,
      });
      try {
        this.cachedMtimeMs = statSync(this.filePath).mtimeMs;
      } catch {
        this.cachedMtimeMs = undefined;
      }
    } catch (error) {
      this.onError?.(error);
    }
  }
}
