import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { DEFAULT_CACHE_KEEPALIVE_CONFIG } from '../../domain/cache-warmth.js';
import type { CacheKeepaliveConfig, HostPresenceState } from '../../domain/types.js';
import type { CacheKeepalivePolicySnapshot } from '../../ports/cache-keepalive.js';

const MAX_POLICY_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const DEFAULT_HOST_PRESENCE_STATE: HostPresenceState = Object.freeze({
  isSleeping: false,
  isScreenLocked: false,
  isLowPowerMode: false,
  isOnBattery: false,
});

export interface KeepaliveSidecarHeartbeat {
  readonly pid?: number;
  readonly version?: string;
  readonly agentapiAvailable: boolean;
  readonly agentapiCmd?: string | null;
  readonly hasLsAddress: boolean;
  readonly updatedAt: number;
}

export interface KeepaliveQueueRequest {
  readonly requestId: string;
  readonly conversationId: string;
  readonly nonce: string;
  readonly prompt: string;
  readonly createdAt: number;
  readonly deadlineMs: number;
}

export interface KeepaliveReceipt {
  readonly requestId: string;
  readonly conversationId: string;
  readonly nonce?: string | null;
  readonly ok: boolean;
  readonly exitCode?: number | null;
  readonly error?: string | null;
  readonly skippedReason?: string | null;
  readonly sentAt: number;
}

export interface KeepaliveStorePathOptions {
  readonly homeDir?: string;
  readonly dataDir?: string;
  readonly policyPath?: string;
  readonly queueDir?: string;
  readonly receiptsDir?: string;
  readonly heartbeatPath?: string;
}

export function defaultKeepaliveDir(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse');
}

export function defaultKeepalivePolicyPath(homeDir?: string): string {
  return join(defaultKeepaliveDir(homeDir), 'keepalive-policy.json');
}

export function defaultKeepaliveQueueDir(homeDir?: string): string {
  return join(defaultKeepaliveDir(homeDir), 'keepalive-queue');
}

export function defaultKeepaliveReceiptsDir(homeDir?: string): string {
  return join(defaultKeepaliveDir(homeDir), 'keepalive-receipts');
}

export function defaultKeepaliveHeartbeatPath(homeDir?: string): string {
  return join(defaultKeepaliveDir(homeDir), 'keepalive-sidecar-heartbeat.json');
}

function resolveDataDir(options?: KeepaliveStorePathOptions): string {
  return options?.dataDir ?? defaultKeepaliveDir(options?.homeDir);
}

export function resolveKeepalivePolicyPath(options?: KeepaliveStorePathOptions): string {
  return options?.policyPath ?? join(resolveDataDir(options), 'keepalive-policy.json');
}

export function resolveKeepaliveQueueDir(options?: KeepaliveStorePathOptions): string {
  return options?.queueDir ?? join(resolveDataDir(options), 'keepalive-queue');
}

export function resolveKeepaliveReceiptsDir(options?: KeepaliveStorePathOptions): string {
  return options?.receiptsDir ?? join(resolveDataDir(options), 'keepalive-receipts');
}

export function resolveKeepaliveHeartbeatPath(options?: KeepaliveStorePathOptions): string {
  return (
    options?.heartbeatPath ?? join(resolveDataDir(options), 'keepalive-sidecar-heartbeat.json')
  );
}

export function isSafeKeepaliveId(value: string): boolean {
  return SAFE_ID_RE.test(value);
}

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}

function readJsonObjectBoundedSync(
  filePath: string,
  maxBytes: number,
): Record<string, unknown> | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      return undefined;
    }
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function clampMaxPings(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(6, Math.max(1, Math.round(num)));
}

function clampMinContextTokens(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(10_000, Math.round(num));
}

function parseHostPresence(raw: unknown): HostPresenceState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_HOST_PRESENCE_STATE };
  }
  const obj = raw as Record<string, unknown>;
  return {
    isSleeping: obj['isSleeping'] === true,
    isScreenLocked: obj['isScreenLocked'] === true,
    isLowPowerMode: obj['isLowPowerMode'] === true,
    isOnBattery: obj['isOnBattery'] === true,
  };
}

function parseConfig(raw: Record<string, unknown>): CacheKeepaliveConfig {
  const nested =
    typeof raw['config'] === 'object' && raw['config'] !== null && !Array.isArray(raw['config'])
      ? (raw['config'] as Record<string, unknown>)
      : undefined;
  const pick = (key: keyof CacheKeepaliveConfig): unknown => raw[key] ?? nested?.[key];

  const preExpiryLeadSecRaw = Number(pick('preExpiryLeadSec'));
  const maxProfitableReadRatioRaw = Number(pick('maxProfitableReadRatio'));

  return {
    enabled:
      typeof pick('enabled') === 'boolean'
        ? (pick('enabled') as boolean)
        : DEFAULT_CACHE_KEEPALIVE_CONFIG.enabled,
    minContextTokens: clampMinContextTokens(
      pick('minContextTokens'),
      DEFAULT_CACHE_KEEPALIVE_CONFIG.minContextTokens,
    ),
    maxPingsPerIdleWindow: clampMaxPings(
      pick('maxPingsPerIdleWindow'),
      DEFAULT_CACHE_KEEPALIVE_CONFIG.maxPingsPerIdleWindow,
    ),
    preExpiryLeadSec:
      Number.isFinite(preExpiryLeadSecRaw) && preExpiryLeadSecRaw > 0
        ? Math.round(preExpiryLeadSecRaw)
        : DEFAULT_CACHE_KEEPALIVE_CONFIG.preExpiryLeadSec,
    maxProfitableReadRatio:
      Number.isFinite(maxProfitableReadRatioRaw) && maxProfitableReadRatioRaw > 0
        ? maxProfitableReadRatioRaw
        : DEFAULT_CACHE_KEEPALIVE_CONFIG.maxProfitableReadRatio,
    pauseOnBattery:
      typeof pick('pauseOnBattery') === 'boolean'
        ? (pick('pauseOnBattery') as boolean)
        : DEFAULT_CACHE_KEEPALIVE_CONFIG.pauseOnBattery,
    allowLatencyPriorityModels: pick('allowLatencyPriorityModels') === true,
  };
}

export function createDefaultPolicySnapshot(updatedAt = 0): CacheKeepalivePolicySnapshot {
  return {
    config: { ...DEFAULT_CACHE_KEEPALIVE_CONFIG, enabled: true },
    hostPresence: { ...DEFAULT_HOST_PRESENCE_STATE },
    pausedSessionIds: [],
    activePings: 0,
    maxConcurrentPings: 1,
    updatedAt,
  };
}

export function createDisabledPolicySnapshot(updatedAt = 0): CacheKeepalivePolicySnapshot {
  return {
    config: { ...DEFAULT_CACHE_KEEPALIVE_CONFIG, enabled: false },
    hostPresence: { ...DEFAULT_HOST_PRESENCE_STATE },
    pausedSessionIds: [],
    activePings: 0,
    maxConcurrentPings: 1,
    updatedAt,
  };
}

/**
 * Atomically writes `~/.agentpulse/keepalive-policy.json`.
 *
 * Emits both nested `config` (matching `CacheKeepalivePolicySnapshot`) and flat
 * top-level config fields so lightweight external consumers (Pi beacon & AGY
 * sidecar) read identical values in <1ms without extra unwrapping.
 */
export function writeKeepalivePolicySync(
  snapshot: CacheKeepalivePolicySnapshot,
  options?: KeepaliveStorePathOptions,
): string {
  const policyPath = resolveKeepalivePolicyPath(options);
  const normalizedConfig: CacheKeepaliveConfig = {
    enabled: snapshot.config.enabled === true,
    minContextTokens: clampMinContextTokens(
      snapshot.config.minContextTokens,
      DEFAULT_CACHE_KEEPALIVE_CONFIG.minContextTokens,
    ),
    maxPingsPerIdleWindow: clampMaxPings(
      snapshot.config.maxPingsPerIdleWindow,
      DEFAULT_CACHE_KEEPALIVE_CONFIG.maxPingsPerIdleWindow,
    ),
    preExpiryLeadSec:
      Number.isFinite(snapshot.config.preExpiryLeadSec) && snapshot.config.preExpiryLeadSec > 0
        ? Math.round(snapshot.config.preExpiryLeadSec)
        : DEFAULT_CACHE_KEEPALIVE_CONFIG.preExpiryLeadSec,
    maxProfitableReadRatio:
      Number.isFinite(snapshot.config.maxProfitableReadRatio) &&
      snapshot.config.maxProfitableReadRatio > 0
        ? snapshot.config.maxProfitableReadRatio
        : DEFAULT_CACHE_KEEPALIVE_CONFIG.maxProfitableReadRatio,
    pauseOnBattery: snapshot.config.pauseOnBattery !== false,
    allowLatencyPriorityModels: snapshot.config.allowLatencyPriorityModels === true,
  };
  const payload = {
    enabled: normalizedConfig.enabled,
    minContextTokens: normalizedConfig.minContextTokens,
    maxPingsPerIdleWindow: normalizedConfig.maxPingsPerIdleWindow,
    preExpiryLeadSec: normalizedConfig.preExpiryLeadSec,
    maxProfitableReadRatio: normalizedConfig.maxProfitableReadRatio,
    pauseOnBattery: normalizedConfig.pauseOnBattery,
    allowLatencyPriorityModels: normalizedConfig.allowLatencyPriorityModels,
    config: normalizedConfig,
    hostPresence: parseHostPresence(snapshot.hostPresence),
    pausedSessionIds: Array.from(
      new Set(
        snapshot.pausedSessionIds.filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      ),
    ),
    activePings:
      Number.isFinite(snapshot.activePings) && snapshot.activePings >= 0
        ? Math.floor(snapshot.activePings)
        : 0,
    maxConcurrentPings:
      Number.isFinite(snapshot.maxConcurrentPings) && snapshot.maxConcurrentPings >= 1
        ? Math.floor(snapshot.maxConcurrentPings)
        : 1,
    ...(snapshot.sidecarAvailable === undefined
      ? {}
      : { sidecarAvailable: snapshot.sidecarAvailable === true }),
    updatedAt: Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : Date.now(),
  };
  writeJsonAtomicSync(policyPath, payload);
  return policyPath;
}

/**
 * Fail-open reader for `~/.agentpulse/keepalive-policy.json`.
 */
export function readKeepalivePolicySync(
  options?: KeepaliveStorePathOptions,
): CacheKeepalivePolicySnapshot {
  const policyPath = resolveKeepalivePolicyPath(options);
  const parsed = readJsonObjectBoundedSync(policyPath, MAX_POLICY_BYTES);
  if (parsed === undefined) {
    return createDefaultPolicySnapshot(0);
  }
  const config = parseConfig(parsed);
  const hostPresence = parseHostPresence(parsed['hostPresence']);
  const pausedSessionIds = Array.isArray(parsed['pausedSessionIds'])
    ? parsed['pausedSessionIds'].filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : [];
  const activePingsRaw = Number(parsed['activePings']);
  const maxConcurrentPingsRaw = Number(parsed['maxConcurrentPings']);
  const updatedAtRaw = Number(parsed['updatedAt']);
  return {
    config,
    hostPresence,
    pausedSessionIds,
    activePings:
      Number.isFinite(activePingsRaw) && activePingsRaw >= 0 ? Math.floor(activePingsRaw) : 0,
    maxConcurrentPings:
      Number.isFinite(maxConcurrentPingsRaw) && maxConcurrentPingsRaw >= 1
        ? Math.floor(maxConcurrentPingsRaw)
        : 1,
    ...(typeof parsed['sidecarAvailable'] === 'boolean'
      ? { sidecarAvailable: parsed['sidecarAvailable'] }
      : {}),
    updatedAt: Number.isFinite(updatedAtRaw) ? updatedAtRaw : 0,
  };
}

export function readSidecarHeartbeatSync(
  options?: KeepaliveStorePathOptions,
): KeepaliveSidecarHeartbeat | undefined {
  const heartbeatPath = resolveKeepaliveHeartbeatPath(options);
  const parsed = readJsonObjectBoundedSync(heartbeatPath, MAX_JSON_BYTES);
  if (parsed === undefined) {
    return undefined;
  }
  const updatedAt = Number(parsed['updatedAt']);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
    return undefined;
  }
  const pidRaw = Number(parsed['pid']);
  return {
    ...(Number.isFinite(pidRaw) && pidRaw > 0 ? { pid: Math.floor(pidRaw) } : {}),
    ...(typeof parsed['version'] === 'string' ? { version: parsed['version'] } : {}),
    agentapiAvailable: parsed['agentapiAvailable'] === true,
    agentapiCmd:
      typeof parsed['agentapiCmd'] === 'string'
        ? parsed['agentapiCmd']
        : parsed['agentapiCmd'] === null
          ? null
          : undefined,
    hasLsAddress: parsed['hasLsAddress'] === true,
    updatedAt,
  };
}

export function writeKeepaliveQueueRequestSync(
  request: KeepaliveQueueRequest,
  options?: KeepaliveStorePathOptions,
): string {
  if (!isSafeKeepaliveId(request.requestId)) {
    throw new Error(`Invalid keepalive requestId: ${request.requestId}`);
  }
  if (!isSafeKeepaliveId(request.conversationId)) {
    throw new Error(`Invalid keepalive conversationId: ${request.conversationId}`);
  }
  const queueDir = resolveKeepaliveQueueDir(options);
  const filePath = join(queueDir, `${request.requestId}.json`);
  writeJsonAtomicSync(filePath, request);
  return filePath;
}

export function removeKeepaliveQueueRequestSync(
  requestId: string,
  options?: KeepaliveStorePathOptions,
): void {
  if (!isSafeKeepaliveId(requestId)) {
    return;
  }
  const queueDir = resolveKeepaliveQueueDir(options);
  try {
    unlinkSync(join(queueDir, `${requestId}.json`));
  } catch {
    /* ignore */
  }
}

export function readKeepaliveReceiptSync(
  requestId: string,
  options?: KeepaliveStorePathOptions,
): KeepaliveReceipt | undefined {
  if (!isSafeKeepaliveId(requestId)) {
    return undefined;
  }
  const receiptsDir = resolveKeepaliveReceiptsDir(options);
  const parsed = readJsonObjectBoundedSync(join(receiptsDir, `${requestId}.json`), MAX_JSON_BYTES);
  if (parsed === undefined) {
    return undefined;
  }
  const sentAtRaw = Number(parsed['sentAt']);
  return {
    requestId: typeof parsed['requestId'] === 'string' ? parsed['requestId'] : requestId,
    conversationId:
      typeof parsed['conversationId'] === 'string' ? parsed['conversationId'] : '',
    nonce:
      typeof parsed['nonce'] === 'string'
        ? parsed['nonce']
        : parsed['nonce'] === null
          ? null
          : undefined,
    ok: parsed['ok'] === true,
    exitCode:
      typeof parsed['exitCode'] === 'number' && Number.isFinite(parsed['exitCode'])
        ? parsed['exitCode']
        : parsed['exitCode'] === null
          ? null
          : undefined,
    error:
      typeof parsed['error'] === 'string'
        ? parsed['error']
        : parsed['error'] === null
          ? null
          : undefined,
    skippedReason:
      typeof parsed['skippedReason'] === 'string'
        ? parsed['skippedReason']
        : parsed['skippedReason'] === null
          ? null
          : undefined,
    sentAt: Number.isFinite(sentAtRaw) ? sentAtRaw : 0,
  };
}
