import { describe, expect, it, vi } from 'vitest';

import { describePolicyHitForAudit } from '../src/app/live-daemon.js';

import {
  createDistillIpcHandlers,
  type DistillIpcHandlersContext,
} from '../src/app/daemon/distill-ipc-handlers.js';
import {
  buildEmptyLlmUsageAuditSnapshot,
  createLlmIpcHandlers,
  DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
} from '../src/app/daemon/llm-ipc-handlers.js';
import {
  createPolicyIpcHandlers,
  type PolicyIpcHandlersContext,
} from '../src/app/daemon/policy-ipc-handlers.js';
import {
  broadcastProjectRetrospectiveSnapshot,
  createRetrospectiveIpcHandlers,
  syncDisabledAssetsToRetrospectiveReports,
  type ProjectRetrospectiveHandle,
} from '../src/app/daemon/retrospective-ipc-handlers.js';
import type {
  ProjectRetrospectiveReport,
  ProjectRetrospectiveSnapshot,
} from '../src/domain/distillation/retrospective-types.js';
import { LLM_PROVIDER_PRESETS } from '../src/domain/llm-config.js';
import type {
  ApprovalAuditSnapshot,
  AssetAiReview,
  AssetCandidate,
  AssetReviewContext,
  AssetWorkbenchSnapshot,
} from '../src/domain/types.js';
import type {
  AssetReviewerPort,
  AssetWorkbenchPort,
  IpcServerMessage,
  LlmConfigSnapshot,
  LlmUsageAuditSnapshot,
  UsageLedgerPort,
} from '../src/ports/index.js';

function makeEmptyApprovalAudit(): ApprovalAuditSnapshot {
  return {
    alwaysAllowRules: [],
    recentDecisions: [],
    persistedCommandRules: [],
    guardConfig: {
      runtimeGuardrailHintsEnabled: true,
      dangerousCommandGuardEnabled: true,
      headlessGitGuardEnabled: true,
      preventRepeatLargeReadEnabled: true,
      preventRunawayCommandEnabled: true,
      coldCacheAlertEnabled: true,
    },
  };
}

function makeWorkbenchSnapshot(candidates: readonly AssetCandidate[] = []): AssetWorkbenchSnapshot {
  return {
    candidates,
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
      pendingSemanticCount: 0,
      hasLlmConfigured: true,
    },
    livePrompts: [],
    unreadCandidateCount: candidates.length,
  };
}

function makeLlmConfig(
  overrides: Partial<LlmConfigSnapshot> & { readonly dailyAutoDiagnoseLimit?: number } = {},
): LlmConfigSnapshot & { readonly dailyAutoDiagnoseLimit?: number } {
  return {
    enabled: true,
    profiles: [],
    presets: LLM_PROVIDER_PRESETS,
    configPath: '/tmp/models.json',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('Phase 3 W3-B: 4 大高内聚 IPC 处理器模块单测', () => {
  describe('policy-ipc-handlers', () => {
    it('onPolicyRuleDelete 触发工作台规则同步、复盘报告失效标记与双向广播', () => {
      const syncDeleted = vi.fn(() => ({
        affectedAssetIds: ['asset-rule-1', 'asset-rule-2'],
        snapshotChanged: true,
      }));
      const markAssetDisabledInReports = vi.fn((id: string) => id === 'asset-rule-1');
      const refreshIncremental = vi.fn();
      const broadcastCandidates = vi.fn();
      const broadcastRetro = vi.fn();
      const recomputePolicies = vi.fn();
      const audit = makeEmptyApprovalAudit();

      const ctx: PolicyIpcHandlersContext = {
        homeDir: '/tmp/home',
        vigilRoot: '/tmp/home/.vigil',
        resolveSmartFlowTraceDbPath: () => '/tmp/home/.smartflow/trace.db',
        log: vi.fn(),
        observePolicyForCwd: vi.fn(),
        getAssetWorkbenchWithSync: () => ({
          listCandidates: () => [],
          applyDecision: () => ({ candidateId: '', action: 'dismiss', ok: true, message: '' }),
          syncExternalPolicyRuleDeleted: syncDeleted,
        }),
        getProjectRetrospective: () => ({ markAssetDisabledInReports }),
        refreshAssetWorkbenchSnapshotIncremental: refreshIncremental,
        broadcastAssetCandidatesUpdate: broadcastCandidates,
        broadcastProjectRetrospectiveSnapshot: broadcastRetro,
        recomputeAllWorkspacePolicies: recomputePolicies,
        buildApprovalAuditSnapshot: () => audit,
        scheduleAsyncAssetCandidatesRefresh: vi.fn(),
        scheduleDebouncedLiveSemanticJudge: vi.fn(),
        setRuntimeGuardrailHintsEnabled: vi.fn(),
        setHeadlessGitGuardEnabled: vi.fn(),
        setEfficiencyGuardConfig: vi.fn(),
        setDangerousCommandGuardEnabled: vi.fn(),
        deleteCommandGuardRule: vi.fn(() => ({
          ok: true,
          filePath: '/tmp/home/.agentpulse/rules.json',
          notice: '已删除规则 rule-1',
        })),
      };

      const handlers = createPolicyIpcHandlers(ctx);
      const res = handlers.onPolicyRuleDelete({
        filePath: '/tmp/home/.agentpulse/rules.json',
        ruleId: 'rule-1',
      });

      expect(res).toEqual({
        ok: true,
        audit,
        notice: '已删除规则 rule-1',
      });
      expect(syncDeleted).toHaveBeenCalledWith('rule-1');
      expect(markAssetDisabledInReports).toHaveBeenCalledTimes(2);
      expect(refreshIncremental).toHaveBeenCalledWith({ refreshObservability: true });
      expect(broadcastCandidates).toHaveBeenCalledTimes(1);
      expect(broadcastRetro).toHaveBeenCalledTimes(1);
      expect(recomputePolicies).toHaveBeenCalledTimes(1);
    });

    it('onPolicyRuleUpsert 禁用规则时同步标记复盘失效；onRecordLiveCorrection 与护栏配置正确委托', () => {
      const observePolicyForCwd = vi.fn();
      const markAssetDisabledInReports = vi.fn(() => true);
      const broadcastRetro = vi.fn();
      const refreshCostAudit = vi.fn();
      const scheduleJudge = vi.fn();
      const setHints = vi.fn();
      const setGit = vi.fn();
      const setEff = vi.fn();
      const setDanger = vi.fn();
      const recordCorrection = vi.fn();
      const recordHit = vi.fn();

      const handlers = createPolicyIpcHandlers({
        resolveSmartFlowTraceDbPath: () => '/tmp/trace.db',
        log: vi.fn(),
        observePolicyForCwd,
        getAssetWorkbenchWithSync: () => ({
          listCandidates: () => [],
          applyDecision: () => ({ candidateId: '', action: 'dismiss', ok: true, message: '' }),
          syncExternalPolicyRuleUpserted: () => ({
            affectedAssetIds: ['asset-1'],
            snapshotChanged: false,
          }),
        }),
        getProjectRetrospective: () => ({ markAssetDisabledInReports }),
        refreshAssetWorkbenchSnapshotIncremental: vi.fn(),
        broadcastAssetCandidatesUpdate: vi.fn(),
        broadcastProjectRetrospectiveSnapshot: broadcastRetro,
        recomputeAllWorkspacePolicies: vi.fn(),
        buildApprovalAuditSnapshot: () => makeEmptyApprovalAudit(),
        getCostAuditSnapshot: () => ({ status: 'ready', days: 7 }) as never,
        refreshCostAudit,
        scheduleAsyncAssetCandidatesRefresh: vi.fn(),
        scheduleDebouncedLiveSemanticJudge: scheduleJudge,
        setRuntimeGuardrailHintsEnabled: setHints,
        setHeadlessGitGuardEnabled: setGit,
        setEfficiencyGuardConfig: setEff,
        setDangerousCommandGuardEnabled: setDanger,
        upsertCommandGuardRule: vi.fn(() => ({
          ok: true,
          ruleId: 'rule-upsert-1',
          filePath: '/tmp/repo/.agentpulse/rules.json',
          notice: '已更新规则',
        })),
        recordLiveCorrection: recordCorrection,
        recordPolicyHit: recordHit,
      });

      const upsertRes = handlers.onPolicyRuleUpsert({
        scope: 'private_project',
        cwd: '/tmp/repo',
        pattern: 'rm -rf',
        action: 'deny',
        reason: 'danger',
        enabled: false,
      });
      expect(upsertRes.ok).toBe(true);
      expect(observePolicyForCwd).toHaveBeenCalledWith('/tmp/repo');
      expect(markAssetDisabledInReports).toHaveBeenCalledWith('asset-1');
      expect(broadcastRetro).toHaveBeenCalledTimes(1);

      handlers.onRecordLiveCorrection({
        kind: 'cold_cache_handoff',
        agent: 'codex',
        cwd: '/tmp/repo',
        title: '冷对话交接',
        detail: 'session-a -> session-b',
      });
      expect(recordCorrection).toHaveBeenCalledTimes(1);
      expect(recordHit).toHaveBeenCalledWith(
        expect.objectContaining({
          ruleId: 'efficiency_cold_cache_handoff',
          decision: 'allow',
          target: 'session-a -> session-b',
        }),
        '/tmp/trace.db',
      );
      expect(refreshCostAudit).toHaveBeenCalledWith(7, false);

      handlers.onRecordLiveCorrection({
        kind: 'manual_interrupt',
        agent: 'claude',
        cwd: '/tmp/repo',
        title: '人工叫停',
        reason: '不要跳过单测',
      });
      expect(scheduleJudge).toHaveBeenCalledTimes(1);

      handlers.onRuntimeGuardrailConfig(false, {
        skipRuntimeHintsUpdate: true,
        headlessGitGuardEnabled: false,
        preventInteractiveHangEnabled: true,
        secretGuardEnabled: false,
        coldCacheAlertEnabled: true,
      });
      expect(setHints).not.toHaveBeenCalled();
      expect(setGit).toHaveBeenCalledWith(false);
      expect(setEff).toHaveBeenCalledWith({
        preventInteractiveHangEnabled: true,
        secretGuardEnabled: false,
        coldCacheAlertEnabled: true,
      });

      handlers.onDangerousCommandGuardConfig(false);
      expect(setDanger).toHaveBeenCalledWith(false);
    });
  });

  describe('distill-ipc-handlers', () => {
    it('完整委托资产决策、AI 复核缓存/去重、技能演化拦截、停用资产与复盘联动', async () => {
      const candidate: AssetCandidate = {
        id: 'cand-1',
        title: '构建前跑类型检查',
        summary: '避免提交破坏编译',
        exportKind: 'l2_skill',
        scope: 'project',
        status: 'pending',
        draftContent: '## Check\nRun npm run typecheck',
        confidence: 0.9,
        evidenceCount: 2,
        firstSeenAt: 1_000,
        lastSeenAt: 2_000,
        signalIds: ['sig-1'],
        targetPath: '/tmp/repo/.vigil/skills/typecheck/SKILL.md',
      };
      const review: AssetAiReview = {
        verdict: 'approve',
        score: 92,
        summary: '清晰可执行',
        reasons: ['覆盖关键门禁'],
        suggestedExportKind: 'l2_skill',
        modelId: 'mock-reviewer',
        reviewedAt: 3_000,
        sourceDigest: 'digest-1',
      };

      let savedReview: AssetAiReview | undefined;
      let snapCache: AssetWorkbenchSnapshot = makeWorkbenchSnapshot([candidate]);
      const broadcasts: IpcServerMessage[] = [];
      const refreshManagedArtifacts = vi.fn(async () => undefined);
      const refreshIncremental = vi.fn();
      const broadcastCandidates = vi.fn();
      const broadcastRetro = vi.fn();
      const broadcastUsage = vi.fn();
      const recomputePolicies = vi.fn();
      const trace = vi.fn();

      const reviewContext: AssetReviewContext = {
        candidate,
        sourceDigest: 'digest-1',
        recentTraces: [],
      };
      let resolveReview!: (val: AssetAiReview) => void;
      const reviewCandidate = vi.fn(
        () =>
          new Promise<AssetAiReview>((resolve) => {
            resolveReview = resolve;
          }),
      );
      const reviewer: AssetReviewerPort = {
        modelId: 'mock-reviewer',
        reviewCandidate,
        refineCandidate: vi.fn(async () => ({ ...review, summary: '精修后版本' })),
      };

      const workbench: AssetWorkbenchPort & {
        evolveSkillAsset(assetId: string, action: 'escalate_l3_gate' | 'revoke_l3_gate'): {
          readonly ok: boolean;
          readonly message: string;
        };
      } = {
        listCandidates: () => [candidate],
        applyDecision: vi.fn((d) => ({
          candidateId: d.candidateId,
          action: d.action,
          ok: true,
          message: 'promoted',
          targetPath: candidate.targetPath,
        })),
        buildReviewContext: () => ({
          ...reviewContext,
          candidate: savedReview ? { ...candidate, aiReview: savedReview } : candidate,
        }),
        saveAiReview: (_id, r) => {
          savedReview = r;
        },
        disableActiveAsset: vi.fn(() => ({ ok: true, message: '已停用资产' })),
        evolveSkillAsset: vi.fn(() => ({ ok: true, message: '已升级为 L3 门禁' })),
        promoteActiveAssetToGlobal: vi.fn(() => ({ ok: true, message: '已升级全局' })),
        rescueRejectedCandidate: vi.fn(() => true),
        handleLiveDistillAction: vi.fn((req) => ({
          candidateId: req.promptId,
          action: req.action,
          ok: true,
          message: 'live promoted',
        })),
      };

      const ctx: DistillIpcHandlersContext = {
        getAssetWorkbench: () => workbench,
        getActiveAssetReviewer: () => reviewer,
        hasActiveSemanticJudge: () => true,
        getAssetCandidatesCache: () => snapCache.candidates,
        getAssetWorkbenchSnapshotCache: () => snapCache,
        refreshAssetCandidates: vi.fn(() => {
          snapCache = makeWorkbenchSnapshot(snapCache.candidates);
        }),
        refreshAssetWorkbenchSnapshotCache: vi.fn(),
        refreshAssetWorkbenchSnapshotIncremental: refreshIncremental,
        broadcastAssetCandidatesUpdate: broadcastCandidates,
        broadcastIpc: (msg) => broadcasts.push(msg),
        broadcastLlmUsageAuditUpdate: broadcastUsage,
        broadcastProjectRetrospectiveSnapshot: broadcastRetro,
        markAssetDisabledInRetrospectiveReports: (id) => id === 'asset-active-1',
        buildApprovalAuditSnapshot: () => makeEmptyApprovalAudit(),
        refreshManagedArtifacts,
        recomputeAllWorkspacePolicies: recomputePolicies,
        executeSemanticJudgePass: vi.fn(async () => ({
          snapshot: snapCache,
          judgedCount: 2,
          newCandidateCount: 1,
          pendingCount: 3,
          remainingPendingCount: 1,
          modelId: 'mock-judge',
        })),
        trace,
        log: vi.fn(),
        now: () => 5_000,
        isStarted: () => true,
      };

      const handlers = createDistillIpcHandlers(ctx);

      // 1) onAssetDecision promote l2_skill
      const decRes = handlers.onAssetDecision({ candidateId: 'cand-1', action: 'promote' });
      expect(decRes.ok).toBe(true);
      expect(refreshIncremental).toHaveBeenCalledWith({
        removedCandidateId: 'cand-1',
        pruneCoveredSkills: true,
        refreshObservability: true,
      });
      expect(refreshManagedArtifacts).toHaveBeenCalledTimes(1);
      expect(trace).toHaveBeenCalledWith(
        'asset_decision',
        expect.objectContaining({ candidateId: 'cand-1', ok: true }),
      );

      // 2) onAssetAiReview 并发去重 + 0-Token 缓存命中
      const inFlight = handlers.onAssetAiReview({ candidateId: 'cand-1' });
      const dup = await handlers.onAssetAiReview({ candidateId: 'cand-1' });
      expect(dup).toEqual({ ok: false, error: '该条目正在 AI 复核中，请稍候' });
      resolveReview(review);
      const first = await inFlight;
      expect(first).toEqual({ ok: true, review });
      expect(broadcastUsage).toHaveBeenCalledTimes(1);

      const cached = await handlers.onAssetAiReview({ candidateId: 'cand-1' });
      expect(cached).toEqual({ ok: true, review });
      expect(reviewCandidate).toHaveBeenCalledTimes(1);

      // 3) onDistillEvolveSkill 拦截已下线的 downgrade_l1_rule
      const rejectedEvolve = await handlers.onDistillEvolveSkill({
        assetId: 'asset-skill-1',
        action: 'downgrade_l1_rule' as never,
      });
      expect(rejectedEvolve.ok).toBe(false);

      // 4) onDistillDisableAsset 联动复盘报告与策略重算（promote 与 disable 均联动广播复盘）
      const disableRes = await handlers.onDistillDisableAsset({ assetId: 'asset-active-1' });
      expect(disableRes.ok).toBe(true);
      expect(broadcastRetro).toHaveBeenCalledTimes(2);
      expect(recomputePolicies).toHaveBeenCalledTimes(1);
      expect(broadcasts.some((m) => m.type === 'approval_audit_update')).toBe(true);

      // 5) onDistillScanNow semantic judge
      const scanRes = await handlers.onDistillScanNow({ includeSemanticJudge: true });
      expect(scanRes).toEqual(
        expect.objectContaining({
          ok: true,
          message: expect.stringContaining('已分析 2 条新纠偏'),
        }),
      );

      // 6) onLiveDistillAction promote
      const liveRes = await handlers.onLiveDistillAction({
        promptId: 'p-1',
        action: 'promote',
      });
      expect(liveRes.ok).toBe(true);
      expect(refreshManagedArtifacts).toHaveBeenCalledTimes(3);
    });
  });

  describe('retrospective-ipc-handlers', () => {
    it('忽略建议联动负样本沉淀，采纳建议联动工作台/策略/托管文件刷新，运行复盘始终广播用量审计', async () => {
      const report: ProjectRetrospectiveReport = {
        projectKey: 'repo-x',
        projectName: 'repo-x',
        cwd: '/tmp/repo-x',
        generatedAt: 1_000,
        status: 'ready',
        sourceSessionCount: 3,
        sourceTurnCount: 12,
        headline: '复盘完成',
        summary: '总结',
        items: [
          {
            itemId: 'item-dismiss',
            title: '禁止忽略构建告警',
            rationale: '多次发生',
            category: 'code_rule',
            severity: 'amber',
            targetLayer: 'L3_HOOK',
            status: 'pending',
            guardPattern: 'eslint-disable',
          },
          {
            itemId: 'item-adopt',
            title: '提交前跑类型检查',
            rationale: '多次跳过',
            category: 'workflow',
            severity: 'red',
            targetLayer: 'L1_RULE',
            status: 'pending',
          },
        ],
      };
      const snapshot: ProjectRetrospectiveSnapshot = {
        generatedAt: 1_000,
        projects: [],
        reportsByProjectKey: { 'repo-x': report },
      };

      const recordNegativeSample = vi.fn();
      const refreshIncremental = vi.fn();
      const broadcastCandidates = vi.fn();
      const recomputePolicies = vi.fn();
      const refreshManagedArtifacts = vi.fn(async () => undefined);
      const broadcastUsage = vi.fn();
      const beforeExtract = vi.fn();
      const markAssetDisabledInReports = vi.fn((id: string) => id === 'a-2');

      const service: ProjectRetrospectiveHandle = {
        getSnapshot: () => snapshot,
        runRetrospective: vi.fn(async (_projectKey, opts) => {
          await opts?.beforeExtract?.();
          return { ok: true, message: 'done', snapshot };
        }),
        decideItem: vi.fn((req) => ({
          ok: true,
          message: req.action,
          snapshot,
        })),
        markAssetDisabledInReports,
      };

      const handlers = createRetrospectiveIpcHandlers({
        getProjectRetrospective: () => service,
        onBeforeDistillScan: beforeExtract,
        broadcastLlmUsageAuditUpdate: broadcastUsage,
        refreshAssetWorkbenchSnapshotIncremental: refreshIncremental,
        broadcastAssetCandidatesUpdate: broadcastCandidates,
        recomputeAllWorkspacePolicies: recomputePolicies,
        refreshManagedArtifacts,
        getAssetWorkbenchWithSync: () => ({
          listCandidates: () => [],
          applyDecision: () => ({ candidateId: '', action: 'dismiss', ok: true, message: '' }),
          recordRetrospectiveDismissalNegativeSample: recordNegativeSample,
        }),
        log: vi.fn(),
      });

      expect(handlers.onRetrospectiveList()).toBe(snapshot);
      await handlers.onRetrospectiveRun({ projectKey: 'repo-x', force: true });
      expect(beforeExtract).toHaveBeenCalledTimes(1);
      expect(broadcastUsage).toHaveBeenCalledTimes(1);

      const dismissRes = handlers.onRetrospectiveDecideItem({
        projectKey: 'repo-x',
        itemId: 'item-dismiss',
        action: 'dismiss',
      });
      expect(dismissRes.ok).toBe(true);
      expect(recordNegativeSample).toHaveBeenCalledWith({
        projectKey: 'repo-x',
        title: '禁止忽略构建告警',
        category: 'code_rule',
        pattern: 'eslint-disable',
      });

      const adoptRes = handlers.onRetrospectiveDecideItem({
        projectKey: 'repo-x',
        itemId: 'item-adopt',
        action: 'adopt',
      });
      expect(adoptRes.ok).toBe(true);
      expect(refreshIncremental).toHaveBeenCalledWith({ refreshObservability: true });
      expect(broadcastCandidates).toHaveBeenCalledTimes(1);
      expect(recomputePolicies).toHaveBeenCalledTimes(2);
      expect(refreshManagedArtifacts).toHaveBeenCalledTimes(1);

      expect(syncDisabledAssetsToRetrospectiveReports(service, ['a-1', 'a-2'])).toBe(true);
      const sent: IpcServerMessage[] = [];
      broadcastProjectRetrospectiveSnapshot({
        ipc: { broadcast: (m) => sent.push(m) },
        now: () => 9_999,
        projectRetrospective: service,
        meta: { lastActionMessage: 'ok', lastActionOk: true },
      });
      expect(sent).toEqual([
        expect.objectContaining({
          type: 'retrospective_snapshot',
          snapshot,
          lastActionMessage: 'ok',
          lastActionOk: true,
          ts: 9_999,
        }),
      ]);
    });
  });

  describe('llm-ipc-handlers', () => {
    it('维护 dailyAutoDiagnoseLimit 内存缓存，支持用量审计查询与保存/刷新后热更新缓存', async () => {
      const broadcasts: IpcServerMessage[] = [];
      let currentConfig = makeLlmConfig({ dailyAutoDiagnoseLimit: 25 });
      const getLlmConfig = vi.fn(() => currentConfig);

      const auditSnap: LlmUsageAuditSnapshot = {
        ...buildEmptyLlmUsageAuditSnapshot(1_000),
        ledgerPath: '/tmp/ledger.jsonl',
      };
      const usageLedger: UsageLedgerPort = {
        record: vi.fn(),
        getSummary: () => ({
          remoteCalls: 3,
          localCacheHits: 1,
          degradedCalls: 0,
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
          promptCacheHitTokens: 20,
          avgLatencyMs: 250,
        }),
        getAuditSnapshot: vi.fn(() => auditSnap),
      };

      const controller = createLlmIpcHandlers({
        ipc: { broadcast: (msg) => broadcasts.push(msg) },
        getUsageLedger: () => usageLedger,
        getUsageSummary: () => usageLedger.getSummary(),
        getLlmConfig,
        onLlmConfigRefresh: () => {
          currentConfig = makeLlmConfig({ dailyAutoDiagnoseLimit: 60 });
          return currentConfig;
        },
        onLlmConfigSave: (req) => {
          const nextSnap = makeLlmConfig({
            enabled: req.enabled ?? true,
            dailyAutoDiagnoseLimit: 12,
          });
          currentConfig = nextSnap;
          return { ok: true, message: 'saved', snapshot: nextSnap };
        },
        onLlmConfigTest: async () => ({ ok: true, latencyMs: 42 }),
        now: () => 2_000,
        log: vi.fn(),
      });

      // 初始化读取一次，后续读取直接走内存缓存，不再调用 getLlmConfig
      expect(getLlmConfig).toHaveBeenCalledTimes(1);
      expect(controller.getDailyAutoDiagnoseLimit()).toBe(25);
      expect(controller.getDailyAutoDiagnoseLimit()).toBe(25);
      expect(getLlmConfig).toHaveBeenCalledTimes(1);

      // 保存配置后立即刷新内存缓存
      const saveRes = await controller.handlers.onLlmConfigSave?.({ enabled: false });
      expect(saveRes?.ok).toBe(true);
      expect(controller.getDailyAutoDiagnoseLimit()).toBe(12);

      // 刷新配置后更新内存缓存
      await controller.handlers.onLlmConfigRefresh?.();
      expect(controller.getDailyAutoDiagnoseLimit()).toBe(60);

      // broadcastLlmConfigSnapshot 同步更新缓存并广播
      const pushed = makeLlmConfig({ dailyAutoDiagnoseLimit: 88 });
      controller.broadcastLlmConfigSnapshot(pushed);
      expect(controller.getDailyAutoDiagnoseLimit()).toBe(88);
      expect(broadcasts).toContainEqual({
        type: 'llm_config_snapshot',
        snapshot: pushed,
        ts: 2_000,
      });

      // 用量审计查询与测试触发审计广播
      expect(controller.handlers.onLlmUsageAuditGet?.({ limit: 10 })).toBe(auditSnap);
      expect(usageLedger.getAuditSnapshot).toHaveBeenCalledWith({ limit: 10 });
      await controller.handlers.onLlmConfigTest?.({ baseUrl: 'http://127.0.0.1:11434/v1' });
      expect(broadcasts.some((m) => m.type === 'llm_usage_audit_update')).toBe(true);
    });

    it('未配置 getLlmConfig 时回退默认 dailyAutoDiagnoseLimit=40，且不暴露未定义的可选 IPC handler', () => {
      const controller = createLlmIpcHandlers({
        ipc: { broadcast: vi.fn() },
        getUsageLedger: () => undefined,
        getUsageSummary: () => undefined,
        now: () => 1_234,
        log: vi.fn(),
      });

      expect(controller.getDailyAutoDiagnoseLimit()).toBe(DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT);
      expect(controller.getDailyAutoDiagnoseLimit()).toBe(40);
      expect(controller.handlers.getLlmConfig).toBeUndefined();
      expect(controller.handlers.onLlmConfigRefresh).toBeUndefined();
      expect(controller.handlers.onLlmConfigSave).toBeUndefined();
      expect(controller.handlers.onLlmConfigTest).toBeUndefined();
      expect(controller.handlers.onLlmUsageAuditGet?.()).toEqual(
        buildEmptyLlmUsageAuditSnapshot(1_234),
      );
    });
  });

  describe('describePolicyHitForAudit 新护栏审计文案', () => {
    it('为 efficiency_interactive_hang / secret_write_guard / secret_exfil_guard / worktree_clobber_guard 生成准确的中文标题与风险等级', () => {
      expect(
        describePolicyHitForAudit({
          ruleId: 'efficiency_interactive_hang',
          ruleKind: 'efficiency_guard',
          decision: 'deny',
          rawTarget: 'hang|tail -f app.log',
        }),
      ).toEqual({
        headline: '拦截常驻 Watch 或交互式 REPL 命令（防会话挂死）',
        command: 'tail -f app.log',
        riskLevel: 'low',
      });

      expect(
        describePolicyHitForAudit({
          ruleId: 'secret_write_guard',
          ruleKind: 'security_guard',
          decision: 'deny',
          rawTarget: 'secret_write|config.ts',
        }),
      ).toEqual({
        headline: '拦截硬编码真实密钥写入源码',
        command: 'config.ts',
        riskLevel: 'high',
      });

      expect(
        describePolicyHitForAudit({
          ruleId: 'secret_exfil_guard',
          ruleKind: 'security_guard',
          decision: 'deny',
          rawTarget: 'secret_exfil|cat ~/.ssh/id_rsa',
        }),
      ).toEqual({
        headline: '拦截高危本地凭据读取或外发',
        command: 'cat ~/.ssh/id_rsa',
        riskLevel: 'high',
      });

      expect(
        describePolicyHitForAudit({
          ruleId: 'worktree_clobber_guard',
          ruleKind: 'efficiency_guard',
          decision: 'deny',
          rawTarget: 'worktree_clobber|blind_add|peer_1',
        }),
      ).toEqual({
        headline: '拦截并发踩踏或含敏感未跟踪文件的盲扫暂存',
        command: 'blind_add|peer_1',
        riskLevel: 'medium',
      });
    });
  });
});
