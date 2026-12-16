// ============================================================================
// HygieneSnoozeStore — 会话上下文卫生抑制状态持久化适配器
//
// 职责：
// - 持久化每会话的 `SessionHygieneSuppressionInput`（`session` / `false_positive` /
//   `cooldown` 以及每会话 1 次上限的 `completionPeekShownCount`）；
// - 默认落盘 `~/.agentpulse/hygiene-snooze.json`（0o600 原子写入，JSON 损坏容错）；
// - 自动裁剪超过 14 天（`DEFAULT_HYGIENE_SNOOZE_MAX_AGE_MS`）的过期条目；
// - VITEST / test 环境下未显式指定 `filePath` / `homeDir` 时自动隔离为纯内存模式。
// ============================================================================

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SessionHygieneSuppressionInput } from '../../domain/types.js';
import type { HygieneSnoozeStorePort } from '../../ports/index.js';

export const DEFAULT_HYGIENE_SNOOZE_MAX_AGE_MS = 14 * 86_400_000;

export interface HygieneSnoozeStoreOptions {
  readonly filePath?: string;
  readonly homeDir?: string;
  readonly memoryOnly?: boolean;
  readonly maxAgeMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

interface PersistedHygieneSnoozePayload {
  readonly version: 1;
  readonly savedAt: number;
  readonly entries: Record<string, SessionHygieneSuppressionInput>;
}

export function defaultHygieneSnoozePath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'hygiene-snooze.json');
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

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isSuppressionMode(
  value: unknown,
): value is SessionHygieneSuppressionInput['mode'] {
  return value === 'session' || value === 'false_positive' || value === 'cooldown';
}

function sanitizeSuppressionEntry(raw: unknown): SessionHygieneSuppressionInput | undefined {
  const obj = asPlainObject(raw);
  if (obj === undefined) {
    return undefined;
  }
  if (!isSuppressionMode(obj.mode)) {
    return undefined;
  }
  const suppressedAt = optionalFiniteNumber(obj.suppressedAt);
  const suppressedAtTurn = optionalFiniteNumber(obj.suppressedAtTurn);
  if (suppressedAt === undefined || suppressedAtTurn === undefined) {
    return undefined;
  }

  const suppressedContextRatio = optionalFiniteNumber(obj.suppressedContextRatio);
  const untilTurn = optionalFiniteNumber(obj.untilTurn);
  const untilTs = optionalFiniteNumber(obj.untilTs);
  const compactionCountAtSuppression = optionalFiniteNumber(obj.compactionCountAtSuppression);
  const completionPeekShownCount = optionalFiniteNumber(obj.completionPeekShownCount);

  return {
    mode: obj.mode,
    suppressedAt,
    suppressedAtTurn: Math.max(0, Math.trunc(suppressedAtTurn)),
    ...(suppressedContextRatio !== undefined ? { suppressedContextRatio } : {}),
    ...(untilTurn !== undefined ? { untilTurn: Math.max(0, Math.trunc(untilTurn)) } : {}),
    ...(untilTs !== undefined ? { untilTs } : {}),
    ...(compactionCountAtSuppression !== undefined
      ? { compactionCountAtSuppression: Math.max(0, Math.trunc(compactionCountAtSuppression)) }
      : {}),
    ...(completionPeekShownCount !== undefined
      ? { completionPeekShownCount: Math.max(0, Math.trunc(completionPeekShownCount)) }
      : {}),
  };
}

export class HygieneSnoozeStore implements HygieneSnoozeStorePort {
  readonly filePath: string | undefined;
  private readonly memoryOnly: boolean;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private readonly entries = new Map<string, SessionHygieneSuppressionInput>();

  constructor(options: HygieneSnoozeStoreOptions = {}) {
    const explicitFilePath = nonEmptyString(options.filePath);
    const explicitHomeDir = nonEmptyString(options.homeDir);
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    this.memoryOnly =
      options.memoryOnly === true ||
      (explicitFilePath === undefined && explicitHomeDir === undefined && isTestEnv);
    this.filePath = this.memoryOnly
      ? undefined
      : (explicitFilePath ?? defaultHygieneSnoozePath(explicitHomeDir));
    this.maxAgeMs =
      typeof options.maxAgeMs === 'number' &&
      Number.isFinite(options.maxAgeMs) &&
      options.maxAgeMs >= 0
        ? options.maxAgeMs
        : DEFAULT_HYGIENE_SNOOZE_MAX_AGE_MS;
    this.now = options.now ?? (() => Date.now());
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }

    if (!this.memoryOnly && this.filePath !== undefined) {
      this.loadFromDisk(this.filePath);
    }
  }

  get(sessionId: string): SessionHygieneSuppressionInput | undefined {
    const cleanId = nonEmptyString(sessionId);
    if (cleanId === undefined) {
      return undefined;
    }
    this.pruneExpired();
    return this.entries.get(cleanId);
  }

  getMap(): ReadonlyMap<string, SessionHygieneSuppressionInput> {
    this.pruneExpired();
    return new Map(this.entries);
  }

  setSnooze(
    sessionId: string,
    input: Omit<SessionHygieneSuppressionInput, 'suppressedAt'> & {
      readonly suppressedAt?: number;
    },
  ): SessionHygieneSuppressionInput {
    const cleanId = nonEmptyString(sessionId) ?? sessionId;
    const nowMs = this.now();
    const existing = this.entries.get(cleanId);
    const completionPeekShownCount =
      input.completionPeekShownCount ?? existing?.completionPeekShownCount;
    const sanitized = sanitizeSuppressionEntry({
      ...input,
      suppressedAt: input.suppressedAt ?? nowMs,
      ...(completionPeekShownCount !== undefined ? { completionPeekShownCount } : {}),
    });
    const nextEntry: SessionHygieneSuppressionInput = sanitized ?? {
      mode: input.mode,
      suppressedAt: input.suppressedAt ?? nowMs,
      suppressedAtTurn: Math.max(0, Math.trunc(input.suppressedAtTurn)),
      ...(completionPeekShownCount !== undefined ? { completionPeekShownCount } : {}),
    };
    if (cleanId.length > 0) {
      this.entries.set(cleanId, nextEntry);
      this.pruneExpired(nowMs);
      this.persistIfEnabled(nowMs);
    }
    return nextEntry;
  }

  recordCompletionPeekShown(
    sessionId: string,
    context?: {
      readonly turnCount?: number;
      readonly compactionCount?: number;
      readonly contextFillRatio?: number;
    },
  ): SessionHygieneSuppressionInput {
    const cleanId = nonEmptyString(sessionId) ?? sessionId;
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const existing = cleanId.length > 0 ? this.entries.get(cleanId) : undefined;
    const nextCount = (existing?.completionPeekShownCount ?? 0) + 1;
    const nextEntry: SessionHygieneSuppressionInput =
      existing !== undefined
        ? {
            ...existing,
            completionPeekShownCount: nextCount,
          }
        : {
            mode: 'cooldown',
            suppressedAt: nowMs,
            suppressedAtTurn:
              context?.turnCount !== undefined && Number.isFinite(context.turnCount)
                ? Math.max(0, Math.trunc(context.turnCount))
                : 0,
            ...(context?.contextFillRatio !== undefined && Number.isFinite(context.contextFillRatio)
              ? { suppressedContextRatio: context.contextFillRatio }
              : {}),
            ...(context?.compactionCount !== undefined && Number.isFinite(context.compactionCount)
              ? { compactionCountAtSuppression: Math.max(0, Math.trunc(context.compactionCount)) }
              : {}),
            completionPeekShownCount: nextCount,
          };

    if (cleanId.length > 0) {
      this.entries.set(cleanId, nextEntry);
      this.persistIfEnabled(nowMs);
    }
    return nextEntry;
  }

  clear(sessionId: string): boolean {
    const cleanId = nonEmptyString(sessionId);
    if (cleanId === undefined) {
      return false;
    }
    const deleted = this.entries.delete(cleanId);
    if (deleted) {
      const nowMs = this.now();
      this.pruneExpired(nowMs);
      this.persistIfEnabled(nowMs);
    }
    return deleted;
  }

  private pruneExpired(nowMs = this.now()): boolean {
    let changed = false;
    for (const [sessionId, entry] of this.entries.entries()) {
      if (nowMs - entry.suppressedAt > this.maxAgeMs) {
        this.entries.delete(sessionId);
        changed = true;
      }
    }
    return changed;
  }

  private loadFromDisk(filePath: string): void {
    try {
      if (!existsSync(filePath)) {
        return;
      }
      const rawText = readFileSync(filePath, 'utf8');
      const parsedUnknown = JSON.parse(rawText) as unknown;
      const root = asPlainObject(parsedUnknown);
      if (root === undefined || root.version !== 1) {
        return;
      }
      const rawEntries = asPlainObject(root.entries);
      if (rawEntries === undefined) {
        return;
      }
      const nowMs = this.now();
      for (const [sessionId, rawEntry] of Object.entries(rawEntries)) {
        const cleanId = nonEmptyString(sessionId);
        if (cleanId === undefined) {
          continue;
        }
        const sanitized = sanitizeSuppressionEntry(rawEntry);
        if (sanitized === undefined) {
          continue;
        }
        if (nowMs - sanitized.suppressedAt > this.maxAgeMs) {
          continue;
        }
        this.entries.set(cleanId, sanitized);
      }
    } catch (error) {
      this.onError?.(error);
    }
  }

  private persistIfEnabled(nowMs: number): void {
    if (this.memoryOnly || this.filePath === undefined) {
      return;
    }
    const entriesObj: Record<string, SessionHygieneSuppressionInput> = {};
    for (const [sessionId, entry] of this.entries.entries()) {
      entriesObj[sessionId] = entry;
    }
    const payload: PersistedHygieneSnoozePayload = {
      version: 1,
      savedAt: nowMs,
      entries: entriesObj,
    };
    const dir = dirname(this.filePath);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        /* 忽略权限设置失败 */
      }
      renameSync(tmpPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        /* 忽略权限设置失败 */
      }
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
