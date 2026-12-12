import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import type { ProjectRetrospectiveService } from '../src/adapters/smartflow/project-retrospective-service.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import type { ProjectRetrospectiveSnapshot } from '../src/domain/distillation/retrospective-types.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetWorkbenchSnapshot,
  DistilledObservabilitySnapshot,
  SemanticAnnotation,
  SemanticDiagnoserPort,
  SemanticJudgePort,
  SemanticVerdictInput,
  SignalAtom,
} from '../src/domain/types.js';
import type {
  AssetWorkbenchPort,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  RetrospectiveDecisionResult,
} from '../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-phase2-w2b-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

class NoopIngestion implements LiveIngestionPort {
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    void onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episodeId}`,
      targetEpisodeId: request.episodeId,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

function makeObservability(activeCount: number): DistilledObservabilitySnapshot {
  return {
    summary: {
      totalActive: activeCount,
      l1RulesCount: activeCount,
      l2SkillsCount: 0,
      l3HooksCount: 0,
      totalHits: 0,
      attentionCount: 0,
    },
    activeRules: [],
    attentionItems: [],
  };
}

function makeWorkbenchSnapshot(activeCount = 1): AssetWorkbenchSnapshot {
  return {
    candidates: [],
    rejectedCandidates: [],
    distillPolicy: {
      autoDeliveryContractsEnabled: false,
      idleSemanticBudgetPerDay: 5,
      autoSemanticJudgeEnabled: false,
    },
    legacyAuditFindings: [],
    idleBudgetStatus: {
      dailyLimit: 5,
      usedToday: 0,
      pendingSemanticCount: 1,
      hasLlmConfigured: true,
    },
    livePrompts: [],
    unreadCandidateCount: 0,
    observability: makeObservability(activeCount),
  };
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 2 W2-B: 关停后台闲时 semanticJudge、下线 downgrade_l1_rule 与双向联动', () => {
  it('1. 后台非 manual: true 的 runIdleSemanticJudgePass 严格 zero-token no-op；manual: true 仍正常执行', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    await mkdir(vigilRoot, { recursive: true });
    const socketPath = path.join(home, 'pulse.sock');

    const pendingAtoms: SignalAtom[] = [
      {
        fingerprint: 'corr:manual-only-check',
        atomKind: 'correction',
        sessionId: 'sess-1',
        projectKey: 'demo',
        cwd: home,
        detectedAt: Date.now(),
        rawText: '严禁跳过类型检查直接发布',
        evidenceIds: [],
      },
    ];

    const applySemanticVerdict = vi.fn();
    let judgeBatchCalls = 0;
    const semanticJudge: SemanticJudgePort = {
      modelId: 'mock-judge-model',
      async judgeBatch(atoms, options): Promise<ReadonlyMap<string, SemanticVerdictInput>> {
        judgeBatchCalls += 1;
        expect(options?.manual).toBe(true);
        const map = new Map<string, SemanticVerdictInput>();
        for (const atom of atoms) {
          map.set(atom.fingerprint, {
            reusable: true,
            confidence: 0.92,
            suggestedLayer: 'L1',
            normalizedTitle: '禁止跳过类型检查',
            normalizedConstraint: '必须通过 typecheck 后才能发布',
            rationale: '用户明确要求',
          });
        }
        return map;
      },
    };

    const workbench: AssetWorkbenchPort = {
      listCandidates: () => [],
      applyDecision: (d: AssetDecisionRequest): AssetDecisionResult => ({
        candidateId: d.candidateId,
        action: d.action,
        ok: true,
        message: 'ok',
      }),
      getWorkbenchSnapshot: () => makeWorkbenchSnapshot(1),
      getPendingSemanticBatch: () => pendingAtoms,
      applySemanticVerdict,
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      semanticJudge,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    // 1) 无参或带 force/liveTrigger 但无 manual: true -> 严格跳过，0 模型调用
    await daemon.runIdleSemanticJudgePass();
    await daemon.runIdleSemanticJudgePass({ force: true, liveTrigger: true, maxItems: 2 });
    expect(judgeBatchCalls).toBe(0);
    expect(applySemanticVerdict).not.toHaveBeenCalled();

    // 2) 通过 IPC 触发 record_live_correction（此前会调度 scheduleDebouncedLiveSemanticJudge）-> 依然 0 模型调用
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    await client.connect();
    cleanupFns.push(() => client.close());
    client.send({
      type: 'record_live_correction',
      kind: 'copy_steering',
      agent: 'codex',
      cwd: home,
      projectName: 'demo',
      title: '追评纠偏',
      reason: '必须先运行 typecheck',
      sessionId: 'sess-1',
    });
    await delay(240);
    expect(judgeBatchCalls).toBe(0);

    // 3) 显式 manual: true -> 正常执行一次 semanticJudge 并落库 verdict
    await daemon.runIdleSemanticJudgePass({ manual: true, maxItems: 5 });
    expect(judgeBatchCalls).toBe(1);
    expect(applySemanticVerdict).toHaveBeenCalledTimes(1);
    expect(applySemanticVerdict).toHaveBeenCalledWith(
      'corr:manual-only-check',
      expect.objectContaining({ reusable: true }),
    );
  });

  it('2. onPolicyRuleDelete 删除规则后自动调用 syncExternalPolicyRuleDeleted、markAssetDisabledInReports 并广播观测与复盘更新', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const agentPulseDir = path.join(home, '.agentpulse');
    await mkdir(vigilRoot, { recursive: true });
    await mkdir(agentPulseDir, { recursive: true });
    const policyPath = path.join(agentPulseDir, 'rules.json');
    await writeFile(
      policyPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'rule-ext-1',
              pattern: 'rm\\s+-rf',
              action: 'deny',
              reason: '禁止危险删除',
              enabled: true,
              assetId: 'asset-ext-1',
            },
          ],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const socketPath = path.join(home, 'pulse.sock');
    let snapshotObsCount = 1;
    const syncExternalPolicyRuleDeleted = vi.fn((ruleId: string) => {
      expect(ruleId).toBe('rule-ext-1');
      snapshotObsCount = 0;
      return {
        affectedAssetIds: ['asset-ext-1'],
        snapshotChanged: true,
      };
    });

    const workbench: AssetWorkbenchPort & {
      syncExternalPolicyRuleDeleted(ruleId: string): {
        readonly affectedAssetIds: readonly string[];
        readonly snapshotChanged: boolean;
      };
    } = {
      listCandidates: () => [],
      applyDecision: (d) => ({ candidateId: d.candidateId, action: d.action, ok: true, message: 'ok' }),
      getWorkbenchSnapshot: () => makeWorkbenchSnapshot(snapshotObsCount),
      refreshSnapshotAfterMutation: () => makeWorkbenchSnapshot(snapshotObsCount),
      syncExternalPolicyRuleDeleted,
    };

    const retroSnapshot: ProjectRetrospectiveSnapshot = {
      projects: [],
      reportsByProjectKey: {},
      updatedAt: Date.now(),
    };
    const markAssetDisabledInReports = vi.fn(() => true);
    const mockRetrospective = {
      getSnapshot: () => retroSnapshot,
      markAssetDisabledInReports,
    } as unknown as ProjectRetrospectiveService;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      projectRetrospective: mockRetrospective,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    // 等待初始连接消息完成，再记录游标
    await waitFor(
      () => messages.some((m) => m.type === 'snapshot'),
      'initial snapshot',
    );
    const startIdx = messages.length;

    client.send({
      type: 'policy_rule_delete',
      filePath: policyPath,
      ruleId: 'rule-ext-1',
    });

    const ack = await waitFor(
      () =>
        messages.slice(startIdx).find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_rule_delete',
        ),
      'policy_rule_delete ack',
    );
    expect(ack.ok).toBe(true);
    expect(syncExternalPolicyRuleDeleted).toHaveBeenCalledWith('rule-ext-1');
    expect(markAssetDisabledInReports).toHaveBeenCalledWith('asset-ext-1');

    const obsUpdate = await waitFor(
      () =>
        messages.slice(startIdx).find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.distilledObservability?.summary.totalActive === 0,
        ),
      'asset_candidates_update with refreshed observability',
    );
    expect(obsUpdate.distilledObservability?.summary.totalActive).toBe(0);

    const retroUpdate = await waitFor(
      () =>
        messages.slice(startIdx).find(
          (m): m is Extract<IpcServerMessage, { type: 'retrospective_snapshot' }> =>
            m.type === 'retrospective_snapshot',
        ),
      'retrospective_snapshot broadcast',
    );
    expect(retroUpdate.snapshot).toEqual(retroSnapshot);
  });

  it('3. onPolicyRuleUpsert 更新或停用规则后调用 syncExternalPolicyRuleUpserted、刷新观测并在停用时联动复盘', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const agentPulseDir = path.join(home, '.agentpulse');
    await mkdir(vigilRoot, { recursive: true });
    await mkdir(agentPulseDir, { recursive: true });
    const policyPath = path.join(agentPulseDir, 'rules.json');
    await writeFile(
      policyPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'rule-ext-2',
              pattern: 'git\\s+push\\s+--force',
              action: 'deny',
              reason: '禁止强推',
              enabled: true,
              assetId: 'asset-ext-2',
            },
          ],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const socketPath = path.join(home, 'pulse.sock');
    let snapshotObsCount = 2;
    const syncExternalPolicyRuleUpserted = vi.fn(
      (
        _ruleId: string,
        patch?: { readonly pattern?: string; readonly action?: string; readonly enabled?: boolean },
      ) => {
        if (patch?.enabled === false) {
          snapshotObsCount = 1;
        }
        return {
          affectedAssetIds: ['asset-ext-2'],
          snapshotChanged: true,
        };
      },
    );

    const workbench: AssetWorkbenchPort & {
      syncExternalPolicyRuleUpserted(
        ruleId: string,
        patch?: { readonly pattern?: string; readonly action?: string; readonly enabled?: boolean },
      ): { readonly affectedAssetIds: readonly string[]; readonly snapshotChanged: boolean };
    } = {
      listCandidates: () => [],
      applyDecision: (d) => ({ candidateId: d.candidateId, action: d.action, ok: true, message: 'ok' }),
      getWorkbenchSnapshot: () => makeWorkbenchSnapshot(snapshotObsCount),
      refreshSnapshotAfterMutation: () => makeWorkbenchSnapshot(snapshotObsCount),
      syncExternalPolicyRuleUpserted,
    };

    const retroSnapshot: ProjectRetrospectiveSnapshot = {
      projects: [],
      reportsByProjectKey: {},
      updatedAt: Date.now(),
    };
    const markAssetDisabledInReports = vi.fn(() => true);
    const mockRetrospective = {
      getSnapshot: () => retroSnapshot,
      markAssetDisabledInReports,
    } as unknown as ProjectRetrospectiveService;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      projectRetrospective: mockRetrospective,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    await waitFor(
      () => messages.some((m) => m.type === 'snapshot'),
      'initial snapshot',
    );
    const startIdx = messages.length;

    client.send({
      type: 'policy_rule_upsert',
      scope: 'global',
      ruleId: 'rule-ext-2',
      pattern: 'git\\s+push\\s+--force',
      action: 'deny',
      reason: '暂时停用',
      enabled: false,
    });

    const ack = await waitFor(
      () =>
        messages.slice(startIdx).find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_rule_upsert',
        ),
      'policy_rule_upsert ack',
    );
    expect(ack.ok).toBe(true);
    expect(syncExternalPolicyRuleUpserted).toHaveBeenCalledWith('rule-ext-2', {
      pattern: 'git\\s+push\\s+--force',
      action: 'deny',
      enabled: false,
    });
    expect(markAssetDisabledInReports).toHaveBeenCalledWith('asset-ext-2');

    const obsUpdate = await waitFor(
      () =>
        messages.slice(startIdx).find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.distilledObservability?.summary.totalActive === 1,
        ),
      'refreshed observability after upsert',
    );
    expect(obsUpdate.distilledObservability?.summary.totalActive).toBe(1);

    await waitFor(
      () =>
        messages.slice(startIdx).find(
          (m): m is Extract<IpcServerMessage, { type: 'retrospective_snapshot' }> =>
            m.type === 'retrospective_snapshot',
        ),
      'retrospective_snapshot after disabling rule',
    );
  });

  it('4. Disk-Truth 自愈联动：刷新观测快照前调用 reconcileDiskTruth 并同步复盘报告', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    await mkdir(vigilRoot, { recursive: true });
    const socketPath = path.join(home, 'pulse.sock');

    let reconcileCalls = 0;
    const reconcileDiskTruth = vi.fn(() => {
      reconcileCalls += 1;
      // 首次启动已有 0 孤儿，第二次刷新发现 1 个孤儿资产
      return {
        archivedAssetIds: reconcileCalls === 2 ? ['orphan-asset-1'] : [],
      };
    });

    const workbench: AssetWorkbenchPort & {
      reconcileDiskTruth(): { readonly archivedAssetIds: readonly string[] };
    } = {
      listCandidates: () => [],
      applyDecision: (d) => ({ candidateId: d.candidateId, action: d.action, ok: true, message: 'ok' }),
      getWorkbenchSnapshot: () => makeWorkbenchSnapshot(0),
      reconcileDiskTruth,
    };

    const retroSnapshot: ProjectRetrospectiveSnapshot = {
      projects: [],
      reportsByProjectKey: {},
      updatedAt: Date.now(),
    };
    const markAssetDisabledInReports = vi.fn(() => true);
    const mockRetrospective = {
      getSnapshot: () => retroSnapshot,
      markAssetDisabledInReports,
    } as unknown as ProjectRetrospectiveService;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      projectRetrospective: mockRetrospective,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    await waitFor(
      () => messages.some((m) => m.type === 'snapshot'),
      'initial snapshot',
    );
    const startIdx = messages.length;

    daemon.refreshAssetCandidates();

    expect(reconcileDiskTruth).toHaveBeenCalledTimes(2);
    expect(markAssetDisabledInReports).toHaveBeenCalledWith('orphan-asset-1');

    await waitFor(
      () =>
        messages.slice(startIdx).find(
          (m): m is Extract<IpcServerMessage, { type: 'retrospective_snapshot' }> =>
            m.type === 'retrospective_snapshot',
        ),
      'retrospective_snapshot after reconcileDiskTruth',
    );
  });

  it('5. retrospective_decide_item(dismiss) 触发 recordRetrospectiveDismissalNegativeSample', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    await mkdir(vigilRoot, { recursive: true });
    const socketPath = path.join(home, 'pulse.sock');

    const recordRetrospectiveDismissalNegativeSample = vi.fn();
    const workbench: AssetWorkbenchPort & {
      recordRetrospectiveDismissalNegativeSample(params: {
        readonly projectKey: string;
        readonly title: string;
        readonly category: string;
        readonly pattern?: string;
      }): void;
    } = {
      listCandidates: () => [],
      applyDecision: (d) => ({ candidateId: d.candidateId, action: d.action, ok: true, message: 'ok' }),
      getWorkbenchSnapshot: () => makeWorkbenchSnapshot(1),
      recordRetrospectiveDismissalNegativeSample,
    };

    const snapshotBefore: ProjectRetrospectiveSnapshot = {
      projects: [],
      reportsByProjectKey: {
        demo: {
          reportId: 'retro_demo_1',
          projectKey: 'demo',
          projectName: 'demo',
          generatedAt: Date.now(),
          modelId: 'mock',
          dossierStats: {
            sessionCount: 1,
            turnCount: 2,
            debugEpisodeCount: 0,
            correctionEpisodeCount: 1,
            hotspotFileCount: 0,
          },
          executiveSummary: 'summary',
          recurringThemes: [],
          items: [
            {
              itemId: 'retro-item-1',
              category: 'hard_guard',
              exportKind: 'l3_hook',
              title: '禁止跳过类型检查',
              problemStatement: '跳过检查引入类型错误',
              rootCause: '直接用 --no-verify',
              solutionBody: '先跑 npm run typecheck',
              affectedFiles: [],
              impactSummary: '降低回归风险',
              confidence: 0.9,
              evidenceRefs: [],
              guardKind: 'commandGuard',
              guardAction: 'deny',
              guardPattern: '--no-verify',
              status: 'pending',
            },
          ],
          violatedExistingRules: [],
          filteredHallucinationCount: 0,
        },
      },
      updatedAt: Date.now(),
    };

    const snapshotAfter: ProjectRetrospectiveSnapshot = {
      ...snapshotBefore,
      reportsByProjectKey: {
        demo: {
          ...snapshotBefore.reportsByProjectKey.demo!,
          items: [
            {
              ...snapshotBefore.reportsByProjectKey.demo!.items[0]!,
              status: 'dismissed',
              decidedAt: Date.now(),
            },
          ],
        },
      },
    };

    let decided = false;
    const mockRetrospective = {
      getSnapshot: () => (decided ? snapshotAfter : snapshotBefore),
      decideItem: (req: {
        readonly projectKey: string;
        readonly itemId: string;
        readonly action: 'adopt' | 'dismiss';
      }): RetrospectiveDecisionResult => {
        decided = true;
        return {
          ok: true,
          projectKey: req.projectKey,
          itemId: req.itemId,
          action: req.action,
          message: '已忽略该复盘建议',
          snapshot: snapshotAfter,
        };
      },
    } as unknown as ProjectRetrospectiveService;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      projectRetrospective: mockRetrospective,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    client.send({
      type: 'retrospective_decide_item',
      projectKey: 'demo',
      itemId: 'retro-item-1',
      action: 'dismiss',
    });

    const ack = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'retrospective_decide_item',
        ),
      'retrospective_decide_item ack',
    );
    expect(ack.ok).toBe(true);
    expect(recordRetrospectiveDismissalNegativeSample).toHaveBeenCalledTimes(1);
    expect(recordRetrospectiveDismissalNegativeSample).toHaveBeenCalledWith({
      projectKey: 'demo',
      title: '禁止跳过类型检查',
      category: 'hard_guard',
      pattern: '--no-verify',
    });
  });

  it('6. IPC 收到已下线的 downgrade_l1_rule 返回清晰拒绝错误且不透传给 workbench', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    await mkdir(vigilRoot, { recursive: true });
    const socketPath = path.join(home, 'pulse.sock');

    const evolveSkillAsset = vi.fn(() => ({
      ok: true,
      message: 'should not be called',
    }));
    const workbench: AssetWorkbenchPort & {
      evolveSkillAsset(
        assetId: string,
        action: string,
      ): { readonly ok: boolean; readonly message: string };
    } = {
      listCandidates: () => [],
      applyDecision: (d) => ({ candidateId: d.candidateId, action: d.action, ok: true, message: 'ok' }),
      getWorkbenchSnapshot: () => makeWorkbenchSnapshot(1),
      evolveSkillAsset,
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    client.send({
      type: 'distill_evolve_skill',
      assetId: 'skill-1',
      action: 'downgrade_l1_rule',
    } as unknown as Parameters<typeof client.send>[0]);

    const ack = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'distill_evolve_skill',
        ),
      'rejected downgrade_l1_rule ack',
    );
    expect(ack.ok).toBe(false);
    expect(ack.detail).toBe(
      '已下线不可逆的技能降级操作，请直接停用技能或在项目深度复盘中管理规矩',
    );
    expect(evolveSkillAsset).not.toHaveBeenCalled();
  });
});
