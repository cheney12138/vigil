// ============================================================================
// FsKeepaliveAuditStore — `~/.agentpulse/cache-keepalive-audit.jsonl` 持久化审计账本
//
// 实现 `CacheKeepaliveAuditStorePort`：
// - JSONL append-only（目录 0o700、文件 0o600）；
// - 启动时容错回放，损坏行直接跳过；
// - 内存最多保留 2000 条，超限滚动裁剪并原子重写文件；
// - 去重：id 去重 + 同 (sessionId, outcome) 2s 内去重 + `skipped` 同 (sessionId, guardReason) 5m 节流；
// - VITEST / test 环境下未显式传 `homeDir` / `filePath` 时自动隔离为纯内存模式。
// ============================================================================

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  buildCacheKeepaliveAuditSnapshot,
  clipCacheKeepaliveErrorMessage,
} from '../../domain/cache-warmth.js';
import type {
  CacheKeepaliveAuditOutcome,
  CacheKeepaliveAuditRecord,
  CacheKeepaliveAuditSnapshot,
  CacheKeepaliveCapability,
  CacheKeepaliveGuardReason,
} from '../../domain/types.js';
import type { CacheKeepaliveAuditStorePort } from '../../ports/cache-keepalive.js';
import { writeTextFileAtomicSync } from '../shared/surgical-config-editor.js';

export const MAX_CACHE_KEEPALIVE_AUDIT_RECORDS = 2_000;
export const CACHE_KEEPALIVE_AUDIT_DEDUPE_WINDOW_MS = 2_000;
export const CACHE_KEEPALIVE_AUDIT_SKIP_THROTTLE_MS = 5 * 60_000;

export interface FsKeepaliveAuditStoreOptions {
  readonly filePath?: string;
  readonly homeDir?: string;
  readonly memoryOnly?: boolean;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

const VALID_CAPABILITIES: ReadonlySet<string> = new Set([
  'native_silent',
  'native_turn',
  'alert_only',
]);

const VALID_OUTCOMES: ReadonlySet<string> = new Set([
  'hit',
  'dispatched',
  'miss_cold',
  'skipped',
  'failed',
]);

const VALID_GUARD_REASONS: ReadonlySet<string> = new Set([
  'disabled',
  'unsupported_agent',
  'sidecar_unavailable',
  'small_context',
  'no_cache_support',
  'cost_unprofitable',
  'long_ttl_exempt',
  'short_ttl_exempt',
  'subagent_exempt',
  'headless_exempt',
  'session_running',
  'pending_interaction',
  'already_cold',
  'max_pings_reached',
  'host_sleeping',
  'host_screen_locked',
  'host_low_power',
  'host_on_battery',
  'concurrency_cap',
  'session_paused',
]);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function optionalNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

export function defaultKeepaliveAuditPath(homeDir?: string): string {
  const trimmedHome = nonEmptyString(homeDir);
  return join(trimmedHome ?? homedir(), '.agentpulse', 'cache-keepalive-audit.jsonl');
}

export function sanitizeCacheKeepaliveAuditRecord(
  raw: unknown,
): CacheKeepaliveAuditRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const id = nonEmptyString(obj.id);
  const sessionId = nonEmptyString(obj.sessionId);
  const agentType = nonEmptyString(obj.agentType);
  const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : undefined;
  const capability = nonEmptyString(obj.capability);
  const outcome = nonEmptyString(obj.outcome);
  if (
    id === undefined ||
    sessionId === undefined ||
    agentType === undefined ||
    ts === undefined ||
    capability === undefined ||
    !VALID_CAPABILITIES.has(capability) ||
    outcome === undefined ||
    !VALID_OUTCOMES.has(outcome)
  ) {
    return undefined;
  }

  const projectName = nonEmptyString(obj.projectName);
  const model = nonEmptyString(obj.model);
  const provider = nonEmptyString(obj.provider);
  const contextTokens = optionalNonNegativeInt(obj.contextTokens);
  const cacheReadTokens = optionalNonNegativeInt(obj.cacheReadTokens);
  const uncachedInputTokens = optionalNonNegativeInt(obj.uncachedInputTokens);
  const estimatedReadRatio = optionalNonNegativeNumber(obj.estimatedReadRatio);
  const estimatedSavedTokens = optionalNonNegativeInt(obj.estimatedSavedTokens);
  const pingIndex = optionalNonNegativeInt(obj.pingIndex);
  const maxPings = optionalNonNegativeInt(obj.maxPings);
  const guardReasonRaw = nonEmptyString(obj.guardReason);
  const guardReason =
    guardReasonRaw !== undefined && VALID_GUARD_REASONS.has(guardReasonRaw)
      ? (guardReasonRaw as CacheKeepaliveGuardReason)
      : undefined;
  const errorMessage = clipCacheKeepaliveErrorMessage(
    typeof obj.errorMessage === 'string' ? obj.errorMessage : undefined,
  );

  return {
    id,
    ts,
    sessionId,
    agentType,
    ...(projectName === undefined ? {} : { projectName }),
    ...(model === undefined ? {} : { model }),
    ...(provider === undefined ? {} : { provider }),
    capability: capability as CacheKeepaliveCapability,
    outcome: outcome as CacheKeepaliveAuditOutcome,
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(uncachedInputTokens === undefined ? {} : { uncachedInputTokens }),
    ...(estimatedReadRatio === undefined ? {} : { estimatedReadRatio }),
    ...(estimatedSavedTokens === undefined ? {} : { estimatedSavedTokens }),
    ...(pingIndex === undefined ? {} : { pingIndex }),
    ...(maxPings === undefined ? {} : { maxPings }),
    ...(guardReason === undefined ? {} : { guardReason }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

export class FsKeepaliveAuditStore implements CacheKeepaliveAuditStorePort {
  readonly filePath: string;
  readonly memoryOnly: boolean;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private records: CacheKeepaliveAuditRecord[] = [];
  private readonly seenIds = new Set<string>();

  constructor(options: FsKeepaliveAuditStoreOptions = {}) {
    const explicitFilePath = nonEmptyString(options.filePath);
    const explicitHomeDir = nonEmptyString(options.homeDir);
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    this.memoryOnly =
      options.memoryOnly === true ||
      (explicitFilePath === undefined && explicitHomeDir === undefined && isTestEnv);
    this.filePath = explicitFilePath ?? defaultKeepaliveAuditPath(explicitHomeDir);
    this.maxEntries =
      typeof options.maxEntries === 'number' &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : MAX_CACHE_KEEPALIVE_AUDIT_RECORDS;
    this.now = options.now ?? (() => Date.now());
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }

    if (!this.memoryOnly) {
      this.loadFromDisk();
    }
  }

  append(entry: CacheKeepaliveAuditRecord): boolean {
    const sanitized = sanitizeCacheKeepaliveAuditRecord(entry);
    if (sanitized === undefined) {
      return false;
    }
    if (this.shouldDedupeOrThrottle(sanitized)) {
      return false;
    }

    this.records.push(sanitized);
    this.seenIds.add(sanitized.id);

    if (this.records.length > this.maxEntries) {
      this.trimInMemory();
      if (!this.memoryOnly) {
        this.rewriteFile();
      }
      return true;
    }

    if (!this.memoryOnly) {
      this.appendToFile(sanitized);
    }
    return true;
  }

  getSnapshot(options?: {
    readonly windowDays?: number;
    readonly limit?: number;
    readonly nowMs?: number;
  }): CacheKeepaliveAuditSnapshot {
    return buildCacheKeepaliveAuditSnapshot(this.records, {
      nowMs: options?.nowMs ?? this.now(),
      ...(options?.windowDays === undefined ? {} : { windowDays: options.windowDays }),
      ...(options?.limit === undefined ? {} : { limit: options.limit }),
    });
  }

  clear(): void {
    this.records = [];
    this.seenIds.clear();
    if (!this.memoryOnly) {
      this.rewriteFile();
    }
  }

  private shouldDedupeOrThrottle(entry: CacheKeepaliveAuditRecord): boolean {
    if (this.seenIds.has(entry.id)) {
      return true;
    }

    const isThrottledSkip = entry.outcome === 'skipped' && entry.guardReason !== undefined;

    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const existing = this.records[i]!;
      if (existing.sessionId !== entry.sessionId) {
        continue;
      }
      if (
        existing.outcome === entry.outcome &&
        Math.abs(entry.ts - existing.ts) <= CACHE_KEEPALIVE_AUDIT_DEDUPE_WINDOW_MS
      ) {
        // For skipped records with distinct guard reasons, let the 5m per-(sessionId, guardReason) throttle govern.
        if (entry.outcome !== 'skipped' || existing.guardReason === entry.guardReason) {
          return true;
        }
      }
      if (
        isThrottledSkip &&
        existing.outcome === 'skipped' &&
        existing.guardReason === entry.guardReason &&
        Math.abs(entry.ts - existing.ts) < CACHE_KEEPALIVE_AUDIT_SKIP_THROTTLE_MS
      ) {
        return true;
      }
    }
    return false;
  }

  private trimInMemory(): void {
    if (this.records.length <= this.maxEntries) {
      return;
    }
    const indexed = this.records.map((record, index) => ({ record, index }));
    indexed.sort((a, b) =>
      a.record.ts !== b.record.ts ? a.record.ts - b.record.ts : a.index - b.index,
    );
    const kept = indexed.slice(indexed.length - this.maxEntries).map((item) => item.record);
    this.records = kept;
    this.seenIds.clear();
    for (const record of kept) {
      this.seenIds.add(record.id);
    }
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) {
      return;
    }
    let content: string;
    try {
      content = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      this.onError?.(error);
      return;
    }
    const loaded: CacheKeepaliveAuditRecord[] = [];
    const seen = new Set<string>();
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const sanitized = sanitizeCacheKeepaliveAuditRecord(parsed);
      if (sanitized === undefined || seen.has(sanitized.id)) {
        continue;
      }
      seen.add(sanitized.id);
      loaded.push(sanitized);
    }
    this.records = loaded;
    this.seenIds.clear();
    for (const item of loaded) {
      this.seenIds.add(item.id);
    }
    if (this.records.length > this.maxEntries) {
      this.trimInMemory();
      this.rewriteFile();
    }
  }

  private appendToFile(entry: CacheKeepaliveAuditRecord): void {
    try {
      const dir = dirname(this.filePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Best effort permission hardening.
      }
      const line = `${JSON.stringify(entry)}\n`;
      appendFileSync(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Best effort permission hardening.
      }
    } catch (error) {
      this.onError?.(error);
    }
  }

  private rewriteFile(): void {
    const content =
      this.records.length === 0
        ? ''
        : `${this.records.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
    try {
      writeTextFileAtomicSync(this.filePath, content, {
        defaultMode: 0o600,
        dirMode: 0o700,
      });
    } catch (error) {
      this.onError?.(error);
    }
  }
}
