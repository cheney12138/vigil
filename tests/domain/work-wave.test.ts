import { beforeEach, describe, expect, it } from 'vitest';

import { multicaExternalTaskProvider } from '../../src/adapters/multica/provider.js';
import { registerExternalTaskProvider } from '../../src/domain/external-task.js';

import type {
  ActionCategory,
  FactEvent,
  LifecycleState,
  RuleAlert,
  RuleAlertCode,
  SemanticAnnotation,
  SessionProjection,
  SessionSummary,
  TurnProjection,
  TurnTimelineStep,
  WorkspaceGitInput,
} from '../../src/domain/types.js';
import { cleanPromptText, extractWorkerRoleTitle, summarizeAssistantNote } from '../../src/domain/prompt-cleaner.js';
import { EpisodeProjector, buildNotchPillState, buildTurnProjections } from '../../src/domain/index.js';
import {
  buildWorkspaceSummaries,
  formatStallDuration,
  humanizeStallError,
} from '../../src/domain/work-wave.js';
import type { WorkWaveSessionInput } from '../../src/domain/work-wave.js';

beforeEach(() => {
  registerExternalTaskProvider(multicaExternalTaskProvider);
});

/**
 * 纯领域单测：WorkWave 聚合 + prompt 净化。零 I/O、零 LLM、零时钟。
 */

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/agent-pulse';

const EMPTY_SUMMARY: SessionSummary = {
  totalTurns: 0,
  totalFacts: 0,
  totalActions: 0,
  totalMutations: 0,
  totalVerifies: 0,
  verifyPassCount: 0,
  verifyFailCount: 0,
  probeCount: 0,
  errorCount: 0,
  compactionCount: 0,
  uniqueTouchedFiles: [],
  durationMs: 0,
  unverifiedMutationsRemaining: 0,
};

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '',
    startedAt: TS,
    endedAt: TS + 60_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 8,
    mutationCount: 3,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: ['src/a.ts'],
    inspectedFiles: ['src/b.ts'],
    activeAlertCount: 0,
    contentHash: 'hash-1',
    ...overrides,
  };
}

function makeAnnotation(overrides: Partial<SemanticAnnotation> = {}): SemanticAnnotation {
  return {
    id: 'ann-1',
    targetEpisodeId: 'ep-1',
    verificationStatus: 'accepted',
    verdict: 'grounded_progress',
    confidence: 'high',
    citedFactIds: ['f1'],
    oneLineSummary: '做完了',
    createdAt: TS + 1_000,
    ...overrides,
  };
}

function makeProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    lifecycleState: 'idle',
    health: 'healthy',
    currentTurnPrompt: '',
    episodes: [],
    turns: [],
    alerts: [],
    annotations: [],
    summary: EMPTY_SUMMARY,
    pendingL2Triggers: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<WorkWaveSessionInput> = {}): WorkWaveSessionInput {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    projectName: 'agent-pulse',
    liveState: 'idle',
    lastActivityAt: TS + 60_000,
    headline: '空闲 · 等待指令',
    projection: makeProjection(),
    ...overrides,
  };
}

// ============================================================================
// prompt 净化
// ============================================================================

const HERDR_PROMPT = `You are a focused implementation worker running interactively inside a Herdr terminal.

Rules:
- Follow repository rules (e.g. AGENTS.md if present) and stay strictly within the assigned file scope.
- Do not git commit or git push unless explicitly instructed in the task.

Task:
你是 AgentPulse v0.5「抽象任务波次 (WorkWave) 与项目工作区聚合」的后端会话列表去重实现者。
共享契约已定稿在 src/domain/types.ts。`;

describe('cleanPromptText', () => {
  it('剥离 Herdr worker 英文系统前缀，只留中文角色使命', () => {
    const cleaned = cleanPromptText(HERDR_PROMPT);
    expect(cleaned).toBe('后端会话列表去重');
    expect(cleaned).not.toContain('You are');
    expect(cleaned).not.toContain('Herdr');
  });

  it('净化 WeType / tmp 截图路径', () => {
    expect(
      cleanPromptText(
        '这个日历样式不对 /Users/dev/Library/Caches/WeType/dsclp/1795833996754.png 帮忙看看',
      ),
    ).toBe('这个日历样式不对 📎 [截图] 帮忙看看');
    expect(cleanPromptText('/var/folders/xy/T/tmp123456.png')).toBe('📎 发送了截图');
    expect(cleanPromptText('file:///tmp/screenshot-1.png')).toBe('📎 发送了截图');
  });

  it('收敛空行与多余空白', () => {
    expect(cleanPromptText('  修复登录\n\n\n报错   ')).toBe('修复登录\n报错');
  });

  it('对普通中文 prompt 保持原样', () => {
    expect(cleanPromptText('修复登录接口 500')).toBe('修复登录接口 500');
    expect(cleanPromptText('')).toBe('');
  });

  it('剥掉【具体实现要求】标记与行首编号', () => {
    const cleaned = cleanPromptText('【具体实现要求】\n\n1. 新建 prompt-cleaner.ts\n2. 改 truncatePrompt');
    expect(cleaned.startsWith('新建 prompt-cleaner.ts')).toBe(true);
    expect(cleaned).not.toContain('【具体实现要求】');
  });

  it('净化 Markdown 图片语法（含 Multica 附件与混合文本）', () => {
    expect(cleanPromptText('![image.png](/api/attachments/01a27783-1234/download)')).toBe('📎 发送了截图');
    expect(cleanPromptText('![screenshot](https://cdn.example.com/a.png)')).toBe('📎 发送了截图');
    expect(cleanPromptText('![image.png](/api/attachments/01a27783/download) 看下这个报错')).toBe(
      '📎 [截图] 看下这个报错',
    );
    expect(cleanPromptText('![local](/tmp/foo.png)')).toBe('📎 发送了截图');
  });
});

describe('extractWorkerRoleTitle', () => {
  it('从中英文角色句里抽出精炼中文角色名', () => {
    expect(extractWorkerRoleTitle('你是 AgentPulse 后端的会话列表去重实现者。')).toBe(
      '后端会话列表去重',
    );
    expect(extractWorkerRoleTitle('你是 Vigil 后端的会话列表去重实现者。')).toBe(
      '后端会话列表去重',
    );
    expect(extractWorkerRoleTitle('你是 AgentPulse macOS 灵动岛的原生动效与布局专家。')).toBe(
      'macOS 灵动岛动效与布局',
    );
  });

  it('已通过校验的短 stageTitle 优先级最高', () => {
    expect(extractWorkerRoleTitle(HERDR_PROMPT, '会话列表去重')).toBe('会话列表去重');
  });

  it('拿不到任何信息时兜底为「并行子任务」', () => {
    expect(extractWorkerRoleTitle('')).toBe('并行子任务');
  });

  it('英文任务按词边界截断，不把单词切成两半', () => {
    const role = extractWorkerRoleTitle('Implement the WaveWorkerSummary aggregation.');
    expect(role).toBe('Implement the…');
    expect(role).not.toContain('WaveWor');
  });

  it('混排 CJK+英文文本截断时不在英文单词内部腰斩并保留截断省略号', () => {
    const prompt = 'Theme C · Silk Horizon 顶栏滑块与交互细节优化';
    const compact = extractWorkerRoleTitle(prompt);
    expect(compact).toBe('Theme C · Silk…');
    expect(compact).not.toContain('Horizo');
    expect(compact.endsWith('…')).toBe(true);

    const wide = extractWorkerRoleTitle(prompt, undefined, 40);
    expect(wide).toBe('Theme C · Silk Horizon 顶栏滑块与交互细节优化');

    // 单个超长英文单词在行首时回退不会把整行削空
    const longHead = extractWorkerRoleTitle('Supercalifragilisticexpialidocious 中文任务');
    expect(longHead.length).toBeGreaterThan(10);
    expect(longHead.endsWith('…')).toBe(true);
  });

  it('剥离「你在 `/Users/...` 执行」路径起手式，直接保留任务主体', () => {
    const cleaned = cleanPromptText(
      '你在 `/Users/qianyuchen/work/agentBuild` 执行 Vigil macOS 端三项精准 UI 体验修复。',
    );
    expect(cleaned).toBe('Vigil macOS 端三项精准 UI 体验修复。');
    expect(extractWorkerRoleTitle(cleaned)).not.toContain('/Users/');
  });

  it('纯标点 / 感叹号起手与仅 Markdown 图片输入不产出孤立 "!" 标题', () => {
    expect(extractWorkerRoleTitle('!')).toBe('并行子任务');
    expect(extractWorkerRoleTitle('???')).toBe('并行子任务');
    expect(extractWorkerRoleTitle('![image.png](/api/attachments/01a27783/download)')).toBe('📎 发送了截图');
    expect(extractWorkerRoleTitle('! 看下这个报错。后续细节超过二十二个字的补充说明')).toBe('! 看下这个报错');
  });
});

// ============================================================================
// 并发波次聚合
// ============================================================================

describe('buildWorkspaceSummaries · 并发波次聚类', () => {
  it('同项目 3 个并行 worker 聚合成 1 个进行中的 parallel_wave', () => {
    const sessions: WorkWaveSessionInput[] = [
      makeSession({
        sessionId: 'worker-wave',
        liveState: 'executing_tool',
        lastActivityAt: TS + 90_000,
        projection: makeProjection({
          sessionId: 'worker-wave',
          lifecycleState: 'executing_tool',
          turns: [makeTurn({ id: 'turn-1', startedAt: TS, endedAt: undefined, isRunning: true })],
          annotations: [makeAnnotation({ targetTurnId: 'turn-1', stageTitle: '波次聚合' })],
        }),
      }),
      makeSession({
        sessionId: 'worker-logo',
        liveState: 'thinking',
        lastActivityAt: TS + 120_000,
        projection: makeProjection({
          sessionId: 'worker-logo',
          lifecycleState: 'thinking',
          turns: [
            makeTurn({
              id: 'turn-1',
              startedAt: TS + 60_000,
              endedAt: undefined,
              isRunning: true,
              userPrompt: '你是 AgentPulse macOS 灵动岛的原生动效与布局专家。',
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'worker-dedup',
        liveState: 'idle',
        lastActivityAt: TS + 100_000,
        projection: makeProjection({
          sessionId: 'worker-dedup',
          lifecycleState: 'idle',
          turns: [makeTurn({ id: 'turn-1', startedAt: TS + 30_000, endedAt: TS + 100_000 })],
          annotations: [
            makeAnnotation({
              targetTurnId: 'turn-1',
              stageTitle: '会话列表去重',
              whatChanged: 'getSnapshots 改按项目目录保留并行 worker',
            }),
          ],
        }),
      }),
    ];

    const workspaces = buildWorkspaceSummaries(sessions);
    expect(workspaces).toHaveLength(1);
    const workspace = workspaces[0]!;
    expect(workspace.id).toBe(CWD);
    expect(workspace.projectName).toBe('agent-pulse');
    expect(workspace.isBusy).toBe(true);
    expect(workspace.activeWorkerCount).toBe(2);
    expect(workspace.totalSessionCount).toBe(3);

    expect(workspace.waves).toHaveLength(1);
    const wave = workspace.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.totalWorkerCount).toBe(3);
    expect(wave.runningWorkerCount).toBe(2);
    expect(wave.isRunning).toBe(true);
    expect(wave.title).toBe('并行推进 3 个子任务（1 已完成）');
    expect(wave.summary).toContain('进行中：');
    expect(wave.summary).toContain('macOS 灵动岛动效与布局');
    expect(wave.summary).toContain('已完成：会话列表去重');
    expect(wave.agentTypes).toEqual(['pi']);
    expect(wave.workers.map((worker) => worker.sessionId).sort()).toEqual([
      'worker-dedup',
      'worker-logo',
      'worker-wave',
    ]);
    // 运行中的 worker 排在前面，并带上可读角色名。
    expect(wave.workers[0]!.isRunning).toBe(true);
    expect(wave.workers.map((worker) => worker.roleTitle)).toContain('macOS 灵动岛动效与布局');
    // 汇总统计按 worker 累加。
    expect(wave.actionCount).toBe(24);
    expect(wave.mutationCount).toBe(9);
    expect(wave.verifyPassCount).toBe(3);
  });

  it('全部结束后标题合并各 worker 阶段名，摘要汇聚交付物', () => {
    const sessions: WorkWaveSessionInput[] = [
      makeSession({
        sessionId: 'worker-wave',
        lastActivityAt: TS + 200_000,
        projection: makeProjection({
          sessionId: 'worker-wave',
          turns: [makeTurn({ id: 'turn-1', startedAt: TS, endedAt: TS + 150_000 })],
          annotations: [
            makeAnnotation({
              targetTurnId: 'turn-1',
              stageTitle: '会话列表去重',
              whatChanged: '同项目并行 worker 归组到同一波次',
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'worker-logo',
        lastActivityAt: TS + 220_000,
        projection: makeProjection({
          sessionId: 'worker-logo',
          turns: [
            makeTurn({
              id: 'turn-1',
              startedAt: TS + 20_000,
              endedAt: TS + 220_000,
              evidenceLevel: 'unverified_mutation',
            }),
          ],
          annotations: [
            makeAnnotation({
              id: 'ann-2',
              targetTurnId: 'turn-1',
              stageTitle: '灵动岛动效与高度自适应',
              whatChanged: '自适应高度按内容测量',
            }),
          ],
        }),
      }),
    ];

    const wave = buildWorkspaceSummaries(sessions)[0]!.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.isRunning).toBe(false);
    expect(wave.title).toBe('会话列表去重、灵动岛动效与高度自适应');
    expect(wave.summary).toContain('同项目并行 worker 归组到同一波次');
    expect(wave.summary).toContain('自适应高度按内容测量');
    expect(wave.summary.length).toBeLessThanOrEqual(110);
    expect(wave.endedAt).toBe(TS + 220_000);
    // 混合证据等级：存在未验证改动 => unverified_mutation（不会误报 verified_pass）。
    expect(wave.evidenceLevel).toBe('unverified_mutation');
    // 有已通过的 stageTitle / whatChanged => 已具备 AI 叙事。
    expect(wave.hasAiNarrative).toBe(true);
  });
});

describe('buildWorkspaceSummaries · 单会话串行多轮', () => {
  it('91 轮串行会话拆成多个 single_turn 波次，不混成一个大波次', () => {
    const turns: TurnProjection[] = Array.from({ length: 9 }, (_, index) =>
      makeTurn({
        id: `turn-${index + 1}`,
        turnIndex: index,
        startedAt: TS + index * 120_000,
        endedAt: TS + index * 120_000 + 90_000,
        contentHash: `hash-${index + 1}`,
        userPrompt: `第 ${index + 1} 步：继续改`,
      }),
    );
    const session = makeSession({
      sessionId: 'deep-analysis',
      lastActivityAt: TS + 9 * 120_000,
      projection: makeProjection({ sessionId: 'deep-analysis', turns }),
    });

    const workspace = buildWorkspaceSummaries([session], { maxWavesPerWorkspace: 6 })[0]!;
    expect(workspace.waves).toHaveLength(6);
    expect(workspace.waves.every((wave) => wave.mode === 'single_turn')).toBe(true);
    expect(workspace.waves.every((wave) => wave.totalWorkerCount === 1)).toBe(true);
    // 最新轮次在最上面。
    expect(workspace.waves[0]!.turnNumber).toBe(9);
    expect(workspace.waves.map((wave) => wave.turnNumber)).toEqual([9, 8, 7, 6, 5, 4]);
    expect(workspace.isBusy).toBe(false);
  });

  it('时间窗隔开的两个会话不会被塞进同一个波次', () => {
    const first = makeSession({
      sessionId: 'sess-early',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-early',
        turns: [makeTurn({ id: 'turn-1', startedAt: TS, endedAt: TS + 60_000 })],
      }),
    });
    const second = makeSession({
      sessionId: 'sess-late',
      lastActivityAt: TS + 3 * 60 * 60 * 1000,
      projection: makeProjection({
        sessionId: 'sess-late',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS + 3 * 60 * 60 * 1000,
            endedAt: TS + 3 * 60 * 60 * 1000 + 60_000,
          }),
        ],
      }),
    });

    const waves = buildWorkspaceSummaries([first, second])[0]!.waves;
    expect(waves).toHaveLength(2);
    expect(waves.every((wave) => wave.mode === 'single_turn')).toBe(true);
    expect(waves[0]!.primarySessionId).toBe('sess-late');
  });
});

describe('buildWorkspaceSummaries · 不同项目分属不同工作区', () => {
  it('按规范化 cwd 分组，顶层不出现重复同名项目', () => {
    const sessions: WorkWaveSessionInput[] = [
      makeSession({ sessionId: 'a-1', cwd: '/Users/dev/agent-pulse/', projectName: 'agent-pulse' }),
      makeSession({ sessionId: 'a-2', cwd: '/Users/dev/agent-pulse', projectName: 'agent-pulse' }),
      makeSession({ sessionId: 'b-1', cwd: '/Users/dev/billing-svc', projectName: 'billing-svc' }),
      makeSession({
        sessionId: 'c-1',
        cwd: '',
        projectName: 'unknown',
        projection: makeProjection({ sessionId: 'c-1', cwd: '' }),
      }),
      makeSession({
        sessionId: 'c-2',
        cwd: '',
        projectName: 'unknown',
        projection: makeProjection({ sessionId: 'c-2', cwd: '' }),
      }),
    ];

    const workspaces = buildWorkspaceSummaries(sessions);
    // 空 cwd 用 sessionId 兜底 => 两个无名会话各自独立，绝不糊成一个。
    expect(workspaces).toHaveLength(4);
    const agentPulse = workspaces.filter((workspace) => workspace.id === CWD);
    expect(agentPulse).toHaveLength(1);
    expect(agentPulse[0]!.totalSessionCount).toBe(2);
    expect(workspaces.map((workspace) => workspace.projectName)).toEqual([
      'agent-pulse',
      'billing-svc',
      'unknown',
      'unknown',
    ]);
  });
});

// ============================================================================
// 主控（Antigravity / Gemini）驱动的协作波次
// ============================================================================

const AGY = 'antigravity';
const DAY_MS = 24 * 60 * 60 * 1000;

function makeAgySession(overrides: Partial<WorkWaveSessionInput> = {}): WorkWaveSessionInput {
  return makeSession({
    sessionId: 'agy-main',
    agentType: AGY,
    projectName: 'agent-pulse',
    ...overrides,
    projection: makeProjection({
      sessionId: 'agy-main',
      agentType: AGY,
      ...(overrides.projection ?? {}),
    }),
  });
}

function makePiSession(
  sessionId: string,
  turn: Partial<TurnProjection>,
  overrides: Partial<WorkWaveSessionInput> = {},
): WorkWaveSessionInput {
  const startedAt = turn.startedAt ?? TS;
  const lastActivityAt = turn.endedAt ?? startedAt + 60_000;
  return makeSession({
    sessionId,
    lastActivityAt,
    ...overrides,
    projection: makeProjection({
      sessionId,
      ...(overrides.projection ?? {}),
      turns: [makeTurn({ id: `${sessionId}-turn-1`, ...turn })],
    }),
  });
}

describe('buildWorkspaceSummaries · 主控纯聊天轮次过滤', () => {
  it('AGY 0 工具调用且未在运行的纯聊天轮次不进波次卡片', () => {
    const agy = makeAgySession({
      lastActivityAt: TS + 10_000,
      projection: makeProjection({
        sessionId: 'agy-main',
        agentType: AGY,
        turns: [
          makeTurn({
            id: 'agy-chat-1',
            turnIndex: 0,
            startedAt: TS,
            endedAt: TS + 10_000,
            actionCount: 0,
            mutationCount: 0,
            verifyPassCount: 0,
            userPrompt: '这个方案你觉得怎么样？',
          }),
        ],
      }),
    });

    const workspace = buildWorkspaceSummaries([agy])[0]!;
    expect(workspace.waves).toHaveLength(0);
    expect(workspace.isBusy).toBe(false);
    expect(workspace.activeWorkerCount).toBe(0);
    // 主控品牌仍然排第一，只是没有干活卡片可展示。
    expect(workspace.agentTypes).toEqual([AGY]);
  });

  it('正在思考中的 0 工具调用 Turn 保留，并标成运行中', () => {
    const agy = makeAgySession({
      agentType: 'gemini',
      liveState: 'thinking',
      lastActivityAt: TS + 5_000,
      projection: makeProjection({
        sessionId: 'agy-main',
        agentType: 'gemini',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'agy-thinking-1',
            turnIndex: 0,
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            actionCount: 0,
            mutationCount: 0,
            verifyPassCount: 0,
            userPrompt: '帮我规划一下这次重构的顺序',
          }),
        ],
      }),
    });

    const workspace = buildWorkspaceSummaries([agy])[0]!;
    expect(workspace.waves).toHaveLength(1);
    const wave = workspace.waves[0]!;
    expect(wave.mode).toBe('single_turn');
    expect(wave.isRunning).toBe(true);
    expect(wave.orchestratorAgentType).toBe('gemini');
    expect(wave.agentTypes).toEqual(['gemini']);
    expect(wave.workers[0]!.role).toBe('orchestrator');
    expect(wave.totalWorkerCount).toBe(1);
    expect(workspace.activeWorkerCount).toBe(1);
    expect(workspace.isBusy).toBe(true);
    expect(workspace.agentTypes[0]).toBe('gemini');
  });

  it('主控在运行但还没有任何 Turn 时给占位波次，运行中立刻可见', () => {
    const agy = makeAgySession({
      liveState: 'executing_tool',
      lastActivityAt: TS + 2_000,
      projection: makeProjection({
        sessionId: 'agy-main',
        agentType: AGY,
        lifecycleState: 'executing_tool',
        turns: [],
      }),
    });

    const workspace = buildWorkspaceSummaries([agy])[0]!;
    expect(workspace.waves).toHaveLength(1);
    const wave = workspace.waves[0]!;
    expect(wave.isRunning).toBe(true);
    expect(wave.orchestratorAgentType).toBe(AGY);
    expect(wave.workers[0]!.role).toBe('orchestrator');
    expect(workspace.activeWorkerCount).toBe(1);
    expect(workspace.isBusy).toBe(true);
  });
});

describe('buildWorkspaceSummaries · AGY 跨天多轮各归各轮', () => {
  it('跨 2 天、不同轮次各派 2 个 Pi worker：准确各归各轮，绝不合并', () => {
    const day1 = TS;
    const day2 = TS + 2 * DAY_MS;
    const agy = makeAgySession({
      lastActivityAt: day2 + 600_000,
      projection: makeProjection({
        sessionId: 'agy-main',
        agentType: AGY,
        turns: [
          makeTurn({
            id: 'agy-t1',
            turnIndex: 0,
            startedAt: day1,
            endedAt: day1 + 600_000,
            actionCount: 6,
            userPrompt: '先把波次聚类拆成三层',
          }),
          makeTurn({
            id: 'agy-t2',
            turnIndex: 1,
            startedAt: day2,
            endedAt: day2 + 600_000,
            actionCount: 4,
            userPrompt: '再把主控品牌排到第一位',
          }),
        ],
      }),
    });

    const sessions: WorkWaveSessionInput[] = [
      agy,
      makePiSession('pi-d1-a', {
        startedAt: day1 + 60_000,
        endedAt: day1 + 300_000,
        userPrompt: '实现三层结构',
      }, { parentSessionId: 'agy-main' }),
      makePiSession('pi-d1-b', {
        startedAt: day1 + 90_000,
        endedAt: day1 + 330_000,
        userPrompt: '实现工作区聚合',
      }, { parentSessionId: 'agy-main' }),
      makePiSession('pi-d2-a', {
        startedAt: day2 + 60_000,
        endedAt: day2 + 300_000,
        userPrompt: '调整品牌排序',
      }, { parentSessionId: 'agy-main' }),
      makePiSession('pi-d2-b', {
        startedAt: day2 + 120_000,
        endedAt: day2 + 360_000,
        userPrompt: '补充回归测试',
      }, { parentSessionId: 'agy-main' }),
    ];

    const workspace = buildWorkspaceSummaries(sessions)[0]!;
    expect(workspace.waves).toHaveLength(2);
    const [latest, earlier] = workspace.waves;
    expect(latest!.primaryTurnId).toBe('agy-t2');
    expect(latest!.userPrompt).toBe('再把主控品牌排到第一位');
    expect(
      latest!.workers
        .filter((worker) => worker.role === 'worker')
        .map((worker) => worker.sessionId)
        .sort(),
    ).toEqual(['pi-d2-a', 'pi-d2-b']);
    expect(latest!.totalWorkerCount).toBe(2);

    expect(earlier!.primaryTurnId).toBe('agy-t1');
    expect(earlier!.userPrompt).toBe('先把波次聚类拆成三层');
    expect(
      earlier!.workers
        .filter((worker) => worker.role === 'worker')
        .map((worker) => worker.sessionId)
        .sort(),
    ).toEqual(['pi-d1-a', 'pi-d1-b']);
    expect(earlier!.totalWorkerCount).toBe(2);

    // 每一轮都只有自己的 2 个子任务 + 1 个主控行，没有糊成一个巨波次。
    expect(latest!.workers).toHaveLength(3);
    expect(earlier!.workers).toHaveLength(3);
  });
});

describe('buildWorkspaceSummaries · 主从协作 parallel_wave', () => {
  it('AGY Turn + 2 个 Pi worker：主控永远排第一，totalWorkerCount 只算子任务', () => {
    const agyPrompt = '请派两个 worker 并行把样式和单测补上';
    const agy = makeAgySession({
      liveState: 'thinking',
      lastActivityAt: TS + 600_000,
      projection: makeProjection({
        sessionId: 'agy-main',
        agentType: AGY,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'agy-t1',
            turnIndex: 3,
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            actionCount: 5,
            mutationCount: 1,
            verifyPassCount: 1,
            touchedFiles: ['src/domain/work-wave.ts'],
            userPrompt: agyPrompt,
          }),
        ],
      }),
    });

    const sessions: WorkWaveSessionInput[] = [
      agy,
      makePiSession(
        'pi-style',
        {
          startedAt: TS + 30_000,
          endedAt: undefined,
          isRunning: true,
          actionCount: 4,
          mutationCount: 2,
          userPrompt: '调整卡片间距',
        },
        { parentSessionId: 'agy-main', liveState: 'executing_tool' },
      ),
      makePiSession(
        'pi-tests',
        {
          startedAt: TS + 60_000,
          endedAt: undefined,
          isRunning: true,
          actionCount: 2,
          mutationCount: 1,
          userPrompt: '补波次回归测试',
        },
        { parentSessionId: 'agy-main', liveState: 'thinking' },
      ),
    ];

    const workspace = buildWorkspaceSummaries(sessions)[0]!;
    expect(workspace.waves).toHaveLength(1);
    const wave = workspace.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.orchestratorAgentType).toBe(AGY);
    expect(wave.agentTypes).toEqual([AGY, 'pi']);
    expect(wave.userPrompt).toBe(agyPrompt);
    expect(wave.title).toBe(agyPrompt);
    expect(wave.summary).toContain('2 个子任务并行中');
    expect(wave.summary).toContain('进行中：');

    expect(wave.workers[0]!.sessionId).toBe('agy-main');
    expect(wave.workers[0]!.role).toBe('orchestrator');
    expect(wave.workers[0]!.roleTitle).toBe('Antigravity 主控');
    expect(wave.workers[0]!.agentType).toBe(AGY);
    expect(wave.workers.slice(1).map((worker) => worker.role)).toEqual(['worker', 'worker']);
    expect(wave.workers.slice(1).map((worker) => worker.sessionId)).toEqual([
      'pi-style',
      'pi-tests',
    ]);

    expect(wave.totalWorkerCount).toBe(2);
    expect(wave.runningWorkerCount).toBe(2);
    expect(wave.isRunning).toBe(true);
    expect(wave.primarySessionId).toBe('agy-main');
    expect(wave.primaryTurnId).toBe('agy-t1');
    expect(wave.turnNumber).toBe(4);
    // 主控 Turn 与子任务指标合并。
    expect(wave.actionCount).toBe(11);
    expect(wave.mutationCount).toBe(4);

    expect(workspace.agentTypes).toEqual([AGY, 'pi']);
    expect(workspace.activeWorkerCount).toBe(2);
    expect(workspace.isBusy).toBe(true);
  });

  it('AGY 只派 1 个 Pi worker 也能成波次，结束态用汇总式摘要', () => {
    const sessions: WorkWaveSessionInput[] = [
      makeAgySession({
        lastActivityAt: TS + 600_000,
        projection: makeProjection({
          sessionId: 'agy-main',
          agentType: AGY,
          turns: [
            makeTurn({
              id: 'agy-t1',
              turnIndex: 0,
              startedAt: TS,
              endedAt: TS + 600_000,
              actionCount: 3,
              userPrompt: '让 worker 把领域层改完',
            }),
          ],
          annotations: [makeAnnotation({ targetTurnId: 'agy-t1', stageTitle: '重构波次聚合' })],
        }),
      }),
      makePiSession('pi-solo', {
        startedAt: TS + 60_000,
        endedAt: TS + 300_000,
        userPrompt: '改领域层',
      }, { parentSessionId: 'agy-main' }),
    ];

    const wave = buildWorkspaceSummaries(sessions)[0]!.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.isRunning).toBe(false);
    expect(wave.totalWorkerCount).toBe(1);
    expect(wave.runningWorkerCount).toBe(0);
    expect(wave.endedAt).toBe(TS + 600_000);
    // 有已通过的 L2 stageTitle 时，标题优先用它（而不是被截断的 prompt）。
    expect(wave.title).toBe('重构波次聚合');
    expect(wave.summary.startsWith('主控统筹 + 1 个子任务交付：')).toBe(true);
    expect(wave.evidenceLevel).toBe('verified_pass');
  });

  it('主控在跑但子任务已全部结束：activeWorkerCount 只算主控 1 个', () => {
    const sessions: WorkWaveSessionInput[] = [
      makeAgySession({
        liveState: 'thinking',
        lastActivityAt: TS + 700_000,
        projection: makeProjection({
          sessionId: 'agy-main',
          agentType: AGY,
          lifecycleState: 'thinking',
          turns: [
            makeTurn({
              id: 'agy-t1',
              turnIndex: 0,
              startedAt: TS,
              endedAt: undefined,
              isRunning: true,
              actionCount: 2,
              userPrompt: '两个 worker 都回来了，接着总结',
            }),
          ],
        }),
      }),
      makePiSession('pi-a', { startedAt: TS + 30_000, endedAt: TS + 200_000 }, { parentSessionId: 'agy-main' }),
      makePiSession('pi-b', { startedAt: TS + 60_000, endedAt: TS + 260_000 }, { parentSessionId: 'agy-main' }),
    ];

    const workspace = buildWorkspaceSummaries(sessions)[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.isRunning).toBe(true);
    expect(wave.runningWorkerCount).toBe(0);
    expect(wave.totalWorkerCount).toBe(2);
    expect(workspace.activeWorkerCount).toBe(1);
    expect(workspace.isBusy).toBe(true);
  });
});

describe('buildWorkspaceSummaries · 0 Token 交付摘要与 AI 叙事标记', () => {
  const PROMPT = '把退改弹窗从底部弹出改回居中弹窗';

  it('无 AI 叙事的单轮卡片：title 不复读 userPrompt，summary 用 assistant_note 交付结论', () => {
    const assistantSummary = '已把退改弹窗改回居中弹窗，并同步还原遮罩样式';
    const session = makeSession({
      sessionId: 'sess-factual',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-factual',
        turns: [makeTurn({ userPrompt: PROMPT, assistantSummary })],
      }),
    });

    const workspace = buildWorkspaceSummaries([session])[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.mode).toBe('single_turn');
    expect(wave.hasAiNarrative).toBe(false);
    // 没有 AI 叙事时标题留空（绝不把 userPrompt / roleTitle 抄进卡片）。
    expect(wave.title).toBe('');
    expect(wave.title).not.toContain(PROMPT);
    expect(wave.summary).toBe(assistantSummary);
    expect(wave.summary).not.toBe(PROMPT);
    // 用户原话仍然留在 userPrompt 里（封面需要），只是不进标题/摘要。
    expect(wave.userPrompt).toContain('退改弹窗');
    // 工作区头部也不复读用户提问，而是交代真实交付。
    expect(workspace.headline).toBe(assistantSummary);
  });

  it('无 assistant_note 的已结束轮次：从改动文件 / 验证次数拼确定性事实摘要', () => {
    const session = makeSession({
      sessionId: 'sess-files',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-files',
        turns: [
          makeTurn({
            userPrompt: PROMPT,
            actionCount: 8,
            verifyPassCount: 1,
            touchedFiles: [
              '/Users/dev/agent-pulse/scripts/build-app.sh',
              '/Users/dev/agent-pulse/macos/AgentPulse/AgentLogoView.swift',
              '/Users/dev/agent-pulse/src/domain/work-wave.ts',
              '/Users/dev/agent-pulse/tests/domain/work-wave.test.ts',
            ],
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([session])[0]!.waves[0]!;
    expect(wave.hasAiNarrative).toBe(false);
    expect(wave.title).toBe('');
    expect(wave.summary).toBe('改动 build-app.sh、AgentLogoView.swift 等 4 文件 · 验证通过 1 次');
    expect(wave.summary).not.toContain(PROMPT);
  });

  it('只读了文件没有改动：摘要说「阅读 N 个文件 · 共 M 次动作」', () => {
    const session = makeSession({
      sessionId: 'sess-read',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-read',
        turns: [
          makeTurn({
            userPrompt: PROMPT,
            actionCount: 5,
            mutationCount: 0,
            verifyPassCount: 0,
            touchedFiles: [],
            inspectedFiles: ['/p/src/a.ts', '/p/src/b.ts', '/p/src/c.ts'],
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([session])[0]!.waves[0]!;
    expect(wave.summary).toBe('阅读 3 个文件 · 共 5 次动作');
  });

  it('进行中且还没有 assistant_note：摘要报进行中状态，不复读 userPrompt', () => {
    const running = makeSession({
      sessionId: 'sess-running',
      liveState: 'executing_tool',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-running',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            userPrompt: PROMPT,
            endedAt: undefined,
            isRunning: true,
            actionCount: 5,
            touchedFiles: [],
            inspectedFiles: [],
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([running])[0]!.waves[0]!;
    expect(wave.isRunning).toBe(true);
    expect(wave.hasAiNarrative).toBe(false);
    expect(wave.title).toBe('');
    expect(wave.summary).toBe('正在分析与执行');

    const runningWithReads = makeSession({
      sessionId: 'sess-running-reads',
      liveState: 'executing_tool',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-running-reads',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            userPrompt: PROMPT,
            endedAt: undefined,
            isRunning: true,
            actionCount: 3,
            touchedFiles: [],
            inspectedFiles: ['/p/src/auth.ts', '/p/src/router.ts'],
          }),
        ],
      }),
    });
    const readsWave = buildWorkspaceSummaries([runningWithReads])[0]!.waves[0]!;
    expect(readsWave.summary).toBe('进行中 · 已查阅 auth.ts、router.ts');

    const runningWithEdits = makeSession({
      sessionId: 'sess-running-edits',
      liveState: 'executing_tool',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-running-edits',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            userPrompt: PROMPT,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: ['/p/scripts/build-app.sh', '/p/src/b.ts', '/p/src/c.ts'],
          }),
        ],
      }),
    });

    const editsWave = buildWorkspaceSummaries([runningWithEdits])[0]!.waves[0]!;
    expect(editsWave.summary).toBe('进行中 · 已改动 build-app.sh、b.ts 等 3 文件');
  });

  it('有 AI 叙事的单轮卡片：hasAiNarrative=true，标题/摘要用 stageTitle 与 whatChanged', () => {
    const session = makeSession({
      sessionId: 'sess-ai',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'sess-ai',
        turns: [makeTurn({ id: 'turn-1', userPrompt: PROMPT })],
        annotations: [
          makeAnnotation({
            targetTurnId: 'turn-1',
            stageTitle: '弹窗位置回滚',
            whatChanged: '改回居中弹窗并还原样式',
          }),
        ],
      }),
    });

    const workspace = buildWorkspaceSummaries([session])[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.hasAiNarrative).toBe(true);
    expect(wave.title).toBe('弹窗位置回滚');
    expect(wave.summary).toBe('改回居中弹窗并还原样式');
    expect(workspace.headline).toBe('弹窗位置回滚');
  });
});

describe('summarizeAssistantNote', () => {
  it('把 Markdown 链接还原成文本，剥粗体 / 行内代码', () => {
    const raw =
      '**完成**：见 [build-app.sh](file:///Users/dev/agent-pulse/scripts/build-app.sh) 与 [验证日志](https://ci.example.com/1)';
    expect(summarizeAssistantNote(raw)).toBe('完成：见 build-app.sh 与 验证日志');
  });

  it('剔除标题井号 / 分割线 / 代码围栏行，取前 2 行人话用「；」衔接', () => {
    const raw = ['### 结论', '---', '```bash', '```', '- **已重新签名**', '- `mcak dev` 已上屏'].join('\n');
    expect(summarizeAssistantNote(raw)).toBe('结论；已重新签名');
  });

  it('去掉列表项前缀，并只为 1~2 行有效内容', () => {
    expect(summarizeAssistantNote('1. 修好弹窗位置\n2. 补完回归验证\n3. 第三行不该出现')).toBe(
      '修好弹窗位置；补完回归验证',
    );
  });

  it('没有有效内容返回空串，超长截到 110 字以内', () => {
    expect(summarizeAssistantNote('')).toBe('');
    expect(summarizeAssistantNote('   \n\n---\n   ')).toBe('');
    const long = summarizeAssistantNote('改'.repeat(300));
    expect(long.length).toBeLessThanOrEqual(110);
  });
});

describe('buildWorkspaceSummaries · 独立 Pi 不与主控波次混在一起', () => {
  it('同工作区既有 AGY 调度波次，又有独立 Pi 会话：各自成波次，独立 Pi 不被吞并', () => {
    const loneStart = TS + 3 * 60 * 60 * 1000;
    const sessions: WorkWaveSessionInput[] = [
      makeAgySession({
        lastActivityAt: TS + 600_000,
        projection: makeProjection({
          sessionId: 'agy-main',
          agentType: AGY,
          turns: [
            makeTurn({
              id: 'agy-t1',
              turnIndex: 0,
              startedAt: TS,
              endedAt: TS + 600_000,
              actionCount: 4,
              userPrompt: '派两个 worker 并行推进',
            }),
          ],
        }),
      }),
      makePiSession('pi-child-a', { startedAt: TS + 30_000, endedAt: TS + 300_000 }, { parentSessionId: 'agy-main' }),
      makePiSession('pi-child-b', { startedAt: TS + 60_000, endedAt: TS + 320_000 }, { parentSessionId: 'agy-main' }),
      makePiSession('lone-pi', {
        startedAt: loneStart,
        endedAt: loneStart + 300_000,
        userPrompt: '我自己单独改一个别的模块',
      }),
    ];

    const workspace = buildWorkspaceSummaries(sessions)[0]!;
    expect(workspace.waves).toHaveLength(2);

    const orchestrated = workspace.waves.find(
      (wave) => wave.orchestratorAgentType !== undefined,
    );
    expect(orchestrated).toBeDefined();
    expect(orchestrated!.primarySessionId).toBe('agy-main');
    expect(orchestrated!.totalWorkerCount).toBe(2);
    expect(
      orchestrated!.workers
        .filter((worker) => worker.role === 'worker')
        .map((worker) => worker.sessionId)
        .sort(),
    ).toEqual(['pi-child-a', 'pi-child-b']);

    const loneWaves = workspace.waves.filter(
      (wave) => wave.primarySessionId === 'lone-pi',
    );
    expect(loneWaves).toHaveLength(1);
    const lone = loneWaves[0]!;
    expect(lone.mode).toBe('single_turn');
    expect(lone.orchestratorAgentType).toBeUndefined();
    expect(lone.agentTypes).toEqual(['pi']);
    expect(lone.workers.map((worker) => worker.role)).toEqual([undefined]);
    expect(workspace.activeWorkerCount).toBe(0);
  });
});

describe('cleanPromptText · 编排器元信息块', () => {
  it('剥掉 <CONTEXT_SUMMARY> / <ADDITIONAL_METADATA>，只留 <USER_REQUEST> 里的人类原话', () => {
    const raw = `<CONTEXT_SUMMARY>previous turns: 一堆历史</CONTEXT_SUMMARY>
<ADDITIONAL_METADATA>agent: antigravity; workspace: /Users/dev/agent-pulse</ADDITIONAL_METADATA>
<USER_REQUEST>把退改弹窗改成底部弹出</USER_REQUEST>`;
    expect(cleanPromptText(raw)).toBe('把退改弹窗改成底部弹出');
  });

  it('未闭合的元信息块不把半截机器上下文漏到标题上', () => {
    const raw = '<USER_REQUEST>修一下盾牌图标</USER_REQUEST>\n<CONTEXT_SUMMARY>\n被截断的历史';
    expect(cleanPromptText(raw)).toBe('修一下盾牌图标');
  });

  it('整条只剩元信息时返回空串（卡片回落到 headline 兜底）', () => {
    expect(cleanPromptText('<ADDITIONAL_METADATA>only metadata</ADDITIONAL_METADATA>')).toBe('');
  });

  it('主控波次封面展示净化后的 AGY 中文原话', () => {
    const sessions: WorkWaveSessionInput[] = [
      makeAgySession({
        lastActivityAt: TS + 600_000,
        projection: makeProjection({
          sessionId: 'agy-main',
          agentType: AGY,
          turns: [
            makeTurn({
              id: 'agy-t1',
              turnIndex: 0,
              startedAt: TS,
              endedAt: TS + 600_000,
              actionCount: 3,
              userPrompt:
                '<CONTEXT_SUMMARY>历史上下文</CONTEXT_SUMMARY>\n<USER_REQUEST>把工作区封面换成 Gemini 品牌</USER_REQUEST>',
            }),
          ],
        }),
      }),
      makePiSession('pi-brand', { startedAt: TS + 60_000, endedAt: TS + 300_000 }, { parentSessionId: 'agy-main' }),
    ];

    const wave = buildWorkspaceSummaries(sessions)[0]!.waves[0]!;
    expect(wave.userPrompt).toBe('把工作区封面换成 Gemini 品牌');
    expect(wave.title).toBe('把工作区封面换成 Gemini 品牌');
    expect(wave.title).not.toContain('CONTEXT_SUMMARY');
  });
});

// ============================================================================
// 0 Token 关键节点时间线 / 符号级代码改动 / subagent / 主动告警横幅
// ============================================================================

function makeAlert(overrides: Partial<RuleAlert> & { code: RuleAlertCode }): RuleAlert {
  return {
    id: `alert-${overrides.code}`,
    severity: 'alert',
    episodeId: 'ep-1',
    title: '告警',
    detail: '告警详情',
    factIds: [],
    metricValue: 3,
    threshold: 1,
    detectedAt: TS,
    ...overrides,
  };
}

type LifecycleInput = Extract<LifecycleState, 'idle' | 'executing_tool' | 'thinking' | 'waiting_user' | 'stalled'>;

interface EditStats {
  readonly addedLines: number;
  readonly removedLines: number;
  readonly symbols?: readonly string[];
}

interface FinishOptions {
  readonly isError?: boolean;
  readonly errorSummary?: string;
  readonly errorFingerprint?: string;
  readonly outputSummary?: string;
  readonly durationMs?: number;
}

interface SubagentOptions {
  readonly outputSummary?: string;
  readonly isError?: boolean;
  readonly finish?: boolean;
}

/** Layer 1 事实构造器：只造领域事实，不碰适配器。 */
class FactTimelineBuilder {
  readonly facts: FactEvent[] = [];
  private t = 10_000;
  private n = 0;
  private callSeq = 0;

  private nextId(): string {
    this.n += 1;
    return `tf${this.n}`;
  }

  private nextTs(): number {
    this.t += 1_000;
    return this.t;
  }

  prompt(text: string): this {
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'user_prompt',
      text,
    });
    return this;
  }

  lifecycle(state: LifecycleInput): this {
    this.facts.push({ id: this.nextId(), parentId: null, ts: this.nextTs(), kind: 'lifecycle', state });
    return this;
  }

  private start(options: {
    tool: string;
    category: ActionCategory;
    targetPath?: string;
    command?: string;
    addedLines?: number;
    removedLines?: number;
    changedSymbols?: readonly string[];
    subagentName?: string;
    subagentTask?: string;
    subagentId?: string;
  }): string {
    this.callSeq += 1;
    const callId = `call-${this.callSeq}`;
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_started',
      callId,
      ...options,
    });
    return callId;
  }

  private finish(callId: string, tool: string, options?: FinishOptions): this {
    this.facts.push({
      id: this.nextId(),
      parentId: null,
      ts: this.nextTs(),
      kind: 'action_finished',
      callId,
      tool,
      isError: options?.isError ?? false,
      ...(options?.errorSummary === undefined ? {} : { errorSummary: options.errorSummary }),
      ...(options?.errorFingerprint === undefined
        ? {}
        : { errorFingerprint: options.errorFingerprint }),
      ...(options?.outputSummary === undefined ? {} : { outputSummary: options.outputSummary }),
      ...(options?.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
    return this;
  }

  edit(targetPath: string, stats: EditStats): this {
    const callId = this.start({
      tool: 'edit',
      category: 'mutate',
      targetPath,
      addedLines: stats.addedLines,
      removedLines: stats.removedLines,
      ...(stats.symbols === undefined ? {} : { changedSymbols: stats.symbols }),
    });
    return this.finish(callId, 'edit', { durationMs: 120 });
  }

  verify(command: string, options?: FinishOptions): this {
    const callId = this.start({ tool: 'bash', category: 'verify', command });
    return this.finish(callId, 'bash', options);
  }

  runningVerify(command: string): this {
    this.start({ tool: 'bash', category: 'verify', command });
    return this;
  }

  subagent(name: string, task: string, options?: SubagentOptions): this {
    this.callSeq += 1;
    const subagentId = `sa-${this.callSeq}`;
    const callId = this.start({
      tool: 'subagent',
      category: 'other',
      subagentName: name,
      subagentTask: task,
      subagentId,
    });
    if (options?.finish === false) {
      return this;
    }
    return this.finish(callId, 'subagent', {
      ...(options?.isError === undefined ? {} : { isError: options.isError }),
      ...(options?.outputSummary === undefined ? {} : { outputSummary: options.outputSummary }),
    });
  }

  inspect(targetPath: string): this {
    const callId = this.start({ tool: 'read', category: 'inspect', targetPath });
    return this.finish(callId, 'read');
  }
}

function projectTurns(
  facts: readonly FactEvent[],
  lifecycleState: LifecycleState = 'idle',
): TurnProjection[] {
  const projector = new EpisodeProjector();
  for (const fact of facts) {
    projector.apply(fact);
  }
  const current = projector.getCurrentEpisode();
  const episodes = [...projector.getEpisodes(), ...(current === undefined ? [] : [current])];
  return buildTurnProjections(episodes, projector.getTurnPrompts(), [], lifecycleState, { facts });
}

describe('buildTurnProjections · 0 Token 细节投影', () => {
  it('按文件聚合增删行数与符号、过滤 /tmp 截图，连续报错折叠 count', () => {
    const builder = new FactTimelineBuilder();
    builder.prompt('把波次聚合改完');
    builder.edit('src/domain/work-wave.ts', {
      addedLines: 10,
      removedLines: 2,
      symbols: ['buildParallelWave'],
    });
    // 临时截图：必须完全排除在 codeChanges / timeline 之外。
    builder.edit('/tmp/h1_ov.png', { addedLines: 400, removedLines: 0 });
    builder.edit('src/domain/work-wave.ts', {
      addedLines: 3,
      removedLines: 0,
      symbols: ['mergeTimelines'],
    });
    const failure = {
      isError: true,
      errorSummary: 'TS2339: Property x does not exist',
      errorFingerprint: 'property <n> does not exist',
    } as const;
    builder.verify('cd /Users/dev/agentBuild && npm test', failure);
    builder.verify('npm test', failure);
    builder.verify('npm test', failure);
    builder.subagent('reviewer', '审查领域层实现');
    builder.lifecycle('idle');

    const turns = projectTurns(builder.facts);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.isRunning).toBe(false);

    // 代码改动：只留项目文件，两次编辑合并成 +13/-2 且符号去重合并。
    expect(turn.codeChanges).toHaveLength(1);
    const change = turn.codeChanges![0]!;
    expect(change.path).toBe('src/domain/work-wave.ts');
    expect(change.addedLines).toBe(13);
    expect(change.removedLines).toBe(2);
    expect(change.editCount).toBe(2);
    expect(change.symbols).toEqual(['buildParallelWave', 'mergeTimelines']);

    // 时间线：相邻同文件编辑折叠 count=2；三次同样报错折叠 count=3；子任务一条。
    const timeline = turn.timeline ?? [];
    expect(timeline.map((step) => step.kind)).toEqual(['edit', 'verify', 'subagent']);
    const edit = timeline[0]!;
    expect(edit.label).toBe('修改 work-wave.ts (+13/-2)');
    expect(edit.detail).toBe('buildParallelWave, mergeTimelines');
    expect(edit.count).toBe(2);
    const verify = timeline[1]!;
    expect(verify.label).toBe('npm test');
    expect(verify.status).toBe('fail');
    expect(verify.count).toBe(3);
    expect(verify.detail).toContain('TS2339');
    const subagentStep = timeline[2]!;
    expect(subagentStep.label).toBe('子任务 reviewer');
    expect(subagentStep.detail).toBe('审查领域层实现');

    // 本轮已结束：subagent 绝不留假进行中。
    expect(turn.subagents).toHaveLength(1);
    expect(turn.subagents![0]!.name).toBe('reviewer');
    expect(turn.subagents![0]!.status).toBe('done');
    expect(turn.currentStepLabel).toBeUndefined();
  });

  it('运行中的验证动作留在最后一条，并写入 currentStepStartedAt / currentStepLabel', () => {
    const builder = new FactTimelineBuilder();
    builder.prompt('跑一下测试');
    builder.edit('src/domain/work-wave.ts', { addedLines: 1, removedLines: 0 });
    builder.runningVerify('npm test');

    const turn = projectTurns(builder.facts, 'executing_tool')[0]!;
    expect(turn.isRunning).toBe(true);
    const timeline = turn.timeline ?? [];
    expect(timeline).toHaveLength(2);
    expect(timeline[1]!.status).toBe('running');
    expect(timeline[1]!.label).toBe('正在运行 npm test');
    expect(turn.currentStepLabel).toBe('正在运行 npm test');
    expect(turn.currentStepStartedAt).toBe(timeline[1]!.ts);
  });

  it('运行中但没有未完成工具调用时，当前步骤标为「思考与规划中」', () => {
    const builder = new FactTimelineBuilder();
    builder.prompt('先想清楚再改');
    builder.edit('src/domain/work-wave.ts', { addedLines: 1, removedLines: 0 });
    builder.lifecycle('executing_tool');

    const turn = projectTurns(builder.facts, 'executing_tool')[0]!;
    expect(turn.isRunning).toBe(true);
    expect(turn.currentStepLabel).toBe('思考与规划中');
    const timeline = turn.timeline ?? [];
    expect(timeline[timeline.length - 1]!.status).toBe('running');
    expect(typeof turn.currentStepStartedAt).toBe('number');
  });

  it('异步 subagent 启动回执保持 running，读回产物或本轮结束才收敛为 done', () => {
    const asyncLaunch = 'subagent started in background, id: 12345';

    const runningBuilder = new FactTimelineBuilder();
    runningBuilder.prompt('派个子任务');
    runningBuilder.subagent('reviewer', '审查领域层', { outputSummary: asyncLaunch });
    runningBuilder.lifecycle('executing_tool');
    const runningTurn = projectTurns(runningBuilder.facts, 'executing_tool')[0]!;
    expect(runningTurn.subagents![0]!.status).toBe('running');

    const artifactBuilder = new FactTimelineBuilder();
    artifactBuilder.prompt('派个子任务');
    artifactBuilder.subagent('reviewer', '审查领域层', { outputSummary: asyncLaunch });
    artifactBuilder.inspect('/Users/dev/agentBuild/.subagent-artifacts/abc.txt');
    artifactBuilder.lifecycle('executing_tool');
    const artifactTurn = projectTurns(artifactBuilder.facts, 'executing_tool')[0]!;
    expect(artifactTurn.subagents![0]!.status).toBe('done');

    const doneBuilder = new FactTimelineBuilder();
    doneBuilder.prompt('派个子任务');
    doneBuilder.subagent('reviewer', '审查领域层', { outputSummary: asyncLaunch });
    doneBuilder.lifecycle('idle');
    const doneTurn = projectTurns(doneBuilder.facts)[0]!;
    expect(doneTurn.subagents![0]!.status).toBe('done');
  });
  it('纯探索轮次至少保留一条具体阅读节点，且时间线最多 6 条', () => {
    const inspectOnly = new FactTimelineBuilder();
    inspectOnly.prompt('先看看代码');
    inspectOnly.inspect('src/domain/work-wave.ts');
    inspectOnly.lifecycle('idle');
    const onlyTurn = projectTurns(inspectOnly.facts)[0]!;
    expect(onlyTurn.timeline).toHaveLength(1);
    expect(onlyTurn.timeline![0]!.label).toBe('阅读 work-wave.ts');

    const many = new FactTimelineBuilder();
    many.prompt('连续改很多文件');
    for (let index = 0; index < 9; index += 1) {
      many.edit(`src/file-${index}.ts`, { addedLines: index + 1, removedLines: 0 });
    }
    many.lifecycle('idle');
    const manyTurn = projectTurns(many.facts)[0]!;
    expect(manyTurn.timeline).toHaveLength(6);
    // 只留最新 6 条（file-3 .. file-8）。
    expect(manyTurn.timeline![0]!.label).toBe('修改 file-3.ts (+4/-0)');
    expect(manyTurn.timeline![5]!.label).toBe('修改 file-8.ts (+9/-0)');
  });

  it('无 targetPath 与未知/MCP 工具不再输出「正在修改 文件」「正在阅读 文件」或裸工具名', () => {
    const mutateNoPath = new FactTimelineBuilder();
    mutateNoPath.prompt('修改代码');
    mutateNoPath.facts.push({
      id: 'm1',
      parentId: null,
      ts: TS + 1_000,
      kind: 'action_started',
      callId: 'c-mut',
      tool: 'replace_file_content',
      category: 'mutate',
    });
    const mutateTurn = projectTurns(mutateNoPath.facts, 'executing_tool')[0]!;
    expect(mutateTurn.currentStepLabel).toBe('正在修改代码');
    expect(mutateTurn.currentStepLabel).not.toContain('正在修改 文件');

    const inspectNoPath = new FactTimelineBuilder();
    inspectNoPath.prompt('检索代码');
    inspectNoPath.facts.push({
      id: 'i1',
      parentId: null,
      ts: TS + 1_000,
      kind: 'action_started',
      callId: 'c-ins',
      tool: 'batch_search',
      category: 'inspect',
    });
    const inspectTurn = projectTurns(inspectNoPath.facts, 'executing_tool')[0]!;
    expect(inspectTurn.currentStepLabel).toBe('正在检索代码');
    expect(inspectTurn.currentStepLabel).not.toContain('正在阅读 文件');

    const mcpOther = new FactTimelineBuilder();
    mcpOther.prompt('执行检查');
    mcpOther.facts.push({
      id: 'o1',
      parentId: null,
      ts: TS + 1_000,
      kind: 'action_started',
      callId: 'c-mcp',
      tool: 'mcp_agy-fast_fast_run_checks',
      category: 'other',
    });
    const mcpTurn = projectTurns(mcpOther.facts, 'executing_tool')[0]!;
    expect(mcpTurn.currentStepLabel).toBe('正在执行校验命令');
    expect(mcpTurn.currentStepLabel).not.toContain('mcp_agy-fast_fast_run_checks');

    const unknownMcp = new FactTimelineBuilder();
    unknownMcp.prompt('查外部单据');
    unknownMcp.facts.push({
      id: 'o2',
      parentId: null,
      ts: TS + 1_000,
      kind: 'action_started',
      callId: 'c-unk',
      tool: 'mcp_github_get_issue',
      category: 'other',
    });
    const unkTurn = projectTurns(unknownMcp.facts, 'executing_tool')[0]!;
    expect(unkTurn.currentStepLabel).toBe('正在调用 get issue');
    expect(unkTurn.currentStepLabel).not.toContain('mcp_github_');

    // 完成态无 targetPath 时：inspect -> 检索代码，mutate -> 修改代码
    const finishedNoPath = new FactTimelineBuilder();
    finishedNoPath.prompt('完成无路径步骤');
    finishedNoPath.facts.push(
      {
        id: 'fi-1',
        parentId: null,
        ts: TS + 1_000,
        kind: 'action_started',
        callId: 'c-fi-1',
        tool: 'batch_search',
        category: 'inspect',
      },
      {
        id: 'fi-2',
        parentId: 'fi-1',
        ts: TS + 2_000,
        kind: 'action_finished',
        callId: 'c-fi-1',
        tool: 'batch_search',
        isError: false,
      },
    );
    finishedNoPath.lifecycle('idle');
    const finishedInspectTurn = projectTurns(finishedNoPath.facts)[0]!;
    expect(finishedInspectTurn.timeline![0]!.label).toBe('检索代码');
    expect(finishedInspectTurn.timeline![0]!.label).not.toContain('阅读 文件');

    const finishedMutateNoPath = new FactTimelineBuilder();
    finishedMutateNoPath.prompt('修改无路径');
    finishedMutateNoPath.facts.push(
      {
        id: 'fm-1',
        parentId: null,
        ts: TS + 1_000,
        kind: 'action_started',
        callId: 'c-fm-1',
        tool: 'replace_file_content',
        category: 'mutate',
      },
      {
        id: 'fm-2',
        parentId: 'fm-1',
        ts: TS + 2_000,
        kind: 'action_finished',
        callId: 'c-fm-1',
        tool: 'replace_file_content',
        isError: false,
      },
    );
    finishedMutateNoPath.lifecycle('idle');
    const finishedMutateTurn = projectTurns(finishedMutateNoPath.facts)[0]!;
    expect(finishedMutateTurn.timeline![0]!.label).toBe('修改代码');
    expect(finishedMutateTurn.timeline![0]!.label).not.toContain('修改 文件');
  });
});

describe('buildWorkspaceSummaries · 关键节点 / 代码改动透传与告警横幅', () => {
  const TIMELINE = [
    {
      id: 's1',
      ts: TS,
      kind: 'edit' as const,
      label: '修改 work-wave.ts (+10/-2)',
      detail: 'buildParallelWave',
      status: 'ok' as const,
      count: 2,
    },
    {
      id: 's2',
      ts: TS + 1_000,
      kind: 'verify' as const,
      label: 'npm test',
      detail: 'TS2339: Property x does not exist',
      status: 'fail' as const,
      count: 3,
    },
  ];

  function makeLiveSession(overrides: Partial<WorkWaveSessionInput> = {}, turnOverrides: Partial<TurnProjection> = {}) {
    return makeSession({
      sessionId: 'sess-live',
      liveState: 'executing_tool',
      lastActivityAt: TS + 120_000,
      ...overrides,
      projection: makeProjection({
        sessionId: 'sess-live',
        lifecycleState: 'executing_tool',
        ...(overrides.projection ?? {}),
        turns: [
          makeTurn({
            userPrompt: '把波次卡片换成关键节点流',
            isRunning: true,
            endedAt: undefined,
            timeline: TIMELINE,
            codeChanges: [
              {
                path: 'src/domain/work-wave.ts',
                addedLines: 10,
                removedLines: 2,
                symbols: ['buildParallelWave'],
                editCount: 2,
              },
              {
                path: '/tmp/h1_ov.png',
                addedLines: 400,
                removedLines: 0,
                symbols: [],
                editCount: 1,
              },
            ],
            subagents: [
              {
                id: 'sa-1',
                name: 'reviewer',
                taskSnippet: '审查领域层',
                status: 'running',
                startedAt: TS + 2_000,
              },
            ],
            currentStepStartedAt: TS + 2_000,
            currentStepLabel: '正在等待子任务 reviewer',
            touchedFiles: ['src/domain/work-wave.ts', '/tmp/h1_ov.png'],
            inspectedFiles: ['src/domain/types.ts', '/var/folders/xy/T/a.png'],
            ...turnOverrides,
          }),
        ],
      }),
    });
  }

  it('单轮卡片透传 timeline / codeChanges / subagents / 当前步骤，并过滤噪音文件', () => {
    const workspace = buildWorkspaceSummaries([makeLiveSession()])[0]!;
    const wave = workspace.waves[0]!;

    expect(wave.timeline).toEqual(TIMELINE);
    expect(wave.codeChanges).toHaveLength(1);
    expect(wave.codeChanges![0]!.path).toBe('src/domain/work-wave.ts');
    expect(wave.codeChanges![0]!.addedLines).toBe(10);
    expect(wave.subagents).toHaveLength(1);
    expect(wave.subagents![0]!.status).toBe('running');
    expect(wave.currentStepLabel).toBe('正在等待子任务 reviewer');
    expect(wave.currentStepStartedAt).toBe(TS + 2_000);
    // 临时截图 / 缓存不污染文件展开列表。
    expect(wave.touchedFiles).toEqual(['src/domain/work-wave.ts']);
    expect(wave.inspectedFiles).toEqual(['src/domain/types.ts']);
    expect(wave.activeAlertBanner).toBeUndefined();
  });

  it('未解决红色 error_loop 生成一句极简横幅，并冒泡到工作区', () => {
    const session = makeLiveSession(
      {
        projection: makeProjection({
          sessionId: 'sess-live',
          lifecycleState: 'executing_tool',
          alerts: [
            makeAlert({
              code: 'error_loop',
              metricValue: 3,
              detail: '同一错误指纹连续出现 3 次',
            }),
          ],
        }),
      },
      { episodeIds: ['ep-1'] },
    );

    const workspace = buildWorkspaceSummaries([session])[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.activeAlertBanner).toBe('连续报错 3 次：TS2339: Property x does not exist');
    expect(workspace.activeAlertBanner).toBe(wave.activeAlertBanner);
  });

  it('启发式告警（file_churn / duplicate_read / scope_drift / unverified_mutation_streak）全部静默', () => {
    const heuristics = [
      'file_churn',
      'duplicate_read',
      'scope_drift',
      'unverified_mutation_streak',
    ] as const;
    for (const code of heuristics) {
      const session = makeLiveSession(
        {
          projection: makeProjection({
            sessionId: 'sess-live',
            lifecycleState: 'executing_tool',
            alerts: [makeAlert({ code, metricValue: 10 })],
          }),
        },
        { episodeIds: ['ep-1'], activeAlertCount: 1 },
      );

      const workspace = buildWorkspaceSummaries([session])[0]!;
      const wave = workspace.waves[0]!;
      // 不亮灯、不冒泡、不弹纠偏卡。
      expect(wave.activeAlertBanner).toBeUndefined();
      expect(workspace.activeAlertBanner).toBeUndefined();
      expect(wave.steeringGuidance).toBeUndefined();
      expect(workspace.steeringGuidance).toBeUndefined();
      expect(wave.health).toBe('healthy');
      expect(workspace.health).toBe('healthy');
    }
  });

  it('等待用户确认优先于红色告警', () => {
    const session = makeLiveSession(
      {
        liveState: 'waiting_user',
        projection: makeProjection({
          sessionId: 'sess-live',
          lifecycleState: 'waiting_user',
          alerts: [makeAlert({ code: 'unverified_mutation_streak', metricValue: 4 })],
        }),
      },
      { episodeIds: ['ep-1'] },
    );

    const wave = buildWorkspaceSummaries([session])[0]!.waves[0]!;
    expect(wave.activeAlertBanner).toBe('等待你确认操作');
  });

  it('stalled 时主动冒泡「可能已卡住」', () => {
    const session = makeLiveSession({
      liveState: 'stalled',
      projection: makeProjection({ sessionId: 'sess-live', lifecycleState: 'stalled' }),
    });

    const workspace = buildWorkspaceSummaries([session])[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.activeAlertBanner).toBe('当前步骤「正在等待子任务 reviewer」长时间无响应');
    expect(workspace.activeAlertBanner).toBe(wave.activeAlertBanner);
  });

  it('并行波次按 ts 合并时间线、按文件合并改动、合并 subagent', () => {
    const first = makeSession({
      sessionId: 'worker-a',
      liveState: 'executing_tool',
      lastActivityAt: TS + 120_000,
      projection: makeProjection({
        sessionId: 'worker-a',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-1',
            isRunning: true,
            endedAt: undefined,
            timeline: [
              { id: 'a1', ts: TS, kind: 'edit', label: '修改 a.ts (+1/-0)', status: 'ok' },
            ],
            codeChanges: [
              { path: 'src/a.ts', addedLines: 1, removedLines: 0, symbols: ['a'], editCount: 1 },
              { path: '/tmp/shot.png', addedLines: 9, removedLines: 0, symbols: [], editCount: 1 },
            ],
            subagents: [
              { id: 'sa-a', name: 'scout', taskSnippet: '探路', status: 'running', startedAt: TS },
            ],
            currentStepStartedAt: TS + 1_000,
            currentStepLabel: '正在修改 a.ts',
          }),
        ],
      }),
    });
    const second = makeSession({
      sessionId: 'worker-b',
      liveState: 'executing_tool',
      lastActivityAt: TS + 150_000,
      projection: makeProjection({
        sessionId: 'worker-b',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-1',
            isRunning: true,
            endedAt: undefined,
            timeline: [
              { id: 'b1', ts: TS + 30_000, kind: 'verify', label: 'vitest', status: 'ok' },
            ],
            codeChanges: [
              { path: 'src/a.ts', addedLines: 2, removedLines: 0, symbols: ['b'], editCount: 1 },
            ],
            subagents: [
              { id: 'sa-b', name: 'reviewer', taskSnippet: '审查', status: 'done', startedAt: TS + 2_000 },
            ],
            currentStepStartedAt: TS + 40_000,
            currentStepLabel: '正在运行 vitest',
          }),
        ],
      }),
    });

    const workspace = buildWorkspaceSummaries([first, second])[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.timeline!.map((step) => step.label)).toEqual([
      '修改 a.ts (+1/-0)',
      'vitest',
    ]);
    // 合并后 id 前缀会话，避免跨会话 React key 冲突。
    expect(wave.timeline![0]!.id).toContain('worker-a');
    expect(wave.codeChanges).toHaveLength(1);
    expect(wave.codeChanges![0]).toMatchObject({
      path: 'src/a.ts',
      addedLines: 3,
      removedLines: 0,
      editCount: 2,
      symbols: ['a', 'b'],
    });
    expect(wave.subagents!.map((activity) => activity.name).sort()).toEqual(['reviewer', 'scout']);
    // 当前步骤取开始时间更晚的那个 worker。
    expect(wave.currentStepLabel).toBe('正在运行 vitest');
  });

  it('主从协作波次 userPrompt 永远有值且干净，不泄漏机器上下文', () => {
    const agy = makeAgySession({
      headline: '',
      lastActivityAt: TS + 600_000,
      projection: makeProjection({
        sessionId: 'agy-main',
        agentType: AGY,
        turns: [
          makeTurn({
            id: 'agy-t1',
            turnIndex: 0,
            startedAt: TS,
            endedAt: TS + 600_000,
            actionCount: 2,
            userPrompt: '<CONTEXT_SUMMARY>一堆历史</CONTEXT_SUMMARY>',
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([
      agy,
      makePiSession('pi-solo', { startedAt: TS + 60_000, endedAt: TS + 300_000 }, { parentSessionId: 'agy-main' }),
    ])[0]!.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.userPrompt.length).toBeGreaterThan(0);
    expect(wave.userPrompt).not.toContain('CONTEXT_SUMMARY');
  });
});

// ============================================================================
// v0.8 焦点减噪：告警/纠偏只绑「当前运行中的这一轮」
// ============================================================================

const LIVE_FAIL_TIMELINE: readonly TurnTimelineStep[] = [
  {
    id: 'live-1',
    ts: TS + 1_000,
    kind: 'verify',
    label: 'npm test',
    detail: 'TS2339: Property x does not exist',
    status: 'fail',
    count: 3,
  },
];

describe('buildWorkspaceSummaries · v0.8 焦点减噪（纠偏卡只绑当前运行轮次）', () => {
  function runningSession(
    alerts: readonly RuleAlert[],
    liveState: LifecycleState = 'executing_tool',
    turnOverrides: Partial<TurnProjection> = {},
    projectionOverrides: Partial<SessionProjection> = {},
  ): WorkWaveSessionInput {
    return makeSession({
      sessionId: 'sess-live',
      liveState,
      lastActivityAt: TS + 120_000,
      projection: makeProjection({
        sessionId: 'sess-live',
        lifecycleState: liveState,
        alerts,
        ...projectionOverrides,
        turns: [
          makeTurn({
            userPrompt: '把波次卡片换成关键节点流',
            isRunning: true,
            endedAt: undefined,
            episodeIds: ['ep-1'],
            timeline: LIVE_FAIL_TIMELINE,
            currentStepStartedAt: TS + 2_000,
            currentStepLabel: '正在等待子任务 reviewer',
            ...turnOverrides,
          }),
        ],
      }),
    });
  }

  it('运行轮次命中未解决 error_loop：给针对本轮的重试导向纠偏卡', () => {
    const session = runningSession([makeAlert({ code: 'error_loop', metricValue: 3 })]);

    const workspace = buildWorkspaceSummaries([session])[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.isRunning).toBe(true);
    expect(wave.health).toBe('alert');
    expect(wave.workers[0]!.steeringGuidance).toEqual(wave.steeringGuidance);

    const guidance = wave.steeringGuidance;
    expect(guidance?.decision).toBe('intervene');
    expect(guidance?.headline).toBe('同一报错连续重试 3 次');
    expect(guidance?.detail).toContain('TS2339: Property x does not exist');
    expect(guidance?.steeringPrompt).toContain('不要再按原思路重试');
    expect(guidance?.alertCodes).toEqual(['error_loop']);
    expect(wave.activeAlertBanner).toBe('连续报错 3 次：TS2339: Property x does not exist');
    expect(workspace.steeringGuidance).toEqual(guidance);
  });

  it('stalled：纠偏卡点名卡住的步骤，并给「汇报进度 / 中止卡住命令」指令', () => {
    const session = runningSession([], 'stalled');

    const wave = buildWorkspaceSummaries([session])[0]!.waves[0]!;
    expect(wave.steeringGuidance?.headline).toBe('当前步骤长时间无响应');
    expect(wave.steeringGuidance?.detail).toContain('正在等待子任务 reviewer');
    expect(wave.steeringGuidance?.steeringPrompt).toContain('中止');
    expect(wave.activeAlertBanner).toBe('当前步骤「正在等待子任务 reviewer」长时间无响应');
  });

  it('waiting_user：纠偏卡提示切回终端 / 对话确认', () => {
    const session = runningSession([], 'waiting_user');

    const wave = buildWorkspaceSummaries([session])[0]!.waves[0]!;
    expect(wave.steeringGuidance?.headline).toBe('等待你确认操作');
    expect(wave.steeringGuidance?.detail).toContain('确认');
    expect(wave.activeAlertBanner).toBe('等待你确认操作');
  });

  it('已结束的波次不挂纠偏卡 / 告警横幅，health 回归 healthy', () => {
    const session = makeSession({
      sessionId: 'sess-done',
      liveState: 'idle',
      projection: makeProjection({
        sessionId: 'sess-done',
        lifecycleState: 'idle',
        alerts: [makeAlert({ code: 'error_loop' })],
        turns: [makeTurn({ isRunning: false, timeline: LIVE_FAIL_TIMELINE })],
      }),
    });

    const workspace = buildWorkspaceSummaries([session])[0]!;
    const wave = workspace.waves[0]!;
    expect(wave.isRunning).toBe(false);
    expect(wave.steeringGuidance).toBeUndefined();
    expect(wave.activeAlertBanner).toBeUndefined();
    expect(wave.health).toBe('healthy');
    expect(workspace.steeringGuidance).toBeUndefined();
    expect(workspace.activeAlertBanner).toBeUndefined();
    expect(workspace.health).toBe('healthy');
  });

  it('绝不透传整场会话级 steeringGuidance（昨天的告警不能挂到今天这轮）', () => {
    const session = runningSession(
      [makeAlert({ code: 'duplicate_read', episodeId: 'ep-13' })],
      'executing_tool',
      { episodeIds: ['ep-33'] },
      {
        steeringGuidance: {
          decision: 'intervene',
          headline: '重复读取同一文件',
          detail: '第 13 轮里同一处内容被重复读取 5 次',
          recommendedAction: '观察',
          alertCodes: ['duplicate_read'],
        },
      },
    );

    const wave = buildWorkspaceSummaries([session])[0]!.waves[0]!;
    expect(wave.isRunning).toBe(true);
    expect(wave.steeringGuidance).toBeUndefined();
    expect(wave.activeAlertBanner).toBeUndefined();
  });
});

// ============================================================================
// v0.8 顶部工作区收口：空目录过滤 / 空闲窗口 / 数量上限
// ============================================================================

describe('buildWorkspaceSummaries · v0.8 顶部工作区收口', () => {
  it('filterUnknownWorkspaces 过滤空 cwd 与 unknown 项目，默认不过滤', () => {
    const known = makeSession({
      sessionId: 'known',
      cwd: CWD,
      projectName: 'agent-pulse',
      projection: makeProjection({ turns: [makeTurn()] }),
    });
    const noCwd = makeSession({ sessionId: 'no-cwd', cwd: '   ', projectName: 'unknown' });
    const unknownName = makeSession({
      sessionId: 'unknown-name',
      cwd: '/Users/dev/nowhere',
      projectName: 'unknown',
    });

    expect(buildWorkspaceSummaries([known, noCwd, unknownName])).toHaveLength(3);
    const filtered = buildWorkspaceSummaries([known, noCwd, unknownName], {
      filterUnknownWorkspaces: true,
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.id).toBe(CWD);
  });

  it('filterUnknownWorkspaces 过滤零轮次零事实非忙碌空壳会话，但保留忙碌、有轮次、有告警或等待确认的会话', () => {
    const homeShells = Array.from({ length: 5 }, (_, index) =>
      makeSession({
        sessionId: `home-shell-${index}`,
        agentType: 'claude-code',
        cwd: '/Users/qianyuchen',
        projectName: '~ 主目录',
        liveState: 'idle',
        headline: '空闲 · 等待指令',
        lastActivityAt: TS + index * 1_000,
      }),
    );
    const busyZeroTurn = makeSession({
      sessionId: 'busy-zero',
      cwd: '/w/busy-zero',
      projectName: 'busy-zero',
      liveState: 'thinking',
      headline: '思考中 · 尚未产生动作',
    });
    const alertZeroTurn = makeSession({
      sessionId: 'alert-zero',
      cwd: '/w/alert-zero',
      projectName: 'alert-zero',
      liveState: 'idle',
      headline: '空闲 · 等待指令',
      projection: makeProjection({
        alerts: [
          {
            id: 'a1',
            code: 'error_loop',
            severity: 'alert',
            episodeId: 'ep-1',
            title: '报错',
            detail: 'detail',
            factIds: ['f1'],
            metricValue: 3,
            threshold: 3,
            detectedAt: TS,
            resolved: false,
          },
        ],
      }),
    });
    const waitingZeroTurn = makeSession({
      sessionId: 'wait-zero',
      cwd: '/w/wait-zero',
      projectName: 'wait-zero',
      liveState: 'idle',
      waitingPrompt: '允许运行吗？',
      headline: '空闲 · 等待指令',
    });

    const filtered = buildWorkspaceSummaries(
      [...homeShells, busyZeroTurn, alertZeroTurn, waitingZeroTurn],
      { filterUnknownWorkspaces: true },
    );
    expect(filtered.map((ws) => ws.id).sort()).toEqual([
      '/w/alert-zero',
      '/w/busy-zero',
      '/w/wait-zero',
    ]);
  });

  it('空闲窗口外的会话被丢弃，忙碌工作区无论多久都保留', () => {
    const busyOld = makeSession({
      sessionId: 'busy-old',
      cwd: '/w/busy',
      liveState: 'executing_tool',
      lastActivityAt: TS,
    });
    const idleFresh = makeSession({
      sessionId: 'idle-fresh',
      cwd: '/w/fresh',
      lastActivityAt: TS + 60_000,
    });
    const idleStale = makeSession({
      sessionId: 'idle-stale',
      cwd: '/w/stale',
      lastActivityAt: TS + 60_000,
    });

    const workspaces = buildWorkspaceSummaries([busyOld, idleFresh, idleStale], {
      nowMs: TS + 3 * 60 * 60 * 1000,
    });
    expect(workspaces.map((workspace) => workspace.id)).toEqual(['/w/busy']);
  });

  it('超过 maxWorkspaces 时按「忙碌优先 → 最近活动降序」截断，忙碌项不裁剪', () => {
    const sessions = [
      makeSession({ sessionId: 'b1', cwd: '/w/b1', liveState: 'executing_tool', lastActivityAt: TS + 10 }),
      makeSession({ sessionId: 'b2', cwd: '/w/b2', liveState: 'thinking', lastActivityAt: TS + 9 }),
      makeSession({ sessionId: 'i1', cwd: '/w/i1', lastActivityAt: TS + 100 }),
      makeSession({ sessionId: 'i2', cwd: '/w/i2', lastActivityAt: TS + 90 }),
      makeSession({ sessionId: 'i3', cwd: '/w/i3', lastActivityAt: TS + 80 }),
    ];

    const workspaces = buildWorkspaceSummaries(sessions, { nowMs: TS + 1_000, maxWorkspaces: 3 });
    expect(workspaces.map((workspace) => workspace.id)).toEqual(['/w/b1', '/w/b2', '/w/i1']);
  });

  it('忙碌工作区超过上限时全部保留（不裁剪忙碌项）', () => {
    const sessions = [
      makeSession({ sessionId: 'b1', cwd: '/w/b1', liveState: 'executing_tool', lastActivityAt: TS + 10 }),
      makeSession({ sessionId: 'b2', cwd: '/w/b2', liveState: 'thinking', lastActivityAt: TS + 9 }),
      makeSession({ sessionId: 'b3', cwd: '/w/b3', liveState: 'waiting_user', lastActivityAt: TS + 8 }),
      makeSession({ sessionId: 'i1', cwd: '/w/i1', lastActivityAt: TS + 100 }),
    ];

    const workspaces = buildWorkspaceSummaries(sessions, { nowMs: TS + 1_000, maxWorkspaces: 2 });
    expect(workspaces.map((workspace) => workspace.id)).toEqual(['/w/b1', '/w/b2', '/w/b3']);
  });

  it('默认（或 maxWorkspaces = 0 不限）时，即便运行中与钉住占满 4 个，留存窗口内刚完成的任务仍完整保留', () => {
    const sessions = [
      makeSession({ sessionId: 'b1', cwd: '/w/b1', liveState: 'executing_tool', lastActivityAt: TS + 10 }),
      makeSession({ sessionId: 'b2', cwd: '/w/b2', liveState: 'thinking', lastActivityAt: TS + 9 }),
      makeSession({ sessionId: 'p1', cwd: '/w/p1', lastActivityAt: TS + 5 }),
      makeSession({ sessionId: 'p2', cwd: '/w/p2', lastActivityAt: TS + 4 }),
      makeSession({ sessionId: 'glance', cwd: '/w/glance', lastActivityAt: TS + 500 }),
    ];

    const defaultKept = buildWorkspaceSummaries(sessions, {
      nowMs: TS + 1_000,
      idleWindowMs: 60 * 60 * 1000,
      pinnedWorkspaceIds: new Set(['/w/p1', '/w/p2']),
    });
    expect(defaultKept.map((workspace) => workspace.id)).toContain('/w/glance');
    expect(defaultKept).toHaveLength(5);

    const explicitUnlimited = buildWorkspaceSummaries(sessions, {
      nowMs: TS + 1_000,
      idleWindowMs: 60 * 60 * 1000,
      maxWorkspaces: 0,
      pinnedWorkspaceIds: new Set(['/w/p1', '/w/p2']),
    });
    expect(explicitUnlimited.map((workspace) => workspace.id)).toContain('/w/glance');
    expect(explicitUnlimited).toHaveLength(5);
  });

  it('全部过期且无忙碌项时保留最新 1 个有效工作区，避免顶部空白', () => {
    const newer = makeSession({ sessionId: 'stale-new', cwd: '/w/new', lastActivityAt: TS + 200 });
    const older = makeSession({ sessionId: 'stale-old', cwd: '/w/old', lastActivityAt: TS + 100 });

    const workspaces = buildWorkspaceSummaries([older, newer], {
      nowMs: TS + 5 * 60 * 60 * 1000,
    });
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]!.id).toBe('/w/new');
  });
});

// ============================================================================
// v1.0 长任务 0-Token 进度透视（TurnProjection / WorkWave）
// ============================================================================

describe('buildWorkspaceSummaries · v1.0 liveProgressNote 与 planSteps 透传', () => {
  it('并行主从波次运行中优先透传主控 liveProgressNote，回退到活跃 worker，结束后隐藏 liveProgressNote 但保留 planSteps', () => {
    const steps = [
      { title: '设计接口', status: 'done' as const },
      { title: '实现核心逻辑', status: 'in_progress' as const },
      { title: '运行测试', status: 'pending' as const },
    ];
    const agyRunning = makeSession({
      sessionId: 'agy-orch',
      agentType: 'antigravity',
      liveState: 'executing_tool',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'agy-orch',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            liveProgressNote: '主控正在协调两个子任务',
            planSteps: steps,
          }),
        ],
      }),
    });
    const piWorker = makeSession({
      sessionId: 'pi-worker-1',
      agentType: 'pi',
      parentSessionId: 'agy-orch',
      liveState: 'executing_tool',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'pi-worker-1',
        agentType: 'pi',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS + 5_000,
            endedAt: undefined,
            isRunning: true,
            liveProgressNote: '子任务正在修改文件',
          }),
        ],
      }),
    });

    const waveWithOrchNote = buildWorkspaceSummaries([agyRunning, piWorker])[0]!.waves[0]!;
    expect(waveWithOrchNote.mode).toBe('parallel_wave');
    expect(waveWithOrchNote.isRunning).toBe(true);
    expect(waveWithOrchNote.liveProgressNote).toBe('主控正在协调两个子任务');
    expect(waveWithOrchNote.planSteps).toEqual(steps);

    // 主控没有播报时回退到活跃子任务的 liveProgressNote
    const agyWithoutNote = {
      ...agyRunning,
      projection: {
        ...agyRunning.projection,
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            planSteps: steps,
          }),
        ],
      },
    };
    const waveFallback = buildWorkspaceSummaries([agyWithoutNote, piWorker])[0]!.waves[0]!;
    expect(waveFallback.liveProgressNote).toBe('子任务正在修改文件');

    // 波次结束后：不再展示 liveProgressNote，但仍保留 planSteps
    const agyDone = makeSession({
      sessionId: 'agy-orch',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 90_000,
      projection: makeProjection({
        sessionId: 'agy-orch',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS,
            endedAt: TS + 90_000,
            isRunning: false,
            liveProgressNote: '最终总结',
            planSteps: steps,
          }),
        ],
      }),
    });
    const piDone = makeSession({
      sessionId: 'pi-worker-1',
      agentType: 'pi',
      parentSessionId: 'agy-orch',
      liveState: 'idle',
      lastActivityAt: TS + 80_000,
      projection: makeProjection({
        sessionId: 'pi-worker-1',
        agentType: 'pi',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS + 5_000,
            endedAt: TS + 80_000,
            isRunning: false,
            liveProgressNote: '子任务完成',
          }),
        ],
      }),
    });
    const doneWave = buildWorkspaceSummaries([agyDone, piDone])[0]!.waves[0]!;
    expect(doneWave.isRunning).toBe(false);
    expect(doneWave.liveProgressNote).toBeUndefined();
    expect(doneWave.planSteps).toEqual(steps);
  });
});

// ============================================================================
// v1.1 交付质检单 & 分级护栏集成
// ============================================================================

describe('buildWorkspaceSummaries · v1.1 交付质检单与分级护栏', () => {
  it('红灯护栏同时点亮 activeGuardrail（alert）与 activeAlertBanner；黄灯 unverified_burst 仅设 watch 不弹出横幅', () => {
    const redSession = makeSession({
      sessionId: 'sess-red',
      liveState: 'executing_tool',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'sess-red',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-1',
            isRunning: true,
            endedAt: undefined,
            activeGuardrail: {
              code: 'explicit_scope_drift',
              severity: 'red',
              proactiveBanner: true,
              reason: '疑似越界改动：修改了范围外文件 types.ts',
              steeringPrompt: '请还原范围外改动',
            },
          }),
        ],
      }),
    });

    const redWorkspace = buildWorkspaceSummaries([redSession])[0]!;
    const redWave = redWorkspace.waves[0]!;
    expect(redWave.activeGuardrail?.code).toBe('explicit_scope_drift');
    expect(redWave.activeAlertBanner).toBe('疑似越界改动：修改了范围外文件 types.ts');
    expect(redWorkspace.activeAlertBanner).toBe('疑似越界改动：修改了范围外文件 types.ts');
    expect(redWave.health).toBe('alert');
    expect(redWorkspace.health).toBe('alert');

    const amberSession = makeSession({
      sessionId: 'sess-amber',
      liveState: 'executing_tool',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'sess-amber',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-1',
            isRunning: true,
            endedAt: undefined,
            activeGuardrail: {
              code: 'unverified_burst',
              severity: 'amber',
              proactiveBanner: false,
              reason: '已连续修改 5 个源码文件尚未运行校验',
              steeringPrompt: '建议先运行一次编译或测试',
            },
          }),
        ],
      }),
    });

    const amberWorkspace = buildWorkspaceSummaries([amberSession])[0]!;
    const amberWave = amberWorkspace.waves[0]!;
    expect(amberWave.activeGuardrail?.code).toBe('unverified_burst');
    expect(amberWave.activeGuardrail?.severity).toBe('amber');
    expect(amberWave.health).toBe('watch');
    expect(amberWorkspace.health).toBe('watch');
    // 黄灯护栏严禁弹出收起态横幅
    expect(amberWave.activeAlertBanner).toBeUndefined();
    expect(amberWorkspace.activeAlertBanner).toBeUndefined();
  });

  it('已结束波次透传单轮或聚合并行波次的 deliveryReceipt，并按最严结论定级 health', () => {
    const doneSingle = makeSession({
      sessionId: 'sess-receipt',
      liveState: 'idle',
      projection: makeProjection({
        sessionId: 'sess-receipt',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            isRunning: false,
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 3 文件 · Swift 测试 45/45 通过',
              mutatedSourceFiles: 3,
            },
          }),
        ],
      }),
    });
    const singleWave = buildWorkspaceSummaries([doneSingle])[0]!.waves[0]!;
    expect(singleWave.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(singleWave.deliveryReceipt?.summary).toBe('改 3 文件 · Swift 测试 45/45 通过');
    expect(singleWave.health).toBe('healthy');
    expect(singleWave.activeGuardrail).toBeUndefined();

    // 并行波次：1 个通过 + 1 个验证后又改未重测 -> 合并为 unverified_mutation 且保留补测 prompt
    const w1 = makeSession({
      sessionId: 'w1',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'w1',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS,
            endedAt: TS + 50_000,
            touchedFiles: ['src/a.ts', 'src/b.ts'],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 2 文件 · 测试 8 项通过',
              mutatedSourceFiles: 2,
            },
          }),
        ],
      }),
    });
    const w2 = makeSession({
      sessionId: 'w2',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'w2',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS + 5_000,
            endedAt: TS + 60_000,
            touchedFiles: ['src/c.ts'],
            deliveryReceipt: {
              verdict: 'unverified_mutation',
              summary: '改 1 文件 · 末次改动后未跑编译/测试',
              mutatedSourceFiles: 1,
              followUpPrompt: '请补跑 src/c.ts 对应测试',
            },
          }),
        ],
      }),
    });
    const parallelWave = buildWorkspaceSummaries([w1, w2])[0]!.waves[0]!;
    expect(parallelWave.mode).toBe('parallel_wave');
    expect(parallelWave.deliveryReceipt?.verdict).toBe('unverified_mutation');
    expect(parallelWave.deliveryReceipt?.mutatedSourceFiles).toBe(3);
    expect(parallelWave.deliveryReceipt?.summary).toBe('改 3 文件 · 末次改动后未跑编译/测试');
    expect(parallelWave.deliveryReceipt?.followUpPrompt).toBe('请补跑 src/c.ts 对应测试');
    expect(parallelWave.health).toBe('watch');
  });
});

// ============================================================================
// AGY Hydrogen 子任务嵌套 & 英文子任务标题净化
// ============================================================================

describe('buildWorkspaceSummaries · AGY Hydrogen 子任务嵌套与标题净化', () => {
  it('AGY 主控暂停等子任务（idle）+ 2 个运行中 AGY 子会话 → 1 个运行中的主从波次，不折叠进历史', () => {
    const planSteps = [
      { title: '排查波次折叠', status: 'done' as const },
      { title: '修复父子嵌套', status: 'in_progress' as const },
      { title: '运行全量单测', status: 'pending' as const },
    ];
    const parent = makeAgySession({
      sessionId: 'agy-parent',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 20_000,
      projection: makeProjection({
        sessionId: 'agy-parent',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            turnIndex: 0,
            startedAt: TS,
            endedAt: TS + 10_000,
            isRunning: false,
            actionCount: 0,
            userPrompt: '修复 3 个高优后端 UX Bug',
            planSteps,
          }),
        ],
      }),
    });

    const child1 = makeAgySession({
      sessionId: 'agy-child-1',
      agentType: 'antigravity',
      parentSessionId: 'agy-parent',
      liveState: 'executing_tool',
      lastActivityAt: TS + 90_000,
      headline: '⚠ 同区间重复读取 (11/3)',
      projection: makeProjection({
        sessionId: 'agy-child-1',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'c1-t1',
            startedAt: TS + 25_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 4,
            userPrompt:
              'You are implementing **WorkWave Parent Nesting** in `/Users/dev/agent-pulse`.\n\n## Rules\n- Keep domain pure',
          }),
        ],
      }),
    });

    const child2 = makeAgySession({
      sessionId: 'agy-child-2',
      agentType: 'antigravity',
      parentSessionId: 'agy-parent',
      liveState: 'thinking',
      lastActivityAt: TS + 100_000,
      headline: '⚠ 连续修改无实证 (8/6)',
      projection: makeProjection({
        sessionId: 'agy-child-2',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'c2-t1',
            startedAt: TS + 30_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            liveProgressNote: '正在修复 agy-hook.ts 项目名解析',
            userPrompt: '<CONTEXT_SUMMARY>internal</CONTEXT_SUMMARY>',
          }),
        ],
      }),
    });

    const workspace = buildWorkspaceSummaries([parent, child1, child2])[0]!;
    expect(workspace.isBusy).toBe(true);
    expect(workspace.activeWorkerCount).toBe(2);
    expect(workspace.waves).toHaveLength(1);

    const wave = workspace.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.isRunning).toBe(true);
    expect(wave.endedAt).toBeUndefined();
    expect(wave.primarySessionId).toBe('agy-parent');
    expect(wave.userPrompt).toBe('修复 3 个高优后端 UX Bug');
    expect(wave.planSteps).toEqual(planSteps);
    expect(wave.runningWorkerCount).toBe(2);
    expect(wave.totalWorkerCount).toBe(2);

    expect(wave.workers).toHaveLength(3);
    expect(wave.workers[0]!.sessionId).toBe('agy-parent');
    expect(wave.workers[0]!.role).toBe('orchestrator');
    expect(wave.workers.slice(1).map((w) => w.role)).toEqual(['worker', 'worker']);

    const w1 = wave.workers.find((w) => w.sessionId === 'agy-child-1')!;
    const w2 = wave.workers.find((w) => w.sessionId === 'agy-child-2')!;
    expect(w1.promptSnippet).toBe('WorkWave Parent Nesting');
    expect(w2.promptSnippet).toBe('正在修复 agy-hook.ts 项目名解析');
    // 绝不透出 ⚠ (N/M) 告警比值串
    expect(w1.promptSnippet).not.toContain('⚠');
    expect(w2.promptSnippet).not.toContain('⚠');
    expect(workspace.headline).not.toContain('⚠');
  });

  it('父会话不在快照窗口时，AGY 子会话优雅降级为独立波次，不报错且不被无关主控误吞', () => {
    const unrelatedParent = makeAgySession({
      sessionId: 'agy-other',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'agy-other',
        agentType: 'antigravity',
        turns: [
          makeTurn({
            id: 'other-t1',
            startedAt: TS,
            endedAt: TS + 50_000,
            userPrompt: '别的任务',
          }),
        ],
      }),
    });
    const orphanChild = makeAgySession({
      sessionId: 'agy-orphan',
      agentType: 'antigravity',
      parentSessionId: 'agy-missing-parent',
      liveState: 'executing_tool',
      lastActivityAt: TS + 30_000,
      headline: '⚠ 同区间重复读取 (11/3)',
      projection: makeProjection({
        sessionId: 'agy-orphan',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'orphan-t1',
            startedAt: TS + 10_000,
            endedAt: undefined,
            isRunning: true,
            dominantPhase: 'mutating',
            userPrompt: '',
          }),
        ],
      }),
    });

    const workspace = buildWorkspaceSummaries([unrelatedParent, orphanChild])[0]!;
    expect(workspace.waves).toHaveLength(2);
    const orphanWave = workspace.waves.find((w) => w.primarySessionId === 'agy-orphan')!;
    expect(orphanWave).toBeDefined();
    expect(orphanWave.isRunning).toBe(true);
    expect(orphanWave.workers[0]!.promptSnippet).toBe('修改实现');
    expect(orphanWave.userPrompt).not.toContain('11/3');
  });

  it('cleanPromptText 对英文子 agent 模板提取干净标题', () => {
    const p1 =
      'You are fixing 3 high-priority backend UX bugs in `/Users/dev/work/agentBuild`.\n\n## Strict File Ownership & Redlines\n- **Allowed to edit**: `src/**`';
    expect(cleanPromptText(p1)).toBe('Fixing 3 high-priority backend UX bugs');

    const p2 =
      'You are a focused implementation worker.\n\nImplement **AGY Hook Project Name** in `src/app/agy-hook.ts`.';
    expect(cleanPromptText(p2)).toBe('AGY Hook Project Name');
  });

  it('cleanPromptText 剥离 Pi <skill> 展开块与 <system-reminder>，保留真实用户输入', () => {
    const expanded =
      '<skill name="rkn" location="/Users/dev/.pi/skills/rkn/SKILL.md">\n# rkn 语法规范\n很多正文…\n</skill>\n\n中转打包的方案创建学城文档。';
    expect(cleanPromptText(expanded)).toBe('中转打包的方案创建学城文档。');

    const bare = '<skill name="rkn">\n# rkn 语法规范\n</skill>';
    expect(cleanPromptText(bare)).toBe('使用技能 rkn');

    const truncated = '<skill name="rkn" location="/tmp/SKILL.md">\n# 未闭合的截断正文';
    expect(cleanPromptText(truncated)).toBe('使用技能 rkn');

    const withReminder = '<system-reminder>internal note</system-reminder>\n帮我修这个单测';
    expect(cleanPromptText(withReminder)).toBe('帮我修这个单测');
  });

  it('cleanPromptText 剥离 Swarm 样板标题与 read_board 内部指令，保留真实任务句', () => {
    const swarmBrief = [
      'You are an implementation worker in `/Users/qianyuchen/work/agentBuild`.',
      '',
      '## Context & References',
      'Read board message #4 (`read_board{seqs:[4]}`) for the full audit of B1 in `LlmSettingsView.swift`.',
      'The user confirmed fixing the inverted switch polarity in 「AI 模型与用途设置 → 单条经验复核与改写」 by replacing `.isOff` binding.',
      '',
      '## Strict File Ownership',
      '- `macos/Sources/LlmSettingsView.swift`',
    ].join('\n');
    const cleaned = cleanPromptText(swarmBrief);
    expect(cleaned).not.toContain('Context & References');
    expect(cleaned).not.toContain('read_board');
    expect(cleaned).not.toContain('Read board message');
    expect(cleaned).toContain('The user confirmed fixing the inverted switch polarity');

    const headlessWithOnlyDirective = [
      '## Context & References',
      'Read board message #4 (`read_board{seqs:[4]}`) for the full audit of B1 in `LlmSettingsView.swift`.',
    ].join('\n');
    const cleanedDirectiveOnly = cleanPromptText(headlessWithOnlyDirective);
    expect(cleanedDirectiveOnly).not.toContain('Context & References');
    expect(cleanedDirectiveOnly).not.toContain('read_board');
    expect(cleanedDirectiveOnly).not.toContain('Read board message');
    expect(cleanedDirectiveOnly).toContain('full audit of B1');

    const inlineDirective =
      '## Context\nRead board message #12 (`read_board{seqs:[12]}`) for context. Fix the inverted switch polarity in LlmSettingsView.swift.';
    expect(cleanPromptText(inlineDirective)).toBe(
      'Fix the inverted switch polarity in LlmSettingsView.swift.',
    );

    const longSwarmBrief = `${swarmBrief}\n\n${'Additional constraints. '.repeat(30)}`;
    const cleanedLong = cleanPromptText(longSwarmBrief);
    expect(cleanedLong).not.toContain('Context & References');
    expect(cleanedLong).not.toContain('read_board');
    expect(cleanedLong).toContain('The user confirmed fixing the inverted switch polarity');
  });

  it('长生命周期多轮 Pi 会话跨小时恢复时，不与空闲期间已结束的无关会话误并为 parallel_wave', () => {
    const t1145 = TS;
    const t1357 = TS + 132 * 60 * 1000;
    const t1403 = t1357 + 6 * 60 * 1000;
    const t1452 = t1403 + 49 * 60 * 1000;

    const longSession = makeSession({
      sessionId: 'pi-long',
      agentType: 'pi',
      cwd: '/Users/dev/train-server-reclone',
      projectName: 'train-server-reclone',
      liveState: 'thinking',
      lastActivityAt: t1452 + 29_000,
      projection: makeProjection({
        sessionId: 'pi-long',
        agentType: 'pi',
        cwd: '/Users/dev/train-server-reclone',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 't-old',
            turnIndex: 0,
            userPrompt: '便捷购票调研',
            startedAt: t1145,
            endedAt: t1145 + 60_000,
            isRunning: false,
          }),
          makeTurn({
            id: 't-new',
            turnIndex: 1,
            userPrompt: '<skill name="rkn">\n# spec\n</skill>\n\n中转打包的方案创建学城文档。',
            startedAt: t1452,
            endedAt: undefined,
            isRunning: true,
          }),
        ],
      }),
    });

    const unrelatedOldSession = makePiSession(
      'pi-unrelated-mid',
      {
        id: 't-mid',
        turnIndex: 0,
        userPrompt: '"benefitPointRichTextByProductId": { "2593": [] }',
        startedAt: t1357,
        endedAt: t1403,
        isRunning: false,
      },
      {
        cwd: '/Users/dev/train-server-reclone',
        projectName: 'train-server-reclone',
        liveState: 'idle',
        lastActivityAt: t1403,
      },
    );

    const workspaces = buildWorkspaceSummaries([longSession, unrelatedOldSession]);
    expect(workspaces).toHaveLength(1);
    const waves = workspaces[0]!.waves;
    const runningWave = waves.find((w) => w.isRunning)!;
    expect(runningWave).toBeDefined();
    expect(runningWave.mode).toBe('single_turn');
    expect(runningWave.startedAt).toBe(t1452);
    expect(runningWave.userPrompt).toBe('中转打包的方案创建学城文档。');
    expect(waves.some((w) => w.mode === 'parallel_wave')).toBe(false);
  });
});

// ============================================================================
// SSOT 守恒律与灵动岛收起态 buildNotchPillState
// ============================================================================

describe('buildWorkspaceSummaries & buildNotchPillState · SSOT 守恒不变量', () => {
  it('lastTurn.isRunning === false 时即使残留 liveState=thinking 或 stalled，工作区与灵动岛也绝不虚胖跳动', () => {
    for (const staleState of ['thinking', 'stalled'] as const) {
      for (const actionCount of [4, 0] as const) {
        const session = makeSession({
          sessionId: `sess-${staleState}-${actionCount}`,
          agentType: 'pi',
          liveState: staleState,
          projection: makeProjection({
            sessionId: `sess-${staleState}-${actionCount}`,
            agentType: 'pi',
            lifecycleState: 'idle',
            turns: [
              makeTurn({
                id: 'turn-done',
                isRunning: false,
                actionCount,
                endedAt: TS + 30_000,
              }),
            ],
          }),
        });

        const workspaces = buildWorkspaceSummaries([session]);
        expect(workspaces).toHaveLength(1);
        const workspace = workspaces[0]!;
        expect(workspace.waves.filter((wave) => wave.isRunning)).toHaveLength(0);
        expect(workspace.activeWorkerCount).toBe(0);
        expect(workspace.isBusy).toBe(false);

        const notch = buildNotchPillState(workspaces);
        expect(notch.isBouncing).toBe(false);
        expect(notch.activeTaskCount).toBe(0);
      }
    }
  });

  it('buildNotchPillState：全空闲 / unverified_mutation / failing_exit 的状态点与焦点推导', () => {
    expect(buildNotchPillState([])).toEqual({
      isBouncing: false,
      dotTone: 'idle',
      brandAgentType: 'pi',
      activeTaskCount: 0,
      workspaceCount: 0,
    });

    const idleClean = makeSession({
      sessionId: 'idle-clean',
      cwd: '/Users/dev/proj-clean',
      projectName: 'proj-clean',
      lastActivityAt: TS + 10_000,
      projection: makeProjection({
        sessionId: 'idle-clean',
        turns: [
          makeTurn({
            isRunning: false,
            deliveryReceipt: {
              verdict: 'verified_pass',
              mutatedSourceFiles: 1,
              verifyPassAfterLastMutation: true,
              verifyFailAfterLastMutation: false,
              summary: '已验证通过',
            },
          }),
        ],
      }),
    });
    const cleanWorkspaces = buildWorkspaceSummaries([idleClean]);
    expect(buildNotchPillState(cleanWorkspaces)).toEqual({
      isBouncing: false,
      dotTone: 'idle',
      brandAgentType: 'pi',
      activeTaskCount: 0,
      focusWorkspaceId: '/Users/dev/proj-clean',
      workspaceCount: 1,
    });

    const idleUnverified = makeSession({
      sessionId: 'idle-unverified',
      cwd: '/Users/dev/proj-unverified',
      projectName: 'proj-unverified',
      lastActivityAt: TS + 20_000,
      projection: makeProjection({
        sessionId: 'idle-unverified',
        turns: [
          makeTurn({
            isRunning: false,
            verifyPassCount: 0,
            deliveryReceipt: {
              verdict: 'unverified_mutation',
              mutatedSourceFiles: 1,
              verifyPassAfterLastMutation: false,
              verifyFailAfterLastMutation: false,
              summary: '改 1 文件 · 末次改动后未跑编译/测试',
            },
          }),
        ],
      }),
    });
    expect(buildNotchPillState(buildWorkspaceSummaries([idleUnverified]))).toMatchObject({
      isBouncing: false,
      dotTone: 'watch',
      activeTaskCount: 0,
      focusWorkspaceId: '/Users/dev/proj-unverified',
    });

    const idleFailing = makeSession({
      sessionId: 'idle-failing',
      cwd: '/Users/dev/proj-failing',
      projectName: 'proj-failing',
      lastActivityAt: TS + 5_000,
      projection: makeProjection({
        sessionId: 'idle-failing',
        turns: [
          makeTurn({
            isRunning: false,
            verifyPassCount: 0,
            verifyFailCount: 1,
            deliveryReceipt: {
              verdict: 'failing_exit',
              mutatedSourceFiles: 1,
              verifyPassAfterLastMutation: false,
              verifyFailAfterLastMutation: true,
              summary: '校验失败',
            },
          }),
        ],
      }),
    });
    expect(
      buildNotchPillState(buildWorkspaceSummaries([idleClean, idleFailing])),
    ).toMatchObject({
      isBouncing: false,
      dotTone: 'alert',
      activeTaskCount: 0,
      focusWorkspaceId: '/Users/dev/proj-failing',
      workspaceCount: 2,
    });
  });

  it('buildNotchPillState：1 个忙碌工作区带 2 个活跃 worker、以及红/黄 guardrail 状态点', () => {
    const busyWorker1 = makeSession({
      sessionId: 'bw-1',
      cwd: '/Users/dev/proj-busy',
      projectName: 'proj-busy',
      liveState: 'executing_tool',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'bw-1',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 't1',
            isRunning: true,
            endedAt: undefined,
            touchedFiles: ['src/bw1.ts'],
          }),
        ],
      }),
    });
    const busyWorker2 = makeSession({
      sessionId: 'bw-2',
      cwd: '/Users/dev/proj-busy',
      projectName: 'proj-busy',
      liveState: 'thinking',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'bw-2',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 't2',
            isRunning: true,
            endedAt: undefined,
            touchedFiles: ['src/bw2.ts'],
          }),
        ],
      }),
    });

    const busyWorkspaces = buildWorkspaceSummaries([busyWorker1, busyWorker2]);
    expect(buildNotchPillState(busyWorkspaces)).toEqual({
      isBouncing: true,
      dotTone: 'active',
      brandAgentType: 'pi',
      activeTaskCount: 2,
      focusWorkspaceId: '/Users/dev/proj-busy',
      workspaceCount: 1,
    });

    const redBusy = makeSession({
      sessionId: 'red-1',
      agentType: 'antigravity',
      cwd: '/Users/dev/proj-red',
      projectName: 'proj-red',
      liveState: 'executing_tool',
      lastActivityAt: TS + 70_000,
      projection: makeProjection({
        sessionId: 'red-1',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 't-red',
            isRunning: true,
            endedAt: undefined,
            activeGuardrail: {
              code: 'error_loop',
              severity: 'red',
              proactiveBanner: true,
              reason: '连续报错 3 次',
              steeringPrompt: '更换排查思路',
            },
          }),
        ],
      }),
    });

    const redWorkspaces = buildWorkspaceSummaries([redBusy]);
    expect(buildNotchPillState(redWorkspaces)).toEqual({
      isBouncing: true,
      dotTone: 'alert',
      brandAgentType: 'antigravity',
      activeTaskCount: 1,
      focusWorkspaceId: '/Users/dev/proj-red',
      workspaceCount: 1,
    });
  });
});

// ============================================================================
// AGY 主控唤醒续跑 & 子目录 worker 归并
// ============================================================================

describe('buildWorkspaceSummaries · AGY 主控唤醒续跑与子目录归并', () => {
  it('Fix A: AGY 最新轮次 turn.isRunning=false 但 DB 状态唤醒为 thinking 时，波次与灵动岛保持运行中（历史旧轮次不误标）', () => {
    const agy = makeAgySession({
      sessionId: 'agy-wakeup',
      liveState: 'thinking',
      lastActivityAt: TS + 100_000,
      projection: makeProjection({
        sessionId: 'agy-wakeup',
        agentType: AGY,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'turn-old',
            turnIndex: 0,
            userPrompt: '第一轮先调研',
            startedAt: TS - 600_000,
            endedAt: TS - 500_000,
            isRunning: false,
            actionCount: 3,
          }),
          makeTurn({
            id: 'turn-latest',
            turnIndex: 1,
            userPrompt: '派发两路子任务并在完成后复核',
            startedAt: TS,
            endedAt: TS + 40_000,
            isRunning: false,
            actionCount: 4,
          }),
        ],
      }),
    });

    const pi1 = makePiSession('pi-done-1', {
      userPrompt: '子任务 A',
      startedAt: TS + 5_000,
      endedAt: TS + 80_000,
      isRunning: false,
      actionCount: 5,
    }, { parentSessionId: 'agy-wakeup' });
    const pi2 = makePiSession('pi-done-2', {
      userPrompt: '子任务 B',
      startedAt: TS + 7_000,
      endedAt: TS + 85_000,
      isRunning: false,
      actionCount: 6,
    }, { parentSessionId: 'agy-wakeup' });

    const workspaces = buildWorkspaceSummaries([agy, pi1, pi2]);
    expect(workspaces).toHaveLength(1);
    const workspace = workspaces[0]!;
    expect(workspace.isBusy).toBe(true);

    const latestWave = workspace.waves.find((wave) => wave.primaryTurnId === 'turn-latest')!;
    expect(latestWave).toBeDefined();
    expect(latestWave.mode).toBe('parallel_wave');
    expect(latestWave.isRunning).toBe(true);
    expect(latestWave.endedAt).toBeUndefined();
    const masterRow = latestWave.workers.find((worker) => worker.role === 'orchestrator')!;
    expect(masterRow.isRunning).toBe(true);
    expect(masterRow.liveState).toBe('thinking');
    expect(masterRow.endedAt).toBeUndefined();

    const oldWave = workspace.waves.find((wave) => wave.primaryTurnId === 'turn-old')!;
    expect(oldWave).toBeDefined();
    expect(oldWave.isRunning).toBe(false);

    const notch = buildNotchPillState(workspaces);
    expect(notch.isBouncing).toBe(true);
    expect(notch.brandAgentType).toBe(AGY);
  });

  it('Fix B: 主控在父目录而 Pi worker 在子目录时，窗口内的归并进父工作区，窗口外的独立留存', () => {
    const parentCwd = '/Users/x/work/screenshot';
    const childCwd = '/Users/x/work/screenshot/snapcut';
    const unrelatedCwd = '/Users/x/work/screenshot/other';

    const agy = makeAgySession({
      sessionId: 'agy-parent',
      cwd: parentCwd,
      projectName: 'screenshot',
      liveState: 'idle',
      lastActivityAt: TS + 120_000,
      projection: makeProjection({
        sessionId: 'agy-parent',
        agentType: AGY,
        cwd: parentCwd,
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-parent',
            turnIndex: 0,
            userPrompt: '实现 snapcut 截图裁剪',
            startedAt: TS,
            endedAt: TS + 120_000,
            isRunning: false,
            actionCount: 5,
            timeline: [
              {
                id: 'hc-dispatch',
                ts: TS + 1_000,
                kind: 'command',
                label: 'hc run',
                detail: 'hc run --dir snapcut',
                status: 'ok',
              },
            ],
          }),
        ],
      }),
    });

    const childPi1 = makePiSession(
      'pi-sub-1',
      {
        userPrompt: '实现选区框',
        startedAt: TS + 5_000,
        endedAt: TS + 60_000,
        isRunning: true,
        actionCount: 4,
      },
      {
        cwd: childCwd,
        projectName: 'snapcut',
        liveState: 'executing_tool',
        lastActivityAt: TS + 60_000,
      },
    );
    const childPi2 = makePiSession(
      'pi-sub-2',
      {
        userPrompt: '实现导出逻辑',
        startedAt: TS + 8_000,
        endedAt: TS + 65_000,
        isRunning: true,
        actionCount: 3,
      },
      {
        cwd: childCwd,
        projectName: 'snapcut',
        liveState: 'thinking',
        lastActivityAt: TS + 65_000,
      },
    );

    const laterTs = TS + 4 * 60 * 60 * 1000;
    const unrelatedPi = makePiSession(
      'pi-unrelated',
      {
        userPrompt: '独立分析 other 子项目',
        startedAt: laterTs,
        endedAt: laterTs + 30_000,
        isRunning: false,
        actionCount: 3,
      },
      {
        cwd: unrelatedCwd,
        projectName: 'other',
        liveState: 'idle',
        lastActivityAt: laterTs + 30_000,
      },
    );

    const workspaces = buildWorkspaceSummaries([agy, childPi1, childPi2, unrelatedPi]);
    expect(workspaces.map((workspace) => workspace.projectName)).toEqual(['screenshot', 'other']);
    expect(workspaces.find((workspace) => workspace.projectName === 'snapcut')).toBeUndefined();

    const screenshotWs = workspaces.find((workspace) => workspace.projectName === 'screenshot')!;
    expect(screenshotWs.id).toBe(parentCwd);
    expect(screenshotWs.cwd).toBe(parentCwd);
    expect(screenshotWs.waves).toHaveLength(1);
    const wave = screenshotWs.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.orchestratorAgentType).toBe(AGY);
    expect(wave.totalWorkerCount).toBe(2);
    expect(wave.workers.filter((worker) => worker.role === 'worker').map((w) => w.sessionId).sort()).toEqual([
      'pi-sub-1',
      'pi-sub-2',
    ]);

    const otherWs = workspaces.find((workspace) => workspace.projectName === 'other')!;
    expect(otherWs.id).toBe(unrelatedCwd);
    expect(otherWs.waves).toHaveLength(1);
    expect(otherWs.waves[0]!.orchestratorAgentType).toBeUndefined();
  });
});

// ============================================================================
// v1.2 跨 Agent 文件撞车雷达 & 0-Token 波次交接摘要
// ============================================================================

describe('buildWorkspaceSummaries · v1.2 跨 Agent 文件撞车雷达与 0-Token 交接摘要', () => {
  it('同工作区内 2 个独立运行波次修改同一源码文件时，点亮工作区与波次冲突告警并抬升灵动岛为 alert', () => {
    const wave1Session = makeSession({
      sessionId: 'pi-wave-1',
      cwd: CWD,
      projectName: 'agent-pulse',
      liveState: 'executing_tool',
      lastActivityAt: TS + 10_000,
      projection: makeProjection({
        sessionId: 'pi-wave-1',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 't-w1',
            userPrompt: '修改工作区聚合逻辑',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: [`${CWD}/src/domain/work-wave.ts`],
            activeGuardrail: {
              code: 'unverified_burst',
              severity: 'amber',
              proactiveBanner: false,
              reason: '连续修改 5 次尚未校验',
              steeringPrompt: '建议先运行测试',
            },
          }),
        ],
      }),
    });

    // 相隔 10 分钟（> 5min 默认波次窗），形成第二个独立的运行中波次
    const later = TS + 10 * 60 * 1000;
    const wave2Session = makeSession({
      sessionId: 'pi-wave-2',
      cwd: CWD,
      projectName: 'agent-pulse',
      liveState: 'thinking',
      lastActivityAt: later + 5_000,
      projection: makeProjection({
        sessionId: 'pi-wave-2',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 't-w2',
            userPrompt: '同步扩展 work-wave 类型',
            startedAt: later,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: ['src/domain/work-wave.ts'],
          }),
        ],
      }),
    });

    // 同工作区里还有一条历史已结束波次也改过该文件，不能干扰 live 归因
    const oldTs = TS - 60 * 60 * 1000;
    const oldSession = makeSession({
      sessionId: 'pi-old',
      cwd: CWD,
      projectName: 'agent-pulse',
      liveState: 'idle',
      lastActivityAt: oldTs + 30_000,
      projection: makeProjection({
        sessionId: 'pi-old',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-old',
            startedAt: oldTs,
            endedAt: oldTs + 30_000,
            isRunning: false,
            touchedFiles: ['src/domain/work-wave.ts'],
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([wave1Session, wave2Session, oldSession]);
    expect(workspaces).toHaveLength(1);
    const workspace = workspaces[0]!;

    expect(workspace.isBusy).toBe(true);
    expect(workspace.health).toBe('alert');
    expect(workspace.activeAlertBanner).toContain('文件撞车');
    expect(workspace.activeAlertBanner).toContain('work-wave.ts');
    expect(workspace.fileConflicts).toHaveLength(1);
    expect(workspace.fileConflicts![0]).toMatchObject({
      filePath: 'src/domain/work-wave.ts',
      fileName: 'work-wave.ts',
    });
    expect([...workspace.fileConflicts![0]!.sessionIds].sort()).toEqual([
      'pi-wave-1',
      'pi-wave-2',
    ]);
    expect(workspace.fileConflicts![0]!.sessionIds).not.toContain('pi-old');
    expect(workspace.fileConflicts![0]!.agentLabels).toHaveLength(2);
    expect(workspace.activeConflictPrompt).toContain('work-wave.ts');

    const runningWaves = workspace.waves.filter((wave) => wave.isRunning);
    expect(runningWaves).toHaveLength(2);
    for (const wave of runningWaves) {
      expect(wave.fileConflicts).toHaveLength(1);
      expect(wave.health).toBe('alert');
      expect(wave.activeGuardrail?.code).toBe('file_conflict');
      expect(wave.activeGuardrail?.severity).toBe('red');
      expect(wave.activeAlertBanner).toContain('文件撞车');
      expect(wave.handoffSummary).toBeUndefined();
    }

    const notch = buildNotchPillState(workspaces);
    expect(notch.isBouncing).toBe(true);
    expect(notch.dotTone).toBe('alert');
    expect(notch.activeTaskCount).toBe(2);
  });

  it('Antigravity 主控先改 PinContentView.swift 并在 34 分钟后派发子任务接手修改同一文件时，零误报 file_conflict；若两兄弟子任务并发撞车则精准报警并带宿主标签', () => {
    const min = 60_000;
    const t1854 = TS;
    const t1928 = TS + 34 * min;
    const t1932 = TS + 38 * min;
    const parentCwd = '/Users/dev/screenshot';
    const childCwd = '/Users/dev/screenshot/snapcut';

    const agyParent = makeAgySession({
      sessionId: '4a52a274',
      cwd: parentCwd,
      projectName: 'screenshot',
      liveState: 'thinking',
      lastActivityAt: t1932,
      projection: makeProjection({
        sessionId: '4a52a274',
        agentType: AGY,
        cwd: parentCwd,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'turn-agy-main',
            userPrompt: '统筹推进 Snapcut Phase 4 改造',
            startedAt: t1854,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: [`${childCwd}/Sources/Pin/PinContentView.swift`],
            fileLastMutatedAt: {
              [`${childCwd}/Sources/Pin/PinContentView.swift`]: t1854 + 30_000,
            },
          }),
        ],
      }),
    });

    const childSequential = makeAgySession({
      sessionId: 'adffb516',
      parentSessionId: '4a52a274',
      subagentType: 'Snapcut Phase 4 Wave',
      cwd: childCwd,
      projectName: 'snapcut',
      liveState: 'executing_tool',
      lastActivityAt: t1932 + 5_000,
      projection: makeProjection({
        sessionId: 'adffb516',
        agentType: AGY,
        cwd: childCwd,
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-sub-1',
            userPrompt: '继续完善 PinContentView 交互',
            startedAt: t1928,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: ['Sources/Pin/PinContentView.swift'],
            fileLastMutatedAt: {
              'Sources/Pin/PinContentView.swift': t1932,
            },
          }),
        ],
      }),
    });

    const sequentialWorkspaces = buildWorkspaceSummaries([agyParent, childSequential]);
    expect(sequentialWorkspaces).toHaveLength(1);
    const seqWs = sequentialWorkspaces[0]!;
    expect(seqWs.fileConflicts ?? []).toEqual([]);
    expect(seqWs.waves[0]?.fileConflicts ?? []).toEqual([]);
    expect(seqWs.waves[0]?.activeGuardrail?.code).not.toBe('file_conflict');

    // 再加入一个同时修改 PinContentView.swift 的兄弟子任务 -> 必须精准检出兄弟撞车，
    // 标签带宿主上下文（Antigravity 子任务 · ...），且不牵连早期改过的父主控。
    const childSibling = makeAgySession({
      sessionId: 'bc998877',
      parentSessionId: '4a52a274',
      subagentType: 'Snapcut Toolbar Fix',
      cwd: childCwd,
      projectName: 'snapcut',
      liveState: 'executing_tool',
      lastActivityAt: t1932 + 10_000,
      projection: makeProjection({
        sessionId: 'bc998877',
        agentType: AGY,
        cwd: childCwd,
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'turn-sub-2',
            userPrompt: '调整 PinContentView 工具栏',
            startedAt: t1928 + 10_000,
            endedAt: undefined,
            isRunning: true,
            touchedFiles: ['Sources/Pin/PinContentView.swift'],
            fileLastMutatedAt: {
              'Sources/Pin/PinContentView.swift': t1932 + 10_000,
            },
          }),
        ],
      }),
    });

    const collidingWorkspaces = buildWorkspaceSummaries([
      agyParent,
      childSequential,
      childSibling,
    ]);
    expect(collidingWorkspaces).toHaveLength(1);
    const colWs = collidingWorkspaces[0]!;
    expect(colWs.fileConflicts).toHaveLength(1);
    const conflict = colWs.fileConflicts![0]!;
    expect(conflict.filePath).toBe('snapcut/Sources/Pin/PinContentView.swift');
    expect(conflict.sessionIds).toEqual(['adffb516', 'bc998877']);
    expect(conflict.sessionIds).not.toContain('4a52a274');
    expect(conflict.agentLabels[0]).toMatch(/^Antigravity 子任务 · /u);
    expect(conflict.agentLabels[1]).toMatch(/^Antigravity 子任务 · /u);
    expect(colWs.waves[0]?.activeGuardrail?.code).toBe('file_conflict');
    expect(colWs.waves[0]?.activeGuardrail?.severity).toBe('red');
  });

  it('buildWorkspaceSummaries 为已结束且有代码改动的波次附带 handoffSummary，纯只读波次不附带', () => {
    const editedSession = makeSession({
      sessionId: 'pi-done-edit',
      cwd: CWD,
      projectName: 'agent-pulse',
      liveState: 'idle',
      lastActivityAt: TS + 90_000,
      projection: makeProjection({
        sessionId: 'pi-done-edit',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-edit',
            userPrompt: '实现冲突雷达模块',
            startedAt: TS,
            endedAt: TS + 90_000,
            isRunning: false,
            touchedFiles: ['src/domain/conflict-and-handoff.ts'],
            codeChanges: [
              {
                path: 'src/domain/conflict-and-handoff.ts',
                addedLines: 180,
                removedLines: 0,
                symbols: ['detectFileConflicts', 'buildWaveHandoffSummary'],
                editCount: 2,
              },
            ],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · vitest 通过',
              mutatedSourceFiles: 1,
            },
          }),
        ],
      }),
    });

    const readOnlySession = makeSession({
      sessionId: 'pi-done-ro',
      cwd: '/Users/dev/proj-readonly',
      projectName: 'proj-readonly',
      liveState: 'idle',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'pi-done-ro',
        cwd: '/Users/dev/proj-readonly',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-ro',
            userPrompt: '只读排查日志',
            startedAt: TS,
            endedAt: TS + 40_000,
            isRunning: false,
            mutationCount: 0,
            touchedFiles: [],
            codeChanges: [],
            deliveryReceipt: {
              verdict: 'read_only',
              summary: '',
              mutatedSourceFiles: 0,
            },
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([editedSession, readOnlySession]);
    const editedWs = workspaces.find((ws) => ws.projectName === 'agent-pulse')!;
    const editedWave = editedWs.waves[0]!;
    expect(editedWave.handoffSummary).toBeDefined();
    expect(editedWave.handoffSummary).toContain('### 交付摘要：');
    expect(editedWave.handoffSummary).toContain('✅ 已实测通过（改 1 文件 · vitest 通过）');
    expect(editedWave.handoffSummary).toContain(
      '`conflict-and-handoff.ts` (+180) · `detectFileConflicts`, `buildWaveHandoffSummary`',
    );

    const readOnlyWs = workspaces.find((ws) => ws.projectName === 'proj-readonly')!;
    expect(readOnlyWs.waves[0]!.handoffSummary).toBeUndefined();
  });

  it('透传 primarySourcePath 与 worker.sourcePath（单轮、主从与并发波次）并过滤 <memory>', () => {
    const singleSession = makeSession({
      sessionId: 'claude-single-1',
      agentType: 'claude-code',
      sourcePath: '/Users/dev/.claude/projects/repo/claude-single-1.jsonl',
      cwd: '/Users/dev/proj-single',
      projectName: 'proj-single',
      liveState: 'idle',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'claude-single-1',
        agentType: 'claude-code',
        cwd: '/Users/dev/proj-single',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-single',
            userPrompt: '修复日志解析',
            startedAt: TS,
            endedAt: TS + 50_000,
            isRunning: false,
            touchedFiles: ['src/parser.ts'],
            codeChanges: [
              {
                path: 'src/parser.ts',
                addedLines: 10,
                removedLines: 2,
                symbols: ['parseLine'],
                editCount: 1,
              },
            ],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · vitest 通过',
              mutatedSourceFiles: 1,
            },
          }),
        ],
      }),
    });

    const masterSession = makeSession({
      sessionId: 'agy-master-1',
      agentType: 'antigravity',
      sourcePath: '/Users/dev/.gemini/antigravity/brain/agy-master-1/transcript.jsonl',
      cwd: '/Users/dev/proj-master',
      projectName: 'proj-master',
      liveState: 'idle',
      lastActivityAt: TS + 80_000,
      projection: makeProjection({
        sessionId: 'agy-master-1',
        agentType: 'antigravity',
        cwd: '/Users/dev/proj-master',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-master',
            userPrompt: '并行实现子模块',
            startedAt: TS,
            endedAt: TS + 80_000,
            isRunning: false,
          }),
        ],
      }),
    });
    const childMemoryWorker = makeSession({
      sessionId: 'child-mem-1',
      agentType: 'pi',
      parentSessionId: 'agy-master-1',
      sourcePath: '<memory>',
      cwd: '/Users/dev/proj-master',
      projectName: 'proj-master',
      liveState: 'idle',
      lastActivityAt: TS + 70_000,
      projection: makeProjection({
        sessionId: 'child-mem-1',
        agentType: 'pi',
        cwd: '/Users/dev/proj-master',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-child',
            userPrompt: '实现子模块 A',
            startedAt: TS + 5_000,
            endedAt: TS + 70_000,
            isRunning: false,
            touchedFiles: ['src/sub.ts'],
            codeChanges: [
              {
                path: 'src/sub.ts',
                addedLines: 15,
                removedLines: 0,
                symbols: ['sub'],
                editCount: 1,
              },
            ],
          }),
        ],
      }),
    });

    const parallelA = makeSession({
      sessionId: 'codex-par-1',
      agentType: 'codex',
      sourcePath: '  /Users/dev/.codex/sessions/codex-par-1.jsonl  ',
      cwd: '/Users/dev/proj-parallel',
      projectName: 'proj-parallel',
      liveState: 'idle',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'codex-par-1',
        agentType: 'codex',
        cwd: '/Users/dev/proj-parallel',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-p1',
            userPrompt: '任务一',
            startedAt: TS,
            endedAt: TS + 30_000,
            isRunning: false,
          }),
        ],
      }),
    });
    const parallelB = makeSession({
      sessionId: 'pi-par-2',
      agentType: 'pi',
      sourcePath: '<memory>',
      cwd: '/Users/dev/proj-parallel',
      projectName: 'proj-parallel',
      liveState: 'idle',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'pi-par-2',
        agentType: 'pi',
        cwd: '/Users/dev/proj-parallel',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 't-p2',
            userPrompt: '任务二',
            startedAt: TS + 10_000,
            endedAt: TS + 40_000,
            isRunning: false,
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([
      singleSession,
      masterSession,
      childMemoryWorker,
      parallelA,
      parallelB,
    ]);

    const singleWave = workspaces.find((ws) => ws.projectName === 'proj-single')!.waves[0]!;
    expect(singleWave.primarySourcePath).toBe(
      '/Users/dev/.claude/projects/repo/claude-single-1.jsonl',
    );
    expect(singleWave.workers[0]!.sourcePath).toBe(
      '/Users/dev/.claude/projects/repo/claude-single-1.jsonl',
    );
    expect(singleWave.handoffSummary).toContain(
      '- **来源会话**：Claude Code · Session ID `claude-single-1`',
    );
    expect(singleWave.handoffSummary).toContain(
      '- **会话路径**：`/Users/dev/.claude/projects/repo/claude-single-1.jsonl`',
    );
    expect(singleWave.handoffSummary).toContain('- **原项目目录**：`/Users/dev/proj-single`');

    const masterWave = workspaces.find((ws) => ws.projectName === 'proj-master')!.waves[0]!;
    expect(masterWave.primarySourcePath).toBe(
      '/Users/dev/.gemini/antigravity/brain/agy-master-1/transcript.jsonl',
    );
    const masterWorker = masterWave.workers.find((w) => w.sessionId === 'agy-master-1')!;
    const childWorker = masterWave.workers.find((w) => w.sessionId === 'child-mem-1')!;
    expect(masterWorker.sourcePath).toBe(
      '/Users/dev/.gemini/antigravity/brain/agy-master-1/transcript.jsonl',
    );
    expect(childWorker.sourcePath).toBeUndefined();

    const parallelWave = workspaces.find((ws) => ws.projectName === 'proj-parallel')!.waves[0]!;
    expect(parallelWave.primarySourcePath).toBe('/Users/dev/.codex/sessions/codex-par-1.jsonl');
    expect(
      parallelWave.workers.find((w) => w.sessionId === 'pi-par-2')!.sourcePath,
    ).toBeUndefined();
  });
});

// ============================================================================
// v1.3 Git 工作区真值对账集成（只改最新波次，绝不污染历史波次）
// ============================================================================

describe('buildWorkspaceSummaries · v1.3 Git 真值对账集成', () => {
  it('仅对最新波次 waves[0] 对账并附带 gitSummary，历史波次 waves[1..] 原封不动', () => {
    const session = makeSession({
      sessionId: 'pi-git-multi',
      cwd: `${CWD}/`,
      projectName: 'agent-pulse',
      liveState: 'idle',
      lastActivityAt: TS + 200_000,
      projection: makeProjection({
        sessionId: 'pi-git-multi',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            turnIndex: 0,
            userPrompt: '历史第一轮',
            startedAt: TS,
            endedAt: TS + 50_000,
            isRunning: false,
            touchedFiles: ['src/old.ts'],
            codeChanges: [
              { path: 'src/old.ts', addedLines: 0, removedLines: 0, symbols: [], editCount: 1 },
            ],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · vitest 通过',
              mutatedSourceFiles: 1,
              verifiedStacks: ['ts'],
            },
          }),
          makeTurn({
            id: 'turn-2',
            turnIndex: 1,
            userPrompt: '最新第二轮',
            startedAt: TS + 100_000,
            endedAt: TS + 200_000,
            isRunning: false,
            touchedFiles: ['src/latest.ts'],
            codeChanges: [
              { path: 'src/latest.ts', addedLines: 0, removedLines: 0, symbols: [], editCount: 1 },
            ],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · vitest 通过',
              mutatedSourceFiles: 1,
              verifiedStacks: ['ts'],
            },
          }),
        ],
      }),
    });

    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [
        CWD,
        {
          baselineWaveKey: 'turn-2',
          baseline: {
            cwd: CWD,
            isGitRepo: true,
            branch: 'main',
            headCommit: 'h1',
            modifiedFiles: ['src/old.ts'],
            untrackedFiles: [],
            fileDeltas: [
              { path: 'src/old.ts', status: 'modified', addedLines: 9, removedLines: 1 },
            ],
            capturedAt: TS + 99_000,
          },
          latest: {
            cwd: CWD,
            isGitRepo: true,
            branch: 'main',
            headCommit: 'h1',
            modifiedFiles: ['src/old.ts', 'src/latest.ts'],
            untrackedFiles: ['macos/Extra.swift'],
            fileDeltas: [
              { path: 'src/old.ts', status: 'modified', addedLines: 9, removedLines: 1 },
              { path: 'src/latest.ts', status: 'modified', addedLines: 22, removedLines: 4 },
              { path: 'macos/Extra.swift', status: 'untracked', addedLines: 35, removedLines: 0 },
            ],
            capturedAt: TS + 205_000,
          },
        },
      ],
    ]);

    const workspaces = buildWorkspaceSummaries([session], { gitTruthByCwd });
    expect(workspaces).toHaveLength(1);
    const ws = workspaces[0]!;
    expect(ws.isBusy).toBe(false);
    expect(ws.gitSummary).toEqual({
      branch: 'main',
      dirtyFileCount: 3,
      untrackedCount: 1,
      totalAddedLines: 66,
      totalRemovedLines: 5,
      capturedAt: TS + 205_000,
    });

    expect(ws.waves).toHaveLength(2);
    const latestWave = ws.waves[0]!;
    expect(latestWave.primaryTurnId).toBe('turn-2');
    expect(latestWave.codeChanges?.find((c) => c.path === 'src/latest.ts')).toMatchObject({
      addedLines: 22,
      removedLines: 4,
      fromGit: true,
    });
    expect(latestWave.codeChanges?.find((c) => c.path === 'macos/Extra.swift')).toMatchObject({
      addedLines: 35,
      removedLines: 0,
      fromGit: true,
    });
    expect(latestWave.deliveryReceipt).toMatchObject({
      verdict: 'unverified_mutation',
      mutatedSourceFiles: 2,
      uncoveredStacks: ['swift'],
      gitReconciled: true,
    });

    // 历史波次 waves[1] 保持原样，不回填、不降级、不标 gitReconciled
    const oldWave = ws.waves[1]!;
    expect(oldWave.primaryTurnId).toBe('turn-1');
    expect(oldWave.codeChanges).toEqual([
      { path: 'src/old.ts', addedLines: 0, removedLines: 0, symbols: [], editCount: 1 },
    ]);
    expect(oldWave.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(oldWave.deliveryReceipt?.gitReconciled).toBeUndefined();
  });

  it('parallel_wave 的 mergeCodeChanges / mergeDeliveryReceipts 保留 fromGit、verifiedStacks、uncoveredStacks 与 gitReconciled', () => {
    const w1 = makeSession({
      sessionId: 'w-ts',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'w-ts',
        turns: [
          makeTurn({
            id: 't1',
            startedAt: TS,
            endedAt: TS + 50_000,
            touchedFiles: ['src/a.ts'],
            codeChanges: [
              { path: 'src/a.ts', addedLines: 10, removedLines: 2, symbols: [], editCount: 1, fromGit: true },
            ],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · vitest 通过',
              mutatedSourceFiles: 1,
              verifiedStacks: ['ts'],
              gitReconciled: true,
            },
          }),
        ],
      }),
    });
    const w2 = makeSession({
      sessionId: 'w-swift',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'w-swift',
        turns: [
          makeTurn({
            id: 't2',
            startedAt: TS + 10_000,
            endedAt: TS + 60_000,
            touchedFiles: ['macos/B.swift'],
            codeChanges: [
              { path: 'macos/B.swift', addedLines: 20, removedLines: 0, symbols: [], editCount: 1 },
            ],
            deliveryReceipt: {
              verdict: 'unverified_mutation',
              summary: '改 1 文件 · 改动含 Swift，但未跑 Swift/Xcode 校验',
              mutatedSourceFiles: 1,
              uncoveredStacks: ['swift'],
              followUpPrompt: '请跑 swift test',
            },
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([w1, w2]);
    const wave = workspaces[0]!.waves[0]!;
    expect(wave.codeChanges?.find((c) => c.path === 'src/a.ts')?.fromGit).toBe(true);
    expect(wave.deliveryReceipt).toMatchObject({
      verdict: 'unverified_mutation',
      mutatedSourceFiles: 2,
      uncoveredStacks: ['swift'],
      gitReconciled: true,
    });
  });

  it('主控在子任务结束后跑通覆盖同栈的 verify，替未自测子任务兜底升格为 verified_pass（含纯派发 0 自改主控）', () => {
    const worker = makeSession({
      sessionId: 'pi-worker-swift',
      agentType: 'pi',
      parentSessionId: 'agy-orch-cover',
      liveState: 'idle',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'pi-worker-swift',
        agentType: 'pi',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS + 5_000,
            endedAt: TS + 40_000,
            isRunning: false,
            evidenceLevel: 'unverified_mutation',
            touchedFiles: ['macos/Sources/A.swift', 'macos/Sources/B.swift'],
            deliveryReceipt: {
              verdict: 'unverified_mutation',
              summary: '改 2 文件 · 末次改动后未跑编译/测试',
              mutatedSourceFiles: 2,
              followUpPrompt: '请跑 swift test',
            },
          }),
        ],
      }),
    });

    // 场景 A：纯派发主控（0 自改文件，read_only）在子任务结束后跑通 swift test
    const pureOrch = makeSession({
      sessionId: 'agy-orch-cover',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 70_000,
      projection: makeProjection({
        sessionId: 'agy-orch-cover',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS,
            endedAt: TS + 70_000,
            isRunning: false,
            evidenceLevel: 'verified_pass',
            verifyPassCount: 1,
            touchedFiles: [],
            deliveryReceipt: {
              verdict: 'read_only',
              summary: '',
              mutatedSourceFiles: 0,
              verifiedStacks: ['swift'],
              lastVerifyPassTs: TS + 65_000,
              lastVerifyPassSummary: 'swift test 通过',
            },
          }),
        ],
      }),
    });

    const waveA = buildWorkspaceSummaries([pureOrch, worker])[0]!.waves[0]!;
    expect(waveA.deliveryReceipt).toMatchObject({
      verdict: 'verified_pass',
      summary: '改 2 文件 · swift test 通过',
      mutatedSourceFiles: 2,
      verifiedStacks: ['swift'],
    });
    expect(waveA.evidenceLevel).toBe('verified_pass');
    expect(waveA.health).toBe('healthy');

    // 场景 B：跨栈护栏依然生效——子任务改 Swift，主控只跑 TS 校验不能兜底
    const wrongStackOrch = makeSession({
      sessionId: 'agy-orch-cover',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 70_000,
      projection: makeProjection({
        sessionId: 'agy-orch-cover',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS,
            endedAt: TS + 70_000,
            isRunning: false,
            verifyPassCount: 1,
            deliveryReceipt: {
              verdict: 'read_only',
              summary: '',
              mutatedSourceFiles: 0,
              verifiedStacks: ['ts'],
              lastVerifyPassTs: TS + 65_000,
              lastVerifyPassSummary: 'vitest 通过',
            },
          }),
        ],
      }),
    });
    const waveB = buildWorkspaceSummaries([wrongStackOrch, worker])[0]!.waves[0]!;
    expect(waveB.deliveryReceipt?.verdict).toBe('unverified_mutation');

    // 场景 C：时序护栏依然生效——主控 verify 早于子任务结束不能兜底
    const earlyOrch = makeSession({
      sessionId: 'agy-orch-cover',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 70_000,
      projection: makeProjection({
        sessionId: 'agy-orch-cover',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1',
            startedAt: TS,
            endedAt: TS + 70_000,
            isRunning: false,
            verifyPassCount: 1,
            deliveryReceipt: {
              verdict: 'read_only',
              summary: '',
              mutatedSourceFiles: 0,
              verifiedStacks: ['swift'],
              lastVerifyPassTs: TS + 20_000,
              lastVerifyPassSummary: 'swift test 通过',
            },
          }),
        ],
      }),
    });
    const waveC = buildWorkspaceSummaries([earlyOrch, worker])[0]!.waves[0]!;
    expect(waveC.deliveryReceipt?.verdict).toBe('unverified_mutation');
  });
});

// ============================================================================
// Multica 需求树隔离与波次公平裁剪
// ============================================================================

describe('buildWorkspaceSummaries · Multica 子 Issue 严格隔离与波次对齐', () => {
  it('同一需求树下不同子 Issue 即使时间重叠也绝不揉进同一个 parallel_wave', () => {
    const rootIssue = {
      provider: 'multica',
      providerLabel: 'Multica',
      rootIssueId: 'root-100',
      rootIdentifier: 'PROJ-100',
      rootTitle: '统一平台架构改造',
    };
    const sessions: WorkWaveSessionInput[] = [
      makeSession({
        sessionId: 'sess-101',
        cwd: '/tmp/multica/service-alpha/task-101/workdir',
        projectName: 'workdir',
        liveState: 'executing_tool',
        lastActivityAt: TS + 90_000,
        externalTask: {
          ...rootIssue,
          issueId: 'issue-101',
          identifier: 'PROJ-101',
          title: '研发：service-alpha 接入',
        },
        projection: makeProjection({
          sessionId: 'sess-101',
          cwd: '/tmp/multica/service-alpha/task-101/workdir',
          lifecycleState: 'executing_tool',
          turns: [
            makeTurn({
              id: 't-101',
              userPrompt: '处理新指派 Issue 任务',
              startedAt: TS,
              endedAt: undefined,
              isRunning: true,
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'sess-102',
        cwd: '/tmp/multica/service-beta/task-102/workdir',
        projectName: 'workdir',
        liveState: 'idle',
        lastActivityAt: TS + 60_000,
        externalTask: {
          ...rootIssue,
          issueId: 'issue-102',
          identifier: 'PROJ-102',
          title: '执行：service-beta 联调',
        },
        projection: makeProjection({
          sessionId: 'sess-102',
          cwd: '/tmp/multica/service-beta/task-102/workdir',
          lifecycleState: 'idle',
          turns: [
            makeTurn({
              id: 't-102',
              userPrompt: '处理收件箱里的消息',
              startedAt: TS + 10_000,
              endedAt: TS + 60_000,
              isRunning: false,
            }),
          ],
        }),
      }),
    ];

    const workspaces = buildWorkspaceSummaries(sessions);
    expect(workspaces).toHaveLength(1);
    const ws = workspaces[0]!;
    expect(ws.id).toBe('multica:PROJ-100');
    expect(ws.waves).toHaveLength(2);
    expect(ws.waves.every((w) => w.mode === 'single_turn')).toBe(true);
    expect(ws.waves[0]?.externalTask?.identifier).toBe('PROJ-101');
    expect(ws.waves[0]?.title).toBe('研发：service-alpha 接入');
    expect(ws.waves[1]?.externalTask?.identifier).toBe('PROJ-102');
    expect(ws.waves[1]?.title).toBe('执行：service-beta 联调');
  });

  it('同一子 Issue 不同 taskShortId/workdir 独立成波，同 workdir 内带 parentSessionId 的子代理正常聚合 parallel_wave', () => {
    const issue101 = {
      provider: 'multica',
      providerLabel: 'Multica',
      rootIssueId: 'root-100',
      rootIdentifier: 'PROJ-100',
      issueId: 'issue-101',
      identifier: 'PROJ-101',
      title: '实现核心链路',
    };
    const sessions: WorkWaveSessionInput[] = [
      makeSession({
        sessionId: 'wake-1-parent',
        cwd: '/tmp/multica/service-alpha/task-aaa/workdir',
        liveState: 'idle',
        lastActivityAt: TS + 30_000,
        externalTask: issue101,
        projection: makeProjection({
          sessionId: 'wake-1-parent',
          cwd: '/tmp/multica/service-alpha/task-aaa/workdir',
          turns: [
            makeTurn({
              id: 't1',
              userPrompt: '处理新指派 Issue 任务',
              startedAt: TS,
              endedAt: TS + 30_000,
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'wake-1-child',
        parentSessionId: 'wake-1-parent',
        cwd: '/tmp/multica/service-alpha/task-aaa/workdir/sub',
        liveState: 'idle',
        lastActivityAt: TS + 25_000,
        externalTask: issue101,
        projection: makeProjection({
          sessionId: 'wake-1-child',
          cwd: '/tmp/multica/service-alpha/task-aaa/workdir/sub',
          turns: [makeTurn({ id: 't1c', startedAt: TS + 5_000, endedAt: TS + 25_000 })],
        }),
      }),
      makeSession({
        sessionId: 'wake-2',
        cwd: '/tmp/multica/service-alpha/task-bbb/workdir',
        liveState: 'idle',
        lastActivityAt: TS + 50_000,
        externalTask: issue101,
        projection: makeProjection({
          sessionId: 'wake-2',
          cwd: '/tmp/multica/service-alpha/task-bbb/workdir',
          turns: [
            makeTurn({
              id: 't2',
              userPrompt: '处理收件箱里的消息',
              startedAt: TS + 20_000,
              endedAt: TS + 50_000,
            }),
          ],
        }),
      }),
    ];

    const ws = buildWorkspaceSummaries(sessions)[0]!;
    expect(ws.waves).toHaveLength(2);
    const parallel = ws.waves.find((w) => w.mode === 'parallel_wave');
    const single = ws.waves.find((w) => w.mode === 'single_turn');
    expect(parallel).toBeDefined();
    expect(parallel?.workers.map((w) => w.sessionId).sort()).toEqual([
      'wake-1-child',
      'wake-1-parent',
    ]);
    expect(parallel?.title).toBe('实现核心链路');
    expect(single?.primarySessionId).toBe('wake-2');
    expect(single?.title).toBe('实现核心链路');
  });

  it('主从 parallel_wave 中旧子代理报 LLM 429 后被换路由新子代理与主控成功收口时，不向整波次冒泡旧报错', () => {
    const issue2150 = {
      provider: 'multica',
      providerLabel: 'Multica',
      rootIssueId: 'root-2149',
      rootIdentifier: 'TRA-2149',
      issueId: 'issue-2150',
      identifier: 'TRA-2150',
      title: 'TRA-2150 研发: 占座优化-登录引导优化C端部分',
    };
    const oldSubagentError = {
      kind: 'llm_api_error' as const,
      blame: 'llm' as const,
      severity: 'red' as const,
      label: 'LLM 接口报错',
      reason: 'LLM 接口报错（glm-5.3-flash）：catboss API error (429): Friday upstream429',
      resumePrompt: '请重试',
      retryable: true,
      model: 'friday-personal/glm-5.3-flash',
      provider: 'catboss',
      stopReason: 'error',
    };
    const sessions: WorkWaveSessionInput[] = [
      makeSession({
        sessionId: 'pi-parent-2150',
        agentType: 'pi',
        cwd: '/tmp/multica/75f6edb9/workdir',
        liveState: 'idle',
        lastActivityAt: TS + 600_000,
        externalTask: issue2150,
        projection: makeProjection({
          sessionId: 'pi-parent-2150',
          cwd: '/tmp/multica/75f6edb9/workdir',
          turns: [
            makeTurn({
              id: 'turn-parent',
              userPrompt: '删掉这个子代理吧，换成 catboss 的模型路由',
              startedAt: TS,
              endedAt: TS + 600_000,
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'pi-old-subagent-429',
        agentType: 'pi',
        parentSessionId: 'pi-parent-2150',
        cwd: '/tmp/multica/75f6edb9/workdir',
        liveState: 'aborted',
        lastActivityAt: TS + 120_000,
        externalTask: issue2150,
        projection: makeProjection({
          sessionId: 'pi-old-subagent-429',
          cwd: '/tmp/multica/75f6edb9/workdir',
          turns: [
            makeTurn({
              id: 'turn-old-sub',
              startedAt: TS + 20_000,
              endedAt: TS + 120_000,
              stopAttribution: oldSubagentError,
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'pi-new-subagent-ok',
        agentType: 'pi',
        parentSessionId: 'pi-parent-2150',
        cwd: '/tmp/multica/75f6edb9/workdir',
        liveState: 'idle',
        lastActivityAt: TS + 540_000,
        externalTask: issue2150,
        projection: makeProjection({
          sessionId: 'pi-new-subagent-ok',
          cwd: '/tmp/multica/75f6edb9/workdir',
          turns: [
            makeTurn({
              id: 'turn-new-sub',
              startedAt: TS + 240_000,
              endedAt: TS + 540_000,
            }),
          ],
        }),
      }),
    ];

    const ws = buildWorkspaceSummaries(sessions)[0]!;
    expect(ws.waves).toHaveLength(1);
    const wave = ws.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.stopAttribution).toBeUndefined();
    expect(wave.health).toBe('healthy');
  });

  it('主从 parallel_wave 中若主会话自身报 LLM 错，仍应准确上报主会话报错', () => {
    const parentError = {
      kind: 'llm_api_error' as const,
      blame: 'llm' as const,
      severity: 'red' as const,
      label: 'LLM 接口报错',
      reason: 'LLM 接口报错：parent 503',
      resumePrompt: '请重试',
      retryable: true,
    };
    const sessions: WorkWaveSessionInput[] = [
      makeSession({
        sessionId: 'pi-parent-err',
        agentType: 'pi',
        cwd: '/tmp/multica/err-case/workdir',
        liveState: 'aborted',
        lastActivityAt: TS + 200_000,
        projection: makeProjection({
          sessionId: 'pi-parent-err',
          cwd: '/tmp/multica/err-case/workdir',
          turns: [
            makeTurn({
              id: 'turn-p-err',
              startedAt: TS,
              endedAt: TS + 200_000,
              stopAttribution: parentError,
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'pi-child-ok',
        agentType: 'pi',
        parentSessionId: 'pi-parent-err',
        cwd: '/tmp/multica/err-case/workdir',
        liveState: 'idle',
        lastActivityAt: TS + 150_000,
        projection: makeProjection({
          sessionId: 'pi-child-ok',
          cwd: '/tmp/multica/err-case/workdir',
          turns: [makeTurn({ id: 'turn-c-ok', startedAt: TS + 10_000, endedAt: TS + 150_000 })],
        }),
      }),
    ];

    const ws = buildWorkspaceSummaries(sessions)[0]!;
    const wave = ws.waves[0]!;
    expect(wave.stopAttribution?.kind).toBe('llm_api_error');
    expect(wave.health).toBe('alert');
  });

  it('trimMulticaWaves 公平保留每个子 Issue 至少最新 2 条波次与全部运行中波次', () => {
    const rootIssue = { provider: 'multica', providerLabel: 'Multica', rootIssueId: 'root-100', rootIdentifier: 'PROJ-100' };
    const sessions: WorkWaveSessionInput[] = [
      // PROJ-101：6 个较新轮次
      ...Array.from({ length: 6 }, (_, i) =>
        makeSession({
          sessionId: `s101-${i}`,
          cwd: `/tmp/multica/service-alpha/task-101-${i}/workdir`,
          liveState: i === 5 ? 'thinking' : 'idle',
          lastActivityAt: TS + (100 + i) * 10_000,
          externalTask: {
            ...rootIssue,
            issueId: 'issue-101',
            identifier: 'PROJ-101',
            title: '子任务 101',
          },
          projection: makeProjection({
            sessionId: `s101-${i}`,
            lifecycleState: i === 5 ? 'thinking' : 'idle',
            turns: [
              makeTurn({
                id: `t101-${i}`,
                startedAt: TS + (100 + i) * 10_000,
                endedAt: i === 5 ? undefined : TS + (100 + i) * 10_000 + 5_000,
                isRunning: i === 5,
              }),
            ],
          }),
        }),
      ),
      // PROJ-102：2 个较早轮次
      ...Array.from({ length: 2 }, (_, i) =>
        makeSession({
          sessionId: `s102-${i}`,
          cwd: `/tmp/multica/service-beta/task-102-${i}/workdir`,
          liveState: 'idle',
          lastActivityAt: TS + (10 + i) * 10_000,
          externalTask: {
            ...rootIssue,
            issueId: 'issue-102',
            identifier: 'PROJ-102',
            title: '子任务 102',
          },
          projection: makeProjection({
            sessionId: `s102-${i}`,
            turns: [
              makeTurn({
                id: `t102-${i}`,
                startedAt: TS + (10 + i) * 10_000,
                endedAt: TS + (10 + i) * 10_000 + 5_000,
              }),
            ],
          }),
        }),
      ),
      // PROJ-103：2 个更早轮次
      ...Array.from({ length: 2 }, (_, i) =>
        makeSession({
          sessionId: `s103-${i}`,
          cwd: `/tmp/multica/service-gamma/task-103-${i}/workdir`,
          liveState: 'idle',
          lastActivityAt: TS + i * 10_000,
          externalTask: {
            ...rootIssue,
            issueId: 'issue-103',
            identifier: 'PROJ-103',
            title: '子任务 103',
          },
          projection: makeProjection({
            sessionId: `s103-${i}`,
            turns: [
              makeTurn({
                id: `t103-${i}`,
                startedAt: TS + i * 10_000,
                endedAt: TS + i * 10_000 + 5_000,
              }),
            ],
          }),
        }),
      ),
    ];

    const ws = buildWorkspaceSummaries(sessions, { maxWavesPerWorkspace: 6 })[0]!;
    expect(ws.waves).toHaveLength(6);
    expect(ws.waves[0]?.isRunning).toBe(true);
    expect(ws.waves.filter((w) => w.externalTask?.identifier === 'PROJ-101')).toHaveLength(2);
    expect(ws.waves.filter((w) => w.externalTask?.identifier === 'PROJ-102')).toHaveLength(2);
    expect(ws.waves.filter((w) => w.externalTask?.identifier === 'PROJ-103')).toHaveLength(2);
  });

  it('按每个波次自身的 waveCwd 分别对齐 Git 真值，绝不把 service-alpha 的改动贴到 service-beta 上', () => {
    const rootIssue = { provider: 'multica', providerLabel: 'Multica', rootIssueId: 'root-100', rootIdentifier: 'PROJ-100' };
    const cwdAlpha = '/tmp/multica/service-alpha/task-1/workdir';
    const cwdBeta = '/tmp/multica/service-beta/task-2/workdir';

    const sessions: WorkWaveSessionInput[] = [
      makeSession({
        sessionId: 'sess-alpha',
        cwd: cwdAlpha,
        lastActivityAt: TS + 20_000,
        externalTask: { ...rootIssue, issueId: 'issue-101', identifier: 'PROJ-101', title: 'Alpha' },
        projection: makeProjection({
          sessionId: 'sess-alpha',
          cwd: cwdAlpha,
          turns: [
            makeTurn({
              id: 't-alpha',
              startedAt: TS + 15_000,
              endedAt: TS + 20_000,
              touchedFiles: [],
              mutationCount: 0,
              evidenceLevel: 'read_only',
              codeChanges: [],
            }),
          ],
        }),
      }),
      makeSession({
        sessionId: 'sess-beta',
        cwd: cwdBeta,
        lastActivityAt: TS + 10_000,
        externalTask: { ...rootIssue, issueId: 'issue-102', identifier: 'PROJ-102', title: 'Beta' },
        projection: makeProjection({
          sessionId: 'sess-beta',
          cwd: cwdBeta,
          turns: [
            makeTurn({
              id: 't-beta',
              startedAt: TS + 5_000,
              endedAt: TS + 10_000,
              touchedFiles: [],
              mutationCount: 0,
              evidenceLevel: 'read_only',
              codeChanges: [],
            }),
          ],
        }),
      }),
    ];

    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [
        cwdAlpha,
        {
          baselineWaveKey: 't-alpha',
          baseline: {
            cwd: cwdAlpha,
            isGitRepo: true,
            branch: 'feat/proj-101',
            headCommit: 'aaa111',
            modifiedFiles: [],
            untrackedFiles: [],
            fileDeltas: [],
            capturedAt: TS + 14_000,
          },
          latest: {
            cwd: cwdAlpha,
            isGitRepo: true,
            branch: 'feat/proj-101',
            headCommit: 'aaa111',
            modifiedFiles: ['src/alpha.ts'],
            untrackedFiles: [],
            fileDeltas: [
              { path: 'src/alpha.ts', status: 'modified', addedLines: 10, removedLines: 2 },
            ],
            capturedAt: TS + 21_000,
          },
        },
      ],
      [
        cwdBeta,
        {
          baselineWaveKey: 't-beta',
          baseline: {
            cwd: cwdBeta,
            isGitRepo: true,
            branch: 'feat/proj-102',
            headCommit: 'bbb222',
            modifiedFiles: [],
            untrackedFiles: [],
            fileDeltas: [],
            capturedAt: TS + 4_000,
          },
          latest: {
            cwd: cwdBeta,
            isGitRepo: true,
            branch: 'feat/proj-102',
            headCommit: 'bbb222',
            modifiedFiles: ['src/beta.ts'],
            untrackedFiles: [],
            fileDeltas: [
              { path: 'src/beta.ts', status: 'modified', addedLines: 5, removedLines: 1 },
            ],
            capturedAt: TS + 11_000,
          },
        },
      ],
    ]);

    const ws = buildWorkspaceSummaries(sessions, { gitTruthByCwd })[0]!;
    const alphaWave = ws.waves.find((w) => w.primarySessionId === 'sess-alpha')!;
    const betaWave = ws.waves.find((w) => w.primarySessionId === 'sess-beta')!;

    expect(alphaWave.codeChanges?.some((c) => c.path === 'src/alpha.ts' && c.fromGit === true)).toBe(true);
    expect(alphaWave.codeChanges?.some((c) => c.path === 'src/beta.ts')).toBe(false);
    expect(betaWave.codeChanges?.some((c) => c.path === 'src/beta.ts' && c.fromGit === true)).toBe(true);
    expect(betaWave.codeChanges?.some((c) => c.path === 'src/alpha.ts')).toBe(false);
  });
});

describe('subagentType 真实角色名与 stalledDetail 真实现场透传', () => {
  it('优先使用非泛化 subagentType 作为 worker.roleTitle，泛化词回退 prompt 提取', () => {
    const specific = makeSession({
      sessionId: 'child-specific',
      agentType: 'antigravity',
      parentSessionId: 'orch-1',
      subagentType: 'macOS Harness Workshop 增量优化',
      liveState: 'executing_tool',
      projection: makeProjection({
        sessionId: 'child-specific',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [makeTurn({ isRunning: true, endedAt: undefined, userPrompt: 'You are a focused implementation worker' })],
      }),
    });
    const generic = makeSession({
      sessionId: 'child-generic',
      agentType: 'antigravity',
      parentSessionId: 'orch-1',
      subagentType: 'self',
      liveState: 'executing_tool',
      projection: makeProjection({
        sessionId: 'child-generic',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [makeTurn({ isRunning: true, endedAt: undefined, userPrompt: '梳理灵动岛状态流转逻辑' })],
      }),
    });
    const orch = makeSession({
      sessionId: 'orch-1',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: TS,
      projection: makeProjection({
        sessionId: 'orch-1',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [makeTurn({ isRunning: true, endedAt: undefined, startedAt: TS - 10_000 })],
      }),
    });

    const wave = buildWorkspaceSummaries([orch, specific, generic])[0]!.waves[0]!;
    const specificWorker = wave.workers.find((w) => w.sessionId === 'child-specific');
    const genericWorker = wave.workers.find((w) => w.sessionId === 'child-generic');
    expect(specificWorker?.roleTitle).toBe('macOS Harness Workshop 增量优化');
    expect(genericWorker?.roleTitle).toBe('梳理灵动岛状态流转逻辑');
  });

  it('stalled 子任务带 lastErrorMessage 与停滞时长时生成真实 stalledDetail 与红框告警', () => {
    const lastActivityAt = TS + 10_000;
    const nowMs = lastActivityAt + 157_000; // 2m 37s

    const orch = makeSession({
      sessionId: 'orch-agy',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: nowMs - 5_000,
      projection: makeProjection({
        sessionId: 'orch-agy',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [makeTurn({ isRunning: true, endedAt: undefined, startedAt: TS })],
      }),
    });

    const stalledChild = makeSession({
      sessionId: 'child-stalled',
      agentType: 'antigravity',
      parentSessionId: 'orch-agy',
      subagentType: 'macOS Harness Workshop 增量优化',
      liveState: 'stalled',
      lastActivityAt,
      projection: makeProjection({
        sessionId: 'child-stalled',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            isRunning: true,
            endedAt: undefined,
            startedAt: TS + 5_000,
            lastErrorMessage: 'stream reading error: unexpected EOF',
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([orch, stalledChild], { nowMs })[0]!.waves[0]!;
    const worker = wave.workers.find((w) => w.sessionId === 'child-stalled');
    expect(worker?.roleTitle).toBe('macOS Harness Workshop 增量优化');
    expect(worker?.stalledDetail).toBe('模型流断连 (unexpected EOF) · 已停滞 2m 37s');
    expect(wave.activeGuardrail?.code).toBe('stalled');
    expect(wave.activeGuardrail?.reason).toContain('macOS Harness Workshop');
    expect(wave.activeGuardrail?.reason).toContain('模型流断连 (unexpected EOF) · 已停滞 2m 37s');
    expect(wave.activeAlertBanner).toBe(wave.activeGuardrail?.reason);
  });

  it('humanizeStallError 与 formatStallDuration 覆盖常见网络/限流错误和时长格式', () => {
    expect(humanizeStallError('stream reading error: unexpected EOF')).toBe('模型流断连 (unexpected EOF)');
    expect(humanizeStallError('stream disconnected')).toBe('模型流断连');
    expect(humanizeStallError('Request timed out after 60s')).toBe('远端响应超时');
    expect(humanizeStallError('HTTP 429 rate limit exceeded')).toBe('触发限流 (429)');
    expect(humanizeStallError('503 server overloaded')).toBe('远端服务繁忙');
    expect(humanizeStallError('read ECONNRESET')).toBe('网络连接中断');
    expect(formatStallDuration(45_000)).toBe('45s');
    expect(formatStallDuration(120_000)).toBe('2m');
    expect(formatStallDuration(157_000)).toBe('2m 37s');
  });
});

// ============================================================================
// 多轮复用子代理波次归属（防止历史旧轮次诈尸复活成 1h 50m）
// ============================================================================

describe('buildWorkspaceSummaries · 多轮复用子代理防历史波次诈尸复活', () => {
  const MIN = 60_000;

  it('主控 19:30 旧轮次已结束 + 21:18 新轮次运行中，复用子代理 Turn 1 归 19:30、Turn 2 归 21:18，绝不复活 19:30', () => {
    const T_1930 = TS;
    const T_1932 = TS + 2 * MIN;
    const T_1935 = TS + 5 * MIN;
    const T_2118 = TS + 108 * MIN;
    const T_2120 = TS + 110 * MIN;

    const orchestrator = makeAgySession({
      sessionId: 'agy-orch-reused',
      agentType: 'antigravity',
      liveState: 'executing_tool',
      lastActivityAt: T_2120,
      projection: makeProjection({
        sessionId: 'agy-orch-reused',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'orch-t1',
            turnIndex: 0,
            userPrompt: '19:30 第一轮重构',
            startedAt: T_1930,
            endedAt: T_1935,
            isRunning: false,
            actionCount: 5,
          }),
          makeTurn({
            id: 'orch-t2',
            turnIndex: 1,
            userPrompt: '21:18 第二轮修 bug',
            startedAt: T_2118,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
          }),
        ],
      }),
    });

    const reusedChild = makeAgySession({
      sessionId: 'agy-child-reused',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-reused',
      subagentType: 'TS Core Worker',
      liveState: 'executing_tool',
      lastActivityAt: T_2120,
      projection: makeProjection({
        sessionId: 'agy-child-reused',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'child-t1',
            turnIndex: 0,
            userPrompt: '19:32 子代理第一轮任务',
            startedAt: T_1932,
            endedAt: T_1935,
            isRunning: false,
            actionCount: 4,
          }),
          makeTurn({
            id: 'child-t2',
            turnIndex: 1,
            userPrompt: '21:18 子代理第二轮修 bug',
            startedAt: T_2118 + 5_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 3,
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([orchestrator, reusedChild], { nowMs: T_2120 })[0]!;
    expect(ws.waves).toHaveLength(2);

    const oldWave = ws.waves.find((w) => w.primaryTurnId === 'orch-t1')!;
    const newWave = ws.waves.find((w) => w.primaryTurnId === 'orch-t2')!;
    expect(oldWave).toBeDefined();
    expect(newWave).toBeDefined();

    // 19:30 旧波次必须保持已结束，且只包含子代理 Turn 1，耗时 5 分钟而非 1h 50m
    expect(oldWave.isRunning).toBe(false);
    expect(oldWave.endedAt).toBe(T_1935);
    expect(oldWave.startedAt).toBe(T_1930);
    expect(oldWave.runningWorkerCount).toBe(0);
    const oldChildRow = oldWave.workers.find((w) => w.sessionId === 'agy-child-reused')!;
    expect(oldChildRow.turnId).toBe('child-t1');
    expect(oldChildRow.isRunning).toBe(false);
    expect(oldChildRow.liveState).toBe('idle');

    // 21:18 新波次必须为运行中，且挂载子代理 Turn 2
    expect(newWave.isRunning).toBe(true);
    expect(newWave.endedAt).toBeUndefined();
    expect(newWave.runningWorkerCount).toBe(1);
    const newChildRow = newWave.workers.find((w) => w.sessionId === 'agy-child-reused')!;
    expect(newChildRow.turnId).toBe('child-t2');
    expect(newChildRow.isRunning).toBe(true);
  });

  it('兜底场景：子代理只有跨时长单 Turn（startedAt=19:32, lastActivityAt=21:18, liveState=thinking）时归入 21:18 最新波次，不复活 19:30 旧波次', () => {
    const T_1930 = TS;
    const T_1932 = TS + 2 * MIN;
    const T_1935 = TS + 5 * MIN;
    const T_2118 = TS + 108 * MIN;

    const orchestrator = makeAgySession({
      sessionId: 'agy-orch-fallback',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: T_2118 + 10_000,
      projection: makeProjection({
        sessionId: 'agy-orch-fallback',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'orch-1930',
            turnIndex: 0,
            userPrompt: '19:30 已结束旧轮次',
            startedAt: T_1930,
            endedAt: T_1935,
            isRunning: false,
            actionCount: 4,
          }),
          makeTurn({
            id: 'orch-2118',
            turnIndex: 1,
            userPrompt: '21:18 新轮次唤醒子代理',
            startedAt: T_2118,
            endedAt: undefined,
            isRunning: true,
            actionCount: 1,
          }),
        ],
      }),
    });

    const singleSpanChild = makeAgySession({
      sessionId: 'agy-child-unsplit',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-fallback',
      liveState: 'thinking',
      lastActivityAt: T_2118 + 20_000,
      projection: makeProjection({
        sessionId: 'agy-child-unsplit',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'child-single',
            turnIndex: 0,
            userPrompt: '19:32 未切分的跨时长单 Turn',
            startedAt: T_1932,
            endedAt: undefined,
            isRunning: true,
            actionCount: 6,
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([orchestrator, singleSpanChild], {
      nowMs: T_2118 + 25_000,
    })[0]!;
    expect(ws.waves).toHaveLength(2);

    const oldWave = ws.waves.find((w) => w.primaryTurnId === 'orch-1930')!;
    const latestWave = ws.waves.find((w) => w.primaryTurnId === 'orch-2118')!;

    expect(oldWave.mode).toBe('single_turn');
    expect(oldWave.isRunning).toBe(false);
    expect(oldWave.endedAt).toBe(T_1935);
    expect(oldWave.workers.map((w) => w.sessionId)).toEqual(['agy-orch-fallback']);

    expect(latestWave.mode).toBe('parallel_wave');
    expect(latestWave.isRunning).toBe(true);
    expect(latestWave.startedAt).toBe(T_2118);
    expect(latestWave.totalWorkerCount).toBe(1);
    expect(latestWave.workers.some((w) => w.sessionId === 'agy-child-unsplit' && w.isRunning)).toBe(true);
  });

  it('主控只有 19:30 已结束旧窗口时，21:18 正在运行的子 Turn 绝不回落嫁接到 19:30 旧波次', () => {
    const T_1930 = TS;
    const T_1935 = TS + 5 * MIN;
    const T_2118 = TS + 108 * MIN;

    const orchestrator = makeAgySession({
      sessionId: 'agy-orch-old-only',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: T_1935,
      projection: makeProjection({
        sessionId: 'agy-orch-old-only',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'orch-1930',
            turnIndex: 0,
            userPrompt: '19:30 旧轮次',
            startedAt: T_1930,
            endedAt: T_1935,
            isRunning: false,
            actionCount: 4,
          }),
        ],
      }),
    });

    const futureChild = makeAgySession({
      sessionId: 'agy-child-future',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-old-only',
      liveState: 'executing_tool',
      lastActivityAt: T_2118 + 30_000,
      projection: makeProjection({
        sessionId: 'agy-child-future',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'child-2118',
            turnIndex: 0,
            userPrompt: '21:18 独立运行中的新轮次',
            startedAt: T_2118,
            endedAt: undefined,
            isRunning: true,
            actionCount: 3,
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([orchestrator, futureChild], {
      nowMs: T_2118 + 30_000,
    })[0]!;
    const oldWave = ws.waves.find((w) => w.primaryTurnId === 'orch-1930')!;
    const childWave = ws.waves.find((w) => w.primarySessionId === 'agy-child-future')!;

    expect(oldWave.isRunning).toBe(false);
    expect(oldWave.endedAt).toBe(T_1935);
    expect(oldWave.workers.map((w) => w.sessionId)).toEqual(['agy-orch-old-only']);

    expect(childWave).toBeDefined();
    expect(childWave.isRunning).toBe(true);
    expect(childWave.startedAt).toBe(T_2118);
  });

  it('同一个主控波次命中同一复用子代理多个子 Turn 时，只保留 1 条最新/运行中子任务行', () => {
    const orchestrator = makeAgySession({
      sessionId: 'agy-orch-dedup',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'agy-orch-dedup',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'orch-t1',
            turnIndex: 0,
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            actionCount: 3,
          }),
        ],
      }),
    });

    const child = makeAgySession({
      sessionId: 'agy-child-dedup',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-dedup',
      liveState: 'executing_tool',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'agy-child-dedup',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'c-t1',
            turnIndex: 0,
            startedAt: TS + 5_000,
            endedAt: TS + 20_000,
            isRunning: false,
            actionCount: 2,
          }),
          makeTurn({
            id: 'c-t2',
            turnIndex: 1,
            startedAt: TS + 25_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 4,
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([orchestrator, child])[0]!.waves[0]!;
    const childRows = wave.workers.filter((w) => w.sessionId === 'agy-child-dedup');
    expect(childRows).toHaveLength(1);
    expect(childRows[0]?.turnId).toBe('c-t2');
    expect(childRows[0]?.isRunning).toBe(true);
  });
});

describe('buildWorkspaceSummaries · Steering 插入新 Turn 与 kill 子任务防误报 stalled / 防双任务并存', () => {
  it('子任务被主会话 kill（liveState=aborted）后退出 running 状态，不会超时变成 stalled 或把主卡片标红', () => {
    const orch = makeAgySession({
      sessionId: 'agy-orch-kill',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'agy-orch-kill',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'orch-t1',
            turnIndex: 0,
            userPrompt: '派发两路子任务，随后取消其中一路',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            touchedFiles: [],
          }),
        ],
      }),
    });

    const killedChild = makeAgySession({
      sessionId: 'agy-child-killed',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-kill',
      subagentType: 'Killed Worker',
      liveState: 'aborted',
      lastActivityAt: TS + 20_000,
      projection: makeProjection({
        sessionId: 'agy-child-killed',
        agentType: 'antigravity',
        lifecycleState: 'aborted',
        turns: [
          makeTurn({
            id: 'c-killed-t1',
            turnIndex: 0,
            startedAt: TS + 3_000,
            // 即使子 Turn 尚未收到结束事件，aborted 状态也必须强制收口
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            touchedFiles: ['src/killed.ts'],
          }),
        ],
      }),
    });

    const activeSibling = makeAgySession({
      sessionId: 'agy-child-active',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-kill',
      subagentType: 'Active Sibling',
      liveState: 'executing_tool',
      lastActivityAt: TS + 45_000,
      projection: makeProjection({
        sessionId: 'agy-child-active',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'c-active-t1',
            turnIndex: 0,
            startedAt: TS + 4_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 3,
            touchedFiles: ['src/active.ts'],
          }),
        ],
      }),
    });

    const nowMs = TS + 300_000;
    const workspaces = buildWorkspaceSummaries([orch, killedChild, activeSibling], { nowMs });
    expect(workspaces).toHaveLength(1);
    const ws = workspaces[0]!;
    expect(ws.isBusy).toBe(true);
    expect(ws.health).toBe('healthy');
    expect(ws.activeAlertBanner).toBeUndefined();
    expect(ws.activeWorkerCount).toBe(1);

    const runningWaves = ws.waves.filter((w) => w.isRunning);
    expect(runningWaves).toHaveLength(1);
    const wave = runningWaves[0]!;
    expect(wave.runningWorkerCount).toBe(1);
    expect(wave.activeGuardrail).toBeUndefined();
    expect(wave.summary).toContain('进行中：Active Sibling');
    expect(wave.summary).toContain('已取消：Killed Worker');

    const killedRow = wave.workers.find((w) => w.sessionId === 'agy-child-killed')!;
    const activeRow = wave.workers.find((w) => w.sessionId === 'agy-child-active')!;
    expect(killedRow.isRunning).toBe(false);
    expect(killedRow.liveState).toBe('aborted');
    expect(activeRow.isRunning).toBe(true);
    expect(activeRow.liveState).toBe('executing_tool');
  });

  it('主会话在子任务未回执期间收到用户 steering 插入新 Turn 并 kill 旧子任务，不出现双运行任务卡也不标红 stalled，活跃兄弟正常续跑', () => {
    const T_TURN1 = TS;
    const T_STEER = TS + 25_000; // 25s 后用户 steering 插入新句话（< 60s matchEnd 容差）
    const T_NOW = TS + 220_000;

    const orch = makeAgySession({
      sessionId: 'agy-orch-steer',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'agy-orch-steer',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'orch-t1',
            turnIndex: 0,
            userPrompt: '第一轮：同时跑两个子任务',
            startedAt: T_TURN1,
            endedAt: T_STEER,
            isRunning: false,
            actionCount: 3,
            touchedFiles: [],
          }),
          makeTurn({
            id: 'orch-t2',
            turnIndex: 1,
            userPrompt: '第二轮 steering：停掉旧子任务 A，改做新方案',
            startedAt: T_STEER,
            endedAt: undefined,
            isRunning: true,
            actionCount: 1,
            touchedFiles: [],
          }),
        ],
      }),
    });

    // 旧子任务 A 在 steering 前已停滞（即便外层误传入了 stalled，也不应复活/标红任何卡片）
    const staleChildA = makeAgySession({
      sessionId: 'agy-child-a-stale',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-steer',
      subagentType: 'Stale Worker A',
      liveState: 'stalled',
      lastActivityAt: TS + 15_000,
      projection: makeProjection({
        sessionId: 'agy-child-a-stale',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'ca-t1',
            turnIndex: 0,
            startedAt: T_TURN1 + 3_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            touchedFiles: ['src/stale-a.ts'],
          }),
        ],
      }),
    });

    // 被显式 kill 的旧子任务 B
    const killedChildB = makeAgySession({
      sessionId: 'agy-child-b-killed',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-steer',
      subagentType: 'Killed Worker B',
      liveState: 'aborted',
      lastActivityAt: T_STEER + 2_000,
      projection: makeProjection({
        sessionId: 'agy-child-b-killed',
        agentType: 'antigravity',
        lifecycleState: 'aborted',
        turns: [
          makeTurn({
            id: 'cb-t1',
            turnIndex: 0,
            startedAt: T_TURN1 + 4_000,
            endedAt: T_STEER + 2_000,
            isRunning: false,
            actionCount: 1,
            touchedFiles: ['src/killed-b.ts'],
          }),
        ],
      }),
    });

    // 仍在跑的兄弟子任务 C（跨 steering 窗口 < 60s）
    const activeSiblingC = makeAgySession({
      sessionId: 'agy-child-c-live',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-steer',
      subagentType: 'Live Sibling C',
      liveState: 'executing_tool',
      lastActivityAt: T_STEER + 15_000,
      projection: makeProjection({
        sessionId: 'agy-child-c-live',
        agentType: 'antigravity',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'cc-t1',
            turnIndex: 0,
            startedAt: T_TURN1 + 5_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 4,
            touchedFiles: ['src/live-c.ts'],
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries(
      [orch, staleChildA, killedChildB, activeSiblingC],
      { nowMs: T_NOW },
    );
    expect(workspaces).toHaveLength(1);
    const ws = workspaces[0]!;
    expect(ws.isBusy).toBe(true);
    expect(ws.health).toBe('healthy');
    expect(ws.activeAlertBanner).toBeUndefined();
    expect(ws.activeWorkerCount).toBe(1);

    // 严格保证只有最新 steering 波次处于运行中，绝不出现 2 个运行中任务卡并存
    const runningWaves = ws.waves.filter((w) => w.isRunning);
    expect(runningWaves).toHaveLength(1);
    const currentWave = runningWaves[0]!;
    expect(currentWave.primaryTurnId).toBe('orch-t2');
    expect(currentWave.activeGuardrail).toBeUndefined();
    expect(currentWave.runningWorkerCount).toBe(1);
    expect(currentWave.workers.some((w) => w.sessionId === 'agy-child-c-live' && w.isRunning)).toBe(true);
    expect(currentWave.workers.some((w) => w.sessionId === 'agy-child-a-stale')).toBe(false);

    // 旧 Turn 波次必须已收口为非运行态且健康，不亮红灯
    const oldWave = ws.waves.find((w) => w.primaryTurnId === 'orch-t1')!;
    expect(oldWave).toBeDefined();
    expect(oldWave.isRunning).toBe(false);
    expect(oldWave.health).toBe('healthy');
    expect(oldWave.activeAlertBanner).toBeUndefined();
    expect(oldWave.activeGuardrail).toBeUndefined();

    const notch = buildNotchPillState(workspaces);
    expect(notch.isBouncing).toBe(true);
    expect(notch.dotTone).toBe('active');
    expect(notch.activeTaskCount).toBe(1);
  });

  it('旧 Turn 为 0 动作且最新 steering Turn 已接管时，早于新 Turn 停滞的孤立旧子任务也不应弹出第二张 stalled 卡', () => {
    const T_STEER = TS + 30_000;
    const orch = makeAgySession({
      sessionId: 'agy-orch-only-new',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: T_STEER + 5_000,
      projection: makeProjection({
        sessionId: 'agy-orch-only-new',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'orch-empty-old',
            turnIndex: 0,
            userPrompt: '旧任务',
            startedAt: TS,
            endedAt: T_STEER,
            isRunning: false,
            actionCount: 0,
          }),
          makeTurn({
            id: 'orch-new-steer',
            turnIndex: 1,
            userPrompt: 'steering 新任务',
            startedAt: T_STEER,
            endedAt: undefined,
            isRunning: true,
            actionCount: 1,
          }),
        ],
      }),
    });

    const orphanStaleChild = makeAgySession({
      sessionId: 'agy-orphan-stale',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-only-new',
      subagentType: 'Old Stale Worker',
      liveState: 'stalled',
      lastActivityAt: TS + 10_000,
      projection: makeProjection({
        sessionId: 'agy-orphan-stale',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'orphan-t1',
            turnIndex: 0,
            startedAt: TS + 2_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([orch, orphanStaleChild], {
      nowMs: T_STEER + 180_000,
    });
    const ws = workspaces[0]!;
    expect(ws.health).toBe('healthy');
    expect(ws.activeAlertBanner).toBeUndefined();
    const runningWaves = ws.waves.filter((w) => w.isRunning);
    expect(runningWaves).toHaveLength(1);
    expect(runningWaves[0]?.primaryTurnId).toBe('orch-new-steer');
    expect(runningWaves[0]?.workers.some((w) => w.sessionId === 'agy-orphan-stale')).toBe(false);
  });

  it('子任务出现 failing_exit 后由主控修复并在其后跑通同技术栈验证，合并交付凭据应升级为 verified_pass', () => {
    const orch = makeAgySession({
      sessionId: 'agy-orch-recover-fail',
      agentType: 'antigravity',
      liveState: 'idle',
      lastActivityAt: TS + 90_000,
      projection: makeProjection({
        sessionId: 'agy-orch-recover-fail',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'orch-recover-t1',
            turnIndex: 0,
            userPrompt: '修完单测并跑通 Swift 校验',
            startedAt: TS,
            endedAt: TS + 90_000,
            isRunning: false,
            actionCount: 4,
            touchedFiles: ['macos/Tests/AgentPulseProtocolTests/PulseStoreInteractionTests.swift'],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · Swift 测试通过',
              mutatedSourceFiles: 1,
              verifiedStacks: ['swift'],
              lastVerifyPassTs: TS + 85_000,
              lastVerifyPassSummary: 'Swift 测试 203/203 通过',
            },
          }),
        ],
      }),
    });

    const failingWorker = makeAgySession({
      sessionId: 'agy-child-fail-first',
      agentType: 'antigravity',
      parentSessionId: 'agy-orch-recover-fail',
      subagentType: 'macOS UI Worker',
      liveState: 'idle',
      lastActivityAt: TS + 45_000,
      projection: makeProjection({
        sessionId: 'agy-child-fail-first',
        agentType: 'antigravity',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'child-fail-t1',
            turnIndex: 0,
            startedAt: TS + 5_000,
            endedAt: TS + 45_000,
            isRunning: false,
            actionCount: 6,
            touchedFiles: ['macos/Sources/AgentPulseNotch/Views/WaveCardView.swift'],
            deliveryReceipt: {
              verdict: 'failing_exit',
              summary: '改 1 文件 · 末次校验仍失败',
              mutatedSourceFiles: 1,
              uncoveredStacks: ['swift'],
              followUpPrompt: '请修复失败的 Swift 单测',
            },
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([orch, failingWorker], { nowMs: TS + 100_000 })[0]!.waves[0]!;
    expect(wave.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(wave.health).toBe('healthy');
  });

  it('纯 thinking 静默（无命令诊断/报错/具体步骤）的 stalled 子任务降级为 amber 温和提示，有具体错误仍保留 red 护栏', () => {
    const lastActivityAt = TS + 10_000;
    const nowMs = lastActivityAt + 610_000; // 10m 10s

    const orch = makeSession({
      sessionId: 'orch-calm',
      agentType: 'antigravity',
      liveState: 'thinking',
      lastActivityAt: nowMs - 2_000,
      projection: makeProjection({
        sessionId: 'orch-calm',
        agentType: 'antigravity',
        lifecycleState: 'thinking',
        turns: [makeTurn({ isRunning: true, endedAt: undefined, startedAt: TS, touchedFiles: [] })],
      }),
    });

    const quietThinkingChild = makeSession({
      sessionId: 'child-quiet-thinking',
      agentType: 'antigravity',
      parentSessionId: 'orch-calm',
      subagentType: 'Research Worker',
      liveState: 'stalled',
      lastActivityAt,
      projection: makeProjection({
        sessionId: 'child-quiet-thinking',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            isRunning: true,
            endedAt: undefined,
            startedAt: TS + 5_000,
            currentStepLabel: 'LLM 深度思考中',
            touchedFiles: [],
          }),
        ],
      }),
    });

    const calmWave = buildWorkspaceSummaries([orch, quietThinkingChild], { nowMs })[0]!.waves[0]!;
    expect(calmWave.activeGuardrail?.code).toBe('stalled');
    expect(calmWave.activeGuardrail?.severity).toBe('amber');
    expect(calmWave.activeGuardrail?.proactiveBanner).toBe(false);
    expect(calmWave.activeGuardrail?.reason).toContain('已静默 10m 10s（可能在生成长内容或连接中断）');
    expect(calmWave.activeGuardrail?.steeringPrompt).toBe(
      '刚才任务长时间未返回响应，请确认是否仍在推进或换个更轻量的分步方案继续。',
    );
    expect(calmWave.activeAlertBanner).toBeUndefined();
    expect(calmWave.health).toBe('watch');

    // 一旦有具体命令诊断或报错或具体步骤，立即恢复 red 主动横幅护栏
    const erroredChild = makeSession({
      sessionId: 'child-concrete-error',
      agentType: 'antigravity',
      parentSessionId: 'orch-calm',
      subagentType: 'Build Worker',
      liveState: 'stalled',
      lastActivityAt,
      projection: makeProjection({
        sessionId: 'child-concrete-error',
        agentType: 'antigravity',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            isRunning: true,
            endedAt: undefined,
            startedAt: TS + 5_000,
            currentStepLabel: '正在执行 npm test',
            lastErrorMessage: 'Request timed out after 60s',
            touchedFiles: [],
          }),
        ],
      }),
    });

    const redWave = buildWorkspaceSummaries([orch, erroredChild], { nowMs })[0]!.waves[0]!;
    expect(redWave.activeGuardrail?.code).toBe('stalled');
    expect(redWave.activeGuardrail?.severity).toBe('red');
    expect(redWave.activeGuardrail?.proactiveBanner).toBe(true);
    expect(redWave.activeAlertBanner).toBe(redWave.activeGuardrail?.reason);
    expect(redWave.health).toBe('alert');
  });

  it('单会话波次处于活跃 stalled 时不提前附带 verified_pass deliveryReceipt，避免客户端误判为已结束并吞掉红框', () => {
    const nowMs = TS + 180_000;
    const stalledPi = makeSession({
      sessionId: 'pi-stalled-after-compile',
      agentType: 'pi',
      cwd: '/work/train-server',
      projectName: 'TRA-1847',
      liveState: 'stalled',
      isActive: true,
      lastActivityAt: nowMs - 75_000,
      stalledDiagnosis: {
        processState: 'silent_hung',
        actionability: 'intervene_now',
        commandName: 'python3',
        elapsedMs: 75_000,
        baselineP90Ms: 22_000,
        summary: '进程静默挂起（CPU 0%），疑似阻塞等输入或网络无响应',
        actionHint: '不会自动恢复 · 切终端按 Esc 中断，再粘纠偏',
      },
      projection: makeProjection({
        sessionId: 'pi-stalled-after-compile',
        agentType: 'pi',
        cwd: '/work/train-server',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            isRunning: true,
            endedAt: undefined,
            startedAt: TS,
            currentStepLabel: '正在执行 python3',
            currentStepStartedAt: nowMs - 75_000,
            touchedFiles: ['/work/train-server/GrabLoginSuccessProducer.java'],
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · 验证通过',
              mutatedSourceFiles: 1,
            },
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([stalledPi], { nowMs })[0]!.waves[0]!;
    expect(wave.isRunning).toBe(false);
    expect(wave.health).toBe('alert');
    expect(wave.activeGuardrail?.code).toBe('stalled');
    expect(wave.activeGuardrail?.severity).toBe('red');
    expect(wave.deliveryReceipt).toBeUndefined();
  });
});

// ============================================================================
// Subagent 分组归并、防误吞与去重回归保护
// ============================================================================

describe('buildWorkspaceSummaries · Subagent 分组归并与去重回归保护', () => {
  it('跨仓 parentSessionId（同级目录/worktree）统一折叠回根父会话 Tab，不生成独立顶层 Tab', () => {
    const rootCwd = '/work/train-server-reclone';
    const siblingCwdA = '/work/trade-galaxy-server';
    const siblingCwdB = '/work/honour';

    const root = makeAgySession({
      sessionId: 'agy-root',
      cwd: rootCwd,
      projectName: 'train-server-reclone',
      liveState: 'thinking',
      lastActivityAt: TS + 120_000,
      projection: makeProjection({
        sessionId: 'agy-root',
        agentType: AGY,
        cwd: rootCwd,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'root-t1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '跨仓联调交易链路',
          }),
        ],
      }),
    });

    const childA = makeAgySession({
      sessionId: 'agy-child-cross',
      parentSessionId: 'agy-root',
      subagentType: 'Trade Galaxy Worker',
      cwd: siblingCwdA,
      projectName: 'trade-galaxy-server',
      liveState: 'executing_tool',
      lastActivityAt: TS + 100_000,
      projection: makeProjection({
        sessionId: 'agy-child-cross',
        agentType: AGY,
        cwd: siblingCwdA,
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'ca-t1',
            startedAt: TS + 10_000,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '排查 trade-galaxy-server 接口',
          }),
        ],
      }),
    });

    const childB = makeSession({
      sessionId: 'claude-child-cross',
      agentType: 'claude_code',
      parentSessionId: 'agy-root',
      cwd: siblingCwdB,
      projectName: 'honour',
      liveState: 'thinking',
      lastActivityAt: TS + 110_000,
      projection: makeProjection({
        sessionId: 'claude-child-cross',
        agentType: 'claude_code',
        cwd: siblingCwdB,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'cb-t1',
            startedAt: TS + 20_000,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '检查 honour 配置',
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([root, childA, childB], {
      filterUnknownWorkspaces: true,
    });
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]!.id).toBe(rootCwd);
    expect(workspaces[0]!.projectName).toBe('train-server-reclone');
    expect(workspaces[0]!.waves).toHaveLength(1);
    const wave = workspaces[0]!.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.totalWorkerCount).toBe(2);
    expect(
      wave.workers
        .filter((w) => w.role === 'worker')
        .map((w) => w.sessionId)
        .sort(),
    ).toEqual(['agy-child-cross', 'claude-child-cross']);
  });

  it('filterUnknownWorkspaces=true 时保留活跃子会话引用的空闲空壳祖先，防止子会话孤立成 Tab', () => {
    const idleEmptyRoot = makeAgySession({
      sessionId: 'agy-empty-root',
      cwd: '/work/parent-repo',
      projectName: 'parent-repo',
      liveState: 'idle',
      headline: '空闲',
      lastActivityAt: TS,
      projection: makeProjection({
        sessionId: 'agy-empty-root',
        agentType: AGY,
        cwd: '/work/parent-repo',
        lifecycleState: 'idle',
        turns: [],
        episodes: [],
        currentTurnPrompt: '',
        summary: {
          sessionId: 'agy-empty-root',
          totalTurns: 0,
          totalFacts: 0,
          totalActions: 0,
          totalMutations: 0,
          totalVerifyPasses: 0,
          totalVerifyFails: 0,
          totalProbes: 0,
          activeAlerts: 0,
        },
      }),
    });

    const activeChild = makeSession({
      sessionId: 'pi-active-child',
      agentType: 'pi',
      parentSessionId: 'agy-empty-root',
      cwd: '/work/other-repo',
      projectName: 'other-repo',
      liveState: 'executing_tool',
      lastActivityAt: TS + 20_000,
      projection: makeProjection({
        sessionId: 'pi-active-child',
        agentType: 'pi',
        cwd: '/work/other-repo',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'c-t1',
            startedAt: TS + 5_000,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '跨仓执行任务',
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([idleEmptyRoot, activeChild], {
      filterUnknownWorkspaces: true,
    });
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]!.id).toBe('/work/parent-repo');
    expect(workspaces[0]!.waves[0]!.workers.map((w) => w.sessionId)).toEqual([
      'agy-empty-root',
      'pi-active-child',
    ]);
  });

  it('三级嵌套跨仓（root → child → grandchild）统一归并进 root 工作区与对应 Turn 的 childWorkers', () => {
    const root = makeAgySession({
      sessionId: 'nest-root',
      cwd: '/work/repo-root',
      projectName: 'repo-root',
      liveState: 'thinking',
      lastActivityAt: TS + 90_000,
      projection: makeProjection({
        sessionId: 'nest-root',
        agentType: AGY,
        cwd: '/work/repo-root',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'nr-t1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '协调三层跨仓任务',
          }),
        ],
      }),
    });

    const child = makeAgySession({
      sessionId: 'nest-child',
      parentSessionId: 'nest-root',
      cwd: '/work/repo-child',
      projectName: 'repo-child',
      liveState: 'thinking',
      lastActivityAt: TS + 80_000,
      projection: makeProjection({
        sessionId: 'nest-child',
        agentType: AGY,
        cwd: '/work/repo-child',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'nc-t1',
            startedAt: TS + 10_000,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '在 repo-child 分派孙任务',
          }),
        ],
      }),
    });

    const grandchild = makePiSession(
      'nest-grandchild',
      {
        startedAt: TS + 20_000,
        endedAt: undefined,
        isRunning: true,
        userPrompt: '在 repo-grandchild 改代码',
      },
      {
        parentSessionId: 'nest-child',
        cwd: '/work/repo-grandchild',
        projectName: 'repo-grandchild',
        liveState: 'executing_tool',
        lastActivityAt: TS + 70_000,
      },
    );

    const workspaces = buildWorkspaceSummaries([root, child, grandchild]);
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]!.id).toBe('/work/repo-root');
    expect(workspaces[0]!.waves).toHaveLength(1);
    const wave = workspaces[0]!.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.primarySessionId).toBe('nest-root');
    expect(wave.totalWorkerCount).toBe(2);
    expect(wave.workers[0]!.sessionId).toBe('nest-root');
    expect(wave.workers[0]!.role).toBe('orchestrator');
    expect(
      wave.workers
        .filter((w) => w.role === 'worker')
        .map((w) => w.sessionId)
        .sort(),
    ).toEqual(['nest-child', 'nest-grandchild']);
  });

  it('AGY 14h 长 Turn 期间同目录独立 Pi / Claude Code / Codex 会话绝不被吞并，且多轮 Pi 不受 hc 兜底影响', () => {
    const HOUR_MS = 60 * 60 * 1000;
    const agy = makeAgySession({
      sessionId: 'agy-long',
      liveState: 'thinking',
      lastActivityAt: TS + 14 * HOUR_MS,
      projection: makeProjection({
        sessionId: 'agy-long',
        agentType: AGY,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'long-t1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            actionCount: 12,
            userPrompt: '长会话持续重构主干',
          }),
        ],
      }),
    });

    const independentPi = makePiSession('pi-independent', {
      startedAt: TS + 2 * HOUR_MS,
      endedAt: TS + 2 * HOUR_MS + 300_000,
      userPrompt: '独立 Pi 修一个小脚本',
    });

    const independentClaude = makeSession({
      sessionId: 'claude-independent',
      agentType: 'claude_code',
      liveState: 'idle',
      lastActivityAt: TS + 5 * HOUR_MS + 120_000,
      projection: makeProjection({
        sessionId: 'claude-independent',
        agentType: 'claude_code',
        turns: [
          makeTurn({
            id: 'cl-t1',
            startedAt: TS + 5 * HOUR_MS,
            endedAt: TS + 5 * HOUR_MS + 120_000,
            userPrompt: '独立 Claude 查日志',
          }),
        ],
      }),
    });

    const independentCodex = makeSession({
      sessionId: 'codex-independent',
      agentType: 'codex',
      liveState: 'idle',
      lastActivityAt: TS + 8 * HOUR_MS + 120_000,
      projection: makeProjection({
        sessionId: 'codex-independent',
        agentType: 'codex',
        turns: [
          makeTurn({
            id: 'cx-t1',
            startedAt: TS + 8 * HOUR_MS,
            endedAt: TS + 8 * HOUR_MS + 120_000,
            userPrompt: '独立 Codex 跑基准',
          }),
        ],
      }),
    });

    const workspace = buildWorkspaceSummaries(
      [agy, independentPi, independentClaude, independentCodex],
      { maxWavesPerWorkspace: 10 },
    )[0]!;
    expect(workspace.waves).toHaveLength(4);
    const agyWave = workspace.waves.find((w) => w.primarySessionId === 'agy-long')!;
    expect(agyWave.mode).toBe('single_turn');
    expect(agyWave.workers).toHaveLength(1);
    expect(workspace.waves.some((w) => w.primarySessionId === 'pi-independent')).toBe(true);
    expect(workspace.waves.some((w) => w.primarySessionId === 'claude-independent')).toBe(true);
    expect(workspace.waves.some((w) => w.primarySessionId === 'codex-independent')).toBe(true);

    // 即使 AGY 带显式 hc run，多轮人工对话的 Pi（>=2 valid turns）也绝不误吞；仅单轮 Pi 走 hc 兼容归并。
    const agyWithHc = makeAgySession({
      sessionId: 'agy-hc',
      liveState: 'idle',
      lastActivityAt: TS + 600_000,
      projection: makeProjection({
        sessionId: 'agy-hc',
        agentType: AGY,
        turns: [
          makeTurn({
            id: 'hc-t1',
            startedAt: TS,
            endedAt: TS + 600_000,
            timeline: [
              { id: 'step-hc', ts: TS + 5_000, kind: 'command', label: 'hc run', status: 'ok' },
            ],
          }),
        ],
      }),
    });
    const singleTurnPi = makePiSession('pi-hc-single', {
      startedAt: TS + 10_000,
      endedAt: TS + 120_000,
      userPrompt: '单轮 hc worker',
    });
    const multiTurnPi = makeSession({
      sessionId: 'pi-human-multi',
      agentType: 'pi',
      lastActivityAt: TS + 300_000,
      projection: makeProjection({
        sessionId: 'pi-human-multi',
        agentType: 'pi',
        turns: [
          makeTurn({ id: 'mh-1', turnIndex: 0, startedAt: TS + 20_000, endedAt: TS + 100_000 }),
          makeTurn({ id: 'mh-2', turnIndex: 1, startedAt: TS + 150_000, endedAt: TS + 300_000 }),
        ],
      }),
    });
    const hcWs = buildWorkspaceSummaries([agyWithHc, singleTurnPi, multiTurnPi])[0]!;
    const hcOrchWave = hcWs.waves.find((w) => w.primarySessionId === 'agy-hc')!;
    expect(hcOrchWave.mode).toBe('parallel_wave');
    expect(hcOrchWave.totalWorkerCount).toBe(1);
    expect(hcOrchWave.workers.filter((w) => w.role === 'worker').map((w) => w.sessionId)).toEqual([
      'pi-hc-single',
    ]);
    expect(hcWs.waves.some((w) => w.primarySessionId === 'pi-human-multi')).toBe(true);
  });

  it('非 AGY 父会话（Claude Code / Pi）带 parentSessionId 子会话时识别为主从波次且保留自然角色名', () => {
    const claudeParent = makeSession({
      sessionId: 'claude-parent',
      agentType: 'claude_code',
      liveState: 'executing_tool',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'claude-parent',
        agentType: 'claude_code',
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'cp-t1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '重构鉴权模块并委派子代理排查单测',
          }),
        ],
      }),
    });

    const claudeChild = makeSession({
      sessionId: 'claude-child',
      agentType: 'claude_code',
      parentSessionId: 'claude-parent',
      subagentType: 'Auth Reviewer',
      liveState: 'thinking',
      lastActivityAt: TS + 50_000,
      projection: makeProjection({
        sessionId: 'claude-child',
        agentType: 'claude_code',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'cc-t1',
            startedAt: TS + 10_000,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '检查 token 过期测试',
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([claudeParent, claudeChild])[0]!;
    expect(ws.waves).toHaveLength(1);
    const wave = ws.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.orchestratorAgentType).toBe('claude_code');
    expect(wave.totalWorkerCount).toBe(1);
    expect(wave.workers).toHaveLength(2);
    expect(wave.workers[0]!.sessionId).toBe('claude-parent');
    expect(wave.workers[0]!.role).toBe('orchestrator');
    expect(wave.workers[0]!.roleTitle).not.toBe('Antigravity 主控');
    expect(wave.workers[1]!.sessionId).toBe('claude-child');
    expect(wave.workers[1]!.role).toBe('worker');
    expect(wave.workers[1]!.roleTitle).toBe('Auth Reviewer');
  });

  it('buildOrchestratedWave 对 childWorkers 与 wave.subagents 做 1 对 1 去重，消除双重计数但不误删未建会话的同名调用', () => {
    const orch = makeAgySession({
      sessionId: 'agy-dedup-orch',
      liveState: 'thinking',
      lastActivityAt: TS + 90_000,
      projection: makeProjection({
        sessionId: 'agy-dedup-orch',
        agentType: AGY,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'do-t1',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '并行派发多个子任务',
            subagents: [
              {
                id: 'deadbeef1234',
                name: 'Codebase Researcher',
                taskSnippet: '扫描工作区并整理目录依赖关系',
                status: 'running',
                startedAt: TS + 1_000,
              },
              {
                id: 'call-reviewer-1',
                name: 'reviewer',
                taskSnippet: '审查领域层代码改动是否合规',
                status: 'running',
                startedAt: TS + 2_000,
              },
              {
                id: 'call-reviewer-2',
                name: 'reviewer',
                taskSnippet: '审查适配器解析逻辑边界条件',
                status: 'done',
                startedAt: TS + 3_000,
                endedAt: TS + 10_000,
              },
              {
                id: 'call-other',
                name: 'Test Runner',
                taskSnippet: '运行全量回归测试集合',
                status: 'done',
                startedAt: TS + 4_000,
                endedAt: TS + 15_000,
              },
            ],
          }),
        ],
      }),
    });

    const childById = makeAgySession({
      sessionId: 'deadbeef1234-5678-90ab-cdef-1234567890ab',
      parentSessionId: 'agy-dedup-orch',
      subagentType: 'Codebase Researcher',
      liveState: 'executing_tool',
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'deadbeef1234-5678-90ab-cdef-1234567890ab',
        agentType: AGY,
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'c1-t1',
            startedAt: TS + 5_000,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '扫描工作区并整理目录依赖关系',
          }),
        ],
      }),
    });

    const childByName = makePiSession(
      'pi-reviewer-session',
      {
        startedAt: TS + 6_000,
        endedAt: undefined,
        isRunning: true,
        userPrompt: '审查领域层代码改动是否合规',
      },
      {
        parentSessionId: 'agy-dedup-orch',
        subagentType: 'reviewer',
        liveState: 'executing_tool',
        lastActivityAt: TS + 70_000,
      },
    );

    const wave = buildWorkspaceSummaries([orch, childById, childByName])[0]!.waves[0]!;
    expect(wave.totalWorkerCount).toBe(2);
    expect(wave.subagents?.map((s) => s.id)).toEqual(['call-reviewer-2', 'call-other']);
  });

  it('buildOrchestratedWave 不把子任务的 historical stopAttribution 冒泡给已干净收口的主控波次', () => {
    const orch = makeAgySession({
      sessionId: 'agy-clean-orch',
      liveState: 'idle',
      lastActivityAt: TS + 100_000,
      projection: makeProjection({
        sessionId: 'agy-clean-orch',
        agentType: AGY,
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'orch-t1',
            startedAt: TS,
            endedAt: TS + 100_000,
            isRunning: false,
            stopAttribution: undefined,
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '全量验证通过',
              mutatedSourceFiles: 1,
              verifiedStacks: ['ts'],
              lastVerifyPassTs: TS + 95_000,
            },
          }),
        ],
      }),
    });

    const childWithError = makePiSession(
      'pi-child-503',
      {
        startedAt: TS + 5_000,
        endedAt: TS + 40_000,
        isRunning: false,
        stopAttribution: {
          kind: 'llm_api_error',
          blame: 'llm',
          severity: 'red',
          label: '网络波动中断',
          reason: '网络或流连接中断：HTTP 503',
          retryable: true,
        },
      },
      {
        parentSessionId: 'agy-clean-orch',
        subagentType: 'worker',
        liveState: 'aborted',
        lastActivityAt: TS + 40_000,
      },
    );

    const wave = buildWorkspaceSummaries([orch, childWithError])[0]!.waves[0]!;
    expect(wave.totalWorkerCount).toBe(1);
    expect(wave.stopAttribution).toBeUndefined();
    expect(wave.health).toBe('healthy');
  });

  it('buildOrchestratedWave 仍保留主控自身产生的 stopAttribution（含 completedBeforeStop 降级为 amber/watch）', () => {
    const orchRed = makeAgySession({
      sessionId: 'agy-err-orch',
      liveState: 'aborted',
      lastActivityAt: TS + 100_000,
      projection: makeProjection({
        sessionId: 'agy-err-orch',
        agentType: AGY,
        lifecycleState: 'aborted',
        turns: [
          makeTurn({
            id: 'orch-err-t1',
            startedAt: TS,
            endedAt: TS + 100_000,
            isRunning: false,
            stopAttribution: {
              kind: 'llm_api_error',
              blame: 'llm',
              severity: 'red',
              label: '网络波动中断',
              reason: '网络或流连接中断：HTTP 503',
              retryable: true,
            },
          }),
        ],
      }),
    });

    const childClean = makePiSession(
      'pi-child-ok',
      {
        startedAt: TS + 5_000,
        endedAt: TS + 40_000,
        isRunning: false,
      },
      {
        parentSessionId: 'agy-err-orch',
        subagentType: 'worker',
        liveState: 'idle',
        lastActivityAt: TS + 40_000,
      },
    );

    const redWave = buildWorkspaceSummaries([orchRed, childClean])[0]!.waves[0]!;
    expect(redWave.stopAttribution?.kind).toBe('llm_api_error');
    expect(redWave.stopAttribution?.severity).toBe('red');
    expect(redWave.health).toBe('alert');

    const orchAmber = makeAgySession({
      sessionId: 'agy-amber-orch',
      liveState: 'aborted',
      lastActivityAt: TS + 100_000,
      projection: makeProjection({
        sessionId: 'agy-amber-orch',
        agentType: AGY,
        lifecycleState: 'aborted',
        turns: [
          makeTurn({
            id: 'orch-amber-t1',
            startedAt: TS,
            endedAt: TS + 100_000,
            isRunning: false,
            stopAttribution: {
              kind: 'llm_api_error',
              blame: 'llm',
              severity: 'amber',
              label: '收尾流中断（产物已落地）',
              reason: '已执行完成 `mcak release 0.1.3`，仅收尾回复时网络中断',
              completedBeforeStop: true,
              irreversibleCommand: 'mcak release 0.1.3',
              retryable: false,
            },
          }),
        ],
      }),
    });

    const childClean2 = makePiSession(
      'pi-child-ok-2',
      {
        startedAt: TS + 5_000,
        endedAt: TS + 40_000,
        isRunning: false,
      },
      {
        parentSessionId: 'agy-amber-orch',
        subagentType: 'worker',
        liveState: 'idle',
        lastActivityAt: TS + 40_000,
      },
    );

    const amberWave = buildWorkspaceSummaries([orchAmber, childClean2])[0]!.waves[0]!;
    expect(amberWave.stopAttribution?.severity).toBe('amber');
    expect(amberWave.stopAttribution?.completedBeforeStop).toBe(true);
    expect(amberWave.health).toBe('watch');
  });
});

describe('buildWorkspaceSummaries · P0 止血回归（thinking 防孤儿覆盖 / 工具名人类化 / projectName 防 UUID）', () => {
  it('liveState === thinking 且无 activeTool 时不被 turn.timeline 孤儿 mutate running 节点覆盖', () => {
    const orphanTs = TS + 1_000;
    const thinkingAt = TS + 300_000;
    const session = makeSession({
      sessionId: 'sess-thinking-orphan',
      liveState: 'thinking',
      lastActivityAt: thinkingAt,
      activeTool: undefined,
      projection: makeProjection({
        sessionId: 'sess-thinking-orphan',
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'turn-orphan',
            isRunning: true,
            endedAt: undefined,
            startedAt: TS,
            currentStepStartedAt: orphanTs,
            currentStepLabel: '正在修改 文件',
            timeline: [
              {
                id: 'orphan-edit',
                ts: orphanTs,
                kind: 'edit',
                label: '正在修改 文件',
                status: 'running',
              },
            ],
          }),
        ],
      }),
    });

    const wave = buildWorkspaceSummaries([session])[0]!.waves[0]!;
    expect(wave.currentStepLabel).toBe('LLM 深度思考中');
    expect(wave.currentStepStartedAt).toBe(thinkingAt);

    const withNote = makeSession({
      ...session,
      sessionId: 'sess-thinking-note',
      projection: {
        ...session.projection,
        sessionId: 'sess-thinking-note',
        turns: [
          makeTurn({
            id: 'turn-note',
            isRunning: true,
            endedAt: undefined,
            startedAt: TS,
            currentStepStartedAt: orphanTs,
            currentStepLabel: '正在修改代码',
            liveProgressNote: '正在对比两个分支的接口差异',
            timeline: [
              {
                id: 'orphan-edit-2',
                ts: orphanTs,
                kind: 'edit',
                label: '正在修改代码',
                status: 'running',
              },
            ],
          }),
        ],
      },
    });
    const noteWave = buildWorkspaceSummaries([withNote])[0]!.waves[0]!;
    expect(noteWave.currentStepLabel).toBe('正在对比两个分支的接口差异');
    expect(noteWave.currentStepStartedAt).toBe(thinkingAt);
  });

  it('formatLiveToolStep 完整人类化 AGY/MCP 工具名', () => {
    const cases: readonly (readonly [string, string | undefined, string])[] = [
      ['replace_file_content', '/repo/src/a.ts', '修改文件：a.ts'],
      ['multi_replace_file_content', '/repo/src/b.ts', '修改文件：b.ts'],
      ['apply_edits', undefined, '修改文件'],
      ['write_file', '/repo/src/new.ts', '写入文件：new.ts'],
      ['view_file', '/repo/src/c.ts', '查阅代码：c.ts'],
      ['read_slices', undefined, '查阅代码'],
      ['quick_outline', undefined, '查阅代码'],
      ['list_dir', '/repo/src', '检索文件：src'],
      ['find_by_name', '*.ts', '检索文件：*.ts'],
      ['batch_search', undefined, '检索文件'],
      ['mcp_agy-fast_fast_run_checks', 'npm run typecheck', '执行校验：npm run typecheck'],
      ['mcp_linear_list_issues', undefined, '调用工具：list issues'],
    ];

    for (const [toolName, detail, expected] of cases) {
      const sess = makeSession({
        sessionId: `sess-${toolName}`,
        liveState: 'executing_tool',
        lastActivityAt: TS + 5_000,
        activeTool: {
          toolName,
          startedAt: TS + 4_000,
          ...(detail === undefined ? {} : { detail }),
        },
        projection: makeProjection({
          sessionId: `sess-${toolName}`,
          lifecycleState: 'executing_tool',
          turns: [makeTurn({ isRunning: true, endedAt: undefined })],
        }),
      });
      const wave = buildWorkspaceSummaries([sess])[0]!.waves[0]!;
      expect(wave.currentStepLabel).toBe(expected);
      expect(wave.currentStepLabel).not.toContain('mcp_');
    }
  });

  it('isGenericMulticaPrompt 识别「执行 Multica 任务」，且 workspace projectName 过滤裸 UUID 与 workdir', () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    const multicaSession = makeSession({
      sessionId: 'sess-multica-generic',
      cwd: `/Users/dev/multica_workspaces/${uuid}/a1b2c3d4/workdir`,
      projectName: 'workdir',
      liveState: 'idle',
      lastActivityAt: TS + 10_000,
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        workspaceId: uuid,
        issueId: 'aaaa1111-bbbb-2222-cccc-333333333101',
        identifier: 'TRA-301',
        title: '修复工作区展示',
      },
      projection: makeProjection({
        sessionId: 'sess-multica-generic',
        cwd: `/Users/dev/multica_workspaces/${uuid}/a1b2c3d4/workdir`,
        turns: [makeTurn({ userPrompt: '执行 Multica 任务' })],
      }),
    });

    const uuidDirSession = makeSession({
      sessionId: 'sess-uuid-cwd',
      cwd: `/Users/dev/work/vigil-app/${uuid}`,
      projectName: uuid,
      liveState: 'idle',
      lastActivityAt: TS + 10_000,
      projection: makeProjection({
        sessionId: 'sess-uuid-cwd',
        cwd: `/Users/dev/work/vigil-app/${uuid}`,
        turns: [makeTurn({ userPrompt: '检查构建脚本' })],
      }),
    });

    const workspaces = buildWorkspaceSummaries([multicaSession, uuidDirSession]);
    const multicaWs = workspaces.find((ws) => ws.id === 'multica:TRA-301');
    const uuidWs = workspaces.find((ws) => ws.id.includes(uuid));
    expect(multicaWs?.waves[0]?.title).toBe('修复工作区展示');
    expect(uuidWs?.projectName).toBe('vigil-app');
  });

  it('formatLiveToolStep 剥离 cd 前缀；stalled 无套娃且不含「已手动中止」；无 prompt 不拿空闲/思考中充数', () => {
    const cdShell = makeSession({
      sessionId: 'sess-cd-shell',
      liveState: 'executing_tool',
      lastActivityAt: TS + 5_000,
      activeTool: {
        toolName: 'run_command',
        detail: 'cd /Users/dev/multica_workspaces/abc && git status',
        startedAt: TS + 4_000,
      },
      projection: makeProjection({
        sessionId: 'sess-cd-shell',
        lifecycleState: 'executing_tool',
        turns: [makeTurn({ isRunning: true, endedAt: undefined })],
      }),
    });
    const cdWave = buildWorkspaceSummaries([cdShell])[0]!.waves[0]!;
    expect(cdWave.currentStepLabel).toBe('调用命令：git status');

    const stalledSession = makeSession({
      sessionId: 'sess-stalled-clean',
      liveState: 'stalled',
      lastActivityAt: TS + 5_000,
      projection: makeProjection({
        sessionId: 'sess-stalled-clean',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            isRunning: true,
            endedAt: undefined,
            currentStepLabel: '正在运行 npm test',
          }),
        ],
      }),
    });
    const stalledWave = buildWorkspaceSummaries([stalledSession], { nowMs: TS + 20_000 })[0]!.waves[0]!;
    expect(stalledWave.activeGuardrail?.steeringPrompt).not.toContain('已手动中止');
    expect(stalledWave.activeGuardrail?.reason).not.toContain('当前步骤「当前步骤」');

    const noPromptIdle = makeSession({
      sessionId: 'sess-no-prompt',
      liveState: 'thinking',
      headline: '思考中 · 尚未产生动作',
      lastActivityAt: TS + 5_000,
      projection: makeProjection({
        sessionId: 'sess-no-prompt',
        lifecycleState: 'thinking',
        currentTurnPrompt: '',
        episodes: [],
        turns: [],
      }),
    });
    const noPromptWave = buildWorkspaceSummaries([noPromptIdle])[0]!.waves[0]!;
    expect(noPromptWave.userPrompt).not.toBe('思考中');
    expect(noPromptWave.userPrompt).not.toBe('空闲');
    expect(noPromptWave.workers[0]?.promptSnippet).toBe('');
  });

  it('跨目录在真实仓库运行的 Multica 子代理会话通过 prompt 路径引用自动归并回父任务 Workspace，且不误劫持无关老会话', () => {
    const wsUuid = '019d57d5-a8b9-7e10-810e-a76f9eb2953c';
    const taskShortId = 'a1b2c3d4';
    const multicaParent = makeSession({
      sessionId: 'sess-tra-1851',
      agentType: 'pi',
      cwd: `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir`,
      projectName: 'workdir',
      liveState: 'thinking',
      isActive: true,
      lastActivityAt: TS + 20_000,
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        workspaceId: wsUuid,
        taskShortId,
        issueId: 'issue-1851',
        identifier: 'TRA-1851',
        title: '修复抢票页下单逻辑',
        rootIssueId: 'issue-1847',
        rootIdentifier: 'TRA-1847',
        rootTitle: '抢票主需求',
      },
      projection: makeProjection({
        sessionId: 'sess-tra-1851',
        cwd: `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir`,
        turns: [
          makeTurn({
            id: 'turn-parent-1',
            startedAt: TS,
            userPrompt: '执行 Multica 任务',
            isRunning: true,
            endedAt: undefined,
          }),
        ],
      }),
    });

    const escapedSubagent = makeSession({
      sessionId: 'sess-checkout-sub',
      agentType: 'pi',
      cwd: '/Users/dev/work/project/web_app_checkout',
      projectName: 'web_app_checkout',
      liveState: 'executing_tool',
      isActive: true,
      lastActivityAt: TS + 25_000,
      projection: makeProjection({
        sessionId: 'sess-checkout-sub',
        cwd: '/Users/dev/work/project/web_app_checkout',
        turns: [
          makeTurn({
            id: 'turn-sub-1',
            startedAt: TS + 5_000,
            userPrompt: `你是子代理，不碰 Multica 和 Jira，只读这两份文件照它做：1. /Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir/SPEC.md`,
            isRunning: true,
            endedAt: undefined,
            inspectedFiles: [
              `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir/SPEC.md`,
            ],
          }),
        ],
      }),
    });

    // 不相关的老会话（5 小时前启动、含 /compact 且无子代理信号）：即使读过同类路径也不应被误归并
    const unrelatedOldSession = makeSession({
      sessionId: 'sess-old-manual',
      agentType: 'pi',
      cwd: '/Users/dev/work/project/manual-repo',
      projectName: 'manual-repo',
      liveState: 'idle',
      lastActivityAt: TS - 3 * 60 * 60 * 1000,
      projection: makeProjection({
        sessionId: 'sess-old-manual',
        cwd: '/Users/dev/work/project/manual-repo',
        turns: [
          makeTurn({
            id: 'turn-old-1',
            startedAt: TS - 5 * 60 * 60 * 1000,
            userPrompt: '/compact 整理上下文后继续分析老问题',
            inspectedFiles: [
              `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir/README.md`,
            ],
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([
      multicaParent,
      escapedSubagent,
      unrelatedOldSession,
    ]);

    expect(workspaces.some((ws) => ws.projectName === 'web_app_checkout')).toBe(false);
    const multicaWs = workspaces.find((ws) => ws.id === 'multica:TRA-1847');
    const manualWs = workspaces.find((ws) => ws.projectName === 'manual-repo');
    expect(multicaWs).toBeDefined();
    expect(manualWs).toBeDefined();
    expect(multicaWs?.totalSessionCount).toBe(2);
    expect(
      multicaWs?.waves.some((wave) =>
        wave.workers.some(
          (worker) =>
            worker.sessionId === 'sess-checkout-sub' &&
            worker.externalTask?.targetRepo === 'web_app_checkout',
        ),
      ),
    ).toBe(true);
    expect(multicaWs?.externalTaskRequirement?.targetRepo).toBe('web_app_checkout');
    expect(
      manualWs?.waves.every((wave) =>
        wave.workers.every((worker) => worker.sessionId === 'sess-old-manual'),
      ),
    ).toBe(true);
  });

  it('本地非外部任务主控派发的子代理即使在 prompt 中引用 multica_workspaces 路径做排查/单测，也不得被外部任务劫持或把本地工作区顶栏改名', () => {
    const wsUuid = 'a1b0b60f-bb9d-45aa-9a0f-df2f61ba264e';
    const taskShortId = '75f6edb9';
    const multicaParent = makeSession({
      sessionId: 'pi-tra-2150',
      agentType: 'pi',
      cwd: `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir`,
      projectName: 'workdir',
      liveState: 'thinking',
      isActive: true,
      lastActivityAt: TS + 20_000,
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        workspaceId: wsUuid,
        taskShortId,
        issueId: 'issue-2150',
        identifier: 'TRA-2150',
        title: '研发：占座优化',
        rootIssueId: 'issue-2149',
        rootIdentifier: 'TRA-2149',
        rootTitle: '占座优化-登录引导优化C端部分',
      },
      projection: makeProjection({
        sessionId: 'pi-tra-2150',
        cwd: `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir`,
        turns: [
          makeTurn({
            id: 'turn-multica-1',
            startedAt: TS,
            userPrompt: '执行 Multica 任务',
            isRunning: true,
            endedAt: undefined,
          }),
        ],
      }),
    });

    const localAgyMaster = makeSession({
      sessionId: 'agy-agentbuild-master',
      agentType: 'antigravity',
      cwd: '/Users/dev/work/agentBuild',
      projectName: 'agentBuild',
      liveState: 'idle',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'agy-agentbuild-master',
        cwd: '/Users/dev/work/agentBuild',
        turns: [
          makeTurn({
            id: 'turn-local-1',
            startedAt: TS + 2_000,
            endedAt: TS + 30_000,
            userPrompt: '修复 Swift 静态 for 循环 Diff 解析',
          }),
        ],
      }),
    });

    const localAgySubagent = makeSession({
      sessionId: 'agy-agentbuild-sub',
      agentType: 'antigravity',
      parentSessionId: 'agy-agentbuild-master',
      subagentType: 'self',
      cwd: '/Users/dev/work/agentBuild',
      projectName: 'agentBuild',
      liveState: 'idle',
      lastActivityAt: TS + 28_000,
      projection: makeProjection({
        sessionId: 'agy-agentbuild-sub',
        cwd: '/Users/dev/work/agentBuild',
        turns: [
          makeTurn({
            id: 'turn-local-sub-1',
            startedAt: TS + 5_000,
            endedAt: TS + 28_000,
            userPrompt: `请为如下真实命令补充单测：cd /Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir && for r in honour galaxy; do (cd $r && git push); done`,
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([
      multicaParent,
      localAgyMaster,
      localAgySubagent,
    ]);

    const localWs = workspaces.find((ws) => ws.cwd === '/Users/dev/work/agentBuild');
    const multicaWs = workspaces.find((ws) => ws.id === 'multica:TRA-2149');
    expect(localWs).toBeDefined();
    expect(multicaWs).toBeDefined();
    expect(localWs?.projectName).toBe('agentBuild');
    expect(localWs?.externalTaskRequirement).toBeUndefined();
    expect(localWs?.waves).toHaveLength(1);
    expect(localWs?.waves[0]?.externalTask).toBeUndefined();
    expect(
      localWs?.waves[0]?.workers.every((w) => w.externalTask === undefined),
    ).toBe(true);
    expect(workspaces.filter((ws) => ws.projectName === 'TRA-2149')).toHaveLength(1);
  });
});

describe('buildWorkspaceSummaries · 已完成/非活跃/历史波次绝不产出「当前步骤长时间无响应」', () => {
  it('Pi 轮次已确定性结束（isRunning=false 且 endedAt!=undefined，含 0 动作收口）时即使残留 stalled 也不产出纠偏与告警横幅', () => {
    const settledTurnPi = makeSession({
      sessionId: 'pi-train-settled',
      agentType: 'pi',
      cwd: '/Users/dev/work/train-server-reclone',
      projectName: 'train-server-reclone',
      liveState: 'stalled',
      isActive: true,
      lastActivityAt: TS + 60_000,
      projection: makeProjection({
        sessionId: 'pi-train-settled',
        agentType: 'pi',
        cwd: '/Users/dev/work/train-server-reclone',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'turn-done-1',
            isRunning: false,
            endedAt: TS + 60_000,
            actionCount: 4,
            currentStepLabel: '正在运行 mvn test',
            activeGuardrail: {
              code: 'stalled',
              severity: 'red',
              proactiveBanner: true,
              reason: '当前步骤「正在运行 mvn test」长时间无响应',
              steeringPrompt: '请中止卡住命令',
            },
          }),
        ],
      }),
    });

    const settledZeroActionPi = makeSession({
      sessionId: 'pi-train-zero-action',
      agentType: 'pi',
      cwd: '/Users/dev/work/train-server-reclone-zero',
      projectName: 'train-server-reclone-zero',
      liveState: 'stalled',
      isActive: true,
      lastActivityAt: TS + 20_000,
      projection: makeProjection({
        sessionId: 'pi-train-zero-action',
        agentType: 'pi',
        cwd: '/Users/dev/work/train-server-reclone-zero',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'turn-zero-done',
            isRunning: false,
            endedAt: TS + 20_000,
            actionCount: 0,
            currentStepLabel: '思考与规划中',
          }),
        ],
      }),
    });

    const [wsSettled, wsZero] = buildWorkspaceSummaries([settledTurnPi, settledZeroActionPi], {
      nowMs: TS + 300_000,
    });

    for (const ws of [wsSettled!, wsZero!]) {
      const wave = ws.waves[0]!;
      expect(wave.isRunning).toBe(false);
      expect(wave.endedAt).toBeDefined();
      expect(wave.workers[0]?.liveState).not.toBe('stalled');
      expect(wave.steeringGuidance).toBeUndefined();
      expect(wave.activeAlertBanner).toBeUndefined();
      expect(wave.activeGuardrail).toBeUndefined();
      expect(wave.health).toBe('healthy');
      expect(ws.isBusy).toBe(false);
      expect(ws.steeringGuidance).toBeUndefined();
      expect(ws.activeAlertBanner).toBeUndefined();
      expect(ws.health).toBe('healthy');
    }
  });

  it('非活跃 stalled（isActive=false）绝不产出 stalled worker、steeringGuidance 或工作区 red 告警', () => {
    const inactiveStalled = makeSession({
      sessionId: 'pi-inactive-stalled',
      agentType: 'pi',
      cwd: '/Users/dev/work/train-server-reclone',
      projectName: 'train-server-reclone',
      isActive: false,
      liveState: 'stalled',
      lastActivityAt: TS + 10_000,
      projection: makeProjection({
        sessionId: 'pi-inactive-stalled',
        agentType: 'pi',
        cwd: '/Users/dev/work/train-server-reclone',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'turn-stale',
            isRunning: true,
            endedAt: undefined,
            actionCount: 2,
            currentStepLabel: '正在执行 git clone',
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([inactiveStalled], { nowMs: TS + 300_000 })[0]!;
    const wave = ws.waves[0]!;
    expect(wave.isRunning).toBe(false);
    expect(wave.workers[0]?.liveState).not.toBe('stalled');
    expect(wave.steeringGuidance).toBeUndefined();
    expect(wave.activeAlertBanner).toBeUndefined();
    expect(wave.activeGuardrail).toBeUndefined();
    expect(ws.steeringGuidance).toBeUndefined();
    expect(ws.activeAlertBanner).toBeUndefined();
    expect(ws.health).toBe('healthy');
  });

  it('同一工作区内旧会话/同会话旧轮次残留 stalled 且最新波次已「本轮已完成」时，工作区绝不向外挂「当前步骤长时间无响应」', () => {
    const cwd = '/Users/dev/work/train-server-reclone';
    const olderStalledSession = makeSession({
      sessionId: 'pi-train-older-stalled',
      agentType: 'pi',
      cwd,
      projectName: 'train-server-reclone',
      isActive: true,
      liveState: 'stalled',
      lastActivityAt: TS - 10 * 60_000,
      projection: makeProjection({
        sessionId: 'pi-train-older-stalled',
        agentType: 'pi',
        cwd,
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'turn-old-stalled',
            startedAt: TS - 11 * 60_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 3,
            currentStepLabel: '正在执行 reclone.sh',
          }),
        ],
      }),
    });

    const latestFinishedSession = makeSession({
      sessionId: 'pi-train-latest-done',
      agentType: 'pi',
      cwd,
      projectName: 'train-server-reclone',
      isActive: true,
      liveState: 'idle',
      lastActivityAt: TS + 150_000,
      projection: makeProjection({
        sessionId: 'pi-train-latest-done',
        agentType: 'pi',
        cwd,
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-latest-done',
            startedAt: TS + 100_000,
            endedAt: TS + 150_000,
            isRunning: false,
            actionCount: 5,
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · 构建通过',
              mutatedSourceFiles: 1,
              verifiedStacks: ['ts'],
              lastVerifyPassTs: TS + 148_000,
            },
          }),
        ],
      }),
    });

    const sameSessionSuperseded = makeSession({
      sessionId: 'pi-train-multi-turn',
      agentType: 'pi',
      cwd: '/Users/dev/work/train-server-reclone-seq',
      projectName: 'train-server-reclone-seq',
      isActive: true,
      liveState: 'stalled',
      lastActivityAt: TS + 200_000,
      projection: makeProjection({
        sessionId: 'pi-train-multi-turn',
        agentType: 'pi',
        cwd: '/Users/dev/work/train-server-reclone-seq',
        lifecycleState: 'idle',
        summary: {
          ...EMPTY_SUMMARY,
          sessionId: 'pi-train-multi-turn',
          totalTurns: 2,
        },
        turns: [
          makeTurn({
            id: 'turn-1-stale',
            turnIndex: 0,
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            currentStepLabel: '正在运行旧命令',
          }),
          makeTurn({
            id: 'turn-2-finished',
            turnIndex: 1,
            startedAt: TS + 120_000,
            endedAt: TS + 200_000,
            isRunning: false,
            actionCount: 3,
          }),
        ],
      }),
    });

    const summaries = buildWorkspaceSummaries(
      [olderStalledSession, latestFinishedSession, sameSessionSuperseded],
      { nowMs: TS + 210_000 },
    );
    const wsMultiSession = summaries.find((ws) => ws.projectName === 'train-server-reclone')!;
    const wsSeq = summaries.find((ws) => ws.projectName === 'train-server-reclone-seq')!;

    expect(wsMultiSession.isBusy).toBe(false);
    expect(wsMultiSession.health).toBe('healthy');
    expect(wsMultiSession.steeringGuidance).toBeUndefined();
    expect(wsMultiSession.activeAlertBanner).toBeUndefined();
    expect(wsMultiSession.waves[0]?.isRunning).toBe(false);
    expect(wsMultiSession.waves[0]?.steeringGuidance).toBeUndefined();
    expect(wsMultiSession.waves[0]?.activeAlertBanner).toBeUndefined();

    expect(wsSeq.isBusy).toBe(false);
    expect(wsSeq.health).toBe('healthy');
    expect(wsSeq.steeringGuidance).toBeUndefined();
    expect(wsSeq.activeAlertBanner).toBeUndefined();
    for (const wave of wsSeq.waves) {
      expect(wave.steeringGuidance?.headline).not.toBe('当前步骤长时间无响应');
      expect(wave.activeAlertBanner ?? '').not.toContain('长时间无响应');
    }
  });

  it('主控波次已确定性收口（isRunning=false 且 endedAt!=undefined）时，遗留未收口子任务的 stalled 不得倒灌回已完成主卡片', () => {
    const orchDone = makeAgySession({
      sessionId: 'agy-orch-settled',
      cwd: '/Users/dev/work/train-server-reclone-orch',
      projectName: 'train-server-reclone-orch',
      liveState: 'idle',
      lastActivityAt: TS + 120_000,
      projection: makeProjection({
        sessionId: 'agy-orch-settled',
        agentType: AGY,
        cwd: '/Users/dev/work/train-server-reclone-orch',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'orch-t1',
            turnIndex: 0,
            startedAt: TS,
            endedAt: TS + 120_000,
            isRunning: false,
            actionCount: 4,
            deliveryReceipt: {
              verdict: 'verified_pass',
              summary: '改 1 文件 · 构建通过',
              mutatedSourceFiles: 1,
              verifiedStacks: ['ts'],
              lastVerifyPassTs: TS + 118_000,
            },
          }),
        ],
      }),
    });

    const lingeringChild = makeSession({
      sessionId: 'pi-lingering-child',
      agentType: 'pi',
      parentSessionId: 'agy-orch-settled',
      cwd: '/Users/dev/work/train-server-reclone-orch',
      projectName: 'train-server-reclone-orch',
      liveState: 'stalled',
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'pi-lingering-child',
        agentType: 'pi',
        cwd: '/Users/dev/work/train-server-reclone-orch',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'child-t1',
            turnIndex: 0,
            startedAt: TS + 5_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            currentStepLabel: '正在运行 reclone',
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([orchDone, lingeringChild], {
      nowMs: TS + 200_000,
    })[0]!;
    const wave = ws.waves[0]!;
    expect(wave.isRunning).toBe(false);
    expect(wave.endedAt).toBe(TS + 120_000);
    expect(wave.steeringGuidance).toBeUndefined();
    expect(wave.activeAlertBanner).toBeUndefined();
    expect(wave.activeGuardrail).toBeUndefined();
    expect(ws.steeringGuidance).toBeUndefined();
    expect(ws.activeAlertBanner).toBeUndefined();
    expect(ws.health).toBe('healthy');
  });

  it('3 个同前缀并行子任务构建拓扑后各节点 label 展示差异化后缀且不腰斩单词', () => {
    const orch = makeAgySession({
      sessionId: 'agy-orch-theme-c',
      liveState: 'thinking',
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'agy-orch-theme-c',
        agentType: AGY,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'orch-t1',
            turnIndex: 0,
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '并行推进 Theme C · Silk Horizon 三个子任务',
          }),
        ],
      }),
    });

    const childSpecs = [
      {
        id: 'child-track-1',
        prompt: 'Theme C · Silk Horizon · Track 1 · 顶栏滑块与按钮交互实现',
      },
      {
        id: 'child-track-2',
        prompt: 'Theme C · Silk Horizon · Track 2 · 外壳流光与动效优化',
      },
      {
        id: 'child-track-3',
        prompt: 'Theme C · Silk Horizon · Track 3 · 面板布局与响应式适配',
      },
    ];

    const children = childSpecs.map((spec, index) =>
      makeSession({
        sessionId: spec.id,
        parentSessionId: 'agy-orch-theme-c',
        subagentType: 'Theme C · Silk Horizon',
        liveState: 'executing_tool',
        lastActivityAt: TS + 10_000 + index * 1_000,
        projection: makeProjection({
          sessionId: spec.id,
          lifecycleState: 'executing_tool',
          turns: [
            makeTurn({
              id: `${spec.id}-t1`,
              startedAt: TS + 2_000 + index * 1_000,
              endedAt: undefined,
              isRunning: true,
              userPrompt: spec.prompt,
            }),
          ],
        }),
      }),
    );

    const ws = buildWorkspaceSummaries([orch, ...children], { nowMs: TS + 40_000 })[0]!;
    const wave = ws.waves[0]!;
    const childNodes = (wave.topology?.nodes ?? []).filter((n) => n.kind === 'worker');

    expect(childNodes).toHaveLength(3);
    const labels = childNodes.map((n) => n.label);
    expect(new Set(labels).size).toBe(3);
    expect(labels.every((label) => !label.includes('Horizo') || label.includes('Horizon'))).toBe(true);
    expect(labels.every((label) => label.length <= 40)).toBe(true);
    expect(labels[0]).toContain('Track 1');
    expect(labels[0]).toContain('顶栏滑块');
    expect(labels[1]).toContain('Track 2');
    expect(labels[1]).toContain('外壳流光与动效优化');
    expect(labels[2]).toContain('Track 3');
    expect(labels[2]).toContain('面板布局');
  });
});

describe('buildWorkspaceSummaries · path-form parentSessionId 归并 & 活跃 stalled 波次优先级保护', () => {
  it('子会话 parentSessionId 为父会话 sourcePath（含冗余斜杠）时归一化为父 sessionId 并归入同一波次', () => {
    const cwd = '/Users/dev/work/path-parent-proj';
    const parent = makeSession({
      sessionId: 'pi-parent-uuid',
      agentType: 'pi',
      sourcePath: '/tmp/sessions/parent-20261217.jsonl',
      cwd,
      projectName: 'path-parent-proj',
      liveState: 'thinking',
      isActive: true,
      lastActivityAt: TS + 30_000,
      projection: makeProjection({
        sessionId: 'pi-parent-uuid',
        agentType: 'pi',
        cwd,
        lifecycleState: 'thinking',
        turns: [
          makeTurn({
            id: 'turn-parent',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '统筹拆解子任务',
          }),
        ],
      }),
    });

    const child = makeSession({
      sessionId: 'pi-child-uuid',
      agentType: 'pi',
      parentSessionId: ' /tmp//sessions/parent-20261217.jsonl/ ',
      cwd,
      projectName: 'path-parent-proj',
      liveState: 'idle',
      isActive: true,
      lastActivityAt: TS + 20_000,
      projection: makeProjection({
        sessionId: 'pi-child-uuid',
        agentType: 'pi',
        cwd,
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-child',
            startedAt: TS + 5_000,
            endedAt: TS + 20_000,
            isRunning: false,
            userPrompt: '执行子任务 A',
          }),
        ],
      }),
    });

    const legacyOrphan = makeSession({
      sessionId: 'pi-legacy-orphan',
      agentType: 'pi',
      parentSessionId: 'agy-missing-parent',
      cwd: '/Users/dev/work/other-legacy-proj',
      projectName: 'other-legacy-proj',
      liveState: 'idle',
      lastActivityAt: TS + 10_000,
      projection: makeProjection({
        sessionId: 'pi-legacy-orphan',
        agentType: 'pi',
        cwd: '/Users/dev/work/other-legacy-proj',
        turns: [
          makeTurn({
            id: 'turn-orphan',
            startedAt: TS,
            endedAt: TS + 10_000,
            isRunning: false,
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([parent, child, legacyOrphan]);
    const mainWs = workspaces.find((ws) => ws.projectName === 'path-parent-proj')!;
    const orphanWs = workspaces.find((ws) => ws.projectName === 'other-legacy-proj')!;

    expect(mainWs.waves).toHaveLength(1);
    expect(mainWs.waves[0]?.mode).toBe('parallel_wave');
    expect(mainWs.waves[0]?.workers.map((w) => w.sessionId)).toEqual([
      'pi-parent-uuid',
      'pi-child-uuid',
    ]);
    expect(mainWs.waves[0]?.workers[1]?.parentSessionId).toBe('pi-parent-uuid');
    expect(orphanWs.waves[0]?.workers[0]?.parentSessionId).toBe('agy-missing-parent');
  });

  it('adoptExternalTaskWorkspaceRefSubagents 认领子代理时把未解析的路径式 parentSessionId 改写为 matchedParent.sessionId', () => {
    const wsUuid = '019d57d5-a8b9-7e10-810e-a76f9eb2953c';
    const taskShortId = 'b2c3d4e5';
    const parent = makeSession({
      sessionId: 'sess-tra-parent',
      agentType: 'pi',
      sourcePath: '/tmp/sessions/tra-parent.jsonl',
      cwd: `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir`,
      projectName: 'workdir',
      liveState: 'stalled',
      isActive: true,
      lastActivityAt: TS + 90_000,
      externalTask: {
        provider: 'multica',
        providerLabel: 'Multica',
        workspaceId: wsUuid,
        taskShortId,
        issueId: 'issue-1851',
        identifier: 'TRA-1851',
        title: '修复外部任务卡死丢失问题',
        rootIssueId: 'issue-1847',
        rootIdentifier: 'TRA-1847',
        rootTitle: '主需求',
      },
      projection: makeProjection({
        sessionId: 'sess-tra-parent',
        cwd: `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir`,
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'turn-tra-parent',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            userPrompt: '执行 Multica 任务',
            currentStepLabel: '正在等待子任务结果',
          }),
        ],
      }),
    });

    const adoptedChildWithPathParent = makeSession({
      sessionId: 'sess-tra-child-path',
      agentType: 'pi',
      parentSessionId: '/tmp/sessions/unmatched-parent-snapshot.jsonl',
      cwd: '/Users/dev/work/project/web_app_checkout',
      projectName: 'web_app_checkout',
      liveState: 'idle',
      isActive: true,
      lastActivityAt: TS + 40_000,
      projection: makeProjection({
        sessionId: 'sess-tra-child-path',
        cwd: '/Users/dev/work/project/web_app_checkout',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-tra-child',
            startedAt: TS + 10_000,
            endedAt: TS + 40_000,
            isRunning: false,
            userPrompt: `你是子代理，按 /Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir/SPEC.md 完成实现`,
            inspectedFiles: [
              `/Users/dev/multica_workspaces/${wsUuid}/${taskShortId}/workdir/SPEC.md`,
            ],
          }),
        ],
      }),
    });

    const workspaces = buildWorkspaceSummaries([parent, adoptedChildWithPathParent]);
    expect(workspaces).toHaveLength(1);
    const ws = workspaces[0]!;
    expect(ws.id).toBe('multica:TRA-1847');
    expect(ws.waves).toHaveLength(1);
    expect(ws.waves[0]?.mode).toBe('parallel_wave');
    expect(ws.waves[0]?.primarySessionId).toBe('sess-tra-parent');
    expect(ws.waves[0]?.workers[0]?.sessionId).toBe('sess-tra-parent');
    const childWorker = ws.waves[0]?.workers.find((w) => w.sessionId === 'sess-tra-child-path');
    expect(childWorker).toBeDefined();
    expect(childWorker?.parentSessionId).toBe('sess-tra-parent');

    // 当父会话进入更新的后续轮次并已结束（startedAt 晚于早先完成的子代理）时，父会话仍须排在首位作为主锚点。
    const parentNextTurnIdle = makeSession({
      ...parent,
      liveState: 'idle',
      lastActivityAt: TS + 150_000,
      projection: makeProjection({
        sessionId: 'sess-tra-parent',
        cwd: parent.cwd,
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-tra-parent-next',
            turnIndex: 1,
            startedAt: TS + 80_000,
            endedAt: TS + 150_000,
            isRunning: false,
            userPrompt: '继续提交并推送分支',
          }),
        ],
      }),
    });
    const nextWs = buildWorkspaceSummaries([parentNextTurnIdle, adoptedChildWithPathParent])[0]!;
    expect(nextWs.waves[0]?.primarySessionId).toBe('sess-tra-parent');
    expect(nextWs.waves[0]?.workers[0]?.sessionId).toBe('sess-tra-parent');
  });

  it('活跃 stalled 波次（lastActivityAt >= 已完成边界或跨子 Issue 独立边界）严格排在 waves[0]、保住告警健康度且不被波次/工作区裁剪吞掉', () => {
    const rootIssue = {
      provider: 'multica',
      providerLabel: 'Multica',
      rootIssueId: 'root-1847',
      rootIdentifier: 'TRA-1847',
      rootTitle: '主需求',
    };
    const issue1851 = {
      ...rootIssue,
      issueId: 'issue-1851',
      identifier: 'TRA-1851',
      title: '主链路诊断',
    };
    const issue1850 = {
      ...rootIssue,
      issueId: 'issue-1850',
      identifier: 'TRA-1850',
      title: '相邻子单',
    };

    const stalledMain = makeSession({
      sessionId: 'sess-1851-stalled',
      agentType: 'pi',
      cwd: '/tmp/multica/ws-1/task-1851/workdir',
      projectName: 'workdir',
      liveState: 'stalled',
      isActive: true,
      lastActivityAt: TS + 200_000,
      externalTask: issue1851,
      projection: makeProjection({
        sessionId: 'sess-1851-stalled',
        cwd: '/tmp/multica/ws-1/task-1851/workdir',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            id: 'turn-stalled-main',
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            currentStepLabel: '正在运行集成校验',
          }),
        ],
      }),
    });

    const finishedSameIssue = [1, 2, 3].map((idx) =>
      makeSession({
        sessionId: `sess-1851-done-${idx}`,
        agentType: 'pi',
        cwd: `/tmp/multica/ws-1/task-1851-done-${idx}/workdir`,
        projectName: 'workdir',
        liveState: 'idle',
        isActive: true,
        lastActivityAt: TS + idx * 40_000,
        externalTask: issue1851,
        projection: makeProjection({
          sessionId: `sess-1851-done-${idx}`,
          cwd: `/tmp/multica/ws-1/task-1851-done-${idx}/workdir`,
          lifecycleState: 'idle',
          turns: [
            makeTurn({
              id: `turn-done-${idx}`,
              startedAt: TS + idx * 20_000,
              endedAt: TS + idx * 40_000,
              isRunning: false,
            }),
          ],
        }),
      }),
    );

    // 另一子 Issue 在更晚时间干净结束，不应压低 TRA-1851 自己的 stalled 优先级
    const laterFinishedOtherIssue = makeSession({
      sessionId: 'sess-1850-later-done',
      agentType: 'pi',
      cwd: '/tmp/multica/ws-1/task-1850/workdir',
      projectName: 'workdir',
      liveState: 'idle',
      isActive: true,
      lastActivityAt: TS + 260_000,
      externalTask: issue1850,
      projection: makeProjection({
        sessionId: 'sess-1850-later-done',
        cwd: '/tmp/multica/ws-1/task-1850/workdir',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-1850-done',
            startedAt: TS + 220_000,
            endedAt: TS + 260_000,
            isRunning: false,
          }),
        ],
      }),
    });

    // 同屏存在一个更新近但已完全空闲的工作区，验证 stalled 工作区既排前又不会被 trimWorkspaces 裁掉
    const newerIdleWorkspace = makeSession({
      sessionId: 'sess-newer-idle-ws',
      agentType: 'pi',
      cwd: '/Users/dev/work/newer-idle-repo',
      projectName: 'newer-idle-repo',
      liveState: 'idle',
      isActive: true,
      lastActivityAt: TS + 5 * 60 * 60_000,
      projection: makeProjection({
        sessionId: 'sess-newer-idle-ws',
        cwd: '/Users/dev/work/newer-idle-repo',
        lifecycleState: 'idle',
        turns: [
          makeTurn({
            id: 'turn-newer-idle',
            startedAt: TS + 5 * 60 * 60_000 - 30_000,
            endedAt: TS + 5 * 60 * 60_000,
            isRunning: false,
          }),
        ],
      }),
    });

    const summaries = buildWorkspaceSummaries(
      [stalledMain, ...finishedSameIssue, laterFinishedOtherIssue, newerIdleWorkspace],
      {
        maxWavesPerWorkspace: 2,
        nowMs: TS + 5 * 60 * 60_000 + 10_000,
        idleWindowMs: 60 * 60_000,
        maxWorkspaces: 1,
      },
    );

    expect(summaries).toHaveLength(1);
    const stalledWs = summaries[0]!;
    expect(stalledWs.id).toBe('multica:TRA-1847');
    expect(stalledWs.waves[0]?.primarySessionId).toBe('sess-1851-stalled');
    expect(stalledWs.waves[0]?.workers[0]?.liveState).toBe('stalled');
    expect(stalledWs.health).toBe('alert');
  });

  it('同会话旧轮次 stalled 被同一会话更新的已完成轮次取代时仍能正常收口并把最新完成轮次排在 waves[0]', () => {
    const cwd = '/Users/dev/work/same-session-superseded-stalled';
    const session = makeSession({
      sessionId: 'pi-same-session-superseded',
      agentType: 'pi',
      cwd,
      projectName: 'same-session-superseded-stalled',
      liveState: 'stalled',
      isActive: true,
      lastActivityAt: TS + 250_000,
      projection: makeProjection({
        sessionId: 'pi-same-session-superseded',
        agentType: 'pi',
        cwd,
        lifecycleState: 'idle',
        summary: {
          ...EMPTY_SUMMARY,
          totalTurns: 2,
        },
        turns: [
          makeTurn({
            id: 'turn-1-old-stalled',
            turnIndex: 0,
            startedAt: TS,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            currentStepLabel: '正在执行旧命令',
          }),
          makeTurn({
            id: 'turn-2-newer-finished',
            turnIndex: 1,
            startedAt: TS + 120_000,
            endedAt: TS + 200_000,
            isRunning: false,
            actionCount: 4,
          }),
        ],
      }),
    });

    const ws = buildWorkspaceSummaries([session], { nowMs: TS + 260_000 })[0]!;
    expect(ws.waves).toHaveLength(2);
    expect(ws.waves[0]?.id).toBe('wave:single:pi-same-session-superseded:turn-2-newer-finished');
    expect(ws.waves[0]?.isRunning).toBe(false);
    expect(ws.waves[0]?.workers[0]?.liveState).not.toBe('stalled');
    expect(ws.waves[1]?.id).toBe('wave:single:pi-same-session-superseded:turn-1-old-stalled');
    expect(ws.waves[1]?.workers[0]?.liveState).not.toBe('stalled');
    expect(ws.health).toBe('healthy');
    expect(ws.steeringGuidance).toBeUndefined();
    expect(ws.activeAlertBanner).toBeUndefined();
  });

  it('TRA-2165 回归：外部任务 Pi 会话开启新轮次时，不把 7 小时前已完结的历史子代理倒拉进 wave:parallel 并污染 startedAt/拓扑', () => {
    const HOUR_MS = 60 * 60 * 1000;
    const T_OLD_START = TS;
    const T_OLD_END = TS + 90 * 60 * 1000;
    const T_NEW_START = TS + 7 * HOUR_MS + 35 * 60 * 1000;
    const T_NOW = T_NEW_START + 60 * 1000;
    const cwd = '/tmp/multica/tra/task-2165/workdir';
    const externalTask = {
      provider: 'multica',
      providerLabel: 'Multica',
      rootIssueId: 'root-tra',
      rootIdentifier: 'TRA-2100',
      issueId: 'issue-2165',
      identifier: 'TRA-2165',
      title: '长周期任务',
    };

    const parent = makeSession({
      sessionId: '01a2a0c6-parent',
      agentType: 'pi',
      cwd,
      projectName: 'TRA-2165',
      liveState: 'executing_tool',
      isActive: true,
      lastActivityAt: T_NOW,
      externalTask,
      projection: makeProjection({
        sessionId: '01a2a0c6-parent',
        agentType: 'pi',
        cwd,
        lifecycleState: 'executing_tool',
        summary: { ...EMPTY_SUMMARY, totalTurns: 5 },
        turns: [
          makeTurn({
            id: 'turn-1',
            turnIndex: 0,
            startedAt: T_OLD_START,
            endedAt: T_OLD_END,
            isRunning: false,
            actionCount: 20,
            userPrompt: '上午大型重构',
          }),
          makeTurn({
            id: 'turn-5',
            turnIndex: 4,
            startedAt: T_NEW_START,
            endedAt: undefined,
            isRunning: true,
            actionCount: 2,
            userPrompt: '推送吧.',
          }),
        ],
      }),
    });

    const historicalChildren: WorkWaveSessionInput[] = Array.from({ length: 10 }, (_, idx) =>
      makeSession({
        sessionId: `child-old-${idx}`,
        agentType: 'pi',
        parentSessionId: '01a2a0c6-parent',
        cwd,
        projectName: 'TRA-2165',
        liveState: 'idle',
        isActive: false,
        lastActivityAt: T_OLD_END - idx * 60_000,
        externalTask,
        projection: makeProjection({
          sessionId: `child-old-${idx}`,
          agentType: 'pi',
          cwd,
          lifecycleState: 'idle',
          turns: [
            makeTurn({
              id: `child-turn-${idx}`,
              turnIndex: 0,
              startedAt: T_OLD_START + idx * 60_000,
              endedAt: T_OLD_END - idx * 60_000,
              isRunning: false,
              actionCount: 5,
            }),
          ],
        }),
      }),
    );

    // Still-running child from the new turn (or overlapping child) MUST remain attached.
    const activeChild = makeSession({
      sessionId: 'child-live-new',
      agentType: 'pi',
      parentSessionId: '01a2a0c6-parent',
      cwd,
      projectName: 'TRA-2165',
      liveState: 'executing_tool',
      isActive: true,
      lastActivityAt: T_NOW,
      externalTask,
      projection: makeProjection({
        sessionId: 'child-live-new',
        agentType: 'pi',
        cwd,
        lifecycleState: 'executing_tool',
        turns: [
          makeTurn({
            id: 'child-live-turn',
            turnIndex: 0,
            startedAt: T_NEW_START + 10_000,
            endedAt: undefined,
            isRunning: true,
            actionCount: 1,
          }),
        ],
      }),
    });

    // Without new child: turn-5 runs standalone with accurate startedAt (not 7h38m ago).
    const wsSolo = buildWorkspaceSummaries([parent, ...historicalChildren], { nowMs: T_NOW })[0]!;
    const runningSolo = wsSolo.waves.filter((w) => w.isRunning);
    expect(runningSolo).toHaveLength(1);
    expect(runningSolo[0]?.primarySessionId).toBe('01a2a0c6-parent');
    expect(runningSolo[0]?.turnNumber).toBe(5);
    expect(runningSolo[0]?.startedAt).toBe(T_NEW_START);
    expect(runningSolo[0]?.workers.map((w) => w.sessionId)).toEqual(['01a2a0c6-parent']);
    expect(runningSolo[0]?.topology).toBeUndefined();

    // With new live child: ONLY the new live child attaches; the 10 old children stay separate.
    const wsWithLive = buildWorkspaceSummaries(
      [parent, ...historicalChildren, activeChild],
      { nowMs: T_NOW },
    )[0]!;
    const runningWithLive = wsWithLive.waves.filter((w) => w.isRunning);
    expect(runningWithLive).toHaveLength(1);
    expect(runningWithLive[0]?.startedAt).toBe(T_NEW_START);
    expect(runningWithLive[0]?.workers.map((w) => w.sessionId).sort()).toEqual([
      '01a2a0c6-parent',
      'child-live-new',
    ]);
  });
});

describe('buildWorkspaceSummaries · stalePiBeacon 聚合', () => {
  it('任一 session 标记 stalePiBeacon 时工作区置 true，否则省略该键', () => {
    const clean = makeSession({ sessionId: 'pi-clean', cwd: '/Users/dev/repo-clean', projectName: 'repo-clean' });
    const cleanWs = buildWorkspaceSummaries([clean])[0]!;
    expect(cleanWs.stalePiBeacon).toBeUndefined();
    expect('stalePiBeacon' in cleanWs).toBe(false);

    const stale = makeSession({
      sessionId: 'pi-stale',
      cwd: '/Users/dev/repo-stale',
      projectName: 'repo-stale',
      stalePiBeacon: true,
    });
    const peerClean = makeSession({
      sessionId: 'pi-peer',
      cwd: '/Users/dev/repo-stale',
      projectName: 'repo-stale',
    });
    const staleWs = buildWorkspaceSummaries([peerClean, stale])[0]!;
    expect(staleWs.stalePiBeacon).toBe(true);
  });
});
