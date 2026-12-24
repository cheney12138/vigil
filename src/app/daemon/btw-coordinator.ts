// ============================================================================
// Side-Channel /btw Coordinator (Read-only, zero-pollution, Layer 3 isolated)
//
// Strictly read-only wave/session lookup:
//   - NEVER writes steering/ files or logs manual_interrupt
//   - NEVER mutates WorkWave / SessionProjection / FactEvent
//   - Enforces max 1 in-flight request per waveId (auto-aborts prior request)
//   - Enforces global sliding-window rate limit (default 12 req / 60_000ms)
//   - Batches SSE deltas on a throttle window (default 30ms) with flush on settle
//   - Records usage in UsageLedgerPort under reason: 'btw_side_ask' (skips cancel)
// ============================================================================

import {
  buildBtwContextPack,
  trimBtwHistory,
  type BtwEphemeralTurn,
} from '../../domain/btw-context.js';
import type { SessionProjection, TurnProjection, WorkWave } from '../../domain/types.js';
import type { ResolvedLlmEndpoint } from '../../adapters/diagnoser/llm-config-manager.js';
import {
  callLlmCompletionStream,
  LlmHttpError,
  type LlmCompletionResponse,
  type LlmStreamRequest,
} from '../../adapters/diagnoser/llm-http-client.js';
import type {
  BtwAskChunkPayload,
  BtwAskErrorCodeDto,
  BtwAskResponder,
  BtwAskResultPayload,
  UsageLedgerPort,
} from '../../ports/index.js';

export const BTW_DEFAULT_CHUNK_THROTTLE_MS = 30;
export const BTW_DEFAULT_RATE_LIMIT_MAX_PER_MINUTE = 12;
export const BTW_DEFAULT_TIMEOUT_MS = 30_000;
const RATE_LIMIT_WINDOW_MS = 60_000;

export interface BtwWaveContext {
  readonly wave: WorkWave;
  readonly session?: SessionProjection;
  readonly turns?: readonly TurnProjection[];
}

export interface BtwAskInput {
  readonly requestId: string;
  readonly waveId: string;
  readonly sessionId: string;
  readonly question: string;
  readonly history?: readonly BtwEphemeralTurn[];
}

export interface BtwCoordinatorOptions {
  readonly resolveWaveContext: (req: {
    readonly waveId: string;
    readonly sessionId: string;
  }) => BtwWaveContext | undefined;
  readonly resolveEndpoint: () => ResolvedLlmEndpoint | undefined;
  readonly streamCompletion?: (req: LlmStreamRequest) => Promise<LlmCompletionResponse>;
  readonly usageLedger?: UsageLedgerPort;
  readonly emitChunk?: (chunk: BtwAskChunkPayload) => void;
  readonly emitResult?: (result: BtwAskResultPayload) => void;
  readonly now?: () => number;
  readonly chunkThrottleMs?: number;
  readonly rateLimitMaxPerMinute?: number;
  readonly timeoutMs?: number;
}

interface ActiveBtwEntry {
  readonly requestId: string;
  readonly waveId: string;
  readonly abortController: AbortController;
  readonly emitChunk: (chunk: BtwAskChunkPayload) => void;
  readonly emitResult: (result: BtwAskResultPayload) => void;
  cancelled: boolean;
  resultEmitted: boolean;
  seq: number;
  pendingDelta: string;
  accumulatedAnswer: string;
  chunkTimer: ReturnType<typeof setTimeout> | undefined;
}

function isAbortLikeError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

export class BtwCoordinator {
  private readonly resolveWaveContext: BtwCoordinatorOptions['resolveWaveContext'];
  private readonly resolveEndpoint: BtwCoordinatorOptions['resolveEndpoint'];
  private readonly streamCompletion: (req: LlmStreamRequest) => Promise<LlmCompletionResponse>;
  private readonly usageLedger: UsageLedgerPort | undefined;
  private readonly defaultEmitChunk: (chunk: BtwAskChunkPayload) => void;
  private readonly defaultEmitResult: (result: BtwAskResultPayload) => void;
  private readonly now: () => number;
  private readonly chunkThrottleMs: number;
  private readonly rateLimitMaxPerMinute: number;
  private readonly timeoutMs: number;

  private readonly activeByWaveId = new Map<string, ActiveBtwEntry>();
  private readonly activeByRequestId = new Map<string, ActiveBtwEntry>();
  private readonly requestTimestamps: number[] = [];

  constructor(options: BtwCoordinatorOptions) {
    this.resolveWaveContext = options.resolveWaveContext;
    this.resolveEndpoint = options.resolveEndpoint;
    this.streamCompletion = options.streamCompletion ?? callLlmCompletionStream;
    this.usageLedger = options.usageLedger;
    this.defaultEmitChunk = options.emitChunk ?? (() => {});
    this.defaultEmitResult = options.emitResult ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.chunkThrottleMs = Math.max(0, options.chunkThrottleMs ?? BTW_DEFAULT_CHUNK_THROTTLE_MS);
    this.rateLimitMaxPerMinute = Math.max(
      1,
      Math.floor(options.rateLimitMaxPerMinute ?? BTW_DEFAULT_RATE_LIMIT_MAX_PER_MINUTE),
    );
    this.timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? BTW_DEFAULT_TIMEOUT_MS));
  }

  ask(req: BtwAskInput, responder?: BtwAskResponder): void {
    const emitChunk = responder ? (chunk: BtwAskChunkPayload) => responder.emitChunk(chunk) : this.defaultEmitChunk;
    const emitResult = responder ? (result: BtwAskResultPayload) => responder.emitResult(result) : this.defaultEmitResult;

    const trimmedQuestion = req.question.trim();
    if (trimmedQuestion.length === 0) {
      emitResult({
        requestId: req.requestId,
        waveId: req.waveId,
        ok: false,
        errorCode: 'empty_question',
        userMessage: '请输入你想确认的问题',
      });
      return;
    }

    const waveContext = this.resolveWaveContext({
      waveId: req.waveId,
      sessionId: req.sessionId,
    });
    if (waveContext === undefined) {
      emitResult({
        requestId: req.requestId,
        waveId: req.waveId,
        ok: false,
        errorCode: 'wave_not_found',
        userMessage: '当前波次上下文已归档或不存在',
      });
      return;
    }

    const pack = buildBtwContextPack({
      wave: waveContext.wave,
      ...(waveContext.session === undefined ? {} : { session: waveContext.session }),
      ...(waveContext.turns === undefined ? {} : { turns: waveContext.turns }),
      question: trimmedQuestion,
      history: trimBtwHistory(req.history),
    });

    const endpoint = this.resolveEndpoint();
    if (endpoint === undefined) {
      emitResult({
        requestId: req.requestId,
        waveId: req.waveId,
        ok: false,
        channel: 'copy_fallback',
        errorCode: 'no_credentials',
        userMessage: '未检测到可用模型凭证，已打包当前波次上下文',
        fallbackPrompt: pack.fallbackPrompt,
        redactedCount: pack.redactedCount,
      });
      return;
    }

    const nowMs = this.now();
    this.pruneRateLimitWindow(nowMs);
    if (this.requestTimestamps.length >= this.rateLimitMaxPerMinute) {
      emitResult({
        requestId: req.requestId,
        waveId: req.waveId,
        ok: false,
        errorCode: 'rate_limited',
        userMessage: '提问过于频繁，请稍等几秒再试',
        fallbackPrompt: pack.fallbackPrompt,
        redactedCount: pack.redactedCount,
      });
      return;
    }
    this.requestTimestamps.push(nowMs);

    // Concurrency guard: max 1 in-flight request per waveId (and per requestId).
    const priorForWave = this.activeByWaveId.get(req.waveId);
    if (priorForWave !== undefined) {
      this.abortEntry(priorForWave);
    }
    const priorForReq = this.activeByRequestId.get(req.requestId);
    if (priorForReq !== undefined && priorForReq !== priorForWave) {
      this.abortEntry(priorForReq);
    }

    const abortController = new AbortController();
    const entry: ActiveBtwEntry = {
      requestId: req.requestId,
      waveId: req.waveId,
      abortController,
      emitChunk,
      emitResult,
      cancelled: false,
      resultEmitted: false,
      seq: 0,
      pendingDelta: '',
      accumulatedAnswer: '',
      chunkTimer: undefined,
    };

    this.activeByWaveId.set(req.waveId, entry);
    this.activeByRequestId.set(req.requestId, entry);

    const startedAt = nowMs;
    const effectiveTimeoutMs = endpoint.timeoutMs ?? this.timeoutMs;

    const flushPendingChunk = (): void => {
      if (entry.chunkTimer !== undefined) {
        clearTimeout(entry.chunkTimer);
        entry.chunkTimer = undefined;
      }
      if (entry.resultEmitted || entry.cancelled || entry.pendingDelta.length === 0) {
        entry.pendingDelta = '';
        return;
      }
      const delta = entry.pendingDelta;
      entry.pendingDelta = '';
      entry.seq += 1;
      entry.emitChunk({
        requestId: entry.requestId,
        waveId: entry.waveId,
        seq: entry.seq,
        delta,
      });
    };

    const onDelta = (delta: string): void => {
      if (entry.resultEmitted || entry.cancelled || delta.length === 0) {
        return;
      }
      entry.accumulatedAnswer += delta;
      entry.pendingDelta += delta;
      if (this.chunkThrottleMs <= 0) {
        flushPendingChunk();
      } else if (entry.chunkTimer === undefined) {
        entry.chunkTimer = setTimeout(() => {
          flushPendingChunk();
        }, this.chunkThrottleMs);
      }
    };

    void Promise.resolve()
      .then(() =>
        this.streamCompletion({
          baseUrl: endpoint.baseUrl,
          apiKey: endpoint.apiKey,
          model: endpoint.model,
          apiFormat: endpoint.apiFormat,
          authHeaderMode: endpoint.authHeaderMode,
          systemPrompt: pack.systemPrompt,
          userPrompt: pack.userPrompt,
          timeoutMs: effectiveTimeoutMs,
          signal: abortController.signal,
          onDelta,
        }),
      )
      .then((response) => {
        if (entry.resultEmitted || entry.cancelled) {
          return;
        }
        flushPendingChunk();
        const latencyMs = Math.max(0, this.now() - startedAt);
        const answer = response.text.length > 0 ? response.text : entry.accumulatedAnswer;
        this.recordUsage({
          ts: this.now(),
          provider: endpoint.providerName,
          model: endpoint.model,
          sessionId: req.sessionId,
          targetId: req.waveId,
          reason: 'btw_side_ask',
          outcome: 'remote_call',
          promptTokens: response.usage.promptTokens,
          completionTokens: response.usage.completionTokens,
          totalTokens: response.usage.totalTokens,
          promptCacheHitTokens: response.usage.promptCacheHitTokens,
          latencyMs,
        });
        this.finishEntry(entry, {
          requestId: entry.requestId,
          waveId: entry.waveId,
          ok: true,
          answer,
          channel: 'http_direct',
          modelLabel: endpoint.model,
          source: endpoint.source,
          latencyMs,
          usage: {
            promptTokens: response.usage.promptTokens,
            completionTokens: response.usage.completionTokens,
            ...(response.usage.promptCacheHitTokens > 0
              ? { cacheHitTokens: response.usage.promptCacheHitTokens }
              : {}),
          },
          redactedCount: pack.redactedCount,
        });
      })
      .catch((error: unknown) => {
        if (entry.resultEmitted || entry.cancelled) {
          return;
        }
        const latencyMs = Math.max(0, this.now() - startedAt);
        const mapped = this.mapError(error, abortController.signal.aborted, effectiveTimeoutMs);
        if (mapped.errorCode === 'cancelled') {
          this.finishEntry(entry, {
            requestId: entry.requestId,
            waveId: entry.waveId,
            ok: false,
            errorCode: 'cancelled',
            userMessage: mapped.userMessage,
          });
          return;
        }

        const errUsage = error instanceof LlmHttpError ? error.usage : undefined;
        this.recordUsage({
          ts: this.now(),
          provider: endpoint.providerName,
          model: endpoint.model,
          sessionId: req.sessionId,
          targetId: req.waveId,
          reason: 'btw_side_ask',
          outcome: 'degraded',
          promptTokens: errUsage?.promptTokens ?? 0,
          completionTokens: errUsage?.completionTokens ?? 0,
          totalTokens: errUsage?.totalTokens ?? 0,
          promptCacheHitTokens: errUsage?.promptCacheHitTokens ?? 0,
          latencyMs,
          verified: mapped.errorCode,
        });

        this.finishEntry(entry, {
          requestId: entry.requestId,
          waveId: entry.waveId,
          ok: false,
          errorCode: mapped.errorCode,
          userMessage: mapped.userMessage,
          fallbackPrompt: pack.fallbackPrompt,
          redactedCount: pack.redactedCount,
        });
      });
  }

  cancel(req: { readonly requestId: string; readonly waveId?: string }): boolean {
    const entry = this.activeByRequestId.get(req.requestId);
    if (entry === undefined) {
      return false;
    }
    if (req.waveId !== undefined && entry.waveId !== req.waveId) {
      return false;
    }
    this.abortEntry(entry);
    return true;
  }

  dispose(): void {
    const entries = [...this.activeByRequestId.values()];
    for (const entry of entries) {
      this.abortEntry(entry);
    }
  }

  getActiveCount(): number {
    return this.activeByRequestId.size;
  }

  private abortEntry(entry: ActiveBtwEntry): void {
    entry.cancelled = true;
    this.finishEntry(entry, {
      requestId: entry.requestId,
      waveId: entry.waveId,
      ok: false,
      errorCode: 'cancelled',
      userMessage: '已停止',
    });
    if (!entry.abortController.signal.aborted) {
      entry.abortController.abort();
    }
  }

  private finishEntry(entry: ActiveBtwEntry, result: BtwAskResultPayload): void {
    if (entry.resultEmitted) {
      return;
    }
    entry.resultEmitted = true;
    if (entry.chunkTimer !== undefined) {
      clearTimeout(entry.chunkTimer);
      entry.chunkTimer = undefined;
    }
    entry.pendingDelta = '';
    if (this.activeByWaveId.get(entry.waveId) === entry) {
      this.activeByWaveId.delete(entry.waveId);
    }
    if (this.activeByRequestId.get(entry.requestId) === entry) {
      this.activeByRequestId.delete(entry.requestId);
    }
    entry.emitResult(result);
  }

  private pruneRateLimitWindow(nowMs: number): void {
    const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0]! <= cutoff) {
      this.requestTimestamps.shift();
    }
  }

  private mapError(
    error: unknown,
    signalAborted: boolean,
    effectiveTimeoutMs: number,
  ): { readonly errorCode: BtwAskErrorCodeDto; readonly userMessage: string } {
    if (error instanceof LlmHttpError) {
      if (error.isCancelled) {
        return { errorCode: 'cancelled', userMessage: '已停止' };
      }
      if (error.isTimeout) {
        const timeoutSec = Math.max(1, Math.round(effectiveTimeoutMs / 1000));
        return {
          errorCode: 'timeout',
          userMessage: `回答超时（${timeoutSec}s），可缩短问题或重试`,
        };
      }
      if (error.httpStatus === 401 || error.httpStatus === 403) {
        return {
          errorCode: 'auth_failed',
          userMessage: '模型凭证鉴权失败，请检查 Key 或代理配置',
        };
      }
      if (
        error.httpStatus === 429 ||
        (error.httpStatus !== undefined && error.httpStatus >= 500)
      ) {
        return {
          errorCode: 'quota_or_upstream',
          userMessage: '模型服务暂时不可用或额度不足，请稍后重试',
        };
      }
      return {
        errorCode: 'network_error',
        userMessage: '模型请求失败，请检查网络或代理配置',
      };
    }

    if (signalAborted || isAbortLikeError(error)) {
      return { errorCode: 'cancelled', userMessage: '已停止' };
    }

    return {
      errorCode: 'network_error',
      userMessage: '模型请求失败，请检查网络或代理配置',
    };
  }

  private recordUsage(entry: Parameters<UsageLedgerPort['record']>[0]): void {
    if (this.usageLedger === undefined) return;
    try {
      this.usageLedger.record(entry);
    } catch {
      /* fail-open: usage ledger write failures must never break side-channel UX */
    }
  }
}
