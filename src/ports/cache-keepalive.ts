import type {
  CacheKeepaliveAuditRecord,
  CacheKeepaliveAuditSnapshot,
  CacheKeepaliveCapability,
  CacheKeepaliveConfig,
  CacheKeepaliveGuardReason,
  HostPresenceState,
} from '../domain/types.js';

/**
 * Outbound Port: Cross-Agent KV-Cache Keepalive dispatch channels & policy snapshot.
 *
 * Purity rule: imports ONLY `../domain/types.js`.
 */

export interface KeepaliveDispatchTarget {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd?: string;
  readonly sessionPath?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly capability: CacheKeepaliveCapability;
  readonly ttlMs: number;
  readonly remainingMs: number;
  readonly latestContextTokens: number;
  readonly pingIndex: number;
  readonly maxPings: number;
  readonly requestedAt: number;
  readonly idempotencyKey?: string;
}

export type KeepaliveDispatchOutcome =
  | 'hit'
  | 'miss'
  | 'skipped'
  | 'unsupported'
  | 'error';

export interface KeepaliveDispatchResult {
  readonly ok: boolean;
  readonly outcome: KeepaliveDispatchOutcome;
  readonly sessionId: string;
  readonly channel: string;
  readonly dispatchedAt: number;
  readonly completedAt?: number;
  readonly cacheReadTokens?: number;
  readonly uncachedInputTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly errorMessage?: string;
  readonly guardReason?: CacheKeepaliveGuardReason;
}

export interface CacheKeepaliveChannel {
  readonly id: string;
  readonly capability: CacheKeepaliveCapability;
  canHandle(target: KeepaliveDispatchTarget): boolean;
  sendKeepalive(target: KeepaliveDispatchTarget): Promise<KeepaliveDispatchResult>;
}

export interface CacheKeepalivePolicySnapshot {
  readonly config: CacheKeepaliveConfig;
  readonly hostPresence: HostPresenceState;
  readonly pausedSessionIds: readonly string[];
  readonly activePings: number;
  readonly maxConcurrentPings: number;
  readonly sidecarAvailable?: boolean;
  readonly updatedAt: number;
}

export interface CacheKeepaliveAuditStorePort {
  append(record: CacheKeepaliveAuditRecord): boolean;
  getSnapshot(options?: {
    readonly windowDays?: number;
    readonly limit?: number;
    readonly nowMs?: number;
  }): CacheKeepaliveAuditSnapshot;
  clear(): void;
}
