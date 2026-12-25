// ============================================================================
// FsAutoCompactAuditStore — `~/.agentpulse/auto-compact-audit.jsonl` 持久化审计账本
//
// 实现 `AutoCompactAuditStorePort`：
// - JSONL append-only（目录 0o700、文件 0o600）；
// - 启动时容错回放，损坏行直接跳过；
// - 内存最多保留 2000 条，超限滚动裁剪并原子重写文件；
// - 去重：id 去重 + 同 (sessionId, outcome) 2s 内去重 + 高频 skipReason 60s 节流；
// - VITEST / test 环境下未显式传 `homeDir` / `filePath` 时自动隔离为纯内存模式。
// ============================================================================

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  buildAutoCompactAuditSnapshot,
  clipAutoCompactErrorMessage,
} from '../../domain/context-policy.js';
import type {
  AutoCompactAuditOutcome,
  AutoCompactAuditRecord,
  AutoCompactAuditSnapshot,
  AutoCompactCircuitReason,
  AutoCompactCircuitState,
  AutoCompactSkipReason,
  CompactionTriggerSource,
} from '../../domain/types.js';
import type { AutoCompactAuditStorePort } from '../../ports/context-policy.js';
import { writeTextFileAtomicSync } from '../shared/surgical-config-editor.js';

export const MAX_AUTO_COMPACT_AUDIT_RECORDS = 2_000;
export const AUTO_COMPACT_AUDIT_DEDUPE_WINDOW_MS = 2_000;
export const AUTO_COMPACT_AUDIT_SKIP_THROTTLE_MS = 60_000;

export interface FsAutoCompactAuditStoreOptions {
  readonly filePath?: string;
  readonly homeDir?: string;
  readonly memoryOnly?: boolean;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

const VALID_TRIGGER_SOURCES: ReadonlySet<string> = new Set([
  'user_manual',
  'harness_native',
  'vigil_auto',
]);

const VALID_OUTCOMES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'timed_out',
  'skipped',
  'circuit_broken',
]);

const VALID_SKIP_REASONS: ReadonlySet<string> = new Set([
  'below_threshold',
  'insufficient_growth_since_last_compact',
  'turn_or_time_cooldown',
  'backoff_active',
  'circuit_broken_floor_saturated',
  'circuit_broken_repeated_failure',
  'unsafe_lifecycle_phase',
]);

const VALID_CIRCUIT_STATES: ReadonlySet<string> = new Set([
  'armed',
  'cooldown',
  'backoff',
  'circuit_broken',
]);

const VALID_CIRCUIT_REASONS: ReadonlySet<string> = new Set([
  'floor_saturated',
  'repeated_failure',
]);

const THROTTLED_SKIP_REASONS: ReadonlySet<AutoCompactSkipReason> = new Set([
  'turn_or_time_cooldown',
  'insufficient_growth_since_last_compact',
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

export function defaultAutoCompactAuditPath(homeDir?: string): string {
  const trimmedHome = nonEmptyString(homeDir);
  return join(trimmedHome ?? homedir(), '.agentpulse', 'auto-compact-audit.jsonl');
}

export function sanitizeAutoCompactAuditRecord(raw: unknown): AutoCompactAuditRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const id = nonEmptyString(obj.id);
  const sessionId = nonEmptyString(obj.sessionId);
  const agentType = nonEmptyString(obj.agentType);
  const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : undefined;
  const triggerSource = nonEmptyString(obj.triggerSource);
  const outcome = nonEmptyString(obj.outcome);
  if (
    id === undefined ||
    sessionId === undefined ||
    agentType === undefined ||
    ts === undefined ||
    triggerSource === undefined ||
    !VALID_TRIGGER_SOURCES.has(triggerSource) ||
    outcome === undefined ||
    !VALID_OUTCOMES.has(outcome)
  ) {
    return undefined;
  }

  const projectName = nonEmptyString(obj.projectName);
  const externalTaskIdentifier = nonEmptyString(obj.externalTaskIdentifier);
  const skipReasonRaw = nonEmptyString(obj.skipReason);
  const skipReason =
    skipReasonRaw !== undefined && VALID_SKIP_REASONS.has(skipReasonRaw)
      ? (skipReasonRaw as AutoCompactSkipReason)
      : undefined;
  const circuitStateRaw = nonEmptyString(obj.circuitState);
  const circuitState =
    circuitStateRaw !== undefined && VALID_CIRCUIT_STATES.has(circuitStateRaw)
      ? (circuitStateRaw as AutoCompactCircuitState)
      : undefined;
  const circuitReasonRaw = nonEmptyString(obj.circuitReason);
  const circuitReason =
    circuitReasonRaw !== undefined && VALID_CIRCUIT_REASONS.has(circuitReasonRaw)
      ? (circuitReasonRaw as AutoCompactCircuitReason)
      : undefined;
  const turnIndex = optionalNonNegativeInt(obj.turnIndex);
  const tokensBefore = optionalNonNegativeInt(obj.tokensBefore);
  const tokensAfter = optionalNonNegativeInt(obj.tokensAfter);
  const hasTokenDelta = tokensBefore !== undefined && tokensBefore > 0 && tokensAfter !== undefined;
  const reclaimedTokens = hasTokenDelta
    ? Math.max(0, tokensBefore - tokensAfter)
    : optionalNonNegativeInt(obj.reclaimedTokens);
  const reclaimedRatio =
    hasTokenDelta && reclaimedTokens !== undefined
      ? Number((reclaimedTokens / tokensBefore).toFixed(4))
      : optionalNonNegativeNumber(obj.reclaimedRatio);
  const thresholdTokens = optionalNonNegativeInt(obj.thresholdTokens);
  const durationMs = optionalNonNegativeNumber(obj.durationMs);
  const timedOut = obj.timedOut === true ? true : undefined;
  const errorMessage = clipAutoCompactErrorMessage(
    typeof obj.errorMessage === 'string' ? obj.errorMessage : undefined,
  );

  return {
    id,
    ts,
    sessionId,
    agentType,
    ...(projectName === undefined ? {} : { projectName }),
    ...(externalTaskIdentifier === undefined ? {} : { externalTaskIdentifier }),
    triggerSource: triggerSource as CompactionTriggerSource,
    outcome: outcome as AutoCompactAuditOutcome,
    ...(skipReason === undefined ? {} : { skipReason }),
    ...(circuitState === undefined ? {} : { circuitState }),
    ...(circuitReason === undefined ? {} : { circuitReason }),
    ...(turnIndex === undefined ? {} : { turnIndex }),
    ...(tokensBefore === undefined ? {} : { tokensBefore }),
    ...(tokensAfter === undefined ? {} : { tokensAfter }),
    ...(reclaimedTokens === undefined ? {} : { reclaimedTokens }),
    ...(reclaimedRatio === undefined ? {} : { reclaimedRatio }),
    ...(thresholdTokens === undefined ? {} : { thresholdTokens }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(timedOut === undefined ? {} : { timedOut }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

export class FsAutoCompactAuditStore implements AutoCompactAuditStorePort {
  readonly filePath: string;
  readonly memoryOnly: boolean;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private records: AutoCompactAuditRecord[] = [];
  private readonly seenIds = new Set<string>();

  constructor(options: FsAutoCompactAuditStoreOptions = {}) {
    const explicitFilePath = nonEmptyString(options.filePath);
    const explicitHomeDir = nonEmptyString(options.homeDir);
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    this.memoryOnly =
      options.memoryOnly === true ||
      (explicitFilePath === undefined && explicitHomeDir === undefined && isTestEnv);
    this.filePath = explicitFilePath ?? defaultAutoCompactAuditPath(explicitHomeDir);
    this.maxEntries =
      typeof options.maxEntries === 'number' &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : MAX_AUTO_COMPACT_AUDIT_RECORDS;
    this.now = options.now ?? (() => Date.now());
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }

    if (!this.memoryOnly) {
      this.loadFromDisk();
    }
  }

  record(entry: AutoCompactAuditRecord): boolean {
    const sanitized = sanitizeAutoCompactAuditRecord(entry);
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
  }): AutoCompactAuditSnapshot {
    return buildAutoCompactAuditSnapshot(this.records, {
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

  private shouldDedupeOrThrottle(entry: AutoCompactAuditRecord): boolean {
    if (this.seenIds.has(entry.id)) {
      return true;
    }

    const isThrottledSkip =
      entry.outcome === 'skipped' &&
      entry.skipReason !== undefined &&
      THROTTLED_SKIP_REASONS.has(entry.skipReason);

    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const existing = this.records[i]!;
      if (existing.sessionId !== entry.sessionId) {
        continue;
      }
      if (
        existing.outcome === entry.outcome &&
        Math.abs(entry.ts - existing.ts) <= AUTO_COMPACT_AUDIT_DEDUPE_WINDOW_MS
      ) {
        return true;
      }
      if (
        isThrottledSkip &&
        existing.outcome === 'skipped' &&
        existing.skipReason === entry.skipReason &&
        Math.abs(entry.ts - existing.ts) < AUTO_COMPACT_AUDIT_SKIP_THROTTLE_MS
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
    // Keep newest maxEntries while preserving chronological stability for ties.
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
    const loaded: AutoCompactAuditRecord[] = [];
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
      const sanitized = sanitizeAutoCompactAuditRecord(parsed);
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

  private appendToFile(entry: AutoCompactAuditRecord): void {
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
