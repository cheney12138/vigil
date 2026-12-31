import { basename } from 'node:path';

import { readCacheKeepaliveConfigSync } from '../../adapters/headless-steering/fs-steering-store.js';
import {
  AntigravitySidecarChannel,
  DEFAULT_HOST_PRESENCE_STATE,
  FsKeepaliveAuditStore,
  detectAgyKeepaliveSidecarStatus,
  installAgyKeepaliveSidecar,
  writeKeepalivePolicySync,
} from '../../adapters/keepalive/index.js';
import {
  DEFAULT_CACHE_KEEPALIVE_CONFIG,
  evaluateCacheWarmth,
  isSyntheticKeepaliveFact,
  resolveAgentKeepaliveCapability,
  resolveModelCacheProfile,
} from '../../domain/cache-warmth.js';
import { isHeadlessOrchestratedWorkdir } from '../../domain/headless-control.js';
import { extractSessionHygieneTelemetry } from '../../domain/session-hygiene.js';
import type { SessionHygieneCacheKeepaliveContext } from '../../domain/session-hygiene.js';
import type {
  AssistantNoteFact,
  CacheKeepaliveAuditRecord,
  CacheKeepaliveAuditSnapshot,
  CacheKeepaliveConfig,
  CacheKeepaliveGuardReason,
  FactEvent,
  HostPresenceState,
  SessionHygieneTelemetry,
} from '../../domain/types.js';
import type {
  CacheKeepaliveAuditStorePort,
  CacheKeepaliveChannel,
  KeepaliveDispatchTarget,
} from '../../ports/cache-keepalive.js';
import type { BeaconEvent } from '../../ports/live.js';

export const DEFAULT_KEEPALIVE_TICK_INTERVAL_MS = 15_000;
export const DEFAULT_KEEPALIVE_PROBE_WINDOW_MS = 25_000;
export const DEFAULT_MAX_CONCURRENT_KEEPALIVES = 1;
export const DEFAULT_CONCURRENCY_CAP_TOP_SESSIONS = 2;

const AUDITED_SKIP_GUARD_REASONS: ReadonlySet<CacheKeepaliveGuardReason> = new Set([
  'cost_unprofitable',
  'host_on_battery',
  'host_sleeping',
  'host_screen_locked',
  'host_low_power',
  'max_pings_reached',
  'unsupported_agent',
  'sidecar_unavailable',
  'session_paused',
]);

const SKIP_AUDIT_BUCKET_MS = 5 * 60_000;

function resolveProjectName(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined;
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return undefined;
  const name = basename(trimmed);
  return name.length > 0 ? name : undefined;
}

function estimateContextTokensFromNote(fact: AssistantNoteFact): number | undefined {
  const out =
    fact.outputTokens !== undefined && Number.isFinite(fact.outputTokens) && fact.outputTokens > 0
      ? fact.outputTokens
      : 0;
  const tot =
    fact.totalTokens !== undefined && Number.isFinite(fact.totalTokens) && fact.totalTokens > 0
      ? fact.totalTokens
      : 0;
  const uncached =
    fact.uncachedInputTokens !== undefined &&
    Number.isFinite(fact.uncachedInputTokens) &&
    fact.uncachedInputTokens > 0
      ? fact.uncachedInputTokens
      : 0;
  const cacheRead =
    fact.cacheReadTokens !== undefined &&
    Number.isFinite(fact.cacheReadTokens) &&
    fact.cacheReadTokens > 0
      ? fact.cacheReadTokens
      : 0;
  if (tot >= out && tot - out > 0) {
    return Math.round(tot - out);
  }
  if (uncached + cacheRead > 0) {
    return Math.round(uncached + cacheRead);
  }
  return tot > 0 ? Math.round(tot) : undefined;
}

export interface KeepaliveSessionRecordView {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly sourcePath?: string;
  readonly parentSessionId?: string;
  readonly isActive: boolean;
  readonly isRunning: boolean;
  readonly lastActivityAt: number;
  readonly facts: readonly FactEvent[];
  readonly hygieneTelemetry?: SessionHygieneTelemetry;
  readonly everSawCacheHit?: boolean;
}

export interface CacheKeepaliveCoordinatorOptions {
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
  readonly policyPath?: string;
  readonly sidecarSourceDir?: string;
  readonly sidecarTargetDir?: string;
  readonly initialConfig?: Partial<CacheKeepaliveConfig>;
  readonly sidecarChannel?: CacheKeepaliveChannel & {
    readonly isSidecarHealthy?: (nowMs?: number) => boolean;
  };
  readonly isSidecarHealthy?: (nowMs: number) => boolean;
  readonly auditStore?: CacheKeepaliveAuditStorePort;
  readonly getRecords: () => readonly KeepaliveSessionRecordView[];
  readonly hasPendingInteraction: (sessionId: string) => boolean;
  readonly onStateChanged?: () => void;
  readonly onAuditChanged?: (snapshot: CacheKeepaliveAuditSnapshot) => void;
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  readonly tickIntervalMs?: number;
  readonly maxConcurrentPings?: number;
}

function clampMaxPings(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(6, Math.max(1, Math.round(value)));
}

function clampMinContextTokens(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(10_000, Math.round(value));
}

function normalizeConfig(
  base: CacheKeepaliveConfig,
  patch?: Partial<CacheKeepaliveConfig>,
): CacheKeepaliveConfig {
  if (patch === undefined) return base;
  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    minContextTokens: clampMinContextTokens(patch.minContextTokens, base.minContextTokens),
    maxPingsPerIdleWindow: clampMaxPings(
      patch.maxPingsPerIdleWindow,
      base.maxPingsPerIdleWindow,
    ),
    preExpiryLeadSec:
      patch.preExpiryLeadSec !== undefined &&
      Number.isFinite(patch.preExpiryLeadSec) &&
      patch.preExpiryLeadSec > 0
        ? Math.round(patch.preExpiryLeadSec)
        : base.preExpiryLeadSec,
    maxProfitableReadRatio:
      patch.maxProfitableReadRatio !== undefined &&
      Number.isFinite(patch.maxProfitableReadRatio) &&
      patch.maxProfitableReadRatio > 0
        ? patch.maxProfitableReadRatio
        : base.maxProfitableReadRatio,
    pauseOnBattery:
      patch.pauseOnBattery !== undefined ? Boolean(patch.pauseOnBattery) : base.pauseOnBattery,
    allowLatencyPriorityModels:
      patch.allowLatencyPriorityModels !== undefined
        ? Boolean(patch.allowLatencyPriorityModels)
        : base.allowLatencyPriorityModels,
  };
}

function isHostPresenceEqual(a: HostPresenceState, b: HostPresenceState): boolean {
  return (
    a.isSleeping === b.isSleeping &&
    a.isScreenLocked === b.isScreenLocked &&
    a.isLowPowerMode === b.isLowPowerMode &&
    a.isOnBattery === b.isOnBattery
  );
}

function isSubagentRecord(record: KeepaliveSessionRecordView): boolean {
  return typeof record.parentSessionId === 'string' && record.parentSessionId.trim().length > 0;
}

function isHeadlessRecord(record: KeepaliveSessionRecordView): boolean {
  return record.cwd.length > 0 && isHeadlessOrchestratedWorkdir(record.cwd);
}

/**
 * Coordinates Vigil's Cross-Agent KV-Cache Keepalive policy sync, warmth context
 * construction, and bounded Antigravity sidecar probe dispatch.
 */
export class CacheKeepaliveCoordinator {
  private readonly homeDir: string | undefined;
  private readonly policyPath: string | undefined;
  private readonly sidecarSourceDir: string | undefined;
  private readonly sidecarTargetDir: string | undefined;
  private readonly sidecarChannel: AntigravitySidecarChannel | CacheKeepaliveChannel;
  private readonly sidecarHealthyFn: (nowMs: number) => boolean;
  private readonly auditStore: CacheKeepaliveAuditStorePort;
  private readonly getRecords: () => readonly KeepaliveSessionRecordView[];
  private readonly hasPendingInteraction: (sessionId: string) => boolean;
  private readonly onStateChanged: (() => void) | undefined;
  private readonly onAuditChanged: ((snapshot: CacheKeepaliveAuditSnapshot) => void) | undefined;
  private readonly log: ((message: string) => void) | undefined;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly maxConcurrentPings: number;
  private readonly allowPolicyPersist: boolean;

  private config: CacheKeepaliveConfig;
  private hostPresence: HostPresenceState = { ...DEFAULT_HOST_PRESENCE_STATE };
  private readonly pausedSessionIds = new Set<string>();
  private readonly inFlightSessionIds = new Set<string>();
  private readonly lastDispatchedAtBySessionId = new Map<string, number>();
  private readonly lastStatusBySessionId = new Map<string, string>();
  private readonly lastSyntheticBeaconAtBySessionId = new Map<string, number>();

  private timer: ReturnType<typeof setInterval> | undefined;
  private abortController = new AbortController();
  private tickRunning = false;
  private disposed = false;

  constructor(options: CacheKeepaliveCoordinatorOptions) {
    this.homeDir = options.homeDir;
    this.policyPath = options.policyPath;
    this.sidecarSourceDir = options.sidecarSourceDir;
    this.sidecarTargetDir = options.sidecarTargetDir;
    this.getRecords = options.getRecords;
    this.hasPendingInteraction = options.hasPendingInteraction;
    this.onStateChanged = options.onStateChanged;
    this.onAuditChanged = options.onAuditChanged;
    this.log = options.log;
    this.now = options.now ?? (() => Date.now());
    this.auditStore =
      options.auditStore ??
      new FsKeepaliveAuditStore({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        now: this.now,
        onError: (error) =>
          this.log?.(
            `keepalive audit store error: ${error instanceof Error ? error.message : String(error)}`,
          ),
      });
    this.tickIntervalMs =
      options.tickIntervalMs !== undefined &&
      Number.isFinite(options.tickIntervalMs) &&
      options.tickIntervalMs > 0
        ? Math.floor(options.tickIntervalMs)
        : DEFAULT_KEEPALIVE_TICK_INTERVAL_MS;
    this.maxConcurrentPings =
      options.maxConcurrentPings !== undefined &&
      Number.isFinite(options.maxConcurrentPings) &&
      options.maxConcurrentPings >= 1
        ? Math.floor(options.maxConcurrentPings)
        : DEFAULT_MAX_CONCURRENT_KEEPALIVES;

    const hasIsolatedPath =
      options.homeDir !== undefined ||
      options.guardConfigPath !== undefined ||
      options.policyPath !== undefined;
    this.allowPolicyPersist =
      hasIsolatedPath ||
      (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test');

    const persisted = readCacheKeepaliveConfigSync(options.homeDir, options.guardConfigPath);
    this.config = normalizeConfig(
      { ...DEFAULT_CACHE_KEEPALIVE_CONFIG, ...persisted },
      options.initialConfig,
    );

    if (options.sidecarChannel !== undefined) {
      this.sidecarChannel = options.sidecarChannel;
      const channelHealth = options.sidecarChannel.isSidecarHealthy;
      this.sidecarHealthyFn =
        options.isSidecarHealthy ??
        (channelHealth !== undefined
          ? (nowMs) => channelHealth.call(options.sidecarChannel, nowMs)
          : () => false);
    } else {
      const defaultChannel = new AntigravitySidecarChannel({
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
        now: this.now,
      });
      this.sidecarChannel = defaultChannel;
      this.sidecarHealthyFn =
        options.isSidecarHealthy ?? ((nowMs) => defaultChannel.isSidecarHealthy(nowMs));
    }

    this.syncPolicySnapshot(this.now());
  }

  start(): void {
    if (this.disposed || this.timer !== undefined) {
      return;
    }
    this.abortController = new AbortController();
    this.syncPolicySnapshot(this.now());
    this.timer = setInterval(() => {
      void this.runTick(this.now());
    }, this.tickIntervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.abortController.abort();
  }

  getConfig(): CacheKeepaliveConfig {
    return { ...this.config };
  }

  getHostPresence(): HostPresenceState {
    return { ...this.hostPresence };
  }

  getPausedSessionIds(): readonly string[] {
    return Array.from(this.pausedSessionIds);
  }

  isSessionPaused(sessionId: string): boolean {
    return this.pausedSessionIds.has(sessionId);
  }

  getInFlightCount(): number {
    return this.inFlightSessionIds.size;
  }

  isKeepaliveProbeWindowActive(sessionId: string, nowMs = this.now()): boolean {
    if (this.inFlightSessionIds.has(sessionId)) {
      return true;
    }
    const dispatchedAt = this.lastDispatchedAtBySessionId.get(sessionId);
    if (dispatchedAt === undefined) {
      return false;
    }
    const elapsed = nowMs - dispatchedAt;
    return elapsed >= 0 && elapsed < DEFAULT_KEEPALIVE_PROBE_WINDOW_MS;
  }

  getLastSyntheticBeaconAt(sessionId: string): number | undefined {
    return this.lastSyntheticBeaconAtBySessionId.get(sessionId);
  }

  updateConfig(patch: Partial<CacheKeepaliveConfig>): CacheKeepaliveConfig {
    const prev = this.config;
    const next = normalizeConfig(prev, patch);
    const changed =
      prev.enabled !== next.enabled ||
      prev.minContextTokens !== next.minContextTokens ||
      prev.maxPingsPerIdleWindow !== next.maxPingsPerIdleWindow ||
      prev.preExpiryLeadSec !== next.preExpiryLeadSec ||
      prev.maxProfitableReadRatio !== next.maxProfitableReadRatio ||
      prev.pauseOnBattery !== next.pauseOnBattery ||
      prev.allowLatencyPriorityModels !== next.allowLatencyPriorityModels;
    this.config = next;
    this.syncPolicySnapshot(this.now());
    if (changed) {
      this.onStateChanged?.();
    }
    return { ...this.config };
  }

  updateHostPresence(next: HostPresenceState): boolean {
    const normalized: HostPresenceState = {
      isSleeping: next.isSleeping === true,
      isScreenLocked: next.isScreenLocked === true,
      isLowPowerMode: next.isLowPowerMode === true,
      isOnBattery: next.isOnBattery === true,
    };
    if (isHostPresenceEqual(this.hostPresence, normalized)) {
      return false;
    }
    this.hostPresence = normalized;
    this.syncPolicySnapshot(this.now());
    this.onStateChanged?.();
    return true;
  }

  toggleSessionPaused(sessionId: string, paused: boolean): boolean {
    const trimmed = sessionId.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const had = this.pausedSessionIds.has(trimmed);
    if (paused) {
      this.pausedSessionIds.add(trimmed);
    } else {
      this.pausedSessionIds.delete(trimmed);
    }
    const changed = had !== this.pausedSessionIds.has(trimmed);
    if (changed) {
      this.syncPolicySnapshot(this.now());
      this.onStateChanged?.();
    }
    return changed;
  }

  getAuditSnapshot(options?: {
    readonly windowDays?: number;
    readonly limit?: number;
    readonly nowMs?: number;
    readonly homeDir?: string;
    readonly baseDir?: string;
    readonly targetDir?: string;
  }): CacheKeepaliveAuditSnapshot {
    const base = this.auditStore.getSnapshot(options);
    const effectiveHomeDir = options?.homeDir ?? this.homeDir;
    const effectiveTargetDir = options?.targetDir ?? this.sidecarTargetDir;
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';
    if (
      effectiveHomeDir === undefined &&
      options?.baseDir === undefined &&
      effectiveTargetDir === undefined &&
      isTestEnv
    ) {
      return base;
    }
    const sidecarStatus = detectAgyKeepaliveSidecarStatus({
      ...(effectiveHomeDir === undefined ? {} : { homeDir: effectiveHomeDir }),
      ...(options?.baseDir === undefined ? {} : { baseDir: options.baseDir }),
      ...(effectiveTargetDir === undefined ? {} : { targetDir: effectiveTargetDir }),
      nowMs: options?.nowMs ?? this.now(),
    });
    return {
      ...base,
      agySidecarStatus: sidecarStatus.status,
      agySidecarTargetDir: sidecarStatus.targetDir,
    };
  }

  async installAgySidecar(options?: {
    readonly uninstall?: boolean;
    readonly sourceDir?: string;
    readonly targetDir?: string;
    readonly nodeExecutable?: string;
  }): Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly snapshot: CacheKeepaliveAuditSnapshot;
  }> {
    const uninstall = options?.uninstall === true;
    const sourceDir = options?.sourceDir ?? this.sidecarSourceDir;
    const targetDir = options?.targetDir ?? this.sidecarTargetDir;
    try {
      const result = await installAgyKeepaliveSidecar({
        ...(sourceDir === undefined ? {} : { sourceDir }),
        ...(targetDir === undefined ? {} : { targetDir }),
        ...(this.homeDir === undefined ? {} : { homeDir: this.homeDir }),
        ...(options?.nodeExecutable === undefined
          ? {}
          : { nodeExecutable: options.nodeExecutable }),
        uninstall,
      });
      const message = uninstall
        ? result.changed
          ? `已卸载 Antigravity 保活 Sidecar（${result.targetDir}）`
          : `未安装 Antigravity 保活 Sidecar（${result.targetDir}）`
        : result.changed
          ? `已安装/更新 Antigravity 保活 Sidecar（${result.targetDir}），请在 Antigravity 插件管理中启用`
          : `Antigravity 保活 Sidecar 已是最新（${result.targetDir}）`;
      const snapshot = this.getAuditSnapshot();
      this.onAuditChanged?.(snapshot);
      this.onStateChanged?.();
      return { ok: true, message, snapshot };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const snapshot = this.getAuditSnapshot();
      return {
        ok: false,
        message: `${uninstall ? '卸载' : '安装'} Antigravity 保活 Sidecar 失败：${detail}`,
        snapshot,
      };
    }
  }

  clearAudit(): CacheKeepaliveAuditSnapshot {
    this.auditStore.clear();
    const snapshot = this.getAuditSnapshot();
    this.onAuditChanged?.(snapshot);
    return snapshot;
  }

  private appendAudit(entry: CacheKeepaliveAuditRecord): boolean {
    const added = this.auditStore.append(entry);
    if (added && this.onAuditChanged !== undefined) {
      this.onAuditChanged(this.getAuditSnapshot());
    }
    return added;
  }

  recordSyntheticFactAudit(
    session: {
      readonly sessionId: string;
      readonly agentType: string;
      readonly cwd?: string;
      readonly hygieneTelemetry?: SessionHygieneTelemetry;
    },
    facts: readonly FactEvent[],
  ): void {
    const projectName = resolveProjectName(session.cwd);
    const capability = resolveAgentKeepaliveCapability(session.agentType);
    const baseModel = session.hygieneTelemetry?.model;
    const baseProvider = session.hygieneTelemetry?.provider;

    for (const fact of facts) {
      if (fact.kind !== 'assistant_note' || !isSyntheticKeepaliveFact(fact)) {
        continue;
      }
      if (fact.cacheReadTokens === undefined || !Number.isFinite(fact.cacheReadTokens)) {
        continue;
      }
      const cacheReadTokens = Math.max(0, Math.round(fact.cacheReadTokens));
      const model = fact.model ?? baseModel;
      const provider = baseProvider;
      const profile = resolveModelCacheProfile(model, provider);
      const outcome = cacheReadTokens > 0 ? 'hit' : 'miss_cold';
      const estimatedSavedTokens =
        cacheReadTokens > 0
          ? Math.round(cacheReadTokens * Math.max(0, 1 - profile.readRatio))
          : 0;
      const contextTokens =
        estimateContextTokensFromNote(fact) ?? session.hygieneTelemetry?.latestContextTokens;
      const uncachedInputTokens =
        fact.uncachedInputTokens !== undefined && Number.isFinite(fact.uncachedInputTokens)
          ? Math.max(0, Math.round(fact.uncachedInputTokens))
          : undefined;
      const ts = Number.isFinite(fact.ts) && fact.ts > 0 ? fact.ts : this.now();

      this.appendAudit({
        id: `ka-fact:${session.sessionId}:${fact.id}`,
        ts,
        sessionId: session.sessionId,
        agentType: session.agentType,
        ...(projectName === undefined ? {} : { projectName }),
        ...(model === undefined ? {} : { model }),
        ...(provider === undefined ? {} : { provider }),
        capability,
        outcome,
        ...(contextTokens === undefined ? {} : { contextTokens }),
        cacheReadTokens,
        ...(uncachedInputTokens === undefined ? {} : { uncachedInputTokens }),
        estimatedReadRatio: profile.readRatio,
        estimatedSavedTokens,
      });
    }
  }

  notifySyntheticBeacon(event: BeaconEvent): void {
    const sessionId = event.sessionId.trim();
    if (sessionId.length === 0) {
      return;
    }
    const ts = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : this.now();
    this.lastSyntheticBeaconAtBySessionId.set(sessionId, ts);
    const matchingRecord = this.getRecords().find((r) => r.sessionId === sessionId);
    const agentType = event.agentType || matchingRecord?.agentType || 'pi';
    const capability = resolveAgentKeepaliveCapability(agentType);
    const telemetry = matchingRecord?.hygieneTelemetry;
    const projectName = resolveProjectName(event.cwd ?? matchingRecord?.cwd);
    const model = telemetry?.model;
    const provider = telemetry?.provider;
    const profile = resolveModelCacheProfile(model, provider);
    this.appendAudit({
      id: `ka-beacon:${sessionId}:${ts}`,
      ts,
      sessionId,
      agentType,
      ...(projectName === undefined ? {} : { projectName }),
      ...(model === undefined ? {} : { model }),
      ...(provider === undefined ? {} : { provider }),
      capability,
      outcome: 'dispatched',
      ...(telemetry?.latestContextTokens === undefined
        ? {}
        : { contextTokens: telemetry.latestContextTokens }),
      estimatedReadRatio: profile.readRatio,
      ...(telemetry?.keepalivePingCount === undefined
        ? {}
        : { pingIndex: telemetry.keepalivePingCount + 1 }),
      maxPings: this.config.maxPingsPerIdleWindow,
    });
    this.onStateChanged?.();
  }

  syncPolicySnapshot(nowMs = this.now()): void {
    if (!this.allowPolicyPersist) {
      return;
    }
    try {
      const sidecarAvailable = this.sidecarHealthyFn(nowMs);
      writeKeepalivePolicySync(
        {
          config: this.config,
          hostPresence: this.hostPresence,
          pausedSessionIds: Array.from(this.pausedSessionIds).sort(),
          activePings: this.inFlightSessionIds.size,
          maxConcurrentPings: this.maxConcurrentPings,
          sidecarAvailable,
          updatedAt: nowMs,
        },
        {
          ...(this.homeDir === undefined ? {} : { homeDir: this.homeDir }),
          ...(this.policyPath === undefined ? {} : { policyPath: this.policyPath }),
        },
      );
    } catch (error) {
      this.log?.(
        `keepalive policy sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private resolveTopConcurrentSessionIds(
    records: readonly KeepaliveSessionRecordView[],
  ): Set<string> {
    const eligible = records
      .filter((r) => !isSubagentRecord(r) && !isHeadlessRecord(r) && !r.isRunning)
      .slice()
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.sessionId.localeCompare(b.sessionId));
    const top = new Set<string>();
    for (const record of eligible.slice(0, DEFAULT_CONCURRENCY_CAP_TOP_SESSIONS)) {
      top.add(record.sessionId);
    }
    return top;
  }

  buildKeepaliveContextMap(
    nowMs = this.now(),
  ): Map<string, SessionHygieneCacheKeepaliveContext> {
    const records = this.getRecords();
    const map = new Map<string, SessionHygieneCacheKeepaliveContext>();
    if (records.length === 0) {
      return map;
    }
    const sidecarAvailable = this.sidecarHealthyFn(nowMs);
    const topSessions = this.resolveTopConcurrentSessionIds(records);
    const activeCount = this.inFlightSessionIds.size;

    for (const record of records) {
      const isSubagent = isSubagentRecord(record);
      const isHeadless = isHeadlessRecord(record);
      const isPinging = this.inFlightSessionIds.has(record.sessionId);
      const isSessionPaused = this.pausedSessionIds.has(record.sessionId);
      const withinConcurrencyCap = topSessions.has(record.sessionId);
      map.set(record.sessionId, {
        agentType: record.agentType,
        facts: record.facts,
        isSubagent,
        isHeadless,
        hasPendingInteraction: this.hasPendingInteraction(record.sessionId),
        isSessionPaused,
        isPinging,
        activeKeepaliveCount: activeCount,
        maxConcurrentKeepalives: this.maxConcurrentPings,
        withinConcurrencyCap,
        sidecarAvailable,
        hostPresence: this.hostPresence,
        config: this.config,
      });
    }
    return map;
  }

  async runTick(nowMs = this.now()): Promise<void> {
    if (this.disposed || this.tickRunning) {
      return;
    }
    this.tickRunning = true;
    let statusChanged = false;
    try {
      const records = this.getRecords();
      const sidecarAvailable = this.sidecarHealthyFn(nowMs);
      const topSessions = this.resolveTopConcurrentSessionIds(records);
      const liveIds = new Set<string>();

      const candidates: Array<{
        readonly record: KeepaliveSessionRecordView;
        readonly target: KeepaliveDispatchTarget;
      }> = [];

      for (const record of records) {
        liveIds.add(record.sessionId);
        const isSubagent = isSubagentRecord(record);
        const isHeadless = isHeadlessRecord(record);
        const telemetry =
          record.hygieneTelemetry ??
          extractSessionHygieneTelemetry({
            facts: record.facts,
            turns: [],
            alerts: [],
            nowMs,
            ...(record.everSawCacheHit !== undefined
              ? {
                  baseline: {
                    everSawCacheHit: record.everSawCacheHit,
                    compactionCount: 0,
                    peakContextTokens: 0,
                    consecutiveNoShrinkCount: 0,
                    lastPromptAt: undefined,
                  } as never,
                }
              : {}),
          });
        const evaluation = evaluateCacheWarmth({
          nowMs,
          agentType: record.agentType,
          ...(telemetry.model === undefined ? {} : { model: telemetry.model }),
          ...(telemetry.provider === undefined ? {} : { provider: telemetry.provider }),
          facts: record.facts,
          ...(telemetry.lastCacheActivityTs === undefined
            ? {}
            : { lastWarmTs: telemetry.lastCacheActivityTs }),
          ...(telemetry.latestContextTokens === undefined
            ? {}
            : { latestContextTokens: telemetry.latestContextTokens }),
          ...(telemetry.everSawCacheHit === undefined
            ? {}
            : { everSawCacheHit: telemetry.everSawCacheHit }),
          isSubagent,
          isHeadless,
          isRunning: record.isRunning,
          hasPendingInteraction: this.hasPendingInteraction(record.sessionId),
          isSessionPaused: this.pausedSessionIds.has(record.sessionId),
          ...(telemetry.keepalivePingCount === undefined
            ? {}
            : { keepalivePingCount: telemetry.keepalivePingCount }),
          ...(telemetry.keepaliveTokensSpent === undefined
            ? {}
            : { keepaliveTokensSpent: telemetry.keepaliveTokensSpent }),
          ...(telemetry.keepaliveCircuitBroken === undefined
            ? {}
            : { keepaliveCircuitBroken: telemetry.keepaliveCircuitBroken }),
          isPinging: this.inFlightSessionIds.has(record.sessionId),
          activeKeepaliveCount: this.inFlightSessionIds.size,
          maxConcurrentKeepalives: this.maxConcurrentPings,
          withinConcurrencyCap: topSessions.has(record.sessionId),
          sidecarAvailable,
          hostPresence: this.hostPresence,
          config: this.config,
        });

        const statusSig = `${evaluation.projection.state}:${evaluation.projection.keepaliveStatus}:${evaluation.projection.guardReason ?? ''}`;
        if (this.lastStatusBySessionId.get(record.sessionId) !== statusSig) {
          this.lastStatusBySessionId.set(record.sessionId, statusSig);
          statusChanged = true;
        }

        const capability = resolveAgentKeepaliveCapability(record.agentType);
        const guardReason = evaluation.projection.guardReason;
        if (
          evaluation.projection.state === 'cooling' &&
          (telemetry.latestContextTokens ?? 0) >= this.config.minContextTokens &&
          guardReason !== undefined &&
          AUDITED_SKIP_GUARD_REASONS.has(guardReason)
        ) {
          const projectName = resolveProjectName(record.cwd);
          const skipBucket = Math.floor(nowMs / SKIP_AUDIT_BUCKET_MS);
          this.appendAudit({
            id: `ka-skip:${record.sessionId}:${guardReason}:${skipBucket}`,
            ts: nowMs,
            sessionId: record.sessionId,
            agentType: record.agentType,
            ...(projectName === undefined ? {} : { projectName }),
            ...(telemetry.model === undefined ? {} : { model: telemetry.model }),
            ...(telemetry.provider === undefined ? {} : { provider: telemetry.provider }),
            capability,
            outcome: 'skipped',
            ...(telemetry.latestContextTokens === undefined
              ? {}
              : { contextTokens: telemetry.latestContextTokens }),
            ...(evaluation.projection.estimatedReadRatio === undefined
              ? {}
              : { estimatedReadRatio: evaluation.projection.estimatedReadRatio }),
            ...(telemetry.keepalivePingCount === undefined
              ? {}
              : { pingIndex: telemetry.keepalivePingCount }),
            maxPings: evaluation.projection.keepaliveMaxPings,
            guardReason,
          });
        }
        if (
          evaluation.shouldFireKeepaliveNow &&
          capability === 'native_turn' &&
          !isSubagent &&
          !isHeadless &&
          !record.isRunning &&
          !this.inFlightSessionIds.has(record.sessionId)
        ) {
          candidates.push({
            record,
            target: {
              sessionId: record.sessionId,
              agentType: record.agentType,
              ...(record.cwd.length > 0 ? { cwd: record.cwd } : {}),
              ...(record.sourcePath === undefined ? {} : { sessionPath: record.sourcePath }),
              ...(telemetry.model === undefined ? {} : { model: telemetry.model }),
              ...(telemetry.provider === undefined ? {} : { provider: telemetry.provider }),
              capability,
              ttlMs: evaluation.projection.ttlMs,
              remainingMs: evaluation.projection.remainingMs ?? 0,
              latestContextTokens: telemetry.latestContextTokens ?? 0,
              pingIndex: (telemetry.keepalivePingCount ?? 0) + 1,
              maxPings: evaluation.projection.keepaliveMaxPings,
              requestedAt: nowMs,
            },
          });
        }
      }

      for (const sid of this.lastStatusBySessionId.keys()) {
        if (!liveIds.has(sid)) {
          this.lastStatusBySessionId.delete(sid);
        }
      }
      for (const sid of this.lastDispatchedAtBySessionId.keys()) {
        if (!liveIds.has(sid) && !this.inFlightSessionIds.has(sid)) {
          this.lastDispatchedAtBySessionId.delete(sid);
        }
      }

      candidates.sort(
        (a, b) =>
          a.target.remainingMs - b.target.remainingMs ||
          b.record.lastActivityAt - a.record.lastActivityAt,
      );

      for (const candidate of candidates) {
        if (this.disposed || this.abortController.signal.aborted) {
          break;
        }
        if (this.inFlightSessionIds.size >= this.maxConcurrentPings) {
          break;
        }
        if (!this.sidecarChannel.canHandle(candidate.target)) {
          continue;
        }
        this.inFlightSessionIds.add(candidate.record.sessionId);
        this.lastDispatchedAtBySessionId.set(candidate.record.sessionId, nowMs);
        this.syncPolicySnapshot(this.now());
        this.onStateChanged?.();
        const projectName = resolveProjectName(candidate.record.cwd);
        const profile = resolveModelCacheProfile(candidate.target.model, candidate.target.provider);
        try {
          const channel = this.sidecarChannel;
          const result =
            channel instanceof AntigravitySidecarChannel
              ? await channel.dispatch(candidate.target, this.abortController.signal)
              : await channel.sendKeepalive(candidate.target);
          this.log?.(
            `cache keepalive dispatch (${candidate.record.sessionId}): outcome=${result.outcome} ok=${result.ok}${result.errorMessage ? ` error=${result.errorMessage}` : ''}`,
          );
          const auditOutcome = result.ok
            ? 'dispatched'
            : result.outcome === 'skipped'
              ? 'skipped'
              : 'failed';
          this.appendAudit({
            id: `ka-dispatch:${candidate.target.sessionId}:${nowMs}:${candidate.target.pingIndex}`,
            ts: result.dispatchedAt || nowMs,
            sessionId: candidate.target.sessionId,
            agentType: candidate.target.agentType,
            ...(projectName === undefined ? {} : { projectName }),
            ...(candidate.target.model === undefined ? {} : { model: candidate.target.model }),
            ...(candidate.target.provider === undefined
              ? {}
              : { provider: candidate.target.provider }),
            capability: candidate.target.capability,
            outcome: auditOutcome,
            contextTokens: candidate.target.latestContextTokens,
            estimatedReadRatio: profile.readRatio,
            pingIndex: candidate.target.pingIndex,
            maxPings: candidate.target.maxPings,
            ...(result.guardReason === undefined ? {} : { guardReason: result.guardReason }),
            ...(result.errorMessage === undefined ? {} : { errorMessage: result.errorMessage }),
          });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          this.log?.(
            `cache keepalive dispatch error (${candidate.record.sessionId}): ${errMsg}`,
          );
          this.appendAudit({
            id: `ka-dispatch:${candidate.target.sessionId}:${nowMs}:${candidate.target.pingIndex}`,
            ts: nowMs,
            sessionId: candidate.target.sessionId,
            agentType: candidate.target.agentType,
            ...(projectName === undefined ? {} : { projectName }),
            ...(candidate.target.model === undefined ? {} : { model: candidate.target.model }),
            ...(candidate.target.provider === undefined
              ? {}
              : { provider: candidate.target.provider }),
            capability: candidate.target.capability,
            outcome: 'failed',
            contextTokens: candidate.target.latestContextTokens,
            estimatedReadRatio: profile.readRatio,
            pingIndex: candidate.target.pingIndex,
            maxPings: candidate.target.maxPings,
            errorMessage: errMsg,
          });
        } finally {
          this.inFlightSessionIds.delete(candidate.record.sessionId);
          this.syncPolicySnapshot(this.now());
          statusChanged = true;
        }
      }
    } finally {
      this.tickRunning = false;
      if (statusChanged && !this.disposed) {
        this.onStateChanged?.();
      }
    }
  }
}
