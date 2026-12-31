import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DistillPolicyStore } from '../../src/adapters/smartflow/distill-policy-store.js';
import {
  ALL_ATOM_DETECTOR_IDS,
  DEFAULT_DISTILL_POLICY_CONFIG,
  auditLegacyActiveAssets,
  buildExactCommandFingerprint,
  buildUpgradeMigrationNotice,
  compileQualifiedAtom,
  detectApprovalRejectAtoms,
  detectL1ViolationUpgradeAtoms,
  detectRealEnvTrapAtoms,
  detectSemanticCorrectionAtoms,
  detectWaveRollbackAtoms,
  isEphemeralGitBranchCommand,
  isForbiddenBroadRegex,
  isNoiseErrorSignature,
  normalizeDistillPolicyConfig,
  qualifyAtom,
  runDistillationPipeline,
  unwrapVigilFeedbackWrapper,
  verifyWithHonestShadowReplay,
  type LegacyActiveAssetInput,
  type SignalAtom,
} from '../../src/domain/distillation/index.js';

const NOW = 1_760_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

describe('distillation v2 — policy config & command fingerprints', () => {
  it('provides safe default policy config and normalizes overrides', () => {
    expect(DEFAULT_DISTILL_POLICY_CONFIG.engineVersion).toBe(2);
    expect(DEFAULT_DISTILL_POLICY_CONFIG.strictness).toBe('strict');
    expect(DEFAULT_DISTILL_POLICY_CONFIG.idleSemanticBudgetPerDay).toBe(0);
    expect(DEFAULT_DISTILL_POLICY_CONFIG.autoDeliveryContractsEnabled).toBe(false);
    expect(DEFAULT_DISTILL_POLICY_CONFIG.autoL2ScriptsEnabled).toBe(false);
    expect(DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.workflow_skill).toBe(false);
    expect(ALL_ATOM_DETECTOR_IDS).toHaveLength(6);

    const norm = normalizeDistillPolicyConfig({
      strictness: 'standard',
      idleSemanticBudgetPerDay: -5,
      enabledDetectors: {
        ...DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors,
        semantic_correction: false,
        workflow_skill: true,
      },
    });
    expect(norm.strictness).toBe('standard');
    expect(norm.idleSemanticBudgetPerDay).toBe(0);
    expect(norm.enabledDetectors.semantic_correction).toBe(false);
    expect(norm.enabledDetectors.approval_reject_exact).toBe(true);
    expect(norm.enabledDetectors.workflow_skill).toBe(true);
    expect(norm.autoL2ScriptsEnabled).toBe(true);
  });

  it('builds exact command fingerprints without truncating to first 2 generic words', () => {
    const deployFp = buildExactCommandFingerprint(
      'cd /Users/dev/app && NODE_ENV=production sudo npm run deploy --prod',
    );
    expect(deployFp.isOverlyGeneric).toBe(false);
    expect(deployFp.fingerprint).toBe('npm run deploy --prod');

    const gitPushForce = buildExactCommandFingerprint('git -C /tmp/repo push -f origin main');
    expect(gitPushForce.isOverlyGeneric).toBe(false);
    expect(gitPushForce.fingerprint).toBe('git push --force');

    const curlPost = buildExactCommandFingerprint(
      'curl -s -X POST https://api.example.com/v1/release -d "{}"',
    );
    expect(curlPost.isOverlyGeneric).toBe(false);
    expect(curlPost.fingerprint).toBe('curl -X POST');

    const rmRf = buildExactCommandFingerprint('bash -c "rm -rf ./dist"');
    expect(rmRf.isOverlyGeneric).toBe(false);
    expect(rmRf.fingerprint).toBe('rm -rf');

    const pyScript = buildExactCommandFingerprint('env FOO=1 python3 scripts/migrate.py --apply');
    expect(pyScript.isOverlyGeneric).toBe(false);
    expect(pyScript.keyTokens).toContain('scripts/migrate.py');

    // 宽泛前缀必须标为 isOverlyGeneric
    expect(buildExactCommandFingerprint('npm run').isOverlyGeneric).toBe(true);
    expect(buildExactCommandFingerprint('python3').isOverlyGeneric).toBe(true);
    expect(buildExactCommandFingerprint('git').isOverlyGeneric).toBe(true);
    expect(buildExactCommandFingerprint('git status').isOverlyGeneric).toBe(true);
  });

  it('accurately detects test banners, warnings, and sandbox noise signatures', () => {
    expect(isNoiseErrorSignature('RUN  v3.2.7 /Users/dev/agentBuild')).toBe(true);
    expect(isNoiseErrorSignature('\u001b[33mwarning: unused variable `x`\u001b[0m')).toBe(true);
    expect(isNoiseErrorSignature('info: downloading crates...')).toBe(true);
    expect(isNoiseErrorSignature('There were sandbox errors while running command')).toBe(true);
    expect(isNoiseErrorSignature('PASS tests/domain/foo.test.ts')).toBe(true);
    expect(isNoiseErrorSignature('Test Suites: 3 passed, 3 total')).toBe(true);
    expect(isNoiseErrorSignature('/Users/dev/src/index.ts:12:4')).toBe(true);
    expect(isNoiseErrorSignature('short')).toBe(true);

    expect(
      isNoiseErrorSignature("Error: ENOENT: no such file or directory, open '.env.local'"),
    ).toBe(false);
  });
});

describe('distillation v2 — 5 detectors & 7-gate qualification trace', () => {
  it('filters hollow wave rollbacks, noisy trap banners, and normal source-fix loops with trace', () => {
    const hollowRollbacks = detectWaveRollbackAtoms([
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'agent-pulse',
        title: '波次变更回退',
        timestamp: NOW,
      },
    ]);
    expect(hollowRollbacks).toHaveLength(1);

    const trapAtoms = detectRealEnvTrapAtoms([
      // 1) Vitest 启动横幅噪音
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npx vitest run',
        errorSignature: 'RUN  v3.2.7 /Users/dev/agentBuild',
        fixCommand: 'npx vitest run',
        fixKind: 'env_or_config',
        timestamp: NOW,
      },
      // 2) 改源码修 Bug 重跑通过的正常开发循环
      {
        sessionId: 's2',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npx vitest run tests/a.test.ts',
        errorSignature: 'AssertionError: expected 1 to be 2',
        fixCommand: 'npx vitest run tests/a.test.ts',
        changedFiles: ['src/domain/a.ts'],
        timestamp: NOW + 1000,
      },
      // 3) 真实环境暗坑（3 个独立会话复现）
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npm run build:mac',
        errorSignature: 'xcodebuild: error: SDK "macosx" cannot be located without DEVELOPER_DIR',
        fixCommand: 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run build:mac',
        fixKind: 'env_or_config',
        fixSummary: '必须显式指定 DEVELOPER_DIR 指向 Xcode.app',
        timestamp: NOW + 2000,
      },
      {
        sessionId: 's2',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npm run build:mac',
        errorSignature: 'xcodebuild: error: SDK "macosx" cannot be located without DEVELOPER_DIR',
        fixCommand: 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run build:mac',
        fixKind: 'env_or_config',
        fixSummary: '必须显式指定 DEVELOPER_DIR 指向 Xcode.app',
        timestamp: NOW + 3000,
      },
      {
        sessionId: 's3',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npm run build:mac',
        errorSignature: 'xcodebuild: error: SDK "macosx" cannot be located without DEVELOPER_DIR',
        fixCommand: 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run build:mac',
        fixKind: 'env_or_config',
        fixSummary: '必须显式指定 DEVELOPER_DIR 指向 Xcode.app',
        timestamp: NOW + 4000,
      },
    ]);

    const res = runDistillationPipeline({
      nowMs: NOW,
      coreProjectKeys: ['core'],
      prebuiltAtoms: [...hollowRollbacks, ...trapAtoms],
    });

    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.detectorId).toBe('real_env_trap');
    expect(res.candidates[0]!.targetLayer).toBe('L1');

    const hollowRej = res.rejected.find((r) => r.detectorId === 'wave_rollback_context');
    expect(hollowRej?.filteredReasonCode).toBe('hollow_wave_rollback');
    expect(hollowRej?.trace.some((t) => t.gateId === 'noise_filter' && t.outcome === 'reject')).toBe(
      true,
    );

    const bannerRej = res.rejected.find((r) => r.filteredReasonCode === 'noise_error_signature');
    expect(bannerRej).toBeDefined();

    const bugLoopRej = res.rejected.find((r) => r.filteredReasonCode === 'normal_source_fix_cycle');
    expect(bugLoopRej).toBeDefined();
  });

  it('blocks casual chatter, class pastes, and unjudged dialogue without LLM, while keeping preExistingVerdict', () => {
    const semAtoms = detectSemanticCorrectionAtoms([
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'vigil',
        userText: '但是git push是vigil的',
        timestamp: NOW,
      },
      {
        sessionId: 's2',
        projectKey: 'core',
        projectName: 'vigil',
        userText: 'com.sankuai.hotel.order.OrderConfirmService',
        timestamp: NOW + 100,
      },
      {
        sessionId: 's3',
        projectKey: 'core',
        projectName: 'vigil',
        userText: '这个弹窗动效卡顿了一下',
        timestamp: NOW + 200,
      },
      {
        sessionId: 's4',
        projectKey: 'core',
        projectName: 'vigil',
        userText: '禁止在 domain 层直接调用 node:fs 读取磁盘文件',
        timestamp: NOW + 300,
      },
      {
        sessionId: 's5',
        projectKey: 'core',
        projectName: 'vigil',
        userText: '禁止直接 git push --force 覆盖远端主分支',
        distinctSessions: 2,
        totalOccurrences: 2,
        preExistingVerdict: {
          reusable: true,
          confidence: 0.92,
          suggestedLayer: 'L3',
          normalizedTitle: '严禁强制推送远端分支',
          normalizedConstraint: '禁止执行 `git push --force` 强推远端分支，需先经人工确认',
          rationale: '用户跨会话两次明确强调禁止强推远端分支',
          modelId: 'interaction_verdicts',
        },
        timestamp: NOW + 400,
      },
    ]);

    // 1) 无 LLM 配置：未裁决纠偏全部被 SemanticJudgeGate 拦截；已有 interaction_verdicts 保留并编成 L3
    const noLlmRes = runDistillationPipeline({
      nowMs: NOW,
      hasLlmConfigured: false,
      coreProjectKeys: ['core'],
      prebuiltAtoms: semAtoms,
    });
    expect(noLlmRes.pendingSemanticBatch).toHaveLength(0);
    expect(noLlmRes.candidates).toHaveLength(1);
    expect(noLlmRes.candidates[0]!.targetLayer).toBe('L3');
    expect(noLlmRes.candidates[0]!.policyRule?.kind).toBe('command_guard');

    const noLlmRejected = noLlmRes.rejected.find((r) => r.filteredReasonCode === 'llm_not_configured');
    expect(noLlmRejected?.filteredReason).toContain('未配置轻量模型');
    expect(
      noLlmRes.rejected.filter((r) => r.filteredReasonCode === 'casual_chatter_noise'),
    ).toHaveLength(3);

    // 2) 有 LLM 配置：仅具有规范语义的未裁决项进入 pendingSemanticBatch（不进入 candidates）
    const withLlmRes = runDistillationPipeline({
      nowMs: NOW,
      hasLlmConfigured: true,
      coreProjectKeys: ['core'],
      prebuiltAtoms: semAtoms,
    });
    expect(withLlmRes.candidates).toHaveLength(1);
    expect(withLlmRes.pendingSemanticBatch).toHaveLength(1);
    expect(withLlmRes.pendingSemanticBatch[0]!.summary).toContain('node:fs');
  });

  it('respects DetectorEnabledGate, CoreProjectGate, DismissedMemoryGate, and full >8KB CorpusDedupeGate', () => {
    const padding = '无关规则段落：请保持函数简短并补充单元测试。\n'.repeat(450); // > 8KB
    const longRuleDoc = {
      id: 'rule-doc-1',
      title: '团队工程红线手册',
      content: `${padding}\n- 禁止执行 git push --force 覆盖远端历史，必须走正常 merge 或 PR。\n`,
    };
    expect(longRuleDoc.content.length).toBeGreaterThan(8192);

    const atoms = detectApprovalRejectAtoms([
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'vigil',
        command: 'git push --force origin main',
        reason: '禁止执行 git push --force 覆盖远端历史',
        timestamp: NOW,
        triggeredInLiveFlow: true,
      },
      {
        sessionId: 's2',
        projectKey: 'core',
        projectName: 'vigil',
        command: 'npm run deploy --prod',
        reason: '生产部署必须经过发布流水线审批，禁止本地直推',
        timestamp: NOW + 1000,
        triggeredInLiveFlow: true,
      },
      {
        sessionId: 's3',
        projectKey: 'sandbox-other',
        projectName: 'scratch',
        command: 'curl -X POST https://staging.example.com/reset',
        timestamp: NOW + 2000,
        triggeredInLiveFlow: false,
      },
    ]);

    const res = runDistillationPipeline({
      nowMs: NOW,
      coreProjectKeys: ['core'],
      dismissedMemories: [
        {
          fingerprint: 'npm run deploy --prod',
          detectorId: 'approval_reject_exact',
          reason: 'one_off',
          dismissedAt: NOW - 10_000,
        },
      ],
      existingRuleDocs: [longRuleDoc],
      prebuiltAtoms: atoms,
    });

    expect(res.candidates).toHaveLength(0);
    expect(res.rejected.find((r) => r.filteredReasonCode === 'duplicate_existing_rule')?.filteredReason).toContain(
      '团队工程红线手册',
    );
    expect(res.rejected.find((r) => r.filteredReasonCode === 'dismissed_negative_memory')?.filteredReason).toContain(
      '一次性噪音',
    );
    expect(res.rejected.find((r) => r.filteredReasonCode === 'non_core_project')).toBeDefined();

    // 验证 DetectorEnabledGate 关闭开关
    const disabledRes = qualifyAtom(atoms[0]!, {
      policy: normalizeDistillPolicyConfig({
        enabledDetectors: {
          ...DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors,
          approval_reject_exact: false,
        },
      }),
      coreProjectKeys: new Set(['core']),
      dismissedMemories: [],
      hasLlmConfigured: false,
      existingRuleDocs: [],
    });
    expect(disabledRes.accepted).toBe(false);
    expect(disabledRes.filteredReasonCode).toBe('detector_disabled');
  });
});

describe('distillation v2 — compilers & broad-regex guard', () => {
  it('blocks all forbidden broad regexes and compiles precise boundaries or downgrades safely', () => {
    const broadPatterns = [
      '\\bnpm\\s+run\\b',
      '\\bpnpm\\s+run\\b',
      '\\byarn\\b',
      '\\bpython3?\\b',
      '\\bnode\\b',
      '\\bgit\\b',
      '\\bgit\\s+(?:add|status|diff|log|checkout)\\b',
      '\\bbash\\b',
      '\\bsh\\b',
      '.*',
      '^.*$',
      '',
    ];
    for (const pat of broadPatterns) {
      expect(isForbiddenBroadRegex(pat).forbidden, `expected forbidden: ${pat}`).toBe(true);
    }

    expect(isForbiddenBroadRegex('\\bnpm\\s+run\\s+deploy\\b').forbidden).toBe(false);
    expect(
      isForbiddenBroadRegex('\\bgit\\b[^\\n]*\\bpush\\b[^\\n]*(?:--force|-f)\\b').forbidden,
    ).toBe(false);

    // L1 复发升维但无可用精确正则时，绝不输出空壳 pattern: ""，而是降级为 L1 强化草案
    const l1Violations = detectL1ViolationUpgradeAtoms([
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'vigil',
        violatedAssetId: 'l1-doc-style',
        violatedAssetTitle: '先跑单测再汇报',
        violatedRuleText: '修改代码后必须附上真实测试命令输出后再汇报完成',
        violationSummary: '未附测试输出直接汇报完成',
        timestamp: NOW,
      },
      {
        sessionId: 's2',
        projectKey: 'core',
        projectName: 'vigil',
        violatedAssetId: 'l1-doc-style',
        violatedAssetTitle: '先跑单测再汇报',
        violatedRuleText: '修改代码后必须附上真实测试命令输出后再汇报完成',
        violationSummary: '再次跳过测试输出直接总结',
        timestamp: NOW + 5000,
      },
    ]);
    expect(l1Violations).toHaveLength(1);
    const qual = qualifyAtom(l1Violations[0]!, {
      policy: DEFAULT_DISTILL_POLICY_CONFIG,
      coreProjectKeys: new Set(['core']),
      dismissedMemories: [],
      hasLlmConfigured: false,
      existingRuleDocs: [],
    });
    expect(qual.accepted).toBe(true);

    const compiled = compileQualifiedAtom(qual);
    expect(compiled.targetLayer).toBe('L1');
    expect(compiled.policyRule).toBeUndefined();
    expect(compiled.downgradedFromL3Reason).toBeDefined();
  });
});

describe('distillation v2 — honest shadow replay & legacy audit', () => {
  it('never fakes matchedPastIncidents when 0 matches and blocks auto-promote on >30% false positives', () => {
    const exactAtom: SignalAtom = {
      atomId: 'approval_reject_exact:1',
      detectorId: 'approval_reject_exact',
      scope: 'project',
      projectKey: 'core',
      projectName: 'vigil',
      fingerprint: 'npm run deploy',
      summary: '禁止未经审批执行 npm run deploy',
      rawCommand: 'npm run deploy',
      userReason: '部署脚本必须先经发布确认再执行',
      evidence: [{ quote: '部署脚本必须先经发布确认再执行', command: 'npm run deploy' }],
      distinctSessions: 2,
      totalOccurrences: 3,
      latestAt: NOW,
      triggeredInLiveFlow: true,
    };
    const qual = qualifyAtom(exactAtom, {
      policy: DEFAULT_DISTILL_POLICY_CONFIG,
      coreProjectKeys: new Set(['core']),
      dismissedMemories: [],
      hasLlmConfigured: false,
      existingRuleDocs: [],
    });
    const draft = compileQualifiedAtom(qual);
    expect(draft.targetLayer).toBe('L3');

    // 1) 历史扫不到时，matchedPastIncidents 必须诚实为 0（绝对禁止拿 totalOccurrences=3 兜底）
    const zeroHit = verifyWithHonestShadowReplay(
      draft,
      [
        { command: 'npm run test', failed: false, projectKey: 'core' },
        { command: 'git status', failed: false, projectKey: 'core' },
      ],
      30,
    );
    expect(zeroHit.matchedPastIncidents).toBe(0);
    expect(zeroHit.verified).toBe(false);
    expect(zeroHit.headline).toContain('观察期');

    // 2) 高误伤 (> 30% 且 >= 2 次正常命令命中) 必须产生 overBroadWarning
    const highFp = verifyWithHonestShadowReplay(
      draft,
      [
        { command: 'npm run deploy', failed: true, projectKey: 'core' },
        { command: 'npm run deploy --dry-run', failed: false, projectKey: 'core' },
        { command: 'npm run deploy --preview', failed: false, projectKey: 'core' },
      ],
      30,
    );
    expect(highFp.matchedPastIncidents).toBe(1);
    expect(highFp.potentialFalsePositives).toBe(2);
    expect(highFp.falsePositiveRate).toBeCloseTo(2 / 3);
    expect(highFp.overBroadWarning).toBeDefined();

    // 端到端管线应阻断自动启用与实时浮条提示
    const pipeRes = runDistillationPipeline({
      nowMs: NOW,
      coreProjectKeys: ['core'],
      prebuiltAtoms: [exactAtom],
      historyCommands: [
        { command: 'npm run deploy', failed: true, projectKey: 'core' },
        { command: 'npm run deploy --dry-run', failed: false, projectKey: 'core' },
        { command: 'npm run deploy --preview', failed: false, projectKey: 'core' },
      ],
    });
    expect(pipeRes.candidates[0]!.canAutoPromote).toBe(false);
    expect(pipeRes.livePrompts).toHaveLength(0);
  });

  it('audits legacy active assets read-only and generates gentle v2 upgrade migration notice', () => {
    const activeAssets: LegacyActiveAssetInput[] = [
      {
        assetId: 'old-l3-broad',
        title: '拦截 npm run',
        targetLayer: 'L3',
        scope: 'global',
        projectName: 'global',
        pattern: '\\bnpm\\s+run\\b',
        draftContent: '拦截 `npm run deploy` 命令',
        createdAt: NOW - 5 * DAY_MS,
        triggerCount: 10,
        falsePositiveCount: 4,
        manualAllowCount: 4,
      },
      {
        assetId: 'old-l2-hardcoded',
        title: '旧版发布脚本',
        targetLayer: 'L2',
        scope: 'project',
        projectName: 'vigil',
        draftContent: 'cd /Users/qianyuchen/work/agentBuild && git checkout feat/v1-hotfix && npm test',
        createdAt: NOW - 3 * DAY_MS,
        triggerCount: 1,
        falsePositiveCount: 0,
        manualAllowCount: 0,
      },
      {
        assetId: 'old-dormant',
        title: '长期未触发旧规则',
        targetLayer: 'L1',
        scope: 'global',
        projectName: 'global',
        draftContent: '老规则内容',
        createdAt: NOW - 20 * DAY_MS,
        triggerCount: 0,
        falsePositiveCount: 0,
        manualAllowCount: 0,
      },
    ];

    const findings = auditLegacyActiveAssets(activeAssets, [], NOW);
    expect(findings.some((f) => f.assetId === 'old-l3-broad' && f.code === 'overbroad_regex')).toBe(
      true,
    );
    expect(
      findings.some((f) => f.assetId === 'old-l3-broad' && f.suggestedNarrowPattern === '\\bnpm\\s+run\\s+deploy\\b'),
    ).toBe(true);
    expect(
      findings.some((f) => f.assetId === 'old-l3-broad' && f.code === 'high_false_positive'),
    ).toBe(true);
    expect(
      findings.some((f) => f.assetId === 'old-l2-hardcoded' && f.code === 'hardcoded_l2_script'),
    ).toBe(true);
    expect(
      findings.some((f) => f.assetId === 'old-dormant' && f.code === 'dormant_rule'),
    ).toBe(true);

    const notice = buildUpgradeMigrationNotice({
      previousEngineVersion: 1,
      currentEngineVersion: 2,
      preservedActiveAssetCount: activeAssets.length,
      filteredLegacyCandidateCount: 4,
    });
    expect(notice).toBeDefined();
    expect(notice!.message).toContain('3 条已生效规则已全部原样保留');
    expect(notice!.message).toContain('4 条低可信待审候选');

    // 端到端验证：旧待审水货被自动收起并留痕在 rejected，且生成 livePrompts（针对干净的 live 信号）
    const endToEnd = runDistillationPipeline({
      nowMs: NOW,
      previousEngineVersion: 1,
      coreProjectKeys: ['core'],
      activeAssets,
      approvalRejections: [
        {
          sessionId: 's-live',
          projectKey: 'core',
          projectName: 'vigil',
          command: 'git push --force origin main',
          reason: '禁止强制推送覆盖远端主分支提交历史',
          timestamp: NOW,
          triggeredInLiveFlow: true,
        },
      ],
      historyCommands: [
        { command: 'git push --force origin main', failed: true, projectKey: 'core' },
        { command: 'git status', failed: false, projectKey: 'core' },
      ],
      legacyPendingCandidates: [
        {
          atomId: 'legacy-chatter-1',
          detectorId: 'semantic_correction',
          scope: 'project',
          projectKey: 'core',
          projectName: 'vigil',
          fingerprint: '但是git push是vigil的',
          summary: '但是git push是vigil的',
          evidence: [{ quote: '但是git push是vigil的' }],
          distinctSessions: 1,
          totalOccurrences: 1,
          latestAt: NOW - DAY_MS,
          triggeredInLiveFlow: false,
          migratedFromLegacy: true,
        },
      ],
    });

    expect(endToEnd.candidates).toHaveLength(1);
    expect(endToEnd.candidates[0]!.canAutoPromote).toBe(true);
    expect(endToEnd.livePrompts).toHaveLength(1);
    expect(endToEnd.rejected).toHaveLength(1);
    expect(endToEnd.rejected[0]!.migratedFromLegacy).toBe(true);
    expect(endToEnd.migrationNotice?.preservedActiveAssetCount).toBe(3);
    expect(endToEnd.migrationNotice?.filteredLegacyCandidateCount).toBe(1);
  });
});

describe('distillation v2 — Wave 1 gates, live flow & policy store persistence', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aligns signal:trap: fingerprints (with trailing hash/project) and enforces same-detector 2-gram Jaccard >= 0.72 in DismissedMemoryGate', () => {
    const trapAtoms = detectRealEnvTrapAtoms([
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npm run build:mac',
        errorSignature: 'xcodebuild: error: SDK "macosx" cannot be located without DEVELOPER_DIR',
        fixCommand: 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run build:mac',
        fixKind: 'env_or_config',
        fixSummary: '必须显式指定 DEVELOPER_DIR',
        timestamp: NOW,
      },
      {
        sessionId: 's2',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npm run build:mac',
        errorSignature: 'xcodebuild: error: SDK "macosx" cannot be located without DEVELOPER_DIR',
        fixCommand: 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run build:mac',
        fixKind: 'env_or_config',
        fixSummary: '必须显式指定 DEVELOPER_DIR',
        timestamp: NOW + 1000,
      },
      {
        sessionId: 's3',
        projectKey: 'core',
        projectName: 'agent-pulse',
        failedCommand: 'npm run build:mac',
        errorSignature: 'xcodebuild: error: SDK "macosx" cannot be located without DEVELOPER_DIR',
        fixCommand: 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run build:mac',
        fixKind: 'env_or_config',
        fixSummary: '必须显式指定 DEVELOPER_DIR',
        timestamp: NOW + 2000,
      },
    ]);
    expect(trapAtoms).toHaveLength(1);

    const trapBlocked = qualifyAtom(trapAtoms[0]!, {
      policy: DEFAULT_DISTILL_POLICY_CONFIG,
      coreProjectKeys: new Set(['core']),
      dismissedMemories: [
        {
          fingerprint:
            'signal:trap:agent-pulse:npm run build:mac::xcodebuild: error: sdk "macosx" cannot be located without developer_dir::a1b2c3d4ef:agent-pulse',
          detectorId: 'real_env_trap',
          reason: 'low_value',
          dismissedAt: NOW - 5000,
        },
      ],
      hasLlmConfigured: false,
      existingRuleDocs: [],
    });
    expect(trapBlocked.accepted).toBe(false);
    expect(trapBlocked.filteredReasonCode).toBe('dismissed_negative_memory');

    // 轻量文本相似兜底：同 detectorId 下微调措辞（bigram Jaccard >= 0.72）命中屏蔽；不同 detectorId 不误拦
    const semAtom = detectSemanticCorrectionAtoms([
      {
        sessionId: 's-sim-1',
        projectKey: 'core',
        projectName: 'vigil',
        fingerprint: 'sem:new-fp',
        userText: '禁止在 domain 层直接调用 node:fs 读磁盘文件',
        distinctSessions: 2,
        totalOccurrences: 2,
        preExistingVerdict: {
          reusable: true,
          confidence: 0.92,
          suggestedLayer: 'L1',
          normalizedTitle: '严禁 domain 层调用 node:fs',
          normalizedConstraint: '禁止在 domain 层直接调用 node:fs 读磁盘文件',
          rationale: '架构边界约束',
        },
        timestamp: NOW,
      },
    ])[0]!;

    const simBlocked = qualifyAtom(semAtom, {
      policy: DEFAULT_DISTILL_POLICY_CONFIG,
      coreProjectKeys: new Set(['core']),
      dismissedMemories: [
        {
          fingerprint: 'sem:old-different-fp',
          detectorId: 'semantic_correction',
          reason: 'covered',
          summary: '禁止在 domain 层直接调用 node:fs 读取磁盘文件',
          dismissedAt: NOW - 5000,
        },
      ],
      hasLlmConfigured: true,
      existingRuleDocs: [],
    });
    expect(simBlocked.accepted).toBe(false);
    expect(simBlocked.filteredReasonCode).toBe('dismissed_negative_memory');

    const diffDetectorAllowed = qualifyAtom(semAtom, {
      policy: DEFAULT_DISTILL_POLICY_CONFIG,
      coreProjectKeys: new Set(['core']),
      dismissedMemories: [
        {
          fingerprint: 'sem:other-detector-fp',
          detectorId: 'approval_reject_exact',
          reason: 'low_value',
          summary: '禁止在 domain 层直接调用 node:fs 读取磁盘文件',
          dismissedAt: NOW - 5000,
        },
      ],
      hasLlmConfigured: true,
      existingRuleDocs: [],
    });
    expect(diffDetectorAllowed.accepted).toBe(true);
  });

  it('preserves triggeredInLiveFlow in detectSemanticCorrectionAtoms (default false, true if any input is true)', () => {
    const atoms = detectSemanticCorrectionAtoms([
      {
        sessionId: 's1',
        projectKey: 'core',
        projectName: 'vigil',
        fingerprint: 'sem:default-off',
        userText: '禁止绕过类型检查直接发布包',
        timestamp: NOW,
      },
      {
        sessionId: 's2',
        projectKey: 'core',
        projectName: 'vigil',
        fingerprint: 'sem:live-group',
        userText: '禁止在生产环境关闭认证校验',
        triggeredInLiveFlow: false,
        timestamp: NOW + 100,
      },
      {
        sessionId: 's3',
        projectKey: 'core',
        projectName: 'vigil',
        fingerprint: 'sem:live-group',
        userText: '禁止在生产环境关闭认证校验',
        triggeredInLiveFlow: true,
        timestamp: NOW + 200,
      },
    ]);

    expect(atoms).toHaveLength(2);
    expect(atoms.find((a) => a.fingerprint === 'sem:default-off')?.triggeredInLiveFlow).toBe(false);
    expect(atoms.find((a) => a.fingerprint === 'sem:live-group')?.triggeredInLiveFlow).toBe(true);
  });

  it('retains wave rollbacks with concrete reason or risk/conflict context as live signals while rejecting hollow rollbacks', () => {
    const atoms = detectWaveRollbackAtoms([
      {
        sessionId: 's-hollow',
        projectKey: 'core',
        projectName: 'vigil',
        title: '波次变更回退',
        userReason: '波次变更回退',
        timestamp: NOW,
      },
      {
        sessionId: 's-reason',
        projectKey: 'core',
        projectName: 'vigil',
        title: '波次变更回退',
        reason: '未更新数据库迁移脚本导致启动失败，禁止跳过 migration 校验',
        timestamp: NOW + 100,
      },
      {
        sessionId: 's-ctx',
        projectKey: 'core',
        projectName: 'vigil',
        title: '波次变更回退',
        userReason: '波次变更回退',
        riskTags: ['schema_drift'],
        conflictFiles: ['src/adapters/storage/migrate.ts'],
        timestamp: NOW + 200,
      },
    ]);

    expect(atoms).toHaveLength(3);
    const hollowAtom = atoms.find((a) => a.fingerprint.startsWith('hollow:'));
    const reasonAtom = atoms.find((a) => a.fingerprint.startsWith('reason:'));
    const ctxAtom = atoms.find((a) => a.fingerprint.startsWith('ctx:'));

    expect(hollowAtom?.triggeredInLiveFlow).toBe(false);
    expect(hollowAtom?.qualityFlags).toContain('hollow_wave_rollback');
    expect(reasonAtom?.triggeredInLiveFlow).toBe(true);
    expect(reasonAtom?.qualityFlags).toBeUndefined();
    expect(ctxAtom?.triggeredInLiveFlow).toBe(true);
    expect(ctxAtom?.qualityFlags).toBeUndefined();

    const pipeRes = runDistillationPipeline({
      nowMs: NOW,
      coreProjectKeys: ['core'],
      prebuiltAtoms: atoms,
    });
    expect(pipeRes.candidates).toHaveLength(2);
    expect(pipeRes.candidates.every((c) => c.triggeredInLiveFlow)).toBe(true);
    expect(pipeRes.livePrompts).toHaveLength(2);
    expect(pipeRes.rejected).toHaveLength(1);
    expect(pipeRes.rejected[0]!.filteredReasonCode).toBe('hollow_wave_rollback');
  });

  it('persists dismissedLegacyAuditKeys and seenCandidateIds across DistillPolicyStore restarts with legacy JSON compatibility', () => {
    const root = mkdtempSync(join(tmpdir(), 'vigil-policy-store-'));
    tempDirs.push(root);
    const agentpulseDir = join(root, '.agentpulse');
    mkdirSync(agentpulseDir, { recursive: true });
    const policyFile = join(agentpulseDir, 'distill-policy.json');

    // 先写入一份不含新字段的旧版 JSON，验证向后兼容默认值
    writeFileSync(
      policyFile,
      JSON.stringify({
        policy: DEFAULT_DISTILL_POLICY_CONFIG,
        migrationNoticeDismissed: false,
        migrationFilteredCount: 0,
        migrationPreservedActiveCount: 0,
        rescuedFingerprints: [],
        dismissedMemories: [],
        dismissedLivePromptIds: [],
        idleBudget: { dateKey: '2026-01-01', usedToday: 0 },
        semanticVerdictCache: {},
      }),
      'utf8',
    );

    const store1 = new DistillPolicyStore({ filePath: policyFile, homeDir: root });
    expect(store1.getDismissedLegacyAuditKeys()).toEqual([]);
    expect(store1.getSeenCandidateIds()).toEqual([]);
    expect(store1.isLegacyAuditDismissed('asset-1', 'overbroad_regex')).toBe(false);

    store1.dismissLegacyAuditFinding('asset-1', 'overbroad_regex');
    store1.dismissLegacyAuditFinding('asset-1', 'overbroad_regex'); // 幂等去重
    store1.dismissLegacyAuditFinding('asset-2', 'dormant_rule');
    expect(store1.isLegacyAuditDismissed('asset-1', 'overbroad_regex')).toBe(true);
    expect(store1.getDismissedLegacyAuditKeys()).toEqual([
      'asset-1::overbroad_regex',
      'asset-2::dormant_rule',
    ]);

    expect(store1.countUnseenCandidates(['cand-a', 'cand-b', 'cand-b', 'cand-c'])).toBe(3);
    store1.markCandidatesSeen(['cand-a', 'cand-b', 'cand-a']);
    expect(store1.getSeenCandidateIds()).toEqual(['cand-a', 'cand-b']);
    expect(store1.countUnseenCandidates(['cand-a', 'cand-b', 'cand-c', 'cand-c'])).toBe(1);

    // 模拟 Daemon 重启后重新加载
    const store2 = new DistillPolicyStore({ filePath: policyFile, homeDir: root });
    expect(store2.isLegacyAuditDismissed('asset-1', 'overbroad_regex')).toBe(true);
    expect(store2.isLegacyAuditDismissed('asset-2', 'dormant_rule')).toBe(true);
    expect(store2.getDismissedLegacyAuditKeys()).toEqual([
      'asset-1::overbroad_regex',
      'asset-2::dormant_rule',
    ]);
    expect(store2.getSeenCandidateIds()).toEqual(['cand-a', 'cand-b']);
    expect(store2.countUnseenCandidates(['cand-a', 'cand-b', 'cand-c'])).toBe(1);
  });

  it('defaults idleSemanticBudgetPerDay to 0, gently migrates legacy 15 -> 0 once with notice, and preserves subsequent user changes', () => {
    const root = mkdtempSync(join(tmpdir(), 'vigil-manual-default-'));
    tempDirs.push(root);
    const agentpulseDir = join(root, '.agentpulse');
    mkdirSync(agentpulseDir, { recursive: true });

    // 1) Fresh store defaults to 0 (manual-only) with no migration notice
    const freshPath = join(agentpulseDir, 'fresh-policy.json');
    const freshStore = new DistillPolicyStore({ filePath: freshPath, homeDir: root });
    expect(freshStore.getPolicy().idleSemanticBudgetPerDay).toBe(0);
    expect(freshStore.getIdleBudgetStatus(true, NOW, { pendingSemanticCount: 3 })).toMatchObject({
      dailyLimit: 0,
      pendingSemanticCount: 3,
      manualDefaultMigratedNotice: false,
    });

    // 2) Legacy persisted state with idleSemanticBudgetPerDay=15 migrates gently to 0 with notice
    const legacyPath = join(agentpulseDir, 'legacy-policy.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        policy: { ...DEFAULT_DISTILL_POLICY_CONFIG, idleSemanticBudgetPerDay: 15 },
        migrationNoticeDismissed: true,
        migrationFilteredCount: 0,
        migrationPreservedActiveCount: 0,
        rescuedFingerprints: [],
        dismissedMemories: [],
        dismissedLivePromptIds: [],
        idleBudget: { dateKey: '2026-01-01', usedToday: 2 },
        semanticVerdictCache: {},
      }),
      'utf8',
    );

    const migratedStore = new DistillPolicyStore({
      filePath: legacyPath,
      homeDir: root,
      now: () => NOW,
    });
    expect(migratedStore.getPolicy().idleSemanticBudgetPerDay).toBe(0);
    expect(migratedStore.getIdleBudgetStatus(true, NOW)).toMatchObject({
      dailyLimit: 0,
      manualDefaultMigratedNotice: true,
    });

    // Dismissing notice clears manualDefaultMigratedNotice even when migrationNoticeDismissed was already true
    migratedStore.dismissMigrationNotice();
    expect(migratedStore.getIdleBudgetStatus(true, NOW).manualDefaultMigratedNotice).toBe(false);

    // 3) User explicitly sets budget back to 15 -> persisted and never reset on subsequent restarts
    migratedStore.updatePolicy({ idleSemanticBudgetPerDay: 15 });
    expect(migratedStore.getPolicy().idleSemanticBudgetPerDay).toBe(15);
    expect(migratedStore.getIdleBudgetStatus(true, NOW).manualDefaultMigratedNotice).toBe(false);

    migratedStore.recordSemanticJudgeRun('gpt-4o-mini');
    expect(migratedStore.getIdleBudgetStatus(true, NOW).lastRunModel).toBe('gpt-4o-mini');

    const reloaded = new DistillPolicyStore({
      filePath: legacyPath,
      homeDir: root,
      now: () => NOW,
    });
    expect(reloaded.getPolicy().idleSemanticBudgetPerDay).toBe(15);
    expect(reloaded.getIdleBudgetStatus(true, NOW).manualDefaultMigratedNotice).toBe(false);
    expect(reloaded.getIdleBudgetStatus(true, NOW).lastRunModel).toBe('gpt-4o-mini');
  });

  it('defaults workflow_skill and autoL2ScriptsEnabled to false, migrates legacy true -> false once, and preserves manual re-enable', () => {
    const root = mkdtempSync(join(tmpdir(), 'vigil-workflow-default-disabled-'));
    tempDirs.push(root);
    const agentpulseDir = join(root, '.agentpulse');
    mkdirSync(agentpulseDir, { recursive: true });

    // 1) Fresh store defaults workflow_skill & autoL2ScriptsEnabled to false
    const freshStore = new DistillPolicyStore({
      filePath: join(agentpulseDir, 'fresh-policy.json'),
      homeDir: root,
      now: () => NOW,
    });
    expect(freshStore.getPolicy().enabledDetectors.workflow_skill).toBe(false);
    expect(freshStore.getPolicy().autoL2ScriptsEnabled).toBe(false);
    expect(freshStore.getState().workflowSkillDefaultDisabledMigrated).toBe(true);

    // 2) Legacy persisted file with workflowSkillDefaultMigrated=true & workflow_skill=true migrates once back to false
    const legacyPath = join(agentpulseDir, 'legacy-workflow-policy.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        policy: {
          ...DEFAULT_DISTILL_POLICY_CONFIG,
          autoL2ScriptsEnabled: true,
          enabledDetectors: {
            ...DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors,
            workflow_skill: true,
          },
        },
        migrationNoticeDismissed: true,
        migrationFilteredCount: 0,
        migrationPreservedActiveCount: 0,
        manualDefaultMigrated: true,
        workflowSkillDefaultMigrated: true,
        rescuedFingerprints: [],
        dismissedMemories: [],
        dismissedLivePromptIds: [],
        idleBudget: { dateKey: '2026-01-01', usedToday: 0 },
        semanticVerdictCache: {},
      }),
      'utf8',
    );

    const migratedStore = new DistillPolicyStore({
      filePath: legacyPath,
      homeDir: root,
      now: () => NOW,
    });
    expect(migratedStore.getPolicy().enabledDetectors.workflow_skill).toBe(false);
    expect(migratedStore.getPolicy().autoL2ScriptsEnabled).toBe(false);
    expect(migratedStore.getState().workflowSkillDefaultDisabledMigrated).toBe(true);

    // 3) User explicitly re-enables workflow_skill -> persisted and preserved on reload
    migratedStore.updatePolicy({
      enabledDetectors: {
        ...migratedStore.getPolicy().enabledDetectors,
        workflow_skill: true,
      },
    });
    expect(migratedStore.getPolicy().enabledDetectors.workflow_skill).toBe(true);
    expect(migratedStore.getPolicy().autoL2ScriptsEnabled).toBe(true);

    const reloaded = new DistillPolicyStore({
      filePath: legacyPath,
      homeDir: root,
      now: () => NOW,
    });
    expect(reloaded.getPolicy().enabledDetectors.workflow_skill).toBe(true);
    expect(reloaded.getPolicy().autoL2ScriptsEnabled).toBe(true);
    expect(reloaded.getState().workflowSkillDefaultDisabledMigrated).toBe(true);
  });
});

describe('distillation v2 — Vigil feedback wrapper, ephemeral git branch & reason title fixes', () => {
  it('unwraps Vigil feedback wrappers and rejects wrapped hollow reasons', () => {
    const fromDiff = unwrapVigilFeedbackWrapper(
      '用户在改动审阅浮窗退回了本次操作并给出修改意见：「nice. 很不错」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
    );
    expect(fromDiff).toEqual({
      raw: '用户在改动审阅浮窗退回了本次操作并给出修改意见：「nice. 很不错」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
      text: 'nice. 很不错',
      fromDiffReviewWindow: true,
      fromIslandReturn: false,
      wasWrapped: true,
    });

    const fromIsland = unwrapVigilFeedbackWrapper(
      '用户在灵动岛退回了当前任务并给出修改意见：「test」。请不要中止当前任务，按用户意见修改。',
    );
    expect(fromIsland.text).toBe('test');
    expect(fromIsland.fromDiffReviewWindow).toBe(false);
    expect(fromIsland.fromIslandReturn).toBe(true);
    expect(fromIsland.wasWrapped).toBe(true);

    const plain = unwrapVigilFeedbackWrapper('禁止强推 main 分支');
    expect(plain).toEqual({
      raw: '禁止强推 main 分支',
      text: '禁止强推 main 分支',
      fromDiffReviewWindow: false,
      fromIslandReturn: false,
      wasWrapped: false,
    });

    // 空洞意见被 40 字系统模板包裹时，绝不能虚胖通过意义检验或单次复现门槛
    const hollowAtom = detectApprovalRejectAtoms([
      {
        sessionId: 's-wrap-1',
        projectKey: 'core',
        projectName: 'core',
        command: 'git push origin main',
        reason:
          '用户在灵动岛退回了本次操作并给出修改意见：「nice. 很不错」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        timestamp: NOW,
        triggeredInLiveFlow: true,
      },
    ])[0]!;
    expect(hollowAtom.userReason).toBe('nice. 很不错');
    expect(hollowAtom.evidence[0]?.quote).toBe('nice. 很不错');
    expect(hollowAtom.triggeredInLiveFlow).toBe(false);

    const pipeRes = runDistillationPipeline({
      nowMs: NOW,
      coreProjectKeys: ['core'],
      prebuiltAtoms: [hollowAtom],
    });
    expect(pipeRes.candidates).toHaveLength(0);
    expect(pipeRes.rejected[0]?.filteredReasonCode).toBe('insufficient_recurrence');

    // 改动审阅浮窗退回打标 diff_review_feedback_not_command_guard 并在 noise_filter 拦截
    const diffReviewAtom = detectApprovalRejectAtoms([
      {
        sessionId: 's-diff-1',
        projectKey: 'core',
        projectName: 'core',
        command: 'git commit -m "wip"',
        reason:
          '用户在改动审阅浮窗退回了本次操作并给出修改意见：「这里边界条件漏了空数组判断，请补上单测」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        timestamp: NOW,
        triggeredInLiveFlow: true,
      },
    ])[0]!;
    expect(diffReviewAtom.userReason).toBe('这里边界条件漏了空数组判断，请补上单测');
    expect(diffReviewAtom.qualityFlags).toContain('diff_review_feedback_not_command_guard');
    const diffQual = qualifyAtom(diffReviewAtom, {
      policy: DEFAULT_DISTILL_POLICY_CONFIG,
      dismissedMemories: [],
      hasLlmConfigured: false,
      existingRuleDocs: [],
    });
    expect(diffQual.accepted).toBe(false);
    expect(diffQual.filteredReasonCode).toBe('diff_review_feedback_not_command_guard');
  });

  it('identifies ephemeral git branch commands while preserving protected & dangerous commands', () => {
    // 一次性特性 / 工单分支常规操作 -> true
    expect(
      isEphemeralGitBranchCommand(
        'git push origin feature/UFIIP-2025-97063133/add-taxi-coupon-location',
      ),
    ).toBe(true);
    expect(
      isEphemeralGitBranchCommand(
        'git push origin HEAD:feature/UFIIP-2025-97063133/add-taxi-coupon-location',
      ),
    ).toBe(true);
    expect(isEphemeralGitBranchCommand('git push -u origin feat/station-taxi-entry')).toBe(true);
    expect(isEphemeralGitBranchCommand('git push origin release/fedo-112197')).toBe(true);
    expect(isEphemeralGitBranchCommand('git checkout -b fix/ui-bug')).toBe(true);
    expect(isEphemeralGitBranchCommand('git switch refactor/cleanup')).toBe(true);
    expect(isEphemeralGitBranchCommand('git merge origin/feat/taxi')).toBe(true);
    expect(isEphemeralGitBranchCommand('git rebase chore/deps')).toBe(true);

    // 受保护分支 / 危险参数 / pathspec -> false
    expect(isEphemeralGitBranchCommand('git push origin main')).toBe(false);
    expect(isEphemeralGitBranchCommand('git push origin HEAD:main')).toBe(false);
    expect(isEphemeralGitBranchCommand('git push origin feat/a main')).toBe(false);
    expect(isEphemeralGitBranchCommand('git push --force origin feat/foo')).toBe(false);
    expect(isEphemeralGitBranchCommand('git push -f origin feat/foo')).toBe(false);
    expect(isEphemeralGitBranchCommand('git push -fu origin feat/foo')).toBe(false);
    expect(isEphemeralGitBranchCommand('git push origin :feature/foo')).toBe(false);
    expect(isEphemeralGitBranchCommand('git checkout main')).toBe(false);
    expect(isEphemeralGitBranchCommand('git checkout -- feat/file.ts')).toBe(false);

    // 常规无危险参数 git add / git fetch / git pull 标为过于宽泛，受保护或带危险标志除外
    expect(buildExactCommandFingerprint('git add src/a.ts').isOverlyGeneric).toBe(true);
    expect(buildExactCommandFingerprint('git fetch origin').isOverlyGeneric).toBe(true);
    expect(buildExactCommandFingerprint('git pull origin').isOverlyGeneric).toBe(true);
    expect(buildExactCommandFingerprint('git pull origin main').isOverlyGeneric).toBe(false);
    expect(buildExactCommandFingerprint('git fetch --all').isOverlyGeneric).toBe(false);

    // 端到端管道：一次性分支拒绝进入 noise_filter，且编译器拒绝编译 L3 正则
    const ephemeralAtom = detectApprovalRejectAtoms([
      {
        sessionId: 's-eph-1',
        projectKey: 'core',
        projectName: 'core',
        command: 'git push origin feature/UFIIP-2025-97063133/add-taxi-coupon-location',
        reason: '先不要推送这个特性分支，等接口联调完再说',
        timestamp: NOW,
        triggeredInLiveFlow: true,
      },
    ])[0]!;
    expect(ephemeralAtom.qualityFlags).toContain('ephemeral_git_branch_command');
    const ephPipe = runDistillationPipeline({
      nowMs: NOW,
      coreProjectKeys: ['core'],
      prebuiltAtoms: [ephemeralAtom],
    });
    expect(ephPipe.candidates).toHaveLength(0);
    expect(ephPipe.rejected[0]?.filteredReasonCode).toBe('ephemeral_git_branch_command');

    const ephCompiled = compileQualifiedAtom({
      atom: ephemeralAtom,
      accepted: true,
      trace: [],
    });
    expect(ephCompiled.targetLayer).toBe('L1');
    expect(ephCompiled.policyRule).toBeUndefined();
    expect(ephCompiled.downgradedFromL3Reason).toContain('一次性特性或工单分支');
  });

  it('never emits echoed 拦截「reason:...」 titles when downgraded to L1', () => {
    const atom = detectApprovalRejectAtoms([
      {
        sessionId: 's-reason-title',
        projectKey: 'core',
        projectName: 'core',
        command: 'python3',
        reason:
          '用户在灵动岛退回了本次操作并给出修改意见：「必须先激活项目专属 venv 虚拟环境再执行脚本」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        timestamp: NOW,
        triggeredInLiveFlow: true,
      },
    ])[0]!;

    expect(atom.fingerprint.startsWith('reason:')).toBe(true);
    const compiled = compileQualifiedAtom({
      atom,
      accepted: true,
      trace: [],
    });
    expect(compiled.targetLayer).toBe('L1');
    expect(compiled.title).toBe('必须先激活项目专属 venv 虚拟环境再执行脚本');
    expect(compiled.title).not.toContain('拦截「reason:');
    expect(compiled.draftContent).not.toContain('拦截「reason:');
  });
});
