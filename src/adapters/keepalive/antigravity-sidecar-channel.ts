import { randomBytes } from 'node:crypto';

import type {
  CacheKeepaliveChannel,
  KeepaliveDispatchResult,
  KeepaliveDispatchTarget,
} from '../../ports/cache-keepalive.js';
import {
  isSafeKeepaliveId,
  readKeepaliveReceiptSync,
  readSidecarHeartbeatSync,
  removeKeepaliveQueueRequestSync,
  writeKeepaliveQueueRequestSync,
  type KeepaliveStorePathOptions,
} from './fs-keepalive-store.js';

export const DEFAULT_SIDECAR_HEARTBEAT_MAX_AGE_MS = 30_000;
export const DEFAULT_SIDECAR_RECEIPT_TIMEOUT_MS = 9_000;
export const DEFAULT_SIDECAR_POLL_INTERVAL_MS = 250;
const MAX_CLOCK_SKEW_MS = 5_000;

export interface AntigravitySidecarChannelOptions extends KeepaliveStorePathOptions {
  readonly heartbeatMaxAgeMs?: number;
  readonly receiptTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAntigravityAgentType(agentType: string): boolean {
  const normalized = agentType.trim().toLowerCase();
  return normalized === 'antigravity' || normalized === 'agy';
}

function buildSafeRequestId(sessionId: string, dispatchedAt: number, nonce: string): string {
  const stem = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 24) || 'session';
  return `keepalive-${stem}-${dispatchedAt}-${nonce}`;
}

export class AntigravitySidecarChannel implements CacheKeepaliveChannel {
  readonly id = 'antigravity-sidecar';
  readonly capability = 'native_turn' as const;

  private readonly pathOptions: KeepaliveStorePathOptions;
  private readonly heartbeatMaxAgeMs: number;
  private readonly receiptTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options?: AntigravitySidecarChannelOptions) {
    this.pathOptions = {
      ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      ...(options?.dataDir === undefined ? {} : { dataDir: options.dataDir }),
      ...(options?.policyPath === undefined ? {} : { policyPath: options.policyPath }),
      ...(options?.queueDir === undefined ? {} : { queueDir: options.queueDir }),
      ...(options?.receiptsDir === undefined ? {} : { receiptsDir: options.receiptsDir }),
      ...(options?.heartbeatPath === undefined ? {} : { heartbeatPath: options.heartbeatPath }),
    };
    this.heartbeatMaxAgeMs =
      options?.heartbeatMaxAgeMs !== undefined &&
      Number.isFinite(options.heartbeatMaxAgeMs) &&
      options.heartbeatMaxAgeMs > 0
        ? options.heartbeatMaxAgeMs
        : DEFAULT_SIDECAR_HEARTBEAT_MAX_AGE_MS;
    this.receiptTimeoutMs =
      options?.receiptTimeoutMs !== undefined &&
      Number.isFinite(options.receiptTimeoutMs) &&
      options.receiptTimeoutMs > 0
        ? options.receiptTimeoutMs
        : DEFAULT_SIDECAR_RECEIPT_TIMEOUT_MS;
    this.pollIntervalMs =
      options?.pollIntervalMs !== undefined &&
      Number.isFinite(options.pollIntervalMs) &&
      options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : DEFAULT_SIDECAR_POLL_INTERVAL_MS;
    this.now = options?.now ?? (() => Date.now());
    this.sleep = options?.sleep ?? defaultSleep;
  }

  /**
   * True iff the Antigravity keepalive sidecar heartbeat is fresh (within 30s)
   * and reports both `agentapiAvailable === true` and `hasLsAddress === true`.
   */
  isSidecarHealthy(nowMs = this.now()): boolean {
    const heartbeat = readSidecarHeartbeatSync(this.pathOptions);
    if (heartbeat === undefined) {
      return false;
    }
    if (!heartbeat.agentapiAvailable || !heartbeat.hasLsAddress) {
      return false;
    }
    const ageMs = nowMs - heartbeat.updatedAt;
    return ageMs >= -MAX_CLOCK_SKEW_MS && ageMs <= this.heartbeatMaxAgeMs;
  }

  canHandle(target: KeepaliveDispatchTarget): boolean {
    if (!isAntigravityAgentType(target.agentType)) {
      return false;
    }
    return this.isSidecarHealthy(this.now());
  }

  canDispatch(target: KeepaliveDispatchTarget): boolean {
    return this.canHandle(target);
  }

  async sendKeepalive(
    target: KeepaliveDispatchTarget,
    signal?: AbortSignal,
  ): Promise<KeepaliveDispatchResult> {
    return this.dispatch(target, signal);
  }

  async dispatch(
    target: KeepaliveDispatchTarget,
    signal?: AbortSignal,
  ): Promise<KeepaliveDispatchResult> {
    const dispatchedAt = this.now();
    if (!isAntigravityAgentType(target.agentType)) {
      return {
        ok: false,
        outcome: 'unsupported',
        sessionId: target.sessionId,
        channel: this.id,
        dispatchedAt,
        errorMessage: 'unsupported_agent_type',
      };
    }
    if (!this.isSidecarHealthy(dispatchedAt)) {
      return {
        ok: false,
        outcome: 'skipped',
        sessionId: target.sessionId,
        channel: this.id,
        dispatchedAt,
        errorMessage: 'sidecar_unavailable',
      };
    }
    if (!isSafeKeepaliveId(target.sessionId)) {
      return {
        ok: false,
        outcome: 'error',
        sessionId: target.sessionId,
        channel: this.id,
        dispatchedAt,
        errorMessage: 'invalid_conversation_id',
      };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        outcome: 'skipped',
        sessionId: target.sessionId,
        channel: this.id,
        dispatchedAt,
        errorMessage: 'aborted',
      };
    }

    const nonce = randomBytes(4).toString('hex');
    const requestId = buildSafeRequestId(target.sessionId, dispatchedAt, nonce);
    const deadlineMs = dispatchedAt + this.receiptTimeoutMs;
    const prompt = `[vigil-keepalive:${nonce}] Reply OK only.`;

    try {
      writeKeepaliveQueueRequestSync(
        {
          requestId,
          conversationId: target.sessionId,
          nonce,
          prompt,
          createdAt: dispatchedAt,
          deadlineMs,
        },
        this.pathOptions,
      );
    } catch (error) {
      return {
        ok: false,
        outcome: 'error',
        sessionId: target.sessionId,
        channel: this.id,
        dispatchedAt,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }

    while (this.now() <= deadlineMs) {
      const receipt = readKeepaliveReceiptSync(requestId, this.pathOptions);
      if (receipt !== undefined) {
        if (receipt.ok) {
          return {
            ok: true,
            outcome: 'hit',
            sessionId: target.sessionId,
            channel: this.id,
            dispatchedAt,
            completedAt: receipt.sentAt > 0 ? receipt.sentAt : this.now(),
          };
        }
        if (typeof receipt.skippedReason === 'string' && receipt.skippedReason.length > 0) {
          return {
            ok: false,
            outcome: 'skipped',
            sessionId: target.sessionId,
            channel: this.id,
            dispatchedAt,
            completedAt: receipt.sentAt > 0 ? receipt.sentAt : this.now(),
            errorMessage: receipt.skippedReason,
          };
        }
        return {
          ok: false,
          outcome: 'error',
          sessionId: target.sessionId,
          channel: this.id,
          dispatchedAt,
          completedAt: receipt.sentAt > 0 ? receipt.sentAt : this.now(),
          errorMessage: receipt.error ?? 'sidecar_exec_failed',
        };
      }
      if (signal?.aborted) {
        removeKeepaliveQueueRequestSync(requestId, this.pathOptions);
        return {
          ok: false,
          outcome: 'skipped',
          sessionId: target.sessionId,
          channel: this.id,
          dispatchedAt,
          completedAt: this.now(),
          errorMessage: 'aborted',
        };
      }
      const remainingMs = deadlineMs - this.now();
      if (remainingMs <= 0) {
        break;
      }
      await this.sleep(Math.min(this.pollIntervalMs, remainingMs), signal);
    }

    // Final check in case receipt arrived right at deadline boundary.
    const finalReceipt = readKeepaliveReceiptSync(requestId, this.pathOptions);
    if (finalReceipt !== undefined) {
      return {
        ok: finalReceipt.ok,
        outcome: finalReceipt.ok
          ? 'hit'
          : finalReceipt.skippedReason
            ? 'skipped'
            : 'error',
        sessionId: target.sessionId,
        channel: this.id,
        dispatchedAt,
        completedAt: finalReceipt.sentAt > 0 ? finalReceipt.sentAt : this.now(),
        ...(finalReceipt.ok
          ? {}
          : { errorMessage: finalReceipt.skippedReason ?? finalReceipt.error ?? 'sidecar_exec_failed' }),
      };
    }

    removeKeepaliveQueueRequestSync(requestId, this.pathOptions);
    return {
      ok: false,
      outcome: 'error',
      sessionId: target.sessionId,
      channel: this.id,
      dispatchedAt,
      completedAt: this.now(),
      errorMessage: 'timeout',
    };
  }
}
