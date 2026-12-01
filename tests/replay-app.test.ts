import { describe, expect, it, vi, type Mock } from 'vitest';

import type {
  DiscoveredSession,
  Episode,
  FactEvent,
  L2DiagnosisRequest,
  RuleAlert,
  SemanticAnnotation,
  SessionProjection,
  SessionSummary,
  WorkspaceGroundTruth,
} from '../src/domain/types.js';
import type {
  EventIngestionPort,
  GroundTruthPort,
  IngestedSessionData,
  SemanticDiagnoserPort,
  SessionEnginePort,
} from '../src/ports/index.js';
import { ReplayService } from '../src/app/replay-service.js';
import { formatReplayReport, formatSessionList } from '../src/app/report-formatter.js';

// ============================================================================
// Fixtures & Mock Ports (no filesystem, no adapters — pure port-level testing)
// ============================================================================

const TS = 1_735_000_000_000;

const SESSION_META: FactEvent = {
  id: 'f1',
  parentId: null,
  ts: TS,
  kind: 'session_meta',
  sessionId: 'sess-alpha',
  cwd: '/Users/dev/repo',
  agentType: 'pi',
};

const USER_PROMPT: FactEvent = {
  id: 'f2',
  parentId: 'f1',
  ts: TS + 1_000,
  kind: 'user_prompt',
  text: '修复登录接口 500',
};

const ACTION_STARTED: FactEvent = {
  id: 'f3',
  parentId: 'f2',
  ts: TS + 2_000,
  kind: 'action_started',
  callId: 'call-1',
  tool: 'bash',
  category: 'verify',
  command: 'npm test',
};

const ACTION_FAILED: FactEvent = {
  id: 'f4',
  parentId: 'f3',
  ts: TS + 9_000,
  kind: 'action_finished',
  callId: 'call-1',
  tool: 'bash',
  isError: true,
  durationMs: 7_000,
  errorSummary: 'TS2345: Argument of type string is not assignable',
  errorFingerprint: 'ts2345',
};

const FACTS: readonly FactEvent[] = [SESSION_META, USER_PROMPT, ACTION_STARTED, ACTION_FAILED];

function makeAlert(overrides: Partial<RuleAlert> = {}): RuleAlert {
  return {
    id: 'alert-1',
    code: 'error_loop',
    severity: 'alert',
    episodeId: 'ep-1',
    title: '同指纹报错连续 3 次',
    detail: '连续三次以相同指纹失败，模型未改变假设，继续重试同一条命令。',
    factIds: ['f3', 'f4'],
    metricValue: 3,
    threshold: 3,
    detectedAt: TS + 9_000,
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  const alert = makeAlert();
  return {
    id: 'ep-1',
    turnIndex: 0,
    phase: 'recovering',
    startedAt: TS + 1_000,
    endedAt: TS + 12_000,
    factIds: ['f2', 'f3', 'f4'],
    actionCount: 3,
    toolsUsed: { bash: 2, read: 1 },
    evidenceLevel: 'failing_loop',
    touchedFiles: ['src/auth/login.ts'],
    inspectedFiles: ['src/auth/session.ts', 'package.json'],
    probeCount: 1,
    verifyPassCount: 0,
    verifyFailCount: 3,
    mutationCount: 1,
    ruleAlerts: [alert],
    ...overrides,
  };
}

const SUMMARY: SessionSummary = {
  totalTurns: 1,
  totalFacts: FACTS.length,
  totalActions: 3,
  totalMutations: 1,
  totalVerifies: 3,
  verifyPassCount: 0,
  verifyFailCount: 3,
  probeCount: 1,
  errorCount: 3,
  compactionCount: 0,
  uniqueTouchedFiles: ['src/auth/login.ts'],
  durationMs: 11_000,
  unverifiedMutationsRemaining: 1,
};

function makeProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'sess-alpha',
    agentType: 'pi',
    cwd: '/Users/dev/repo',
    lifecycleState: 'executing_tool',
    health: 'alert',
    currentTurnPrompt: '修复登录接口 500',
    episodes: [makeEpisode()],
    alerts: [makeAlert()],
    annotations: [],
    summary: SUMMARY,
    pendingL2Triggers: [],
    ...overrides,
  };
}

function makeTrigger(overrides: Partial<L2DiagnosisRequest> = {}): L2DiagnosisRequest {
  return {
    sessionId: 'sess-alpha',
    userPrompt: '修复登录接口 500',
    episode: makeEpisode(),
    recentFacts: FACTS,
    alerts: [makeAlert()],
    reason: 'alert_review',
    ...overrides,
  };
}

class MockIngestion implements EventIngestionPort {
  readonly agentType = 'pi';
  readonly calls: string[] = [];

  constructor(private readonly data: IngestedSessionData) {}

  async ingestFromSource(sourcePath: string): Promise<IngestedSessionData> {
    this.calls.push(sourcePath);
    return this.data;
  }
}

interface MockEngineOptions {
  /** Re-emit the same trigger forever (tests dedupe guard) vs. pop after attach. */
  readonly stickyTriggers?: boolean;
}

class MockEngine implements SessionEnginePort {
  readonly appended: FactEvent[] = [];
  readonly annotations: SemanticAnnotation[] = [];
  private readonly pending: L2DiagnosisRequest[];
  private readonly sticky: boolean;

  constructor(
    private readonly base: SessionProjection,
    triggers: readonly L2DiagnosisRequest[] = [],
    options: MockEngineOptions = {},
  ) {
    this.pending = [...triggers];
    this.sticky = options.stickyTriggers === true;
  }

  append(event: FactEvent): void {
    this.appended.push(event);
  }

  appendAll(events: readonly FactEvent[]): void {
    this.appended.push(...events);
  }

  attachAnnotation(annotation: SemanticAnnotation): SemanticAnnotation {
    this.annotations.push(annotation);
    if (!this.sticky) {
      const index = this.pending.findIndex((trigger) => trigger.episode.id === annotation.targetEpisodeId);
      if (index >= 0) {
        this.pending.splice(index, 1);
      }
    }
    return annotation;
  }

  getProjection(): SessionProjection {
    return {
      ...this.base,
      annotations: [...this.annotations],
      pendingL2Triggers: [...this.pending],
    };
  }

  getFactById(factId: string): FactEvent | undefined {
    return this.appended.find((fact) => fact.id === factId);
  }
}

function makeAnnotation(overrides: Partial<SemanticAnnotation> = {}): SemanticAnnotation {
  return {
    id: 'ann-1',
    targetEpisodeId: 'ep-1',
    verdict: 'stuck_loop',
    confidence: 'high',
    citedFactIds: ['f3', 'f4'],
    verificationStatus: 'accepted',
    oneLineSummary: '连续三次同指纹失败，未改变假设即重试同一命令。',
    steeringPrompt: '先运行 `npm test 2>&1 | head -40` 拿到完整堆栈，再决定改 src/auth/login.ts 的入参校验。',
    createdAt: TS + 12_500,
    ...overrides,
  };
}

interface HarnessResult {
  readonly service: ReplayService;
  readonly ingestion: MockIngestion;
  readonly engine: MockEngine;
  readonly diagnose: Mock<(request: L2DiagnosisRequest) => Promise<SemanticAnnotation>>;
}

function makeHarness(options: {
  projection?: SessionProjection;
  triggers?: readonly L2DiagnosisRequest[];
  warnings?: readonly string[];
  diagnose?: (request: L2DiagnosisRequest) => Promise<SemanticAnnotation>;
  sticky?: boolean;
  groundTruth?: GroundTruthPort;
  maxL2Calls?: number;
  concurrency?: number;
} = {}): HarnessResult {
  const ingestion = new MockIngestion({
    sessionId: 'sess-alpha',
    cwd: '/Users/dev/repo',
    agentType: 'pi',
    events: FACTS,
    warnings: options.warnings ?? [],
  });
  const engine = new MockEngine(options.projection ?? makeProjection(), options.triggers ?? [], {
    stickyTriggers: options.sticky,
  });

  const diagnoseImpl = options.diagnose ?? (async () => makeAnnotation());
  const diagnoseSpy = vi.fn(diagnoseImpl);
  const diagnoser: SemanticDiagnoserPort = {
    name: 'mock-diagnoser',
    diagnose: diagnoseSpy,
  };

  const service = new ReplayService({
    ingestion,
    diagnoser,
    createEngine: () => engine,
    ...(options.groundTruth === undefined ? {} : { groundTruth: options.groundTruth }),
    ...(options.maxL2Calls === undefined ? {} : { maxL2Calls: options.maxL2Calls }),
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
  });

  return { service, ingestion, engine, diagnose: diagnoseSpy };
}

// ============================================================================
// ReplayService orchestration
// ============================================================================

describe('ReplayService', () => {
  it('回放完整流程：从端口取事实、灌入引擎并返回投影', async () => {
    const harness = makeHarness({ warnings: ['line 12 skipped: truncated JSON'] });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(harness.ingestion.calls).toEqual(['/tmp/sess-alpha.jsonl']);
    expect(harness.engine.appended).toHaveLength(FACTS.length);
    expect(harness.engine.appended.map((fact) => fact.id)).toEqual(FACTS.map((fact) => fact.id));
    expect(result.sourcePath).toBe('/tmp/sess-alpha.jsonl');
    expect(result.projection.sessionId).toBe('sess-alpha');
    expect(result.warnings).toEqual(['line 12 skipped: truncated JSON']);
    expect(harness.diagnose).not.toHaveBeenCalled();
  });

  it('L2 触发闭环：用 pending trigger 调诊断器并把批注挂回引擎', async () => {
    const trigger = makeTrigger();
    const annotation = makeAnnotation();
    const harness = makeHarness({ triggers: [trigger], diagnose: async () => annotation });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(harness.diagnose).toHaveBeenCalledTimes(1);
    const received = harness.diagnose.mock.calls[0]![0] as L2DiagnosisRequest;
    expect(received.sessionId).toBe('sess-alpha');
    expect(received.episode.id).toBe('ep-1');
    expect(received.reason).toBe('alert_review');
    expect(received.alerts).toHaveLength(1);

    expect(harness.engine.annotations).toHaveLength(1);
    expect(harness.engine.annotations[0]!.id).toBe('ann-1');
    expect(result.projection.annotations).toHaveLength(1);
    expect(result.projection.pendingL2Triggers).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('同一 (episode, reason) 的触发器即使被重复挂起也只诊断一次', async () => {
    const harness = makeHarness({ triggers: [makeTrigger()], sticky: true });

    await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(harness.diagnose).toHaveBeenCalledTimes(1);
    expect(harness.engine.annotations).toHaveLength(1);
  });

  it('诊断器抛错时降级为警告，回放仍返回确定性投影', async () => {
    const harness = makeHarness({
      triggers: [makeTrigger()],
      diagnose: async () => {
        throw new Error('LLM timeout');
      },
    });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('mock-diagnoser');
    expect(result.warnings[0]).toContain('LLM timeout');
    expect(harness.engine.annotations).toHaveLength(0);
    expect(result.projection.health).toBe('alert');
  });

  it('内核驳回的批注会追加可见警告（保持 L3 不可污染 L2）', async () => {
    const rejected = makeAnnotation({
      verificationStatus: 'rejected_hallucination',
      rejectionReason: 'cited facts contain no passing verification',
    });
    class RejectingEngine extends MockEngine {
      override attachAnnotation(): SemanticAnnotation {
        return rejected;
      }
    }
    const engine = new RejectingEngine(makeProjection(), [makeTrigger()]);
    const service = new ReplayService({
      ingestion: new MockIngestion({
        sessionId: 'sess-alpha',
        cwd: '/Users/dev/repo',
        agentType: 'pi',
        events: FACTS,
        warnings: [],
      }),
      diagnoser: { name: 'mock-diagnoser', diagnose: async () => rejected },
      createEngine: () => engine,
    });

    const result = await service.replayFile('/tmp/sess-alpha.jsonl');

    expect(result.warnings.some((warning) => warning.includes('rejected by kernel'))).toBe(true);
  });
});

// ============================================================================
// Report formatting — JSON mode
// ============================================================================

describe('formatReplayReport (json)', () => {
  it('输出可解析的 JSON，包含 projection 与 warnings', async () => {
    const harness = makeHarness({ warnings: ['line 3 skipped'] });
    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    const raw = formatReplayReport(result, { json: true });
    expect(raw.startsWith('{')).toBe(true);
    const parsed = JSON.parse(raw) as {
      sourcePath: string;
      projection: SessionProjection;
      warnings: string[];
    };
    expect(parsed.sourcePath).toBe('/tmp/sess-alpha.jsonl');
    expect(parsed.projection.sessionId).toBe('sess-alpha');
    expect(parsed.warnings).toEqual(['line 3 skipped']);
    expect(raw.includes('\u001b[')).toBe(false);
  });
});

// ============================================================================
// Report formatting — human readable terminal report
// ============================================================================

describe('formatReplayReport (terminal)', () => {
  it('渲染健康卡片、告警、阶段徽章与纠偏药方', async () => {
    const harness = makeHarness({ triggers: [makeTrigger()] });
    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    const report = formatReplayReport(result, { noColor: true });

    // 健康卡片
    expect(report).toContain('🔴');
    expect(report).toContain('ALERT');
    expect(report).toContain('sess-alpha');
    expect(report).toContain('/Users/dev/repo');
    expect(report).toContain('Turns 1');
    expect(report).toContain('Mutations 1');
    expect(report).toContain('未验证改动 1');

    // L1 告警面板
    expect(report).toContain('L1 异常告警');
    expect(report).toContain('error_loop');
    expect(report).toContain('同指纹报错连续 3 次');
    expect(report).toContain('3/3');
    expect(report).toContain('连续三次以相同指纹失败');

    // 阶段脉络
    expect(report).toContain('阶段脉络时间轴');
    expect(report).toContain('[报错循环]');
    expect(report).toContain('Turn 1');
    expect(report).toContain('src/auth/login.ts');

    // 纠偏药方
    expect(report).toContain('语义批注与纠偏药方');
    expect(report).toContain('stuck_loop');
    expect(report).toContain('内核反查通过');
    expect(report).toContain('连续三次同指纹失败');
    expect(report).toContain('一键纠偏药方');
    expect(report).toContain('npm test 2>&1 | head -40');

    // --no-color 不得出现任何 ANSI 转义
    expect(report.includes('\u001b[')).toBe(false);
  });

  it('默认输出包含 ANSI 颜色，且各证据徽章可读', () => {
    const result = {
      sourcePath: '/tmp/sess-alpha.jsonl',
      projection: makeProjection({
        health: 'watch',
        alerts: [],
        episodes: [
          makeEpisode({
            evidenceLevel: 'verified_pass',
            phase: 'verifying',
            ruleAlerts: [],
            verifyPassCount: 2,
            verifyFailCount: 0,
          }),
          makeEpisode({ id: 'ep-2', turnIndex: 1, evidenceLevel: 'static_only', phase: 'exploring', ruleAlerts: [] }),
        ],
        annotations: [makeAnnotation({ verificationStatus: 'degraded_offline' })],
      }),
      warnings: [],
    };

    const report = formatReplayReport(result);

    expect(report.includes('\u001b[')).toBe(true);
    expect(report).toContain('🟡');
    expect(report).toContain('[实证通过]');
    expect(report).toContain('[纯静态阅读]');
    expect(report).toContain('离线降级');
    expect(report).toContain('未命中任何确定性硬异常规则');
  });

  it('verbose 模式展开 factIds 与工具分布细节', async () => {
    const harness = makeHarness({ triggers: [makeTrigger()] });
    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    const plain = formatReplayReport(result, { noColor: true });
    const verbose = formatReplayReport(result, { noColor: true, verbose: true });

    expect(verbose.length).toBeGreaterThan(plain.length);
    expect(verbose).toContain('citedFactIds: f3, f4');
    expect(verbose).toContain('factIds: f3, f4');
    expect(verbose).toContain('bash×2');
    expect(verbose).toContain('probe 1');
  });

  it('解析警告区块在存在 warnings 时出现，并在 verbose 下不再截断', () => {
    const warnings = Array.from({ length: 10 }, (_, index) => `line ${index} skipped`);
    const result = {
      sourcePath: '/tmp/sess-alpha.jsonl',
      projection: makeProjection({ health: 'healthy', alerts: [], annotations: [] }),
      warnings,
    };

    const plain = formatReplayReport(result, { noColor: true });
    expect(plain).toContain('解析警告');
    expect(plain).toContain('line 0 skipped');
    expect(plain).toContain('已省略');

    const verbose = formatReplayReport(result, { noColor: true, verbose: true });
    expect(verbose).toContain('line 9 skipped');
    expect(verbose).not.toContain('已省略');
  });

  it('空阶段/无批注的会话也能渲染出可读报告（零模型底线）', () => {
    const result = {
      sourcePath: '/tmp/empty.jsonl',
      projection: makeProjection({
        health: 'healthy',
        episodes: [],
        alerts: [],
        annotations: [],
        summary: { ...SUMMARY, totalTurns: 0, totalActions: 0, totalMutations: 0, durationMs: 0 },
      }),
      warnings: [],
    };

    const report = formatReplayReport(result, { noColor: true });
    expect(report).toContain('🟢');
    expect(report).toContain('HEALTHY');
    expect(report).toContain('尚未切分出任何阶段');
    expect(report).toContain('本轮未触发 L2 语义复核');
    expect(report).not.toContain('解析警告');
  });
});

// ============================================================================
// Session list formatting
// ============================================================================

describe('formatSessionList', () => {
  const sessions: readonly DiscoveredSession[] = [
    {
      sessionId: 'sess-alpha',
      agentType: 'pi',
      sourcePath: '/Users/dev/.pi/agent/sessions/sess-alpha.jsonl',
      cwd: '/Users/dev/repo',
      modifiedAt: TS,
      sizeBytes: 131_072,
      estimatedTools: 42,
      estimatedErrors: 3,
    },
    {
      sessionId: 'sess-beta',
      agentType: 'pi',
      sourcePath: '/Users/dev/.pi/agent/sessions/sess-beta.jsonl',
      cwd: '/Users/dev/another-very-long-workspace-name/deep/nested/project',
      modifiedAt: TS + 3_600_000,
      sizeBytes: 4_096,
    },
  ];

  it('渲染对齐表格：序号 / 时间 / 大小 / 工具 / 错误 / cwd / 路径', () => {
    const table = formatSessionList(sessions);

    expect(table).toContain('Pi 会话发现 2 个');
    expect(table).toContain('128.0');
    expect(table).toContain('4.0');
    expect(table).toContain('42');
    expect(table).toContain('sess-alpha');
    expect(table).toContain('/Users/dev/.pi/agent/sessions/sess-beta.jsonl');
    expect(table).toContain('/Users/dev/repo');
    expect(table).toContain('…');

    const lines = table.split('\n');
    const headerIndex = lines.findIndex((line) => line.includes('最近修改'));
    expect(headerIndex).toBeGreaterThanOrEqual(0);
    expect(lines[headerIndex]!).toContain('大小KB');
    expect(lines[headerIndex]!).toContain('工作目录');
  });

  it('空列表给出明确指引', () => {
    expect(formatSessionList([])).toContain('未发现任何 Pi 会话记录');
  });
});

// ============================================================================
// M2: L2 调度预算 / 去重与 Ground Truth 叠加
// ============================================================================

class MockGroundTruth implements GroundTruthPort {
  readonly calls: string[] = [];

  constructor(private readonly outcome: WorkspaceGroundTruth | Error) {}

  async inspect(cwd: string): Promise<WorkspaceGroundTruth> {
    this.calls.push(cwd);
    if (this.outcome instanceof Error) {
      throw this.outcome;
    }
    return this.outcome;
  }
}

const GROUND_TRUTH: WorkspaceGroundTruth = {
  cwd: '/Users/dev/repo',
  isGitRepo: true,
  branch: 'feat/login-fix',
  modifiedFiles: ['src/auth/login.ts', 'src/auth/session.ts'],
  untrackedFiles: ['scripts/hotfix.ts'],
  diffStatSummary: ' src/auth/login.ts | 12 ++++++------\n 2 files changed, 8 insertions(+), 4 deletions(-)',
  capturedAt: TS + 60_000,
};

function makeEpisodeTrigger(id: string, turnIndex: number, reason: L2DiagnosisRequest['reason']): L2DiagnosisRequest {
  return makeTrigger({
    episode: makeEpisode({ id, turnIndex, actionCount: 4, ruleAlerts: [] }),
    reason,
  });
}

describe('ReplayService L2 调度策略', () => {
  it('按 maxL2Calls 截断 L2 调用，并给出可读的预算提示', async () => {
    const triggers = [
      makeEpisodeTrigger('ep-9', 2, 'episode_closed'),
      makeTrigger(),
      makeEpisodeTrigger('ep-2', 1, 'episode_closed'),
    ];
    const harness = makeHarness({ triggers, maxL2Calls: 1 });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(harness.diagnose).toHaveBeenCalledTimes(1);
    const received = harness.diagnose.mock.calls[0]![0] as L2DiagnosisRequest;
    expect(received.reason).toBe('alert_review');
    expect(received.episode.id).toBe('ep-1');
    expect(result.warnings.some((warning) => warning.includes('已按上限截断'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('--max-llm'))).toBe(true);
  });

  it('未超预算时不输出截断提示', async () => {
    const harness = makeHarness({ triggers: [makeTrigger()] });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(result.warnings.filter((warning) => warning.includes('已按上限截断'))).toHaveLength(0);
  });

  it('同一 episode 的 alert_review 优先于 episode_closed，且只诊断一次', async () => {
    const triggers = [
      makeTrigger({ reason: 'episode_closed' }),
      makeTrigger({ reason: 'alert_review' }),
    ];
    const harness = makeHarness({ triggers });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(harness.diagnose).toHaveBeenCalledTimes(1);
    const received = harness.diagnose.mock.calls[0]![0] as L2DiagnosisRequest;
    expect(received.reason).toBe('alert_review');
    expect(result.warnings).toHaveLength(0);
  });
});

describe('ReplayService Ground Truth', () => {
  it('注入 GroundTruthPort 后附带工作区真实状态，且不改变 L1/L2 判定', async () => {
    const groundTruth = new MockGroundTruth(GROUND_TRUTH);
    const harness = makeHarness({ triggers: [makeTrigger()], groundTruth });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(groundTruth.calls).toEqual(['/Users/dev/repo']);
    expect(result.groundTruth?.branch).toBe('feat/login-fix');
    expect(result.groundTruth?.modifiedFiles).toHaveLength(2);
    expect(result.projection.health).toBe('alert');
    expect(result.projection.alerts).toHaveLength(1);
  });

  it('Ground Truth 探测失败时降级为警告，回放仍然完成', async () => {
    const groundTruth = new MockGroundTruth(new Error('git binary not found'));
    const harness = makeHarness({ groundTruth });

    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    expect(result.groundTruth).toBeUndefined();
    expect(
      result.warnings.some((warning) => warning.includes('ground truth inspection failed')),
    ).toBe(true);
    expect(result.projection.sessionId).toBe('sess-alpha');
  });

  it('报告新增「工作区真实状态」区块并提示日志外改动', async () => {
    const harness = makeHarness({ groundTruth: new MockGroundTruth(GROUND_TRUTH) });
    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    const report = formatReplayReport(result, { noColor: true });

    expect(report).toContain('工作区真实状态 (Git Ground Truth)');
    expect(report).toContain('feat/login-fix');
    expect(report).toContain('已修改 2');
    expect(report).toContain('未跟踪 1');
    expect(report).toContain('2 files changed');
    expect(report).toContain('日志外改动');
    expect(report).toContain('src/auth/session.ts');
    expect(report.includes('\u001b[')).toBe(false);
  });

  it('非 Git 仓库时明确提示无法核对真实改动', async () => {
    const notARepo: WorkspaceGroundTruth = {
      cwd: '/Users/dev/repo',
      isGitRepo: false,
      modifiedFiles: [],
      untrackedFiles: [],
      capturedAt: TS,
    };
    const harness = makeHarness({ groundTruth: new MockGroundTruth(notARepo) });
    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    const report = formatReplayReport(result, { noColor: true });

    expect(report).toContain('非 Git 仓库或路径不可读');
  });

  it('json 模式包含 groundTruth 字段', async () => {
    const harness = makeHarness({ groundTruth: new MockGroundTruth(GROUND_TRUTH) });
    const result = await harness.service.replayFile('/tmp/sess-alpha.jsonl');

    const parsed = JSON.parse(formatReplayReport(result, { json: true })) as {
      groundTruth?: WorkspaceGroundTruth;
    };

    expect(parsed.groundTruth?.branch).toBe('feat/login-fix');
  });
});

describe('Report narrative (M2)', () => {
  it('阶段时间轴直接内联 stageTitle / whatChanged / decisionNote', () => {
    const annotation = makeAnnotation({
      stageTitle: '修登录 500',
      whatChanged: '把 session 读取改成可空安全访问。',
      decisionNote: '先小步验证再扩散到其它接口。',
    });
    const result = {
      sourcePath: '/tmp/sess-alpha.jsonl',
      projection: makeProjection({ annotations: [annotation] }),
      warnings: [],
    };

    const report = formatReplayReport(result, { noColor: true });

    expect(report).toContain('▸ 修登录 500');
    expect(report).toContain('改动 把 session 读取改成可空安全访问。');
    expect(report).toContain('取舍 先小步验证再扩散到其它接口。');
  });

  it('全程 Healthy 时保留过程叙事汇总，不折叠 L2 批注', () => {
    const annotation = makeAnnotation({
      targetEpisodeId: 'ep-1',
      verdict: 'grounded_progress',
      stageTitle: '登录链路梳理',
      whatChanged: '确认 session 读取路径与错误处理边界。',
      decisionNote: '结论：无需改代码，先补一个回归用例。',
    });
    const result = {
      sourcePath: '/tmp/sess-alpha.jsonl',
      projection: makeProjection({
        health: 'healthy',
        alerts: [],
        episodes: [makeEpisode({ ruleAlerts: [] })],
        annotations: [annotation],
      }),
      warnings: [],
    };

    const report = formatReplayReport(result, { noColor: true });

    expect(report).toContain('🟢');
    expect(report).toContain('过程叙事');
    expect(report).toContain('登录链路梳理');
    expect(report).toContain('确认 session 读取路径与错误处理边界。');
    expect(report).toContain('结论：无需改代码，先补一个回归用例。');
    expect(report).not.toContain('已折叠');
  });

  it('内核驳回的幻觉批注不会出现在阶段时间轴中', () => {
    const rejected = makeAnnotation({
      verificationStatus: 'rejected_hallucination',
      rejectionReason: 'cited facts contain no passing verification',
      stageTitle: '编造阶段标题',
    });
    const result = {
      sourcePath: '/tmp/sess-alpha.jsonl',
      projection: makeProjection({ annotations: [rejected] }),
      warnings: [],
    };

    const report = formatReplayReport(result, { noColor: true });
    const timeline = report.slice(
      report.indexOf('阶段脉络时间轴'),
      report.indexOf('语义批注与纠偏药方'),
    );

    expect(report).toContain('编造阶段标题');
    expect(timeline).not.toContain('编造阶段标题');
  });
});
