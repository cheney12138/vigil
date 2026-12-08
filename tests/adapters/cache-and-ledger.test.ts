import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  Episode,
  L2DiagnosisRequest,
  SemanticAnnotation,
  TurnProjection,
} from '../../src/domain/types.js';
import {
  FileSemanticCache,
  JsonlUsageLedger,
  OpenAICompatibleDiagnoserAdapter,
  buildTurnCacheKey,
  defaultPulseStateDir,
  packDiagnosisPrompt,
} from '../../src/adapters/diagnoser/index.js';

// ============================================================================
// Fixtures
// ============================================================================

const TS = 1_735_000_000_000;

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep-7',
    turnIndex: 3,
    phase: 'verifying',
    startedAt: TS,
    factIds: ['f3', 'f4', 'f5'],
    actionCount: 6,
    toolsUsed: { edit: 3, bash: 2, read: 1 },
    evidenceLevel: 'verified_pass',
    touchedFiles: ['src/adapters/diagnoser/index.ts'],
    inspectedFiles: ['src/domain/types.ts'],
    probeCount: 1,
    verifyPassCount: 2,
    verifyFailCount: 0,
    mutationCount: 2,
    ruleAlerts: [],
    ...overrides,
  };
}

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '给 L2 诊断器加本地缓存与用量审计',
    startedAt: TS,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [
      { phase: 'exploring', actionCount: 4, verifyPassCount: 0, verifyFailCount: 0, mutationCount: 0, probeCount: 0 },
      { phase: 'mutating', actionCount: 8, verifyPassCount: 0, verifyFailCount: 0, mutationCount: 3, probeCount: 0 },
      { phase: 'verifying', actionCount: 2, verifyPassCount: 2, verifyFailCount: 0, mutationCount: 0, probeCount: 0 },
    ],
    episodeIds: ['ep-7'],
    representativeEpisodeId: 'ep-7',
    actionCount: 14,
    mutationCount: 3,
    verifyPassCount: 2,
    verifyFailCount: 0,
    probeCount: 1,
    toolsUsed: { edit: 6, bash: 4, read: 4 },
    touchedFiles: ['src/adapters/diagnoser/index.ts', 'src/adapters/diagnoser/file-semantic-cache.ts'],
    inspectedFiles: ['src/domain/types.ts', 'src/ports/index.ts'],
    activeAlertCount: 0,
    contentHash: 'hash-a',
    ...overrides,
  };
}

function makeRequest(overrides: Partial<L2DiagnosisRequest> = {}): L2DiagnosisRequest {
  return {
    sessionId: 'sess-cache',
    userPrompt: '给 L2 诊断器加本地缓存与用量审计',
    episode: makeEpisode(),
    turn: makeTurn(),
    recentFacts: [],
    alerts: [],
    reason: 'episode_closed',
    ...overrides,
  };
}

const PAYLOAD = {
  stageTitle: '给诊断器装本地缓存',
  whatChanged: '新增 FileSemanticCache 与 JsonlUsageLedger，并接进 OpenAI 兼容诊断器主链路。',
  decisionNote: '缓存键用 sessionId + targetId + contentHash，重启后仍能命中。',
  verdict: 'grounded_progress',
  confidence: 'high',
  citedFactIds: ['f3', 'f4'],
  oneLineSummary: '整轮完成缓存与账本接入，验证通过后交付。',
  steeringPrompt: null,
};

function chatResponse(payload: unknown, usage?: Record<string, number>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: JSON.stringify(payload) } }],
      ...(usage !== undefined ? { usage } : {}),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeAnnotation(overrides: Partial<SemanticAnnotation> = {}): SemanticAnnotation {
  return {
    id: 'llm:sess-cache:turn-1',
    targetEpisodeId: 'ep-7',
    targetTurnId: 'turn-1',
    contentHash: 'hash-a',
    verdict: 'grounded_progress',
    confidence: 'high',
    citedFactIds: ['f3'],
    verificationStatus: 'pending',
    oneLineSummary: '旧叙事',
    createdAt: TS,
    ...overrides,
  };
}

// ============================================================================
// FileSemanticCache
// ============================================================================

describe('FileSemanticCache', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-pulse-cache-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('persists annotations across instances and evicts the oldest entry', async () => {
    const filePath = path.join(tmpDir, 'cache', 'turn-narratives.json');
    const cache = new FileSemanticCache({ filePath, maxEntries: 5 });

    const keyA = buildTurnCacheKey('sess-cache', 'turn-1', 'hash-a');
    expect(keyA).toBe('sess-cache::turn-1::hash-a::v3');
    const keyB = buildTurnCacheKey('sess-cache', 'turn-2', 'hash-b');

    cache.set(keyA, makeAnnotation({ id: 'a', contentHash: 'hash-a' }));
    cache.set(keyB, makeAnnotation({ id: 'b', contentHash: 'hash-b' }));
    await cache.flush();

    // 重新实例化：磁盘快照必须可被复原。
    const reloaded = new FileSemanticCache({ filePath, maxEntries: 5 });
    expect(reloaded.get(keyA)?.id).toBe('a');
    expect(reloaded.get(keyB)?.id).toBe('b');

    // 超容量淘汰最旧条目（插入顺序即 LRU 顺序）。
    const bounded = new FileSemanticCache({ filePath: path.join(tmpDir, 'bounded.json'), maxEntries: 2 });
    const key1 = buildTurnCacheKey('sess-cache', 'turn-1', 'h1');
    const key2 = buildTurnCacheKey('sess-cache', 'turn-2', 'h2');
    const key3 = buildTurnCacheKey('sess-cache', 'turn-3', 'h3');
    bounded.set(key1, makeAnnotation({ id: '1' }));
    bounded.set(key2, makeAnnotation({ id: '2' }));
    bounded.set(key3, makeAnnotation({ id: '3' }));

    expect(bounded.size).toBe(2);
    expect(bounded.get(key1)).toBeUndefined();
    expect(bounded.get(key2)?.id).toBe('2');
    expect(bounded.get(key3)?.id).toBe('3');

    // 写盘是原子替换：文件里只剩合法 JSON，且没有遗留 .tmp。
    const raw = await readFile(filePath, 'utf8');
    expect(() => JSON.parse(raw)).not.toThrow();
    await expect(readFile(`${filePath}.${process.pid}.tmp`, 'utf8')).rejects.toThrow();
  });

  it('returns defensive copies so callers cannot mutate the cache in place', () => {
    const cache = new FileSemanticCache({
      filePath: path.join(tmpDir, 'turn-narratives.json'),
      maxEntries: 10,
    });
    const key = buildTurnCacheKey('sess-cache', 'turn-1', 'hash-a');
    cache.set(key, makeAnnotation());

    const hit = cache.get(key);
    expect(hit).toBeDefined();
    hit?.citedFactIds.push('forged-fact');
    expect(cache.get(key)?.citedFactIds).toEqual(['f3']);
  });

  it('degrades to an empty cache on a corrupt file instead of throwing', async () => {
    const filePath = path.join(tmpDir, 'turn-narratives.json');
    await writeFile(filePath, '{ this is not json', 'utf8');

    const cache = new FileSemanticCache({ filePath });
    expect(cache.size).toBe(0);
    expect(cache.get(buildTurnCacheKey('s', 't', 'h'))).toBeUndefined();
  });

  it('honours AGENT_PULSE_STATE_DIR for the default state directory', () => {
    const previous = process.env['AGENT_PULSE_STATE_DIR'];
    process.env['AGENT_PULSE_STATE_DIR'] = tmpDir;
    try {
      expect(defaultPulseStateDir()).toBe(tmpDir);
      const cache = new FileSemanticCache();
      expect(cache.filePath).toBe(path.join(tmpDir, 'cache', 'turn-narratives.json'));
    } finally {
      if (previous === undefined) delete process.env['AGENT_PULSE_STATE_DIR'];
      else process.env['AGENT_PULSE_STATE_DIR'] = previous;
    }
  });
});

// ============================================================================
// JsonlUsageLedger
// ============================================================================

describe('JsonlUsageLedger', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-pulse-ledger-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('aggregates metrics and replays them from the JSONL file', async () => {
    const filePath = path.join(tmpDir, 'usage-ledger.jsonl');
    const ledger = new JsonlUsageLedger({ filePath, defaultModel: 'fallback-model' });

    expect(ledger.getSummary()).toMatchObject({
      model: 'fallback-model',
      remoteCalls: 0,
      localCacheHits: 0,
      degradedCalls: 0,
      avgLatencyMs: 0,
      ledgerPath: filePath,
    });

    ledger.record({
      ts: TS,
      provider: 'catboss',
      model: 'deepseek-v4.1-flash',
      sessionId: 'sess-cache',
      targetId: 'turn-1',
      contentHash: 'hash-a',
      reason: 'episode_closed',
      outcome: 'remote_call',
      promptTokens: 1200,
      completionTokens: 80,
      totalTokens: 1280,
      promptCacheHitTokens: 1024,
      latencyMs: 200,
    });
    ledger.record({
      ts: TS + 1,
      provider: 'catboss',
      model: 'deepseek-v4.1-flash',
      sessionId: 'sess-cache',
      targetId: 'turn-1',
      reason: 'episode_closed',
      outcome: 'local_hit',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptCacheHitTokens: 0,
      latencyMs: 0,
    });
    ledger.record({
      ts: TS + 2,
      provider: 'catboss',
      model: 'deepseek-v4.1-flash',
      sessionId: 'sess-cache',
      targetId: 'turn-1',
      reason: 'episode_closed',
      outcome: 'degraded',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptCacheHitTokens: 0,
      latencyMs: 30,
    });

    expect(ledger.getSummary()).toMatchObject({
      model: 'deepseek-v4.1-flash',
      remoteCalls: 1,
      localCacheHits: 1,
      degradedCalls: 1,
      promptTokens: 1200,
      completionTokens: 80,
      totalTokens: 1280,
      promptCacheHitTokens: 1024,
      avgLatencyMs: 200,
      lastCallAt: TS + 2,
    });

    const reloaded = new JsonlUsageLedger({ filePath, defaultModel: 'fallback-model' });
    expect(reloaded.getSummary()).toEqual(ledger.getSummary());

    const raw = await readFile(filePath, 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(3);
    expect(raw).not.toContain('apiKey');
  });

  it('skips blank and corrupt lines while replaying', async () => {
    const filePath = path.join(tmpDir, 'usage-ledger.jsonl');
    const valid = JSON.stringify({
      ts: TS,
      provider: 'catboss',
      model: 'deepseek-v4.1-flash',
      sessionId: 'sess-cache',
      targetId: 'turn-1',
      reason: 'episode_closed',
      outcome: 'remote_call',
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      promptCacheHitTokens: 0,
      latencyMs: 40,
    });
    await writeFile(filePath, `\n{ broken json\n${valid}\n`, 'utf8');

    const ledger = new JsonlUsageLedger({ filePath });
    expect(ledger.getSummary()).toMatchObject({
      model: 'deepseek-v4.1-flash',
      remoteCalls: 1,
      totalTokens: 15,
      avgLatencyMs: 40,
    });
  });
});

// ============================================================================
// Diagnoser: cache + usage ledger integration
// ============================================================================

describe('OpenAICompatibleDiagnoserAdapter cache & ledger', () => {
  let tmpDir: string;
  let cachePath: string;
  let ledgerPath: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-pulse-llm-cache-'));
    cachePath = path.join(tmpDir, 'cache', 'turn-narratives.json');
    ledgerPath = path.join(tmpDir, 'usage-ledger.jsonl');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeAdapter(
    fetchImpl: typeof fetch,
    apiKey = 'test-key',
  ): { adapter: OpenAICompatibleDiagnoserAdapter; cache: FileSemanticCache; ledger: JsonlUsageLedger } {
    const cache = new FileSemanticCache({ filePath: cachePath });
    const ledger = new JsonlUsageLedger({ filePath: ledgerPath });
    const adapter = new OpenAICompatibleDiagnoserAdapter({
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey,
      model: 'deepseek-v4.1-flash',
      timeoutMs: 2_000,
      fetchImpl,
      cache,
      usageLedger: ledger,
      providerName: 'catboss',
    });
    return { adapter, cache, ledger };
  }

  it('records usage on the first call and serves the second from local cache', async () => {
    const fetchImpl = vi.fn(async () =>
      chatResponse(PAYLOAD, {
        prompt_tokens: 1200,
        completion_tokens: 80,
        total_tokens: 1280,
        prompt_cache_hit_tokens: 1024,
      }),
    ) as unknown as typeof fetch;
    const { adapter } = makeAdapter(fetchImpl);

    const first = await adapter.diagnose(makeRequest());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(first.id).toBe('llm:sess-cache:turn-1');
    expect(first.targetEpisodeId).toBe('ep-7');
    expect(first.targetTurnId).toBe('turn-1');
    expect(first.contentHash).toBe('hash-a');
    expect(first.cacheHit).toBe(false);
    expect(first.oneLineSummary).toBe(PAYLOAD.oneLineSummary);

    expect(adapter.getUsageSummary()).toMatchObject({
      model: 'deepseek-v4.1-flash',
      remoteCalls: 1,
      localCacheHits: 0,
      degradedCalls: 0,
      promptTokens: 1200,
      completionTokens: 80,
      totalTokens: 1280,
      promptCacheHitTokens: 1024,
      ledgerPath,
    });

    const firstEntry = JSON.parse((await readFile(ledgerPath, 'utf8')).trim());
    expect(firstEntry).toMatchObject({
      provider: 'catboss',
      outcome: 'remote_call',
      contentHash: 'hash-a',
      reason: 'episode_closed',
      promptCacheHitTokens: 1024,
      totalTokens: 1280,
    });

    // 二次调用：同样 contentHash ⇒ 0 次 fetch，命中本地缓存。
    const second = await adapter.diagnose(makeRequest());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(second.cacheHit).toBe(true);
    expect(second.id).toBe('llm:sess-cache:turn-1');
    expect(second.oneLineSummary).toBe(first.oneLineSummary);

    expect(adapter.getUsageSummary()).toMatchObject({ remoteCalls: 1, localCacheHits: 1 });

    const lines = (await readFile(ledgerPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1] as string)).toMatchObject({
      outcome: 'local_hit',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptCacheHitTokens: 0,
      latencyMs: 0,
    });

    // 绝不把 apiKey 落进审计账本。
    expect(await readFile(ledgerPath, 'utf8')).not.toContain('test-key');
  });

  it('bypasses the local cache for manual_request and refreshes it', async () => {
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce(chatResponse(PAYLOAD));
    fetchImpl.mockResolvedValueOnce(
      chatResponse({ ...PAYLOAD, oneLineSummary: '人工复核后的新叙事' }),
    );
    const { adapter } = makeAdapter(fetchImpl as unknown as typeof fetch);

    const warm = await adapter.diagnose(makeRequest());
    expect(warm.oneLineSummary).toBe(PAYLOAD.oneLineSummary);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const manual = await adapter.diagnose(makeRequest({ reason: 'manual_request' }));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(manual.cacheHit).toBe(false);
    expect(manual.oneLineSummary).toBe('人工复核后的新叙事');

    // 强制刷新后缓存已更新：再走常规路径应命中新叙事、不再触发 fetch。
    const after = await adapter.diagnose(makeRequest());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(after.cacheHit).toBe(true);
    expect(after.oneLineSummary).toBe('人工复核后的新叙事');
  });

  it('records a degraded call on failure without poisoning the cache', async () => {
    const fetchImpl = vi.fn();
    fetchImpl.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:3425'));
    fetchImpl.mockResolvedValueOnce(chatResponse(PAYLOAD));
    const { adapter, cache } = makeAdapter(fetchImpl as unknown as typeof fetch);

    const degraded = await adapter.diagnose(makeRequest());
    expect(degraded.verificationStatus).toBe('degraded_offline');
    expect(degraded.rejectionReason).toContain('ECONNREFUSED');

    expect(adapter.getUsageSummary()).toMatchObject({
      remoteCalls: 0,
      localCacheHits: 0,
      degradedCalls: 1,
      totalTokens: 0,
      avgLatencyMs: 0,
    });

    const degradedEntry = JSON.parse((await readFile(ledgerPath, 'utf8')).trim());
    expect(degradedEntry).toMatchObject({
      outcome: 'degraded',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptCacheHitTokens: 0,
    });

    // 降级结果绝不写进缓存：磁盘快照里没有这个 contentHash 的条目。
    const key = buildTurnCacheKey('sess-cache', 'turn-1', 'hash-a');
    expect(cache.get(key)).toBeUndefined();
    const reloaded = new FileSemanticCache({ filePath: cachePath });
    expect(reloaded.get(key)).toBeUndefined();

    // 下次同样的内容仍然要真的请求远端，而不是复用降级批注。
    const recovered = await adapter.diagnose(makeRequest());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(recovered.verificationStatus).toBe('pending');
    expect(recovered.cacheHit).toBe(false);
  });
});

// ============================================================================
// Prompt packing: Turn 视角汇总段
// ============================================================================

describe('packDiagnosisPrompt turn summary', () => {
  it('adds the whole-turn section with compact phase trajectory', () => {
    const packed = packDiagnosisPrompt(makeRequest());

    expect(packed.userPrompt).toContain('【本轮汇总（Turn 视角）】');
    expect(packed.userPrompt).toContain('turnId=turn-1');
    expect(packed.userPrompt).toContain('阶段轨迹：探索(4) → 修改(8) → 验证✓(2)');
    expect(packed.userPrompt).toContain('mutationCount=3');
    expect(packed.userPrompt).toContain('file-semantic-cache.ts');
    expect(packed.userPrompt.length).toBeLessThanOrEqual(6000);
  });

  it('keeps the legacy format when no turn is present', () => {
    const packed = packDiagnosisPrompt(makeRequest({ turn: undefined }));

    expect(packed.userPrompt).not.toContain('本轮汇总');
    expect(packed.userPrompt).toContain('Episode 客观统计');
  });
});
