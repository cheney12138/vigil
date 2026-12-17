import { beforeEach, describe, expect, it } from 'vitest';

import {
  multicaExternalTaskProvider,
  parseMulticaPromptMeta,
  parseMulticaWorkdirPath,
} from '../../src/adapters/multica/provider.js';
import {
  deriveExternalTaskContextFromFacts,
  registerExternalTaskProvider,
  resolveProjectNameFromCwd,
} from '../../src/domain/external-task.js';
import { cleanPromptText } from '../../src/domain/prompt-cleaner.js';
import { buildWorkspaceSummaries, type WorkWaveSessionInput } from '../../src/domain/work-wave.js';
import type {
  ExternalTaskContext,
  FactEvent,
  SessionProjection,
  TurnProjection,
} from '../../src/domain/types.js';

beforeEach(() => {
  registerExternalTaskProvider(multicaExternalTaskProvider);
});

const TS = 1_735_000_000_000;
const WS_ID = '11111111-2222-3333-4444-555555555555';
const ISSUE_101_ID = 'aaaa1111-bbbb-2222-cccc-333333333101';
const ISSUE_100_ID = 'aaaa1111-bbbb-2222-cccc-333333333100';
const ISSUE_102_ID = 'aaaa1111-bbbb-2222-cccc-333333333102';
const ISSUE_201_ID = 'dddd1111-eeee-2222-ffff-333333333201';
const ISSUE_200_ID = 'dddd1111-eeee-2222-ffff-333333333200';

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    startedAt: TS,
    endedAt: TS + 30_000,
    isRunning: false,
    userPrompt: '修复任务',
    dominantPhase: 'mutating',
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    microSteps: [],
    actionCount: 3,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/index.ts'],
    inspectedFiles: [],
    evidenceLevel: 'verified_pass',
    health: 'healthy',
    ruleAlerts: [],
    timeline: [],
    codeChanges: [],
    ...overrides,
  };
}

function makeProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-1',
    cwd: `/Users/dev/multica_workspaces/${WS_ID}/abc123def/workdir`,
    agentType: 'pi',
    lifecycleState: 'idle',
    episodes: [],
    turns: [makeTurn()],
    alerts: [],
    annotations: [],
    pendingL2Triggers: [],
    summary: {
      totalTurns: 1,
      totalFacts: 4,
      totalActions: 3,
      totalMutations: 1,
      totalVerifies: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      probeCount: 0,
      errorCount: 0,
      compactionCount: 0,
      uniqueTouchedFiles: ['src/index.ts'],
      overallHealth: 'healthy',
    },
    ...overrides,
  };
}

describe('Multica 路径与 Prompt 纯领域解析', () => {
  it('parseMulticaWorkdirPath 正确解析 workdir、末尾斜杠与 subRepo', () => {
    const basic = parseMulticaWorkdirPath(
      `/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir`,
    );
    expect(basic).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      taskShortId: 'a1b2c3d4',
    });

    const trailingSlash = parseMulticaWorkdirPath(
      `/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir/`,
    );
    expect(trailingSlash).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      taskShortId: 'a1b2c3d4',
    });

    const withRepo = parseMulticaWorkdirPath(
      `/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir/demo-service/`,
    );
    expect(withRepo).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      taskShortId: 'a1b2c3d4',
      subRepo: 'demo-service',
    });

    expect(parseMulticaWorkdirPath('/Users/dev/projects/demo-service')).toBeUndefined();
  });

  it('parseMulticaPromptMeta 与 cleanPromptText 净化 [WAKEUP] 模板', () => {
    const wakeupPrompt = [
      `[WAKEUP] Wakeup 01a23682-1111-2222-3333-444455556666 triggered. Instruction: 处理收件箱里的消息（醒来只运行 python3 scripts/inbox.py check，不要顺手改代码）`,
      '',
      'Trigger facts:',
      '- unread_count: 2',
    ].join('\n');

    const meta = parseMulticaPromptMeta(wakeupPrompt);
    expect(meta).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      triggerKind: 'wakeup',
      triggerSummary: '处理收件箱里的消息',
    });

    const cleaned = cleanPromptText(wakeupPrompt);
    expect(cleaned).toBe('处理收件箱里的消息');
    expect(cleaned).not.toContain('[WAKEUP]');
    expect(cleaned).not.toContain('01a23682');
  });

  it('parseMulticaPromptMeta 与 cleanPromptText 净化 [NEW COMMENT] 引用块与无引用块形态', () => {
    const quotedPrompt = [
      'You are running as a local coding agent for a Multica workspace.',
      `Your assigned issue ID is: ${ISSUE_101_ID}`,
      '',
      '[NEW COMMENT] @alice commented on TRA-101:',
      '> 请把超时间隔调整为 3500ms',
      '> 并补全超时降级测试',
      '',
      'Start by running `multica issue get TRA-101` to inspect.',
    ].join('\n');

    const quotedMeta = parseMulticaPromptMeta(quotedPrompt);
    expect(quotedMeta).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      issueId: ISSUE_101_ID,
      triggerKind: 'comment',
      triggerSummary: '请把超时间隔调整为 3500ms 并补全超时降级测试',
    });
    expect(cleanPromptText(quotedPrompt)).toBe('请把超时间隔调整为 3500ms 并补全超时降级测试');

    const unquotedPrompt = [
      'You are running as a local coding agent for a Multica workspace.',
      `Your assigned issue ID is: ${ISSUE_101_ID}`,
      '[NEW COMMENT]',
      'Focus on THIS comment: 补充重试幂等检查',
      'Start by running `multica issue get TRA-101`.',
    ].join('\n');

    const unquotedMeta = parseMulticaPromptMeta(unquotedPrompt);
    expect(unquotedMeta).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      issueId: ISSUE_101_ID,
      triggerKind: 'comment',
      triggerSummary: '补充重试幂等检查',
    });
  });

  it('parseMulticaPromptMeta 与 cleanPromptText 净化 Ownership 英文系统套话', () => {
    const ownershipPrompt = [
      'You are running as a local coding agent for a Multica workspace.',
      `Your assigned issue ID is: ${ISSUE_101_ID}`,
      '',
      '**Turn mode: Ownership.** You own this issue end-to-end. Investigate, implement, and verify.',
      '',
      `Start by running \`multica issue get ${ISSUE_101_ID}\` to inspect the full issue details.`,
    ].join('\n');

    const meta = parseMulticaPromptMeta(ownershipPrompt);
    expect(meta).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      issueId: ISSUE_101_ID,
      triggerKind: 'ownership',
      triggerSummary: '处理新指派 Issue 任务',
    });
    expect(cleanPromptText(ownershipPrompt)).toBe('处理新指派 Issue 任务');
  });

  it('deriveExternalTaskContextFromFacts 提取 targetRepo、兜底 identifier 并合并权威字段', () => {
    const cwd = `/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir`;
    const events: FactEvent[] = [
      {
        kind: 'user_prompt',
        id: 'f1',
        parentId: null,
        ts: TS,
        text: [
          'You are running as a local coding agent for a Multica workspace.',
          `Your assigned issue ID is: ${ISSUE_101_ID}`,
          '**Turn mode: Ownership.** Own it.',
          'Start by running `multica issue get`.',
        ].join('\n'),
      },
      {
        kind: 'action_started',
        id: 'f2',
        parentId: 'f1',
        ts: TS + 1000,
        callId: 'c1',
        tool: 'read',
        category: 'inspect',
        targetPath: `${cwd}/.agent_context/issue_context.md`,
      },
      {
        kind: 'action_started',
        id: 'f3',
        parentId: 'f2',
        ts: TS + 2000,
        callId: 'c2',
        tool: 'read',
        category: 'inspect',
        targetPath: `${cwd}/reply.md`,
      },
      {
        kind: 'action_started',
        id: 'f4',
        parentId: 'f3',
        ts: TS + 3000,
        callId: 'c3',
        tool: 'edit',
        category: 'mutate',
        targetPath: `${cwd}/demo-service/src/handler.ts`,
      },
      {
        kind: 'action_started',
        id: 'f5',
        parentId: 'f4',
        ts: TS + 4000,
        callId: 'c4',
        tool: 'bash',
        category: 'other',
        command: 'multica issue comment --issue TRA-101 --body done',
      },
    ];

    const derived = deriveExternalTaskContextFromFacts(cwd, events);
    expect(derived).toEqual({
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      taskShortId: 'a1b2c3d4',
      issueId: ISSUE_101_ID,
      identifier: 'TRA-101',
      triggerKind: 'ownership',
      triggerSummary: '处理新指派 Issue 任务',
      targetRepo: 'demo-service',
    });

    const authoritative: ExternalTaskContext = {
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      workspaceSlug: 'demo-ws',
      issueId: ISSUE_101_ID,
      identifier: 'TRA-101',
      title: '实现后端接口幂等',
      rootIssueId: ISSUE_100_ID,
      rootIdentifier: 'TRA-100',
      rootTitle: '订单支付重构需求',
      issueUrl: `https://multica.example.com/demo-ws/issues/${ISSUE_101_ID}`,
      rootIssueUrl: `https://multica.example.com/demo-ws/issues/${ISSUE_100_ID}`,
      issueTree: [
        { id: ISSUE_100_ID, identifier: 'TRA-100', title: '订单支付重构需求', depth: 0 },
        { id: ISSUE_101_ID, identifier: 'TRA-101', title: '实现后端接口幂等', parentIssueId: ISSUE_100_ID, depth: 1 },
      ],
    };

    const merged = deriveExternalTaskContextFromFacts(cwd, events, authoritative);
    expect(merged?.rootIdentifier).toBe('TRA-100');
    expect(merged?.rootTitle).toBe('订单支付重构需求');
    expect(merged?.title).toBe('实现后端接口幂等');
    expect(merged?.triggerKind).toBe('ownership');
    expect(merged?.triggerSummary).toBe('处理新指派 Issue 任务');
    expect(merged?.targetRepo).toBe('demo-service');
    expect(merged?.issueTree?.length).toBe(2);
  });

  it('deriveExternalTaskContextFromFacts 支持从 .repos 路径提取 targetRepo 并排除 att/AGENTS.md', () => {
    const cwd = `/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir`;
    const events: FactEvent[] = [
      {
        kind: 'action_started',
        id: 'f1',
        parentId: null,
        ts: TS,
        callId: 'c1',
        tool: 'read',
        category: 'inspect',
        targetPath: `${cwd}/att/AGENTS.md`,
      },
      {
        kind: 'action_started',
        id: 'f2',
        parentId: 'f1',
        ts: TS + 1000,
        callId: 'c2',
        tool: 'bash',
        category: 'probe',
        command: `git -C /Users/dev/multica_workspaces/${WS_ID}/.repos/${WS_ID}/git.example.com+org+billing-api.git status`,
      },
    ];

    const derived = deriveExternalTaskContextFromFacts(cwd, events);
    expect(derived?.targetRepo).toBe('billing-api');
  });

  it('过滤 UUID、长 hex 串、workdir/workspace/multica_workspaces 不作为 targetRepo 透出', () => {
    const cwd = `/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir`;
    const longHex = '0123456789abcdef0123456789abcdef';
    const events: FactEvent[] = [
      {
        kind: 'action_started',
        id: 'f1',
        parentId: null,
        ts: TS,
        callId: 'c1',
        tool: 'read',
        category: 'inspect',
        targetPath: `${cwd}/${WS_ID}/src/a.ts`,
      },
      {
        kind: 'action_started',
        id: 'f2',
        parentId: 'f1',
        ts: TS + 1000,
        callId: 'c2',
        tool: 'read',
        category: 'inspect',
        targetPath: `${cwd}/${longHex}/src/b.ts`,
      },
      {
        kind: 'action_started',
        id: 'f3',
        parentId: 'f2',
        ts: TS + 2000,
        callId: 'c3',
        tool: 'read',
        category: 'inspect',
        targetPath: `${cwd}/workspace/src/c.ts`,
      },
      {
        kind: 'action_started',
        id: 'f4',
        parentId: 'f3',
        ts: TS + 3000,
        callId: 'c4',
        tool: 'bash',
        category: 'probe',
        command: `git -C /Users/dev/multica_workspaces/${WS_ID}/.repos/${WS_ID}/workdir.git status`,
      },
    ];

    const derived = deriveExternalTaskContextFromFacts(cwd, events, {
      workspaceId: WS_ID,
      issueId: ISSUE_101_ID,
      targetRepo: WS_ID,
    });
    expect(derived?.targetRepo).toBeUndefined();
  });

  it('resolveProjectNameFromCwd 禁止把 UUID / 长 hex / workdir 透出为项目名', () => {
    expect(
      resolveProjectNameFromCwd(`/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir`),
    ).toBe('Multica 工作区');
    expect(
      resolveProjectNameFromCwd(
        `/Users/dev/multica_workspaces/${WS_ID}/a1b2c3d4/workdir/billing-api`,
      ),
    ).toBe('billing-api');
    expect(resolveProjectNameFromCwd(`/Users/dev/work/agentBuild/${WS_ID}`)).toBe('agentBuild');
    expect(
      resolveProjectNameFromCwd('/Users/dev/work/agentBuild/0123456789abcdef0123456789abcdef'),
    ).toBe('agentBuild');
    expect(resolveProjectNameFromCwd('/Users/dev/work/agentBuild/workdir')).toBe('agentBuild');
    expect(resolveProjectNameFromCwd(`/Users/dev/${WS_ID}`)).toBe('工作区');
    expect(resolveProjectNameFromCwd('/tmp/workdir')).toBe('工作区');
  });
});

describe('buildWorkspaceSummaries · Multica 需求树工作区聚合', () => {
  it('按根需求聚合同需求子任务、动态反射运行态到 issueTree、并充实泛化波次 title', () => {
    const sharedTree = [
      {
        id: ISSUE_100_ID,
        identifier: 'TRA-100',
        title: '支付链路稳定性需求',
        status: 'in_progress',
        statusCategory: 'started',
        depth: 0,
      },
      {
        id: ISSUE_101_ID,
        identifier: 'TRA-101',
        title: '超时重试逻辑',
        status: 'todo',
        statusCategory: 'todo',
        parentIssueId: ISSUE_100_ID,
        depth: 1,
      },
      {
        id: ISSUE_102_ID,
        identifier: 'TRA-102',
        title: '补充集成测试',
        status: 'done',
        statusCategory: 'completed',
        parentIssueId: ISSUE_100_ID,
        depth: 1,
      },
    ] as const;

    const ownershipRaw = [
      'You are running as a local coding agent for a Multica workspace.',
      `Your assigned issue ID is: ${ISSUE_101_ID}`,
      '**Turn mode: Ownership.**',
      `Start by running \`multica issue get ${ISSUE_101_ID}\`.`,
    ].join('\n');

    const sess101: WorkWaveSessionInput = {
      sessionId: 'sess-101',
      agentType: 'pi',
      cwd: `/Users/dev/multica_workspaces/${WS_ID}/task101aa/workdir`,
      projectName: 'workdir',
      liveState: 'executing_tool',
      lastActivityAt: TS + 50_000,
      headline: '正在修改重试逻辑',
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        workspaceId: WS_ID,
        workspaceSlug: 'demo-ws',
        taskShortId: 'task101aa',
        issueId: ISSUE_101_ID,
        identifier: 'TRA-101',
        title: '超时重试逻辑',
        status: 'todo',
        statusCategory: 'todo',
        triggerKind: 'ownership',
        triggerSummary: '处理新指派 Issue 任务',
        rootIssueId: ISSUE_100_ID,
        rootIdentifier: 'TRA-100',
        rootTitle: '支付链路稳定性需求',
        issueTree: sharedTree,
      },
      projection: makeProjection({
        sessionId: 'sess-101',
        lifecycleState: 'executing_tool',
        turns: [makeTurn({ isRunning: true, userPrompt: ownershipRaw })],
      }),
    };

    const sess102: WorkWaveSessionInput = {
      sessionId: 'sess-102',
      agentType: 'pi',
      cwd: `/Users/dev/multica_workspaces/${WS_ID}/task102bb/workdir`,
      projectName: 'workdir',
      liveState: 'idle',
      lastActivityAt: TS + 20_000,
      headline: '已完成集成测试',
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        workspaceId: WS_ID,
        workspaceSlug: 'demo-ws',
        taskShortId: 'task102bb',
        issueId: ISSUE_102_ID,
        identifier: 'TRA-102',
        title: '补充集成测试',
        status: 'done',
        statusCategory: 'completed',
        rootIssueId: ISSUE_100_ID,
        rootIdentifier: 'TRA-100',
        rootTitle: '支付链路稳定性需求',
      },
      projection: makeProjection({
        sessionId: 'sess-102',
        turns: [makeTurn({ isRunning: false, userPrompt: '补充集成测试' })],
      }),
    };

    const sess201: WorkWaveSessionInput = {
      sessionId: 'sess-201',
      agentType: 'pi',
      cwd: `/Users/dev/multica_workspaces/${WS_ID}/task201cc/workdir`,
      projectName: 'workdir',
      liveState: 'idle',
      lastActivityAt: TS + 10_000,
      headline: '空闲',
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        workspaceId: WS_ID,
        taskShortId: 'task201cc',
        issueId: ISSUE_201_ID,
        identifier: 'TRA-201',
        title: '修复日志格式',
        rootIssueId: ISSUE_200_ID,
        rootIdentifier: 'TRA-200',
        rootTitle: '可观测性优化',
      },
      projection: makeProjection({
        sessionId: 'sess-201',
        turns: [makeTurn({ isRunning: false, userPrompt: '修复日志格式' })],
      }),
    };

    const summaries = buildWorkspaceSummaries([sess101, sess102, sess201]);
    expect(summaries).toHaveLength(2);

    const ws100 = summaries.find((ws) => ws.id === 'multica:TRA-100');
    const ws200 = summaries.find((ws) => ws.id === 'multica:TRA-200');
    expect(ws100).toBeDefined();
    expect(ws200).toBeDefined();

    // 绝不出现 "workdir"，而是用根需求编号命名工作区
    expect(ws100?.projectName).toBe('TRA-100');
    expect(ws100?.totalSessionCount).toBe(2);
    expect(ws200?.projectName).toBe('TRA-200');

    // externalTaskRequirement 选出含完整 issueTree 的上下文，并动态反射 TRA-101 为运行态
    const treeNode101 = ws100?.externalTaskRequirement?.issueTree?.find((n) => n.identifier === 'TRA-101');
    expect(treeNode101?.status).toBe('in_progress');
    expect(treeNode101?.statusCategory).toBe('started');
    const treeNode102 = ws100?.externalTaskRequirement?.issueTree?.find((n) => n.identifier === 'TRA-102');
    expect(treeNode102?.status).toBe('done');

    // 当 userPrompt 只是「处理新指派 Issue 任务」时，用 issue.title 充实波次 title，保留 userPrompt 干净可读
    const wave101 = ws100?.waves.find((w) => w.primarySessionId === 'sess-101');
    expect(wave101?.title).toBe('超时重试逻辑');
    expect(wave101?.userPrompt).toBe('处理新指派 Issue 任务');
    expect(wave101?.externalTask?.identifier).toBe('TRA-101');
    expect(wave101?.workers[0]?.externalTask?.identifier).toBe('TRA-101');
  });
});
