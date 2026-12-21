import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { LLM_PROVIDER_PRESETS, SessionEngine } from '../src/domain/index.js';
import type {
  AssetAiReview,
  AssetCandidate,
  FactEvent,
  L2DiagnosisRequest,
  LlmConfigSaveRequest,
  LlmConfigSaveResult,
  LlmConfigSnapshot,
  LlmConfigTestRequest,
  LlmConnectivityTestResult,
  SemanticAnnotation,
} from '../src/domain/types.js';
import type {
  AssetAiRefineInput,
  AssetAiReviewInput,
  AssetReviewContext,
  AssetReviewerPort,
  AssetWorkbenchPort,
  IpcServerMessage,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const TS = 1_736_000_000_000;
const TEMP_DIRS: string[] = [];
const CLEANUPS: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of CLEANUPS.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

async function makeTempDir(prefix = 'vigil-llm-ipc-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

class ControlledIngestion implements LiveIngestionPort {
  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }

  async stop(): Promise<void> {}

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

function makeLlmConfigSnapshot(overrides?: Partial<LlmConfigSnapshot>): LlmConfigSnapshot {
  return {
    enabled: true,
    diagnosis: {
      profileId: 'vigil:deepseek-1',
      model: 'deepseek-chat',
      apiFormat: 'openai-completions',
    },
    activeDiagnosis: {
      profileId: 'vigil:deepseek-1',
      providerName: 'DeepSeek',
      model: 'deepseek-chat',
      apiFormat: 'openai-completions',
      authHeaderMode: 'bearer',
      baseUrl: 'https://api.deepseek.com/v1',
      source: 'vigil-config',
      sourceDetail: '~/.vigil/models.json',
      hasApiKey: true,
      maskedApiKey: 'sk-1***89ab',
    },
    profiles: [
      {
        id: 'vigil:deepseek-1',
        name: 'DeepSeek',
        presetId: 'deepseek',
        source: 'vigil-config',
        sourceDetail: '~/.vigil/models.json',
        apiFormat: 'openai-completions',
        authHeaderMode: 'bearer',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-chat',
        models: [{ id: 'deepseek-chat' }],
        hasApiKey: true,
        maskedApiKey: 'sk-1***89ab',
        readOnly: false,
      },
    ],
    presets: LLM_PROVIDER_PRESETS,
    configPath: '/tmp/.vigil/models.json',
    updatedAt: TS,
    ...overrides,
  };
}

function makeCandidate(): AssetCandidate {
  return {
    id: 'cand-hotreload-1',
    fingerprint: 'fp-hotreload-1',
    source: 'mined_signal',
    tier: 'repo_rule',
    exportKind: 'l1_rule',
    scope: 'project',
    projectName: 'agentBuild',
    projectCwd: '/tmp/repo',
    categoryLabel: 'L1 规则',
    title: '保持六边形架构依赖向内',
    draftContent: '- domain 层严禁引用 adapters/app/node I/O',
    targetPath: '/tmp/repo/AGENTS.md',
    displayTargetPath: './AGENTS.md',
    writeMode: 'append',
    previewDiff: '+ - domain 层严禁引用 adapters/app/node I/O',
    canWrite: true,
    hitCount: 3,
    distinctSessionCount: 2,
    totalFollowupTokens: 900,
    confidence: 0.9,
    latestAt: TS,
    evidences: [
      {
        id: 'ev-1',
        timestamp: TS,
        quote: 'domain 不能依赖 adapters',
      },
    ],
    sourceDigest: 'digest-1',
  };
}

describe('LLM Config IPC & LiveDaemon Hot-Reload', () => {
  it('UnixSocketServer 完整处理 snapshot.llmConfig、llm_config_refresh、llm_config_save 与 llm_config_test', async () => {
    const tmp = await makeTempDir('vigil-ipc-llm-');
    const socketPath = path.join(tmp, 'daemon.sock');

    let currentConfig = makeLlmConfigSnapshot();
    const refreshedConfig = makeLlmConfigSnapshot({
      updatedAt: TS + 10_000,
      diagnosis: {
        profileId: 'vigil:anthropic-1',
        model: 'claude-haiku-4-5',
        apiFormat: 'anthropic-messages',
      },
    });
    const savedConfig = makeLlmConfigSnapshot({
      updatedAt: TS + 20_000,
      diagnosis: {
        profileId: 'vigil:openai-1',
        model: 'gpt-4.1-mini',
        apiFormat: 'openai-responses',
      },
    });

    const onRefresh = vi.fn(async () => {
      currentConfig = refreshedConfig;
      return refreshedConfig;
    });
    const onSave = vi.fn(async (req: LlmConfigSaveRequest): Promise<LlmConfigSaveResult> => {
      if (req.deleteProfileId === 'invalid') {
        return { ok: false, message: '未找到待删除模型渠道' };
      }
      currentConfig = savedConfig;
      return {
        ok: true,
        message: '已保存模型配置',
        savedProfileId: 'vigil:openai-1',
        snapshot: savedConfig,
      };
    });
    const onTest = vi.fn(async (target: LlmConfigTestRequest): Promise<LlmConnectivityTestResult> => {
      if (target.profileId === 'boom') {
        throw new Error('simulated network failure');
      }
      return {
        ok: true,
        latencyMs: 42,
        resolvedEndpoint: 'https://api.openai.com/v1/responses',
        apiFormat: 'openai-responses',
        model: target.model ?? 'gpt-4.1-mini',
        httpStatus: 200,
        replyPreview: 'pong',
      };
    });

    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());
    await server.start({
      getSnapshot: () => [],
      getLlmConfig: () => currentConfig,
      onBeacon: () => undefined,
      onLlmConfigRefresh: onRefresh,
      onLlmConfigSave: onSave,
      onLlmConfigTest: onTest,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const observer = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    const observerReceived: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    observer.onMessage((msg) => observerReceived.push(msg));
    CLEANUPS.push(() => client.close());
    CLEANUPS.push(() => observer.close());

    await client.connect();
    await observer.connect();

    // 1) 初始 snapshot 携带 llmConfig
    const initialSnap = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'initial snapshot with llmConfig',
    );
    expect(initialSnap.llmConfig).toEqual(makeLlmConfigSnapshot());

    // 2) llm_config_refresh -> llm_config_snapshot
    expect(client.send({ type: 'llm_config_refresh' })).toBe(true);
    const refreshedMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_snapshot' }> =>
            m.type === 'llm_config_snapshot' && m.snapshot.updatedAt === TS + 10_000,
        ),
      'refreshed llm_config_snapshot',
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(refreshedMsg.snapshot.diagnosis?.model).toBe('claude-haiku-4-5');

    // 3) llm_config_save 成功 -> 回复 requester llm_config_save_result 且向所有订阅者广播 llm_config_snapshot
    const saveReq: LlmConfigSaveRequest = {
      enabled: true,
      diagnosis: {
        profileId: 'vigil:openai-1',
        model: 'gpt-4.1-mini',
        apiFormat: 'openai-responses',
      },
    };
    expect(
      client.send({
        type: 'llm_config_save',
        requestId: 'save-req-1',
        config: saveReq,
      }),
    ).toBe(true);

    const saveResultMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_save_result' }> =>
            m.type === 'llm_config_save_result' && m.requestId === 'save-req-1',
        ),
      'llm_config_save_result ok',
    );
    expect(saveResultMsg.result.ok).toBe(true);
    expect(saveResultMsg.result.snapshot?.diagnosis?.model).toBe('gpt-4.1-mini');

    const observerBroadcast = await waitFor(
      () =>
        observerReceived.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_snapshot' }> =>
            m.type === 'llm_config_snapshot' && m.snapshot.updatedAt === TS + 20_000,
        ),
      'observer broadcast after llm_config_save',
    );
    expect(observerBroadcast.snapshot.diagnosis?.profileId).toBe('vigil:openai-1');

    // 4) llm_config_save 失败 -> 不应广播 llm_config_snapshot
    const prevObserverCount = observerReceived.filter(
      (m) => m.type === 'llm_config_snapshot',
    ).length;
    expect(
      client.send({
        type: 'llm_config_save',
        requestId: 'save-req-fail',
        config: { deleteProfileId: 'invalid' },
      }),
    ).toBe(true);
    const failedSaveMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_save_result' }> =>
            m.type === 'llm_config_save_result' && m.requestId === 'save-req-fail',
        ),
      'llm_config_save_result fail',
    );
    expect(failedSaveMsg.result.ok).toBe(false);
    expect(
      observerReceived.filter((m) => m.type === 'llm_config_snapshot').length,
    ).toBe(prevObserverCount);

    // 5) llm_config_test 成功与异常兜底（不崩连接）
    expect(
      client.send({
        type: 'llm_config_test',
        requestId: 'test-ok-1',
        target: { profileId: 'vigil:openai-1', model: 'gpt-4.1-mini' },
      }),
    ).toBe(true);
    const testOkMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_test_result' }> =>
            m.type === 'llm_config_test_result' && m.requestId === 'test-ok-1',
        ),
      'llm_config_test_result ok',
    );
    expect(testOkMsg.result.ok).toBe(true);
    expect(testOkMsg.result.latencyMs).toBe(42);
    expect(testOkMsg.result.replyPreview).toBe('pong');

    expect(
      client.send({
        type: 'llm_config_test',
        requestId: 'test-boom-1',
        target: { profileId: 'boom' },
      }),
    ).toBe(true);
    const testBoomMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_test_result' }> =>
            m.type === 'llm_config_test_result' && m.requestId === 'test-boom-1',
        ),
      'llm_config_test_result error fallback',
    );
    expect(testBoomMsg.result.ok).toBe(false);
    expect(testBoomMsg.result.errorMessage).toContain('simulated network failure');

    // 验证连接在 handler 抛错后依然存活
    expect(client.send({ type: 'ping' })).toBe(true);
    const pongMsg = await waitFor(
      () => received.find((m) => m.type === 'pong'),
      'pong after handler throw',
    );
    expect(pongMsg.type).toBe('pong');
  });

  it('LiveDaemon.updateLlmAdapters 热替换后，既有会话 requestDiagnose 与 asset_ai_review 立即路由到新适配器', async () => {
    const tmp = await makeTempDir('vigil-hotreload-');
    const socketPath = path.join(tmp, 'daemon.sock');

    const ingestion = new ControlledIngestion();
    const server = new UnixSocketServer({ socketPath });

    const diagnoseV1 = vi.fn(
      async (req: L2DiagnosisRequest): Promise<SemanticAnnotation> => ({
        id: `ann-v1-${req.episode.id}`,
        targetEpisodeId: req.episode.id,
        ...(req.turn?.id === undefined ? {} : { targetTurnId: req.turn.id }),
        ...(req.turn?.contentHash === undefined ? {} : { contentHash: req.turn.contentHash }),
        verdict: 'grounded_progress',
        confidence: 'high',
        citedFactIds: req.recentFacts.slice(0, 1).map((f) => f.id),
        verificationStatus: 'pending',
        stageTitle: 'V1 阶段诊断',
        oneLineSummary: '由 V1 模型生成',
        createdAt: TS + 1000,
      }),
    );
    const diagnoserV1: SemanticDiagnoserPort = {
      name: 'diagnoser-v1',
      diagnose: diagnoseV1,
    };

    const diagnoseV2 = vi.fn(
      async (req: L2DiagnosisRequest): Promise<SemanticAnnotation> => ({
        id: `ann-v2-${req.episode.id}`,
        targetEpisodeId: req.episode.id,
        ...(req.turn?.id === undefined ? {} : { targetTurnId: req.turn.id }),
        ...(req.turn?.contentHash === undefined ? {} : { contentHash: req.turn.contentHash }),
        verdict: 'grounded_progress',
        confidence: 'high',
        citedFactIds: req.recentFacts.slice(0, 1).map((f) => f.id),
        verificationStatus: 'pending',
        stageTitle: 'V2 热重载诊断',
        oneLineSummary: '由 V2 模型实时生成',
        createdAt: TS + 2000,
      }),
    );
    const diagnoserV2: SemanticDiagnoserPort = {
      name: 'diagnoser-v2',
      diagnose: diagnoseV2,
    };

    const reviewV1 = vi.fn(
      async (input: AssetAiReviewInput): Promise<AssetAiReview> => ({
        candidateId: input.context.candidate.id,
        sourceDigest: input.context.sourceDigest,
        modelId: 'reviewer-v1',
        verdict: 'promote',
        summary: 'V1 复核结论',
        risks: [],
        proposals: [],
        reviewedAt: TS + 1000,
      }),
    );
    const reviewerV1: AssetReviewerPort = {
      modelId: 'reviewer-v1',
      reviewCandidate: reviewV1,
      refineCandidate: async (input: AssetAiRefineInput) => ({
        candidateId: input.context.candidate.id,
        sourceDigest: input.context.sourceDigest,
        modelId: 'reviewer-v1',
        verdict: 'promote',
        summary: 'V1 精修',
        risks: [],
        proposals: [],
        reviewedAt: TS + 1000,
      }),
    };

    const reviewV2 = vi.fn(
      async (input: AssetAiReviewInput): Promise<AssetAiReview> => ({
        candidateId: input.context.candidate.id,
        sourceDigest: input.context.sourceDigest,
        modelId: 'reviewer-v2',
        verdict: 'narrow_scope',
        summary: 'V2 热重载复核结论',
        risks: [],
        proposals: [],
        reviewedAt: TS + 2000,
      }),
    );
    const refineV2 = vi.fn(
      async (input: AssetAiRefineInput): Promise<AssetAiReview> => ({
        candidateId: input.context.candidate.id,
        sourceDigest: input.context.sourceDigest,
        modelId: 'reviewer-v2',
        verdict: 'promote',
        summary: `V2 精修：${input.instruction}`,
        risks: [],
        proposals: [],
        reviewedAt: TS + 2500,
      }),
    );
    const reviewerV2: AssetReviewerPort = {
      modelId: 'reviewer-v2',
      reviewCandidate: reviewV2,
      refineCandidate: refineV2,
    };

    const candidate = makeCandidate();
    let storedReview: AssetAiReview | undefined;
    const assetWorkbench: AssetWorkbenchPort = {
      listCandidates: () => [
        storedReview === undefined ? candidate : { ...candidate, aiReview: storedReview },
      ],
      applyDecision: (d) => ({
        candidateId: d.candidateId,
        action: d.action,
        ok: true,
        message: 'ok',
      }),
      buildReviewContext: (candidateId): AssetReviewContext | undefined =>
        candidateId === candidate.id
          ? {
              candidate:
                storedReview === undefined ? candidate : { ...candidate, aiReview: storedReview },
              sourceDigest: candidate.sourceDigest!,
              existingRulesExcerpt: '',
            }
          : undefined,
      saveAiReview: (_candidateId, review) => {
        storedReview = review;
      },
    };

    const initialLlmConfig = makeLlmConfigSnapshot();
    const daemon = new LiveDaemon({
      ingestion,
      ipc: server,
      diagnoser: diagnoserV1,
      assetReviewer: reviewerV1,
      assetWorkbench,
      createEngine: () => new SessionEngine(),
      l2AutoMode: 'alerts_only',
      runtimeStateStore: null,
      enableCodexAppServer: false,
      homeDir: tmp,
      vigilRoot: path.join(tmp, '.vigil'),
      getLlmConfig: () => initialLlmConfig,
      onLlmConfigSave: (req) => {
        // 模拟配置保存后热重载适配器
        daemon.updateLlmAdapters({
          diagnoser: diagnoserV2,
          assetReviewer: reviewerV2,
        });
        return {
          ok: true,
          message: 'saved & reloaded',
          snapshot: {
            ...initialLlmConfig,
            updatedAt: TS + 5000,
            diagnosis: req.diagnosis ?? initialLlmConfig.diagnosis,
          },
        };
      },
    });
    CLEANUPS.push(() => daemon.stop());
    await daemon.start();

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    const snapMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'daemon initial snapshot with llmConfig',
    );
    expect(snapMsg.llmConfig?.diagnosis?.model).toBe('deepseek-chat');

    // 1) 为既有会话注入一批事件
    const sessionId = 'sess-hotreload-1';
    const facts: FactEvent[] = [
      {
        id: 'f1',
        parentId: null,
        ts: TS,
        kind: 'user_prompt',
        text: '检查六边形依赖方向',
      },
      {
        id: 'f2',
        parentId: 'f1',
        ts: TS + 100,
        kind: 'action_started',
        callId: 'tc-1',
        tool: 'read_file',
        category: 'inspect',
        targetPath: 'src/domain/types.ts',
      },
      {
        id: 'f3',
        parentId: 'f2',
        ts: TS + 200,
        kind: 'action_finished',
        callId: 'tc-1',
        tool: 'read_file',
        isError: false,
      },
    ];
    ingestion.emit({
      sessionId,
      agentType: 'pi',
      cwd: '/tmp/repo',
      sourcePath: path.join(tmp, 'sess-hotreload-1.jsonl'),
      events: facts,
      warnings: [],
    });

    await waitFor(
      () => daemon.getSnapshots().find((s) => s.sessionId === sessionId),
      'session ingested before hot-reload',
    );

    // 2) 热重载前：asset_ai_review 走 V1；requestDiagnose 因旁路点评已下线保持 0 调用
    await daemon.requestDiagnose(sessionId);
    expect(diagnoseV1).toHaveBeenCalledTimes(0);
    expect(diagnoseV2).toHaveBeenCalledTimes(0);

    const reviewRes1 = await daemon.handleAssetAiReview({
      candidateId: candidate.id,
      force: true,
    });
    expect(reviewRes1.ok).toBe(true);
    expect(reviewRes1.review?.modelId).toBe('reviewer-v1');
    expect(reviewV1).toHaveBeenCalledTimes(1);
    expect(reviewV2).toHaveBeenCalledTimes(0);

    // 3) 通过 IPC llm_config_save 触发热重载（无需重启 Daemon）
    expect(
      client.send({
        type: 'llm_config_save',
        requestId: 'save-hot-1',
        config: {
          enabled: true,
          diagnosis: {
            profileId: 'vigil:v2',
            model: 'model-v2',
            apiFormat: 'openai-responses',
          },
        },
      }),
    ).toBe(true);

    await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_save_result' }> =>
            m.type === 'llm_config_save_result' && m.requestId === 'save-hot-1',
        ),
      'hot-reload save result',
    );

    // 4) 热重载后：request_diagnose 安全 ack 且仍不触发旁路点评；asset_ai_review/refine 立即路由到 V2
    expect(client.send({ type: 'request_diagnose', sessionId })).toBe(true);
    const diagAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'request_diagnose',
        ),
      'request_diagnose acked without bypass LLM call',
    );
    expect(diagAck.ok).toBe(true);
    expect(diagnoseV1).toHaveBeenCalledTimes(0);
    expect(diagnoseV2).toHaveBeenCalledTimes(0);

    const updatedSession = daemon.getSnapshots().find((s) => s.sessionId === sessionId);
    expect(updatedSession?.projection.annotations ?? []).toHaveLength(0);

    expect(
      client.send({
        type: 'asset_ai_review',
        candidateId: candidate.id,
        force: true,
      }),
    ).toBe(true);
    const reviewMsg2 = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_ai_review_result' }> =>
            m.type === 'asset_ai_review_result' && m.review?.modelId === 'reviewer-v2',
        ),
      'asset_ai_review routed to reviewerV2',
    );
    expect(reviewMsg2.ok).toBe(true);
    expect(reviewMsg2.review?.summary).toBe('V2 热重载复核结论');
    expect(reviewV1).toHaveBeenCalledTimes(1);
    expect(reviewV2).toHaveBeenCalledTimes(1);

    const refineRes2 = await daemon.handleAssetAiRefine({
      candidateId: candidate.id,
      instruction: '更精简',
    });
    expect(refineRes2.ok).toBe(true);
    expect(refineRes2.review?.modelId).toBe('reviewer-v2');
    expect(refineV2).toHaveBeenCalledTimes(1);

    // 5) broadcastLlmConfigSnapshot 主动广播正常到达订阅者
    daemon.broadcastLlmConfigSnapshot({
      ...initialLlmConfig,
      updatedAt: TS + 99_000,
    });
    const pushedSnap = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'llm_config_snapshot' }> =>
            m.type === 'llm_config_snapshot' && m.snapshot.updatedAt === TS + 99_000,
        ),
      'broadcastLlmConfigSnapshot received by client',
    );
    expect(pushedSnap.snapshot.updatedAt).toBe(TS + 99_000);
  });
});
