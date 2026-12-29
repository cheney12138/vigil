import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  AssetAiReview,
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetExportKind,
} from '../src/domain/types.js';
import type {
  AssetAiRefineInput,
  AssetAiReviewInput,
  AssetReviewContext,
  AssetReviewerPort,
  AssetWorkbenchPort,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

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

async function makeTempDir(prefix = 'vigil-asset-ai-ipc-'): Promise<string> {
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

class NoopIngestion implements LiveIngestionPort {
  async start(_onBatch: (batch: LiveFactsBatch) => void): Promise<void> {}
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop-diagnoser';

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `noop:${request.sessionId}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
    };
  }
}

class MockIpcServer implements IpcServerPort {
  readonly socketPath = '/tmp/agentpulse-asset-ai-mock.sock';
  readonly broadcasts: IpcServerMessage[] = [];
  handlers: IpcServerHandlers | undefined;

  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }

  broadcast(message: IpcServerMessage): void {
    this.broadcasts.push(message);
  }

  async stop(): Promise<void> {}
}

function makeCandidate(overrides?: Partial<AssetCandidate>): AssetCandidate {
  return {
    id: 'cand-1',
    fingerprint: 'fp-1',
    source: 'mined_signal',
    tier: 'repo_rule',
    exportKind: 'l1_rule',
    scope: 'project',
    projectName: 'agentBuild',
    projectCwd: '/tmp/repo',
    categoryLabel: 'L1 规则',
    title: '禁止在 adapters 中引用 app',
    draftContent: '- 保持六边形依赖方向向内',
    targetPath: '/tmp/repo/AGENTS.md',
    displayTargetPath: './AGENTS.md',
    writeMode: 'append',
    previewDiff: '+ - 保持六边形依赖方向向内',
    canWrite: true,
    hitCount: 3,
    distinctSessionCount: 2,
    totalFollowupTokens: 1200,
    confidence: 0.85,
    latestAt: 1_736_000_000_000,
    evidences: [
      {
        id: 'ev-1',
        timestamp: 1_736_000_000_000,
        quote: '请把 adapters 导入 app 的代码移走',
      },
    ],
    sourceDigest: 'digest-v1',
    ...overrides,
  };
}

function makeReview(overrides?: Partial<AssetAiReview>): AssetAiReview {
  return {
    candidateId: 'cand-1',
    sourceDigest: 'digest-v1',
    modelId: 'mock-gpt-4o',
    verdict: 'promote',
    summary: '建议沉淀为仓库 L1 架构红线规则',
    risks: [],
    proposals: [
      {
        id: 'prop-1',
        label: 'L1 规则草案',
        exportKind: 'l1_rule',
        title: '六边形依赖向内约束',
        draftContent: '- `src/adapters/**` 禁止引用 `src/app/**`',
      },
    ],
    reviewedAt: 1_736_000_100_000,
    ...overrides,
  };
}

describe('Asset AI Review & Extended Asset Decision IPC', () => {
  it('UnixSocketServer 解析并路由 asset_ai_review、asset_ai_refine 与扩展 asset_decision，并拒收非法参数', async () => {
    const tmp = await makeTempDir();
    const socketPath = path.join(tmp, 'daemon.sock');

    const onAssetDecision = vi.fn(
      (decision: AssetDecisionRequest): AssetDecisionResult => ({
        candidateId: decision.candidateId,
        action: decision.action,
        ok: true,
        message: `decided:${decision.action}`,
      }),
    );
    const onAssetAiReview = vi.fn(
      async (req: { readonly candidateId: string; readonly force?: boolean }) => ({
        ok: true,
        review: makeReview({ candidateId: req.candidateId }),
      }),
    );
    const onAssetAiRefine = vi.fn(
      async (req: {
        readonly candidateId: string;
        readonly instruction: string;
        readonly currentTitle?: string;
        readonly currentDraft?: string;
        readonly currentExportKind?: AssetExportKind;
      }) => ({
        ok: true,
        review: makeReview({
          candidateId: req.candidateId,
          summary: `refined:${req.instruction}`,
        }),
      }),
    );

    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());
    await server.start({
      getSnapshot: () => [],
      getAssetCandidates: () => [makeCandidate()],
      onBeacon: () => undefined,
      onAssetDecision,
      onAssetAiReview,
      onAssetAiRefine,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    await waitFor(
      () => received.find((m) => m.type === 'snapshot'),
      'initial snapshot',
    );

    // 1. 合法 asset_decision（promote + overrideDraft）
    client.send({
      type: 'asset_decision',
      decision: {
        candidateId: 'cand-1',
        action: 'promote',
        overrideDraft: {
          title: '新标题',
          draftContent: '  - 保持缩进与换行\n  - 严格校验',
          exportKind: 'l2_skill',
          origin: 'ai_refined',
        },
      },
    });
    const promoteAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'asset_decision' && m.detail === 'decided:promote',
        ),
      'promote ack',
    );
    expect(promoteAck.ok).toBe(true);
    expect(onAssetDecision).toHaveBeenCalledWith({
      candidateId: 'cand-1',
      action: 'promote',
      overrideDraft: {
        title: '新标题',
        draftContent: '  - 保持缩进与换行\n  - 严格校验',
        exportKind: 'l2_skill',
        origin: 'ai_refined',
      },
    });

    // 2. 合法 asset_decision（archive_covered + dismissReason）
    client.send({
      type: 'asset_decision',
      decision: {
        candidateId: 'cand-1',
        action: 'archive_covered',
        dismissReason: 'covered',
      },
    });
    const archiveAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' &&
            m.requestType === 'asset_decision' &&
            m.detail === 'decided:archive_covered',
        ),
      'archive_covered ack',
    );
    expect(archiveAck.ok).toBe(true);
    expect(onAssetDecision).toHaveBeenCalledWith({
      candidateId: 'cand-1',
      action: 'archive_covered',
      dismissReason: 'covered',
    });

    // 3. 非法 asset_decision 拒收（非法 action / dismissReason / overrideDraft）
    const invalidDecisions: unknown[] = [
      { candidateId: 'cand-1', action: 'unknown_action' },
      { candidateId: 'cand-1', action: 'dismiss', dismissReason: 'invalid_reason' },
      {
        candidateId: 'cand-1',
        action: 'promote',
        overrideDraft: { draftContent: '   ', origin: 'user_edited' },
      },
      {
        candidateId: 'cand-1',
        action: 'promote',
        overrideDraft: { draftContent: 'ok', exportKind: 'bad_kind', origin: 'ai_proposal' },
      },
      {
        candidateId: 'cand-1',
        action: 'promote',
        overrideDraft: { draftContent: 'ok', origin: 'hacked_origin' },
      },
    ];
    for (let i = 0; i < invalidDecisions.length; i++) {
      const prevErrCount = received.filter((m) => m.type === 'error').length;
      client.send({
        type: 'asset_decision',
        decision: invalidDecisions[i] as AssetDecisionRequest,
      });
      await waitFor(
        () => received.filter((m) => m.type === 'error').length > prevErrCount,
        `invalid asset_decision error #${i}`,
      );
    }
    expect(onAssetDecision).toHaveBeenCalledTimes(2);

    // 4. 合法 asset_ai_review + broadcast asset_ai_review_result 兼容性
    client.send({
      type: 'asset_ai_review',
      candidateId: 'cand-1',
      force: true,
    });
    const reviewAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'asset_ai_review',
        ),
      'asset_ai_review ack',
    );
    expect(reviewAck.ok).toBe(true);
    expect(onAssetAiReview).toHaveBeenCalledWith({ candidateId: 'cand-1', force: true });

    server.broadcast({
      type: 'asset_ai_review_result',
      candidateId: 'cand-1',
      ok: true,
      review: makeReview(),
      ts: Date.now(),
    });
    const broadcastedResult = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_ai_review_result' }> =>
            m.type === 'asset_ai_review_result',
        ),
      'broadcasted asset_ai_review_result',
    );
    expect(broadcastedResult.ok).toBe(true);
    expect(broadcastedResult.review?.modelId).toBe('mock-gpt-4o');

    // 5. 非法 asset_ai_review 拒收
    const beforeReviewErr = received.filter((m) => m.type === 'error').length;
    client.send({ type: 'asset_ai_review', candidateId: '   ' });
    await waitFor(
      () => received.filter((m) => m.type === 'error').length > beforeReviewErr,
      'empty candidateId error',
    );
    const beforeForceErr = received.filter((m) => m.type === 'error').length;
    client.send({
      type: 'asset_ai_review',
      candidateId: 'cand-1',
      force: 'yes' as unknown as boolean,
    });
    await waitFor(
      () => received.filter((m) => m.type === 'error').length > beforeForceErr,
      'invalid force error',
    );
    expect(onAssetAiReview).toHaveBeenCalledTimes(1);

    // 6. 合法 asset_ai_refine
    client.send({
      type: 'asset_ai_refine',
      candidateId: 'cand-1',
      instruction: '请收窄到 src/adapters 目录',
      currentTitle: '当前标题',
      currentDraft: '当前草案内容',
      currentExportKind: 'l1_rule',
    });
    const refineAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'asset_ai_refine',
        ),
      'asset_ai_refine ack',
    );
    expect(refineAck.ok).toBe(true);
    expect(onAssetAiRefine).toHaveBeenCalledWith({
      candidateId: 'cand-1',
      instruction: '请收窄到 src/adapters 目录',
      currentTitle: '当前标题',
      currentDraft: '当前草案内容',
      currentExportKind: 'l1_rule',
    });

    // 7. 非法 asset_ai_refine 拒收
    const beforeRefineErr = received.filter((m) => m.type === 'error').length;
    client.send({
      type: 'asset_ai_refine',
      candidateId: 'cand-1',
      instruction: '   ',
    });
    await waitFor(
      () => received.filter((m) => m.type === 'error').length > beforeRefineErr,
      'empty instruction error',
    );
    const beforeKindErr = received.filter((m) => m.type === 'error').length;
    client.send({
      type: 'asset_ai_refine',
      candidateId: 'cand-1',
      instruction: '缩短一点',
      currentExportKind: 'invalid_kind' as AssetExportKind,
    });
    await waitFor(
      () => received.filter((m) => m.type === 'error').length > beforeKindErr,
      'invalid currentExportKind error',
    );
    expect(onAssetAiRefine).toHaveBeenCalledTimes(1);
  });

  it('LiveDaemon.handleAssetAiReview 支持首次调用、0-Token 缓存复用、force 强制重评与并发去重', async () => {
    const ipc = new MockIpcServer();
    let storedCandidate = makeCandidate({ sourceDigest: 'digest-v1' });

    const workbench: AssetWorkbenchPort = {
      listCandidates: () => [storedCandidate],
      applyDecision: (d) => ({
        candidateId: d.candidateId,
        action: d.action,
        ok: true,
        message: 'ok',
      }),
      buildReviewContext: (candidateId): AssetReviewContext | undefined => {
        if (candidateId !== storedCandidate.id) return undefined;
        return {
          candidate: storedCandidate,
          sourceDigest: storedCandidate.sourceDigest ?? 'digest-v1',
          existingRulesExcerpt: 'existing rule',
        };
      },
      saveAiReview: vi.fn((candidateId: string, review: AssetAiReview) => {
        if (candidateId === storedCandidate.id) {
          storedCandidate = { ...storedCandidate, aiReview: review };
        }
      }),
    };

    let reviewCounter = 0;
    let resolveDelayed: ((r: AssetAiReview) => void) | undefined;
    const reviewer: AssetReviewerPort = {
      modelId: 'mock-gpt-4o',
      reviewCandidate: vi.fn(async (input: AssetAiReviewInput): Promise<AssetAiReview> => {
        reviewCounter += 1;
        if (reviewCounter === 3) {
          return await new Promise<AssetAiReview>((resolve) => {
            resolveDelayed = resolve;
          });
        }
        return makeReview({
          candidateId: input.context.candidate.id,
          sourceDigest: input.context.sourceDigest,
          summary: `review-#${reviewCounter}`,
        });
      }),
      refineCandidate: vi.fn(async (_input: AssetAiRefineInput) => makeReview()),
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine('test'),
      assetWorkbench: workbench,
      assetReviewer: reviewer,
      now: () => 1_736_000_200_000,
    });
    CLEANUPS.push(() => daemon.stop());
    await daemon.start();

    // 验证 start() 已接入 IPC handlers
    expect(ipc.handlers?.onAssetAiReview).toBeDefined();
    expect(ipc.handlers?.onAssetAiRefine).toBeDefined();

    // 1. 首次调用触发 reviewer + saveAiReview + 双广播
    const first = await daemon.handleAssetAiReview({ candidateId: 'cand-1' });
    expect(first.ok).toBe(true);
    expect(first.review?.summary).toBe('review-#1');
    expect(reviewer.reviewCandidate).toHaveBeenCalledTimes(1);
    expect(workbench.saveAiReview).toHaveBeenCalledTimes(1);
    expect(ipc.broadcasts.map((b) => b.type)).toEqual([
      'managed_artifacts_update', // start() 初始扫描异步完成后忽略顺序，但这里按实际检查
      'asset_ai_review_result',
      'asset_candidates_update',
      'llm_usage_audit_update',
    ].filter((t) => ipc.broadcasts.some((b) => b.type === t)));

    const reviewResultMsgs = ipc.broadcasts.filter((b) => b.type === 'asset_ai_review_result');
    const candidateUpdateMsgs = ipc.broadcasts.filter((b) => b.type === 'asset_candidates_update');
    expect(reviewResultMsgs).toHaveLength(1);
    expect(candidateUpdateMsgs).toHaveLength(1);
    expect(candidateUpdateMsgs[0]?.assetCandidates[0]?.aiReview?.summary).toBe('review-#1');

    // 2. 二次调用（force 为 false 且 sourceDigest 一致）命中 0-Token 缓存
    const second = await daemon.handleAssetAiReview({ candidateId: 'cand-1', force: false });
    expect(second.ok).toBe(true);
    expect(second.review?.summary).toBe('review-#1');
    expect(reviewer.reviewCandidate).toHaveBeenCalledTimes(1);
    expect(workbench.saveAiReview).toHaveBeenCalledTimes(1);
    expect(ipc.broadcasts.filter((b) => b.type === 'asset_ai_review_result')).toHaveLength(2);

    // 3. force: true 时强制重评
    const third = await daemon.handleAssetAiReview({ candidateId: 'cand-1', force: true });
    expect(third.ok).toBe(true);
    expect(third.review?.summary).toBe('review-#2');
    expect(reviewer.reviewCandidate).toHaveBeenCalledTimes(2);
    expect(workbench.saveAiReview).toHaveBeenCalledTimes(2);
    expect(ipc.broadcasts.filter((b) => b.type === 'asset_candidates_update')).toHaveLength(2);

    // 4. 并发去重锁：同一 candidateId 在途时第二次请求被拦截且不触发 reviewer
    const inFlightPromise = daemon.handleAssetAiReview({ candidateId: 'cand-1', force: true });
    const dupResult = await daemon.handleAssetAiReview({ candidateId: 'cand-1', force: true });
    expect(dupResult.ok).toBe(false);
    expect(dupResult.error).toBe('该条目正在 AI 复核中，请稍候');
    expect(reviewer.reviewCandidate).toHaveBeenCalledTimes(3);

    resolveDelayed?.(makeReview({ summary: 'review-#3' }));
    const resolved = await inFlightPromise;
    expect(resolved.ok).toBe(true);
    expect(resolved.review?.summary).toBe('review-#3');
  });

  it('LiveDaemon.handleAssetAiRefine 透传 instruction 与当前草案并更新缓存', async () => {
    const ipc = new MockIpcServer();
    const initialReview = makeReview({ summary: 'initial' });
    let storedCandidate = makeCandidate({
      sourceDigest: 'digest-v1',
      aiReview: initialReview,
    });

    const workbench: AssetWorkbenchPort = {
      listCandidates: () => [storedCandidate],
      applyDecision: (d) => ({
        candidateId: d.candidateId,
        action: d.action,
        ok: true,
        message: 'ok',
      }),
      buildReviewContext: (candidateId) =>
        candidateId === storedCandidate.id
          ? {
              candidate: storedCandidate,
              sourceDigest: 'digest-v1',
              existingRulesExcerpt: '',
            }
          : undefined,
      saveAiReview: vi.fn((candidateId: string, review: AssetAiReview) => {
        if (candidateId === storedCandidate.id) {
          storedCandidate = { ...storedCandidate, aiReview: review };
        }
      }),
    };

    const refineSpy = vi.fn(async (input: AssetAiRefineInput): Promise<AssetAiReview> => ({
      ...initialReview,
      summary: `已按「${input.instruction}」收窄`,
      reviewedAt: 1_736_000_300_000,
    }));

    const reviewer: AssetReviewerPort = {
      modelId: 'mock-gpt-4o',
      reviewCandidate: async () => initialReview,
      refineCandidate: refineSpy,
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine('test'),
      assetWorkbench: workbench,
      assetReviewer: reviewer,
      now: () => 1_736_000_300_000,
    });
    CLEANUPS.push(() => daemon.stop());
    await daemon.start();

    const res = await daemon.handleAssetAiRefine({
      candidateId: 'cand-1',
      instruction: '只约束 src/adapters 目录',
      currentTitle: '编辑后的标题',
      currentDraft: '编辑后的草案',
      currentExportKind: 'l2_skill',
    });

    expect(res.ok).toBe(true);
    expect(res.review?.summary).toBe('已按「只约束 src/adapters 目录」收窄');
    expect(refineSpy).toHaveBeenCalledTimes(1);
    const callArg = refineSpy.mock.calls[0]?.[0];
    expect(callArg?.instruction).toBe('只约束 src/adapters 目录');
    expect(callArg?.currentTitle).toBe('编辑后的标题');
    expect(callArg?.currentDraft).toBe('编辑后的草案');
    expect(callArg?.currentExportKind).toBe('l2_skill');
    expect(callArg?.previousReview).toEqual(initialReview);
    expect(workbench.saveAiReview).toHaveBeenCalledTimes(1);
    expect(ipc.broadcasts.some((b) => b.type === 'asset_ai_review_result' && b.ok)).toBe(true);
    expect(
      ipc.broadcasts.some(
        (b) =>
          b.type === 'asset_candidates_update' &&
          b.assetCandidates[0]?.aiReview?.summary === '已按「只约束 src/adapters 目录」收窄',
      ),
    ).toBe(true);
  });

  it('LiveDaemon 未配置 assetReviewer 或缺少候选/工作台时返回清晰中文错误不崩溃，且异常错误会脱敏', async () => {
    const ipc = new MockIpcServer();
    let storedCandidate = makeCandidate();
    const workbench: AssetWorkbenchPort = {
      listCandidates: () => [storedCandidate],
      applyDecision: (d) => ({
        candidateId: d.candidateId,
        action: d.action,
        ok: true,
        message: 'ok',
      }),
      buildReviewContext: (candidateId) =>
        candidateId === storedCandidate.id
          ? {
              candidate: storedCandidate,
              sourceDigest: 'digest-v1',
              existingRulesExcerpt: '',
            }
          : undefined,
    };

    // 1. 未配置 assetReviewer
    const daemonNoReviewer = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine('test'),
      assetWorkbench: workbench,
    });
    CLEANUPS.push(() => daemonNoReviewer.stop());
    await daemonNoReviewer.start();

    const noReviewerRes = await daemonNoReviewer.handleAssetAiReview({ candidateId: 'cand-1' });
    expect(noReviewerRes.ok).toBe(false);
    expect(noReviewerRes.error).toBe('当前未配置可用 AI 模型，请前往设置「工具与运行 → 外部模型」完成配置后重试');
    expect(
      ipc.broadcasts.some(
        (b) =>
          b.type === 'asset_ai_review_result' &&
          b.ok === false &&
          b.error === noReviewerRes.error,
      ),
    ).toBe(true);

    const noReviewerRefine = await daemonNoReviewer.handleAssetAiRefine({
      candidateId: 'cand-1',
      instruction: '优化一下',
    });
    expect(noReviewerRefine.ok).toBe(false);
    expect(noReviewerRefine.error).toBe('当前未配置可用 AI 模型，请前往设置「工具与运行 → 外部模型」完成配置后重试');

    // 2. 未找到候选
    const missingRes = await daemonNoReviewer.handleAssetAiReview({ candidateId: 'missing-id' });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toBe('未找到对应候选（可能已处理）');

    // 3. 未启用资产工作台
    const ipcNoWb = new MockIpcServer();
    const daemonNoWb = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: ipcNoWb,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine('test'),
    });
    CLEANUPS.push(() => daemonNoWb.stop());
    await daemonNoWb.start();
    const noWbRes = await daemonNoWb.handleAssetAiReview({ candidateId: 'cand-1' });
    expect(noWbRes.ok).toBe(false);
    expect(noWbRes.error).toBe('当前未启用资产工作台');

    // 4. reviewer 抛错时脱敏敏感 key
    const ipcErr = new MockIpcServer();
    const failingDaemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: ipcErr,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine('test'),
      assetWorkbench: workbench,
      assetReviewer: {
        modelId: 'mock',
        reviewCandidate: async () => {
          throw new Error('HTTP 401 Bearer secret_token_123 sk-abcdefghijklmnop');
        },
        refineCandidate: async () => makeReview(),
      },
    });
    CLEANUPS.push(() => failingDaemon.stop());
    await failingDaemon.start();
    const failRes = await failingDaemon.handleAssetAiReview({ candidateId: 'cand-1' });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).not.toContain('secret_token_123');
    expect(failRes.error).not.toContain('sk-abcdefghijklmnop');
    expect(failRes.error).toContain('[REDACTED]');
  });
});
