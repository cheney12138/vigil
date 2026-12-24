import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ResolvedLlmEndpoint } from '../../src/adapters/diagnoser/llm-config-manager.js';
import {
  LlmHttpError,
  type LlmCompletionResponse,
  type LlmStreamRequest,
} from '../../src/adapters/diagnoser/llm-http-client.js';
import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { BtwCoordinator } from '../../src/app/daemon/btw-coordinator.js';
import type { SessionProjection, WorkWave } from '../../src/domain/types.js';
import type {
  BtwAskChunkPayload,
  BtwAskResultPayload,
  IpcServerMessage,
  LlmUsageRecord,
  UsageLedgerPort,
} from '../../src/ports/index.js';

function makeEndpoint(overrides: Partial<ResolvedLlmEndpoint> = {}): ResolvedLlmEndpoint {
  return {
    profileId: 'pi:deepseek',
    providerName: 'Pi 自动发现',
    baseUrl: 'https://api.example.com/v1',
    apiKey: ['sk', 'syntheticTestKey000001'].join('-'),
    model: 'deepseek-chat',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    source: 'pi-models-json',
    sourceDetail: '~/.pi/agent/models.json',
    ...overrides,
  };
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-1',
    primarySessionId: 'sess-1',
    sessionIds: ['sess-1'],
    agentType: 'pi',
    cwd: '/repo/demo',
    projectName: 'demo',
    title: '实现 /btw 旁路问答',
    summary: '正在补齐协调器与 IPC 协议。',
    userPrompt: '帮我加旁路问答，别打断主线程',
    isRunning: true,
    startedAt: 1000,
    lastActivityAt: 2000,
    touchedFiles: ['src/app/daemon/btw-coordinator.ts'],
    inspectedFiles: ['src/ports/live.ts'],
    alerts: [],
    microSteps: [],
    timeline: [],
    codeChanges: [],
    planSteps: [],
    ...overrides,
  } as unknown as WorkWave;
}

function makeSession(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    turns: [],
    alerts: [],
    episodes: [],
    ...overrides,
  } as unknown as SessionProjection;
}

function makeLedger(): { ledger: UsageLedgerPort; records: LlmUsageRecord[] } {
  const records: LlmUsageRecord[] = [];
  const ledger: UsageLedgerPort = {
    record: (entry) => {
      records.push(entry);
    },
    getSummary: () => ({
      model: 'deepseek-chat',
      remoteCalls: records.filter((r) => r.outcome === 'remote_call').length,
      localCacheHits: 0,
      degradedCalls: records.filter((r) => r.outcome === 'degraded').length,
      promptTokens: records.reduce((s, r) => s + r.promptTokens, 0),
      completionTokens: records.reduce((s, r) => s + r.completionTokens, 0),
      totalTokens: records.reduce((s, r) => s + r.totalTokens, 0),
      promptCacheHitTokens: records.reduce((s, r) => s + r.promptCacheHitTokens, 0),
      avgLatencyMs: 0,
    }),
  };
  return { ledger, records };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await delay(5);
  }
}

describe('BtwCoordinator', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('streams throttled monotonic chunks, flushes before terminal ok result, records usageLedger, and never mutates input wave/session', async () => {
    const wave = Object.freeze(makeWave({ touchedFiles: Object.freeze(['a.ts']) as unknown as string[] }));
    const session = Object.freeze(makeSession());
    const waveSnapshot = JSON.stringify(wave);
    const sessionSnapshot = JSON.stringify(session);

    const chunks: BtwAskChunkPayload[] = [];
    const results: BtwAskResultPayload[] = [];
    const { ledger, records } = makeLedger();
    let clock = 10_000;

    const coordinator = new BtwCoordinator({
      resolveWaveContext: () => ({ wave, session, turns: [] }),
      resolveEndpoint: () => makeEndpoint(),
      usageLedger: ledger,
      now: () => clock,
      chunkThrottleMs: 30,
      emitChunk: (chunk) => chunks.push(chunk),
      emitResult: (result) => results.push(result),
      streamCompletion: async (req: LlmStreamRequest): Promise<LlmCompletionResponse> => {
        expect(req.systemPrompt).toContain('旁路只读助手');
        expect(req.userPrompt).toContain('改了什么文件');
        // Burst within 30ms window -> should batch into seq 1
        req.onDelta?.('刚才');
        req.onDelta?.('修改了 ');
        await delay(45);
        // After throttle flush -> second batch
        req.onDelta?.('a.ts');
        clock += 120;
        return {
          text: '刚才修改了 a.ts',
          resolvedEndpoint: 'https://api.example.com/v1/chat/completions',
          httpStatus: 200,
          usage: {
            promptTokens: 320,
            completionTokens: 48,
            totalTokens: 368,
            promptCacheHitTokens: 64,
          },
        };
      },
    });

    coordinator.ask({
      requestId: 'req-1',
      waveId: 'wave-1',
      sessionId: 'sess-1',
      question: '改了什么文件？',
    });

    await waitFor(() => results.length === 1);

    expect(chunks.map((c) => c.seq)).toEqual([1, 2]);
    expect(chunks.map((c) => c.delta).join('')).toBe('刚才修改了 a.ts');
    expect(results[0]).toMatchObject({
      requestId: 'req-1',
      waveId: 'wave-1',
      ok: true,
      answer: '刚才修改了 a.ts',
      channel: 'http_direct',
      modelLabel: 'deepseek-chat',
      source: 'pi-models-json',
      latencyMs: 120,
      usage: {
        promptTokens: 320,
        completionTokens: 48,
        cacheHitTokens: 64,
      },
      redactedCount: 0,
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      reason: 'btw_side_ask',
      outcome: 'remote_call',
      model: 'deepseek-chat',
      provider: 'Pi 自动发现',
      sessionId: 'sess-1',
      targetId: 'wave-1',
      promptTokens: 320,
      completionTokens: 48,
      totalTokens: 368,
      promptCacheHitTokens: 64,
      latencyMs: 120,
    });

    expect(JSON.stringify(wave)).toBe(waveSnapshot);
    expect(JSON.stringify(session)).toBe(sessionSnapshot);
    expect(coordinator.getActiveCount()).toBe(0);
  });

  it('falls back to copy_fallback with redacted fallbackPrompt when no credentials exist', () => {
    const syntheticKey = ['sk', 'superSecretLeak123456'].join('-');
    const results: BtwAskResultPayload[] = [];
    const { ledger, records } = makeLedger();

    const coordinator = new BtwCoordinator({
      resolveWaveContext: () => ({
        wave: makeWave({ summary: `调试 token ${syntheticKey}` }),
        session: makeSession(),
      }),
      resolveEndpoint: () => undefined,
      usageLedger: ledger,
      emitResult: (r) => results.push(r),
    });

    coordinator.ask({
      requestId: 'req-nocred',
      waveId: 'wave-1',
      sessionId: 'sess-1',
      question: `这个报错是啥 ${syntheticKey}`,
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      requestId: 'req-nocred',
      waveId: 'wave-1',
      ok: false,
      channel: 'copy_fallback',
      errorCode: 'no_credentials',
      userMessage: '未检测到可用模型凭证，已打包当前波次上下文',
    });
    expect(results[0]!.fallbackPrompt).toBeDefined();
    expect(results[0]!.fallbackPrompt).not.toContain(syntheticKey);
    expect(results[0]!.fallbackPrompt).toContain('[REDACTED]');
    expect(results[0]!.redactedCount).toBeGreaterThanOrEqual(2);
    expect(records).toHaveLength(0);
  });

  it('aborts prior in-flight request when a new btw_ask arrives on the same waveId', async () => {
    const results: BtwAskResultPayload[] = [];
    const chunks: BtwAskChunkPayload[] = [];
    const signals: AbortSignal[] = [];
    let callCount = 0;

    const coordinator = new BtwCoordinator({
      resolveWaveContext: () => ({ wave: makeWave(), session: makeSession() }),
      resolveEndpoint: () => makeEndpoint(),
      emitChunk: (c) => chunks.push(c),
      emitResult: (r) => results.push(r),
      chunkThrottleMs: 0,
      streamCompletion: async (req) => {
        callCount += 1;
        const myCall = callCount;
        if (req.signal) signals.push(req.signal);
        if (myCall === 1) {
          req.onDelta?.('old-');
          await new Promise<void>((_, reject) => {
            req.signal?.addEventListener('abort', () => {
              reject(new LlmHttpError('cancelled', 'url', undefined, undefined, { isCancelled: true }));
            });
          });
        }
        req.onDelta?.('new-answer');
        return {
          text: 'new-answer',
          resolvedEndpoint: 'url',
          httpStatus: 200,
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, promptCacheHitTokens: 0 },
        };
      },
    });

    coordinator.ask({ requestId: 'r1', waveId: 'wave-1', sessionId: 'sess-1', question: 'first?' });
    await delay(10);
    coordinator.ask({ requestId: 'r2', waveId: 'wave-1', sessionId: 'sess-1', question: 'second?' });

    await waitFor(() => results.length === 2);

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(results.find((r) => r.requestId === 'r1')).toMatchObject({
      ok: false,
      errorCode: 'cancelled',
    });
    expect(results.find((r) => r.requestId === 'r2')).toMatchObject({
      ok: true,
      answer: 'new-answer',
    });
    expect(results.filter((r) => r.requestId === 'r1')).toHaveLength(1);
    expect(results.filter((r) => r.requestId === 'r2')).toHaveLength(1);
    expect(coordinator.getActiveCount()).toBe(0);
  });

  it('cancels an in-flight stream on explicit btw_ask_cancel and skips usageLedger', async () => {
    const results: BtwAskResultPayload[] = [];
    const { ledger, records } = makeLedger();
    let aborted = false;

    const coordinator = new BtwCoordinator({
      resolveWaveContext: () => ({ wave: makeWave(), session: makeSession() }),
      resolveEndpoint: () => makeEndpoint(),
      usageLedger: ledger,
      emitResult: (r) => results.push(r),
      streamCompletion: async (req) => {
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new LlmHttpError('cancelled', 'url', undefined, undefined, { isCancelled: true }));
          });
        });
        throw new Error('unreachable');
      },
    });

    coordinator.ask({ requestId: 'req-c', waveId: 'wave-1', sessionId: 'sess-1', question: '慢吗？' });
    await delay(10);
    expect(coordinator.cancel({ requestId: 'req-c', waveId: 'wave-1' })).toBe(true);
    expect(coordinator.cancel({ requestId: 'req-c', waveId: 'wave-1' })).toBe(false);

    await delay(20);
    expect(aborted).toBe(true);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      requestId: 'req-c',
      waveId: 'wave-1',
      ok: false,
      errorCode: 'cancelled',
    });
    expect(results[0]?.fallbackPrompt).toBeUndefined();
    expect(records).toHaveLength(0);
    expect(coordinator.getActiveCount()).toBe(0);
  });

  it('enforces global sliding-window rate limit (> 12 requests per 60s)', async () => {
    const results: BtwAskResultPayload[] = [];
    let clock = 100_000;

    const coordinator = new BtwCoordinator({
      resolveWaveContext: () => ({ wave: makeWave(), session: makeSession() }),
      resolveEndpoint: () => makeEndpoint(),
      now: () => clock,
      rateLimitMaxPerMinute: 12,
      emitResult: (r) => results.push(r),
      streamCompletion: async () => ({
        text: 'ok',
        resolvedEndpoint: 'url',
        httpStatus: 200,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, promptCacheHitTokens: 0 },
      }),
    });

    for (let i = 1; i <= 13; i += 1) {
      coordinator.ask({
        requestId: `req-${i}`,
        waveId: `wave-${i}`,
        sessionId: 'sess-1',
        question: `q${i}`,
      });
    }

    await waitFor(() => results.length === 13);
    const limited = results.find((r) => r.requestId === 'req-13');
    expect(limited).toMatchObject({
      ok: false,
      errorCode: 'rate_limited',
      userMessage: '提问过于频繁，请稍等几秒再试',
    });

    // Advance past the 60s window -> allowed again
    clock += 60_001;
    coordinator.ask({
      requestId: 'req-14',
      waveId: 'wave-14',
      sessionId: 'sess-1',
      question: 'after window',
    });
    await waitFor(() => results.length === 14);
    expect(results.find((r) => r.requestId === 'req-14')).toMatchObject({ ok: true });
  });

  it('maps validation and HTTP errors to friendly Chinese messages and attaches fallbackPrompt', async () => {
    const scenarios: Array<{
      name: string;
      waveFound?: boolean;
      question?: string;
      error?: unknown;
      expectedCode: string;
      expectedMessage: string;
      expectFallback: boolean;
      expectLedger: boolean;
    }> = [
      {
        name: 'empty_question',
        question: '   ',
        expectedCode: 'empty_question',
        expectedMessage: '请输入你想确认的问题',
        expectFallback: false,
        expectLedger: false,
      },
      {
        name: 'wave_not_found',
        waveFound: false,
        expectedCode: 'wave_not_found',
        expectedMessage: '当前波次上下文已归档或不存在',
        expectFallback: false,
        expectLedger: false,
      },
      {
        name: '401 auth_failed',
        error: new LlmHttpError('Unauthorized', 'url', 401),
        expectedCode: 'auth_failed',
        expectedMessage: '模型凭证鉴权失败，请检查 Key 或代理配置',
        expectFallback: true,
        expectLedger: true,
      },
      {
        name: '403 auth_failed',
        error: new LlmHttpError('Forbidden', 'url', 403),
        expectedCode: 'auth_failed',
        expectedMessage: '模型凭证鉴权失败，请检查 Key 或代理配置',
        expectFallback: true,
        expectLedger: true,
      },
      {
        name: '429 quota_or_upstream',
        error: new LlmHttpError('Rate limit', 'url', 429),
        expectedCode: 'quota_or_upstream',
        expectedMessage: '模型服务暂时不可用或额度不足，请稍后重试',
        expectFallback: true,
        expectLedger: true,
      },
      {
        name: '503 quota_or_upstream',
        error: new LlmHttpError('Unavailable', 'url', 503),
        expectedCode: 'quota_or_upstream',
        expectedMessage: '模型服务暂时不可用或额度不足，请稍后重试',
        expectFallback: true,
        expectLedger: true,
      },
      {
        name: 'timeout',
        error: new LlmHttpError('Timeout', 'url', undefined, undefined, { isTimeout: true }),
        expectedCode: 'timeout',
        expectedMessage: '回答超时（30s），可缩短问题或重试',
        expectFallback: true,
        expectLedger: true,
      },
      {
        name: 'network_error',
        error: new TypeError('fetch failed'),
        expectedCode: 'network_error',
        expectedMessage: '模型请求失败，请检查网络或代理配置',
        expectFallback: true,
        expectLedger: true,
      },
    ];

    for (const s of scenarios) {
      const results: BtwAskResultPayload[] = [];
      const { ledger, records } = makeLedger();
      const coordinator = new BtwCoordinator({
        resolveWaveContext: () =>
          s.waveFound === false ? undefined : { wave: makeWave(), session: makeSession() },
        resolveEndpoint: () => makeEndpoint(),
        usageLedger: ledger,
        emitResult: (r) => results.push(r),
        streamCompletion: async () => {
          throw s.error ?? new Error('unexpected');
        },
      });

      coordinator.ask({
        requestId: `req-${s.name}`,
        waveId: 'wave-1',
        sessionId: 'sess-1',
        question: s.question ?? '为什么？',
      });

      await waitFor(() => results.length === 1);
      expect(results[0], s.name).toMatchObject({
        ok: false,
        errorCode: s.expectedCode,
        userMessage: s.expectedMessage,
      });
      if (s.expectFallback) {
        expect(results[0]!.fallbackPrompt, s.name).toBeTruthy();
      } else {
        expect(results[0]!.fallbackPrompt, s.name).toBeUndefined();
      }
      expect(records, s.name).toHaveLength(s.expectLedger ? 1 : 0);
      if (s.expectLedger) {
        expect(records[0]!.reason).toBe('btw_side_ask');
        expect(records[0]!.outcome).toBe('degraded');
      }
    }
  });

  it('streams btw_ask -> btw_ask_chunk -> btw_ask_result and supports btw_ask_cancel over real UnixSocketServer <-> UnixSocketClient', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vigil-btw-ipc-'));
    tempDirs.push(dir);
    const socketPath = path.join(dir, 'test.sock');

    const coordinator = new BtwCoordinator({
      resolveWaveContext: ({ waveId }) =>
        waveId === 'wave-ipc' ? { wave: makeWave({ id: 'wave-ipc' }), session: makeSession() } : undefined,
      resolveEndpoint: () => makeEndpoint(),
      chunkThrottleMs: 10,
      streamCompletion: async (req) => {
        if (req.userPrompt.includes('cancel-me')) {
          await new Promise<void>((_, reject) => {
            req.signal?.addEventListener('abort', () => {
              reject(new LlmHttpError('cancelled', 'url', undefined, undefined, { isCancelled: true }));
            });
          });
        }
        req.onDelta?.('hello ');
        await delay(25);
        req.onDelta?.('world');
        return {
          text: 'hello world',
          resolvedEndpoint: 'url',
          httpStatus: 200,
          usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24, promptCacheHitTokens: 0 },
        };
      },
    });

    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => ({
        type: 'snapshot',
        sessions: [],
        workspaces: [],
        ts: Date.now(),
      }),
      onBtwAsk: (req, responder) => coordinator.ask(req, responder),
      onBtwAskCancel: (req) => {
        coordinator.cancel(req);
      },
    });

    const client = new UnixSocketClient({
      socketPath,
      autoSubscribe: false,
      reconnect: false,
    });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    await client.connect();

    try {
      // 1) Happy streaming path
      client.send({
        type: 'btw_ask',
        requestId: 'ipc-1',
        waveId: 'wave-ipc',
        sessionId: 'sess-1',
        question: '进展如何？',
      });

      await waitFor(() =>
        received.some((m) => m.type === 'btw_ask_result' && m.requestId === 'ipc-1'),
      );

      const chunks = received.filter(
        (m): m is Extract<IpcServerMessage, { type: 'btw_ask_chunk' }> =>
          m.type === 'btw_ask_chunk' && m.requestId === 'ipc-1',
      );
      expect(chunks.map((c) => c.seq)).toEqual([1, 2]);
      expect(chunks.map((c) => c.delta).join('')).toBe('hello world');

      const result = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'btw_ask_result' }> =>
          m.type === 'btw_ask_result' && m.requestId === 'ipc-1',
      );
      expect(result).toMatchObject({
        type: 'btw_ask_result',
        requestId: 'ipc-1',
        waveId: 'wave-ipc',
        ok: true,
        answer: 'hello world',
        channel: 'http_direct',
        modelLabel: 'deepseek-chat',
      });

      // 2) Cancel path
      client.send({
        type: 'btw_ask',
        requestId: 'ipc-2',
        waveId: 'wave-ipc',
        sessionId: 'sess-1',
        question: 'cancel-me',
      });
      await delay(15);
      client.send({
        type: 'btw_ask_cancel',
        requestId: 'ipc-2',
        waveId: 'wave-ipc',
      });

      await waitFor(() =>
        received.some((m) => m.type === 'btw_ask_result' && m.requestId === 'ipc-2'),
      );
      const cancelResult = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'btw_ask_result' }> =>
          m.type === 'btw_ask_result' && m.requestId === 'ipc-2',
      );
      expect(cancelResult).toMatchObject({
        ok: false,
        errorCode: 'cancelled',
      });
    } finally {
      coordinator.dispose();
      client.close();
      await server.stop();
    }
  });
});
