import { describe, expect, it, vi } from 'vitest';

import type {
  Episode,
  FactEvent,
  HealthLevel,
  L2DiagnosisRequest,
  LifecycleState,
  RuleAlert,
  SemanticAnnotation,
  SessionProjection,
  SessionSummary,
  TurnProjection,
} from '../src/domain/types.js';
import type {
  BeaconEvent,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  LiveSessionSnapshot,
  SemanticDiagnoserPort,
  SessionEnginePort,
} from '../src/ports/index.js';
import { LiveDaemon, type L2AutoMode } from '../src/app/live-daemon.js';
import { renderLiveWatchFrame } from '../src/app/live-watch-renderer.js';

/**
 * Port-level tests only: every collaborator (ingestion / IPC / engine /
 * diagnoser) is a mock. No adapter is imported and no socket or file is touched,
 * so the daemon's orchestration logic is verified in isolation.
 */

const TS = 1_735_000_000_000;
const SESSION_PATH = '/Users/dev/.pi/agent/sessions/api-server.jsonl';
const CWD = '/Users/dev/api-server';

// ============================================================================
// Fact / projection fixtures
// ============================================================================

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep-1',
    turnIndex: 0,
    phase: 'mutating',
    startedAt: TS,
    factIds: ['f2', 'f3'],
    actionCount: 6,
    toolsUsed: { edit: 6 },
    evidenceLevel: 'unverified_mutation',
    touchedFiles: ['src/auth.ts'],
    inspectedFiles: [],
    probeCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    mutationCount: 6,
    ruleAlerts: [],
    ...overrides,
  };
}

function makeAlert(overrides: Partial<RuleAlert> = {}): RuleAlert {
  return {
    id: 'alert:error_loop:ep-1',
    code: 'error_loop',
    severity: 'alert',
    episodeId: 'ep-1',
    title: '同一错误反复出现',
    detail: '同一错误指纹连续出现 3 次，疑似试错原地打转。',
    factIds: ['f3'],
    metricValue: 3,
    threshold: 3,
    detectedAt: TS,
    ...overrides,
  };
}

function makeAnnotation(request: L2DiagnosisRequest, overrides: Partial<SemanticAnnotation> = {}): SemanticAnnotation {
  return {
    id: `ann-${request.episode.id}`,
    targetEpisodeId: request.episode.id,
    verdict: 'grounded_progress',
    confidence: 'high',
    citedFactIds: request.episode.factIds.slice(0, 2),
    verificationStatus: 'pending',
    stageTitle: `阶段 ${request.episode.id}`,
    whatChanged: '读取 router.ts 后修正了鉴权分支',
    decisionNote: '先复现再改，避免盲改',
    oneLineSummary: '修好了登录 500',
    steeringPrompt: '先跑 npm test 复现，再改 auth.ts',
    createdAt: TS + 5_000,
    ...overrides,
  };
}

function makeTrigger(episode: Episode, overrides: Partial<L2DiagnosisRequest> = {}): L2DiagnosisRequest {
  return {
    sessionId: 'sess-1',
    userPrompt: '修复登录接口 500',
    episode,
    recentFacts: [],
    alerts: [],
    reason: 'episode_closed',
    ...overrides,
  };
}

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

const META_FACT: FactEvent = {
  id: 'f1',
  parentId: null,
  ts: TS,
  kind: 'session_meta',
  sessionId: 'sess-1',
  cwd: CWD,
  agentType: 'pi',
};

const PROMPT_FACT: FactEvent = {
  id: 'f2',
  parentId: 'f1',
  ts: TS + 1_000,
  kind: 'user_prompt',
  text: '修复登录接口 500',
};

const ACTION_FACT: FactEvent = {
  id: 'f3',
  parentId: 'f2',
  ts: TS + 2_000,
  kind: 'action_started',
  callId: 'call-1',
  tool: 'edit',
  category: 'mutate',
  targetPath: 'src/auth.ts',
};

// ============================================================================
// Mock ports
// ============================================================================

class MockEngine implements SessionEnginePort {
  readonly facts = new Map<string, FactEvent>();
  annotations: SemanticAnnotation[] = [];
  episodes: Episode[] = [];
  turns: TurnProjection[] = [];
  alerts: RuleAlert[] = [];
  pendingL2Triggers: L2DiagnosisRequest[] = [];
  plannedTriggers: L2DiagnosisRequest[] = [];
  lifecycleState: LifecycleState = 'idle';
  health: HealthLevel = 'healthy';
  currentTurnPrompt = '';
  sessionId = 'sess-1';
  agentType = 'pi';
  cwd = CWD;
  private seededTriggers = false;

  append(event: FactEvent): void {
    if (this.facts.has(event.id)) {
      return;
    }
    this.facts.set(event.id, event);
    if (event.kind === 'session_meta') {
      this.sessionId = event.sessionId;
      this.cwd = event.cwd;
      this.agentType = event.agentType;
    }
    if (event.kind === 'user_prompt') {
      this.lifecycleState = 'thinking';
      this.currentTurnPrompt = event.text;
    }
    if (event.kind === 'action_started') {
      this.lifecycleState = 'executing_tool';
    }
    if (event.kind === 'action_finished') {
      this.lifecycleState = 'thinking';
    }
    if (event.kind === 'lifecycle') {
      this.lifecycleState = event.state;
    }
  }

  appendAll(events: readonly FactEvent[]): void {
    for (const event of events) {
      this.append(event);
    }
    if (!this.seededTriggers && this.plannedTriggers.length > 0) {
      this.seededTriggers = true;
      this.pendingL2Triggers = [...this.pendingL2Triggers, ...this.plannedTriggers];
    }
  }

  attachAnnotation(annotation: SemanticAnnotation): SemanticAnnotation {
    // Mirrors the kernel contract: uncited or client-side rejected annotations
    // never get `accepted`, so they can never reach the headline.
    const verified: SemanticAnnotation =
      annotation.verificationStatus === 'rejected_hallucination'
        ? annotation
        : annotation.citedFactIds.length === 0
          ? {
              ...annotation,
              verificationStatus: 'rejected_hallucination',
              rejectionReason: '批注未引用任何 FactEvent ID',
            }
          : { ...annotation, verificationStatus: 'accepted' };
    this.annotations = [...this.annotations.filter((item) => item.id !== verified.id), verified];
    return verified;
  }

  getFactById(factId: string): FactEvent | undefined {
    return this.facts.get(factId);
  }

  getProjection(): SessionProjection {
    return {
      sessionId: this.sessionId,
      agentType: this.agentType,
      cwd: this.cwd,
      lifecycleState: this.lifecycleState,
      health: this.health,
      currentTurnPrompt: this.currentTurnPrompt,
      episodes: this.episodes,
      turns: this.turns,
      alerts: this.alerts,
      annotations: this.annotations,
      summary: { ...EMPTY_SUMMARY, totalFacts: this.facts.size },
      pendingL2Triggers: this.pendingL2Triggers,
    };
  }
}

class MockIngestion implements LiveIngestionPort {
  started = false;
  stopped = false;
  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.started = true;
    this.onBatch = onBatch;
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

class MockIpc implements IpcServerPort {
  readonly socketPath = '/tmp/agentpulse-test.sock';
  readonly messages: IpcServerMessage[] = [];
  started = false;
  stopped = false;
  handlers: IpcServerHandlers | undefined;

  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
    this.started = true;
  }

  broadcast(message: IpcServerMessage): void {
    this.messages.push(message);
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  updates(): readonly LiveSessionSnapshot[] {
    return this.messages
      .filter((message): message is Extract<IpcServerMessage, { type: 'session_update' }> => message.type === 'session_update')
      .map((message) => message.session);
  }

  lastUpdate(): LiveSessionSnapshot | undefined {
    const updates = this.updates();
    return updates[updates.length - 1];
  }
}

class MockDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'mock-diagnoser';
  readonly calls: L2DiagnosisRequest[] = [];
  private readonly respond: (request: L2DiagnosisRequest) => SemanticAnnotation;

  constructor(respond: (request: L2DiagnosisRequest) => SemanticAnnotation = (request) => makeAnnotation(request)) {
    this.respond = respond;
  }

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    this.calls.push(request);
    return this.respond(request);
  }
}

function batch(events: readonly FactEvent[], overrides: Partial<LiveFactsBatch> = {}): LiveFactsBatch {
  return {
    sessionId: 'sess-1',
    agentType: 'pi',
    cwd: CWD,
    sourcePath: SESSION_PATH,
    events,
    warnings: [],
    ...overrides,
  };
}

function beacon(overrides: Partial<BeaconEvent> = {}): BeaconEvent {
  return {
    kind: 'user_prompt_submit',
    agentType: 'pi',
    sessionId: 'sess-1',
    sessionPath: SESSION_PATH,
    cwd: CWD,
    ts: TS + 1_000,
    ...overrides,
  };
}

interface HarnessConfig {
  readonly maxL2PerSession?: number;
  readonly l2AutoMode?: L2AutoMode;
  readonly stallTimeoutMs?: number;
  readonly now?: number;
  readonly seedEngine?: (engine: MockEngine) => void;
  readonly respond?: (request: L2DiagnosisRequest) => SemanticAnnotation;
}

function createHarness(config: HarnessConfig = {}) {
  const ingestion = new MockIngestion();
  const ipc = new MockIpc();
  const diagnoser = new MockDiagnoser(config.respond);
  const engines: MockEngine[] = [];
  const logs: string[] = [];
  const watched: string[] = [];
  let now = config.now ?? TS;

  const daemon = new LiveDaemon({
    ingestion,
    ipc,
    diagnoser,
    createEngine: () => {
      const engine = new MockEngine();
      config.seedEngine?.(engine);
      engines.push(engine);
      return engine;
    },
    ...(config.maxL2PerSession === undefined ? {} : { maxL2PerSession: config.maxL2PerSession }),
    ...(config.l2AutoMode === undefined ? {} : { l2AutoMode: config.l2AutoMode }),
    ...(config.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: config.stallTimeoutMs }),
    onWatchFile: (filePath) => {
      watched.push(filePath);
    },
    onLog: (message) => {
      logs.push(message);
    },
    now: () => now,
  });

  return {
    daemon,
    ingestion,
    ipc,
    diagnoser,
    engines,
    logs,
    watched,
    setNow: (value: number) => {
      now = value;
    },
    current: (): MockEngine => engines[engines.length - 1]!,
  };
}

// ============================================================================
// Dual-track fusion (Beacon + JSONL => one session)
// ============================================================================

describe('LiveDaemon · 双轨合并', () => {
  it('先收到 Beacon 再收到 JSONL 批次时合并为同一个会话', () => {
    const harness = createHarness();
    const { daemon, ipc } = harness;

    daemon.handleBeacon(beacon({ kind: 'session_start', sessionId: 'beacon-only-id' }));
    expect(daemon.getSnapshots()).toHaveLength(1);
    expect(harness.watched).toEqual([SESSION_PATH]);

    daemon.handleBatch(batch([META_FACT]));

    const snapshots = daemon.getSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.sessionId).toBe('sess-1');
    expect(snapshots[0]!.sourcePath).toBe(SESSION_PATH);
    expect(snapshots[0]!.cwd).toBe(CWD);
    expect(snapshots[0]!.projectName).toBe('api-server');
    expect(ipc.updates().length).toBeGreaterThanOrEqual(2);
  });

  it('JSONL 批次先到、Beacon 后到（sessionId 不同但 sessionPath 相同）仍只有一个会话', () => {
    const harness = createHarness();
    const { daemon } = harness;

    daemon.handleBatch(
      batch([META_FACT]),
    );
    daemon.handleBeacon(beacon({ kind: 'tool_start', sessionId: 'other-id', toolName: 'bash', commandSnippet: 'npm test' }));

    const snapshots = daemon.getSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.liveState).toBe('executing_tool');
    expect(snapshots[0]!.activeTool?.toolName).toBe('bash');
  });

  it('batch.reset 会重建引擎并清空阶段状态', () => {
    const harness = createHarness();
    const { daemon } = harness;

    daemon.handleBatch(batch([META_FACT]));
    const firstEngine = harness.current();
    firstEngine.episodes = [makeEpisode()];
    expect(daemon.getSnapshots()[0]!.projection.episodes).toHaveLength(1);

    daemon.handleBatch(batch([{ ...META_FACT, id: 'f9' }], { reset: true }));
    const secondEngine = harness.current();
    expect(secondEngine).not.toBe(firstEngine);
    expect(secondEngine.facts.size).toBe(1);
    expect(daemon.getSnapshots()[0]!.projection.episodes).toHaveLength(0);
  });
});

// ============================================================================
// 工作区聚合（同项目并行 worker 保留 + 归组到同一个 parallel_wave）
// ============================================================================

describe('LiveDaemon · 工作区聚合', () => {
  const SESSIONS_DIR = '/Users/dev/.pi/agent/sessions';

  function sessionPathOf(name: string): string {
    return `${SESSIONS_DIR}/${name}.jsonl`;
  }

  /** 一个同 cwd 的 worker：先来一条 JSONL 批次（带真实 prompt），再来一条 beacon 决定实时状态。 */
  function startWorker(
    harness: ReturnType<typeof createHarness>,
    config: {
      readonly sessionId: string;
      readonly prompt?: string;
      readonly cwd?: string;
      readonly beacon?: BeaconEvent;
    },
  ): void {
    const { daemon } = harness;
    const sourcePath = sessionPathOf(config.sessionId);
    const cwd = config.cwd ?? CWD;
    const meta: FactEvent = {
      ...META_FACT,
      id: `meta-${config.sessionId}`,
      sessionId: config.sessionId,
      cwd,
    };
    const events: FactEvent[] =
      config.prompt === undefined
        ? [meta]
        : [meta, { ...PROMPT_FACT, id: `prompt-${config.sessionId}`, text: config.prompt }];
    daemon.handleBatch(batch(events, { sessionId: config.sessionId, sourcePath, cwd }));
    if (config.beacon !== undefined) {
      daemon.handleBeacon(
        beacon({ sessionPath: sourcePath, cwd, sessionId: config.sessionId, ...config.beacon }),
      );
    }
  }

  it('getSnapshots 保留同项目并行 worker（运行中优先），不再按目录删已结束会话', () => {
    const harness = createHarness();
    const { daemon } = harness;

    startWorker(harness, {
      sessionId: 'worker-wave',
      prompt: '你是 AgentPulse 后端的分波次聚合实现者。',
      beacon: { kind: 'tool_start', toolName: 'edit', targetPath: 'src/domain/work-wave.ts', ts: TS + 90_000 },
    });
    startWorker(harness, {
      sessionId: 'worker-logo',
      prompt: '你是 AgentPulse macOS 灵动岛的原生动效与布局专家。',
      beacon: { kind: 'user_prompt_submit', ts: TS + 120_000 },
    });
    startWorker(harness, {
      sessionId: 'worker-dedup',
      beacon: { kind: 'session_end', ts: TS + 100_000 },
    });

    const snapshots = daemon.getSnapshots();
    expect(snapshots).toHaveLength(3);
    // 运行中的两个在前（最近活动降序），已结束的排在后面但仍保留。
    expect(snapshots.slice(0, 2).map((snapshot) => snapshot.sessionId)).toEqual([
      'worker-logo',
      'worker-wave',
    ]);
    expect(snapshots[2]!.sessionId).toBe('worker-dedup');
    expect(snapshots[2]!.liveState).toBe('idle');
    expect(snapshots.every((snapshot) => snapshot.cwd === CWD)).toBe(true);
  });

  it('getWorkspaces 把同项目并行 worker 归到 1 个 Workspace 的 1 个 parallel_wave 文件夹', () => {
    const harness = createHarness();
    const { daemon } = harness;

    startWorker(harness, {
      sessionId: 'worker-wave',
      prompt: '你是 AgentPulse 后端的分波次聚合实现者。',
      beacon: { kind: 'tool_start', toolName: 'edit', targetPath: 'src/domain/work-wave.ts', ts: TS + 90_000 },
    });
    startWorker(harness, {
      sessionId: 'worker-logo',
      prompt: '你是 AgentPulse macOS 灵动岛的原生动效与布局专家。',
      beacon: { kind: 'user_prompt_submit', ts: TS + 120_000 },
    });
    startWorker(harness, {
      sessionId: 'worker-dedup',
      beacon: { kind: 'session_end', ts: TS + 100_000 },
    });

    const workspaces = daemon.getWorkspaces();
    expect(workspaces).toHaveLength(1);
    const workspace = workspaces[0]!;
    expect(workspace.id).toBe(CWD);
    expect(workspace.projectName).toBe('api-server');
    expect(workspace.totalSessionCount).toBe(3);
    expect(workspace.isBusy).toBe(true);
    expect(workspace.activeWorkerCount).toBe(2);

    expect(workspace.waves).toHaveLength(1);
    const wave = workspace.waves[0]!;
    expect(wave.mode).toBe('parallel_wave');
    expect(wave.totalWorkerCount).toBe(3);
    expect(wave.runningWorkerCount).toBe(2);
    expect(wave.isRunning).toBe(true);
    expect(wave.title).toBe('并行推进 3 个子任务（1 已完成）');
    expect(wave.workers.map((worker) => worker.roleTitle)).toEqual(
      expect.arrayContaining(['后端分波次聚合', 'macOS 灵动岛动效与布局']),
    );
    expect(wave.workers.map((worker) => worker.sessionId).sort()).toEqual([
      'worker-dedup',
      'worker-logo',
      'worker-wave',
    ]);
  });

  it('session_update 广播携带 workspaces，且不同项目分属不同 workspace', () => {
    const harness = createHarness();
    const { daemon, ipc } = harness;

    startWorker(harness, { sessionId: 'worker-a', beacon: { kind: 'user_prompt_submit', ts: TS + 1_000 } });
    startWorker(harness, {
      sessionId: 'worker-b',
      cwd: '/Users/dev/billing-svc',
      beacon: { kind: 'session_end', ts: TS + 2_000 },
    });

    const workspaces = daemon.getWorkspaces();
    expect(workspaces).toHaveLength(2);

    const updates = ipc.messages.filter(
      (message): message is Extract<IpcServerMessage, { type: 'session_update' }> =>
        message.type === 'session_update',
    );
    expect(updates.length).toBeGreaterThan(0);
    expect(updates[updates.length - 1]!.workspaces).toHaveLength(2);
  });
});

// ============================================================================
// Beacon state machine & headline
// ============================================================================

describe('LiveDaemon · Beacon 实时状态流转', () => {
  it('覆盖工具执行、等待弹窗、压缩、settled 与 session_end', () => {
    const harness = createHarness();
    const { daemon, ipc } = harness;

    daemon.handleBeacon(beacon({ kind: 'user_prompt_submit' }));
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    daemon.handleBeacon(
      beacon({
        kind: 'tool_start',
        toolName: 'bash',
        toolCallId: 'call-1',
        commandSnippet: 'npm test -- --watch=false',
        ts: TS + 2_000,
      }),
    );
    let snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('executing_tool');
    expect(snapshot.activeTool).toMatchObject({ toolName: 'bash', callId: 'call-1' });
    expect(snapshot.headline).toBe('正在执行终端命令 · npm test -- --watch=false');

    daemon.handleBeacon(beacon({ kind: 'tool_end', toolName: 'bash', ts: TS + 3_000 }));
    snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('thinking');
    expect(snapshot.activeTool).toBeUndefined();

    daemon.handleBeacon(
      beacon({ kind: 'ui_prompt_start', promptMessage: '允许执行 npm test?', ts: TS + 4_000 }),
    );
    snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('waiting_user');
    expect(snapshot.waitingPrompt).toBe('允许执行 npm test?');
    expect(snapshot.headline).toBe('等待确认 · 允许执行 npm test?');

    daemon.handleBeacon(beacon({ kind: 'ui_prompt_end', ts: TS + 5_000 }));
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    daemon.handleBeacon(beacon({ kind: 'compact_start', ts: TS + 6_000 }));
    expect(daemon.getSnapshots()[0]!.liveState).toBe('compacting');
    daemon.handleBeacon(beacon({ kind: 'compact_end', ts: TS + 7_000 }));
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    daemon.handleBeacon(beacon({ kind: 'agent_settled', ts: TS + 8_000 }));
    snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('idle');
    expect(snapshot.isActive).toBe(true);

    daemon.handleBeacon(beacon({ kind: 'session_end', ts: TS + 9_000 }));
    snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('idle');
    expect(snapshot.isActive).toBe(false);

    // Every beacon produced a broadcast push.
    expect(ipc.updates().length).toBe(9);
  });

  it('beacon 长命令保留到 512 字符供 SLO 使用，同时 headline 仍截断在 60 字符内', () => {
    const harness = createHarness();
    const { daemon } = harness;
    const longMvnCmd =
      'cd /workspace/very/long/nested/service/directory/for/order-service && mvn -q -o compile -pl order-common,order-biz -am -DskipTests 2>&1 | grep -E "ERROR|error:" | head -10; echo "exit=${PIPESTATUS[0]}"';

    daemon.handleBeacon(
      beacon({
        kind: 'tool_start',
        toolName: 'bash',
        toolCallId: 'call-long-1',
        commandSnippet: longMvnCmd,
        ts: TS + 2_000,
      }),
    );

    const snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.activeTool?.detail).toBe(longMvnCmd);
    expect(snapshot.headline).toBe(`正在执行终端命令 · ${longMvnCmd.slice(0, 60)}`);
  });

  it('旧版 160 字符 beacon 切丢 && mvn compile 时，SLO 优先使用 pendingToolCalls 里的完整 fact.command', async () => {
    const ipc = new MockIpc();
    const ingestion = new MockIngestion();
    const diagnoser = new MockDiagnoser();
    let now = TS;
    const probeCalls: { command: string; commandKey: string }[] = [];

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser,
      createEngine: () => new MockEngine(),
      processProbe: {
        async probeCommand(input) {
          probeCalls.push({ command: input.command, commandKey: input.commandKey });
          return {
            verdict: 'active_build_tree',
            pid: 999,
            cpuPercent: 116.3,
            state: 'R',
            detail: '活跃编译/测试进程 (mvn) · CPU 116.3% · pid 999',
          };
        },
      },
      now: () => now,
    });

    const fullCommand =
      'cd /workspace/very/deep/nested/directory/path/that/exceeds/one/hundred/and/sixty/characters/before/reaching/the/actual/maven/build/command/order-service && mvn -q -o compile -pl order-common,order-biz -am -DskipTests';
    const truncatedSnippet = `${fullCommand.slice(0, 159)}…`;

    daemon.handleBatch(
      batch([
        META_FACT,
        PROMPT_FACT,
        {
          id: 'f3',
          parentId: 'f2',
          ts: TS + 2_000,
          kind: 'action_started',
          callId: 'call-mvn-1',
          tool: 'bash',
          category: 'verify',
          command: fullCommand,
        },
      ]),
    );
    daemon.handleBeacon(
      beacon({
        kind: 'tool_start',
        toolName: 'bash',
        toolCallId: 'call-mvn-1',
        commandSnippet: truncatedSnippet,
        ts: TS + 2_000,
      }),
    );

    // 90s（超过 T2 60s，但远小于 T3 mvn compile 的 240s 预算）：不得触发探针或标为 stalled
    now = TS + 92_000;
    daemon.checkStalled();
    expect(probeCalls).toHaveLength(0);
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');

    // 250s（超过 T3 240s 预算）：触发探针且传入完整 command 与 commandKey='mvn compile'
    now = TS + 252_000;
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeCalls).toHaveLength(1);
    expect(probeCalls[0]).toEqual({
      command: fullCommand,
      commandKey: 'mvn compile',
    });
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');
  });

  it('保留 parentSessionId / subagentType 供 M4 折叠子 Agent（含 session_meta.parentSession）', () => {
    const harness = createHarness();
    harness.daemon.handleBeacon(
      beacon({
        sessionId: 'child-1',
        sessionPath: '/Users/dev/.pi/agent/sessions/child-1.jsonl',
        parentSessionId: 'sess-1',
        subagentType: 'worker',
      }),
    );
    const snapshot = harness.daemon.getSnapshots()[0]!;
    expect(snapshot.parentSessionId).toBe('sess-1');
    expect(snapshot.subagentType).toBe('worker');

    // 纯事实流（AGY / Pi JSONL）通过 session_meta.parentSession 也能同步 parentSessionId
    harness.daemon.handleBatch(
      batch(
        [
          {
            ...META_FACT,
            id: 'meta-agy-child',
            sessionId: 'agy-child-1',
            agentType: 'antigravity',
            parentSession: 'agy-parent-1',
          },
        ],
        { sessionId: 'agy-child-1', agentType: 'antigravity', sourcePath: '/tmp/agy-child-1.jsonl' },
      ),
    );
    const agyChild = harness.daemon.getSnapshots().find((s) => s.sessionId === 'agy-child-1');
    expect(agyChild?.parentSessionId).toBe('agy-parent-1');
  });

  it('headline 优先级：等待确认 > 运行中红灯护栏 > L2 阶段标题 > 工具 > 实时播报 > 阶段动作数（绝不泄漏告警比值）', () => {
    const harness = createHarness();
    const { daemon } = harness;

    // 1) deterministic phase fallback
    daemon.handleBatch(batch([META_FACT]));
    harness.current().episodes = [makeEpisode({ phase: 'exploring', actionCount: 12, mutationCount: 0 })];
    expect(daemon.getSnapshots()[0]!.headline).toBe('探索代码 · 12 步');

    // 2) legacy RuleAlert (duplicate_read / unverified_mutation_streak) NEVER hijacks headline with ⚠ (N/M)
    harness.current().alerts = [
      makeAlert({ code: 'duplicate_read', title: '同区间重复读取', metricValue: 11, threshold: 3 }),
    ];
    harness.current().health = 'watch';
    daemon.handleBeacon(beacon({ kind: 'user_prompt_submit', ts: TS + 10_000 }));
    expect(daemon.getSnapshots()[0]!.headline).toBe('探索代码 · 12 步');
    expect(daemon.getSnapshots()[0]!.headline).not.toContain('⚠');
    expect(daemon.getSnapshots()[0]!.headline).not.toContain('11/3');

    // 3) running turn liveProgressNote works when no tool/stageTitle/red guardrail
    harness.current().turns = [
      {
        id: 'turn-1',
        turnIndex: 0,
        userPrompt: '排查问题',
        startedAt: TS,
        isRunning: true,
        dominantPhase: 'exploring',
        evidenceLevel: 'static_only',
        microSteps: [],
        episodeIds: ['ep-1'],
        representativeEpisodeId: 'ep-1',
        actionCount: 12,
        mutationCount: 0,
        verifyPassCount: 0,
        verifyFailCount: 0,
        probeCount: 0,
        toolsUsed: {},
        touchedFiles: [],
        inspectedFiles: [],
        activeAlertCount: 0,
        contentHash: 'h1',
        liveProgressNote: '正在定位 AGY 子任务嵌套展示异常原因',
      },
    ];
    expect(daemon.getSnapshots()[0]!.headline).toBe('正在定位 AGY 子任务嵌套展示异常原因');

    // 4) red activeGuardrail on running turn beats stageTitle & liveProgressNote with clean Chinese reason
    harness.current().annotations = [
      makeAnnotation(makeTrigger(makeEpisode()), { verificationStatus: 'accepted', stageTitle: '修嵌套逻辑' }),
    ];
    harness.current().turns = [
      {
        ...harness.current().turns[0]!,
        activeGuardrail: {
          code: 'error_loop',
          severity: 'red',
          proactiveBanner: true,
          reason: '同一报错连续重试 3 次，建议更换排查思路',
          steeringPrompt: '停止重试并检查上下文',
        },
      },
    ];
    expect(daemon.getSnapshots()[0]!.headline).toBe('同一报错连续重试 3 次，建议更换排查思路');

    // 5) waiting user wins over red guardrail
    daemon.handleBeacon(beacon({ kind: 'ui_prompt_start', promptMessage: '允许写文件?', ts: TS + 11_000 }));
    expect(daemon.getSnapshots()[0]!.headline).toBe('等待确认 · 允许写文件?');
  });

  it('验证阶段的中文摘要', () => {
    const harness = createHarness();
    harness.daemon.handleBatch(batch([META_FACT]));
    harness.current().episodes = [makeEpisode({ phase: 'verifying', verifyPassCount: 1, actionCount: 3 })];
    expect(harness.daemon.getSnapshots()[0]!.headline).toBe('编译验证 · 已通过');
  });
});

// ============================================================================
// Async L2 scheduling
// ============================================================================

describe('LiveDaemon · 旁路实时 AI 点评已下线', () => {
  it('即使处于 all_turns 且存在 plannedTriggers，handleBatch 也保持 0 次旁路 LLM 调用与确定性 headline', async () => {
    const episode = makeEpisode();
    const harness = createHarness({
      l2AutoMode: 'all_turns',
      seedEngine: (engine) => {
        engine.episodes = [episode];
        engine.plannedTriggers = [makeTrigger(episode)];
      },
    });
    const { daemon, ipc, diagnoser } = harness;

    daemon.handleBatch(batch([PROMPT_FACT, ACTION_FACT]));
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(diagnoser.calls).toHaveLength(0);
    expect(daemon.getSnapshots()[0]!.projection.annotations).toHaveLength(0);
    expect(ipc.lastUpdate()!.headline).toBe('修改实现 · 6 步');
    expect(ipc.updates().length).toBe(1);
  });

  it('alerts_only 模式下存在未解决 error_loop 也不自动触发旁路 LLM 诊断', async () => {
    const episode = makeEpisode({ id: 'ep-1', evidenceLevel: 'failing_loop' });
    const turn: TurnProjection = {
      id: 'turn-1',
      turnIndex: 0,
      userPrompt: '排查构建循环错误',
      startedAt: TS,
      isRunning: true,
      dominantPhase: 'recovering',
      evidenceLevel: 'failing_loop',
      microSteps: [
        { phase: 'recovering', actionCount: 4, verifyPassCount: 0, verifyFailCount: 3, mutationCount: 1, probeCount: 0 },
      ],
      episodeIds: ['ep-1'],
      representativeEpisodeId: 'ep-1',
      actionCount: 4,
      mutationCount: 1,
      verifyPassCount: 0,
      verifyFailCount: 3,
      probeCount: 0,
      toolsUsed: { bash: 3, edit: 1 },
      touchedFiles: ['src/auth.ts'],
      inspectedFiles: [],
      activeAlertCount: 1,
      contentHash: 'hash-step-1',
    };
    const harness = createHarness({
      l2AutoMode: 'alerts_only',
      seedEngine: (engine) => {
        engine.episodes = [episode];
        engine.turns = [turn];
        engine.alerts = [makeAlert({ episodeId: 'ep-1' })];
      },
    });
    const { daemon, diagnoser } = harness;

    daemon.handleBatch(batch([META_FACT, PROMPT_FACT, ACTION_FACT]));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(diagnoser.calls).toHaveLength(0);
    expect(daemon.getSnapshots()[0]!.projection.annotations).toHaveLength(0);
  });

  it('requestDiagnose 对已有会话与未知会话均安全返回且 0 次调用 diagnoser', async () => {
    const episode = makeEpisode();
    const harness = createHarness({
      seedEngine: (engine) => {
        engine.episodes = [episode];
      },
    });
    const { daemon, diagnoser, logs } = harness;

    await daemon.requestDiagnose('does-not-exist');
    daemon.handleBatch(batch([META_FACT, PROMPT_FACT]));
    await daemon.requestDiagnose('sess-1');

    expect(diagnoser.calls).toHaveLength(0);
    expect(daemon.getSnapshots()[0]!.projection.annotations).toHaveLength(0);
    expect(daemon.getSnapshots()[0]!.headline).toBe('修改实现 · 6 步');
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs.some((line) => line.includes('已下线'))).toBe(true);
  });
});

// ============================================================================
// Watchdog
// ============================================================================

describe('LiveDaemon · stalled 看门狗', () => {
  it('长时间无活动且处于 thinking 时标记 stalled 并广播', () => {
    const harness = createHarness({ stallTimeoutMs: 5_000 });
    const { daemon, ipc, setNow } = harness;

    daemon.handleBeacon(beacon({ kind: 'user_prompt_submit', ts: TS }));
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    setNow(TS + 4_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    setNow(TS + 6_000);
    daemon.checkStalled();
    const snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('stalled');
    expect(ipc.lastUpdate()!.liveState).toBe('stalled');
    expect(harness.logs.some((line) => line.includes('stalled'))).toBe(true);
  });

  it('等待用户/已结束的会话不会被误判为卡住', () => {
    const harness = createHarness({ stallTimeoutMs: 1_000 });
    const { daemon, setNow } = harness;

    daemon.handleBeacon(beacon({ kind: 'ui_prompt_start', promptMessage: '允许执行?' }));
    setNow(TS + 60_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('waiting_user');
  });

  it('stalled 之后新的 JSONL 事实会把会话拉回活跃状态', () => {
    const harness = createHarness({ stallTimeoutMs: 1_000 });
    const { daemon, setNow } = harness;

    daemon.handleBatch(batch([META_FACT, PROMPT_FACT]));
    setNow(TS + 10_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('stalled');

    harness.current().lifecycleState = 'executing_tool';
    daemon.handleBatch(batch([ACTION_FACT]));
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');
  });

  it('确定性 JSONL 轮次已结束但 beacon 滞留 thinking 时，>10s 后 checkStalled 校正回 idle（绝不标 stalled）且 notch.isBouncing === false', async () => {
    const harness = createHarness({ stallTimeoutMs: 5_000 });
    const { daemon, ipc, setNow } = harness;
    await daemon.start();

    // 1) JSONL 回放已收口：lifecycleState === 'idle', lastTurn.isRunning === false
    daemon.handleBatch(batch([META_FACT, PROMPT_FACT]));
    harness.current().lifecycleState = 'idle';
    harness.current().turns = [
      {
        id: 'turn-1',
        turnIndex: 0,
        userPrompt: '修复登录接口 500',
        startedAt: TS,
        endedAt: TS + 3_000,
        isRunning: false,
        dominantPhase: 'mutating',
        evidenceLevel: 'verified_pass',
        microSteps: [],
        episodeIds: ['ep-1'],
        representativeEpisodeId: 'ep-1',
        actionCount: 2,
        mutationCount: 1,
        verifyPassCount: 1,
        verifyFailCount: 0,
        probeCount: 0,
        toolsUsed: { edit: 1 },
        touchedFiles: ['src/auth.ts'],
        inspectedFiles: [],
        activeAlertCount: 0,
        contentHash: 'h-done',
      },
    ];

    // 2) 一个迟到的 tool_end / thinking beacon 把 liveState 污染成了 'thinking'
    daemon.handleBeacon(beacon({ kind: 'tool_end', toolName: 'edit', ts: TS + 4_000 }));
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    // 3) 6s 时虽超过 stallTimeoutMs(5s)，但确定性投影已收口，绝不能晋升为 stalled
    setNow(TS + 10_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    // 4) 超过 10s 宽限后，checkStalled 主动把残留 thinking 校正回 idle，且 notch.isBouncing === false
    setNow(TS + 15_000);
    daemon.checkStalled();
    const reconciled = daemon.getSnapshots()[0]!;
    expect(reconciled.liveState).toBe('idle');
    expect(ipc.lastUpdate()!.liveState).toBe('idle');

    const lastMessage = ipc.messages[ipc.messages.length - 1]!;
    expect(lastMessage.type).toBe('session_update');
    if (lastMessage.type === 'session_update') {
      expect(lastMessage.notch).toBeDefined();
      expect(lastMessage.notch!.isBouncing).toBe(false);
      expect(lastMessage.notch!.activeTaskCount).toBe(0);
    }

    const notch = ipc.handlers!.getNotch!();
    expect(notch.isBouncing).toBe(false);
    expect(notch.activeTaskCount).toBe(0);
    await daemon.stop();
  });
});

// ============================================================================
// Lifecycle wiring (start/stop through ports only)
// ============================================================================

describe('LiveDaemon · 端口接线', () => {
  it('start 把 handlers 接到 IPC，stop 双向关闭', async () => {
    const harness = createHarness();
    const { daemon, ingestion, ipc } = harness;

    await daemon.start();
    expect(ingestion.started).toBe(true);
    expect(ipc.started).toBe(true);
    expect(ipc.handlers).toBeDefined();

    ipc.handlers!.onBeacon(beacon({ kind: 'tool_start', toolName: 'edit', targetPath: 'src/auth.ts' }));
    expect(ipc.handlers!.getSnapshot()).toHaveLength(1);
    expect(ipc.handlers!.getSnapshot()[0]!.headline).toBe('正在修改文件 · src/auth.ts');

    ipc.handlers!.onBeacon(beacon({ kind: 'tool_start', toolName: 'mcp_agy-fast_fast_run_checks' }));
    expect(ipc.handlers!.getSnapshot()[0]!.headline).toBe('正在执行校验命令');
    expect(ipc.handlers!.getSnapshot()[0]!.headline).not.toContain('mcp_agy-fast_fast_run_checks');

    ingestion.emit(batch([META_FACT]));
    expect(daemon.getSnapshots()).toHaveLength(1);

    await daemon.stop();
    expect(ingestion.stopped).toBe(true);
    expect(ipc.stopped).toBe(true);
  });
});

// ============================================================================
// Watch renderer
// ============================================================================

describe('renderLiveWatchFrame', () => {
  function frameWith(harness: ReturnType<typeof createHarness>, options?: { noColor?: boolean }): string {
    return renderLiveWatchFrame(harness.daemon.getSnapshots(), {
      socketPath: '/tmp/agentpulse.sock',
      connected: true,
      noColor: options?.noColor ?? true,
      now: TS + 30_000,
    });
  }

  it('无会话时给出友好的等待提示', () => {
    const frame = renderLiveWatchFrame([], { socketPath: '/tmp/agentpulse.sock', connected: true, noColor: true });
    expect(frame).toContain('Vigil Live Watch');
    expect(frame).toContain('已连接 daemon');
    expect(frame).toContain('/tmp/agentpulse.sock');
    expect(frame).toContain('等待 Agent 活动');
    expect(frame).toContain('install-pi-beacon');
    expect(frame).not.toContain('\u001b[');
  });

  it('多会话按最近活动倒序、标出红绿灯与焦点会话详情', () => {
    const harness = createHarness();
    const { daemon } = harness;

    daemon.handleBeacon(
      beacon({
        kind: 'tool_start',
        sessionId: 'sess-1',
        sessionPath: SESSION_PATH,
        cwd: CWD,
        toolName: 'bash',
        commandSnippet: 'npm test',
        ts: TS + 20_000,
      }),
    );
    daemon.handleBatch(batch([META_FACT]));
    harness.current().episodes = [
      makeEpisode({ id: 'ep-0', startedAt: TS, phase: 'exploring', actionCount: 4, mutationCount: 0 }),
      makeEpisode({ id: 'ep-1', startedAt: TS + 10, actionCount: 6 }),
    ];
    harness.current().alerts = [makeAlert()];
    harness.current().health = 'alert';
    harness.current().annotations = [
      makeAnnotation(makeTrigger(makeEpisode({ id: 'ep-0' })), {
        id: 'ann-0',
        targetEpisodeId: 'ep-0',
        verificationStatus: 'accepted',
        stageTitle: '定位登录 500 根因',
        whatChanged: '读取 router.ts 与 auth.ts',
        decisionNote: '先复现再改',
      }),
    ];

    daemon.handleBeacon(
      beacon({
        kind: 'user_prompt_submit',
        sessionId: 'sess-2',
        sessionPath: '/Users/dev/.pi/agent/sessions/web-client.jsonl',
        cwd: '/Users/dev/web-client',
        ts: TS + 5_000,
      }),
    );

    const frame = frameWith(harness);
    // Header + socket + counts
    expect(frame).toContain('socket');
    expect(frame).toContain('会话');
    // Switch bar shows both projects, newest activity first (web-client at TS+5000 vs api-server TS+20000?)
    expect(frame).toContain('api-server');
    expect(frame).toContain('web-client');
    // Focus detail = most recent activity session
    expect(frame).toContain('焦点会话');
    expect(frame).toContain('[1]');
    // Storyline with L2 narrative and L1 alert
    expect(frame).toContain('阶段故事线');
    expect(frame).toContain('定位登录 500 根因');
    expect(frame).toContain('读取 router.ts 与 auth.ts');
    expect(frame).toContain('活跃告警');
    expect(frame).toContain('同一错误反复出现');
    // Steering preview
    expect(frame).toContain('一键纠偏药方');
    expect(frame).toContain('先跑 npm test 复现');
    // no ANSI escapes when noColor
    expect(frame).not.toContain('\u001b[');
    // every line stays within the frame width
    for (const line of frame.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(120);
    }
  });

  it('彩色模式会带上 ANSI，且焦点是该会话的最新 headline', () => {
    const harness = createHarness();
    harness.daemon.handleBatch(batch([META_FACT]));
    harness.current().episodes = [makeEpisode({ phase: 'exploring', actionCount: 12, mutationCount: 0 })];

    const colored = renderLiveWatchFrame(harness.daemon.getSnapshots(), { noColor: false, now: TS });
    expect(colored).toContain('\u001b[');
    expect(colored).toContain('探索代码 · 12 步');
    expect(colored).toContain('api-server');
  });

  it('未连接时顶栏显示红色未连接状态', () => {
    const frame = renderLiveWatchFrame([], { connected: false, noColor: true });
    expect(frame).toContain('未连接 daemon');
  });
});

// ============================================================================
// Antigravity 后台全工具快速授权探测（2.5s–4.3s）
// ============================================================================

describe('LiveDaemon · Antigravity 全工具快速授权探测', () => {
  function agyMeta(overrides: Partial<Extract<FactEvent, { kind: 'session_meta' }>> = {}): FactEvent {
    return {
      id: 'agy-meta',
      parentId: null,
      ts: TS,
      kind: 'session_meta',
      sessionId: 'agy-sess-1',
      cwd: CWD,
      agentType: 'antigravity',
      ...overrides,
    };
  }

  function agyBatch(events: readonly FactEvent[], overrides: Partial<LiveFactsBatch> = {}): LiveFactsBatch {
    return {
      sessionId: 'agy-sess-1',
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: '/Users/dev/.gemini/antigravity/conversations/agy-sess-1/transcript.jsonl',
      events,
      warnings: [],
      ...overrides,
    };
  }

  it('同时间戳并行工具按 FIFO 选中阻塞项，且基于 activeToolObservedAt 排除 LLM 思考耗时失真', () => {
    // 批到达时真实时间已经是 TS + 30_000（模拟模型思考了 30s），但 fact.ts 是 TS
    let now = TS + 30_000;
    const ipc = new MockIpc();
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc,
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      now: () => now,
    });

    daemon.handleBatch(
      agyBatch([
        agyMeta(),
        {
          id: 'p1',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'user_prompt',
          text: '检查外部文件',
        },
        {
          id: 'a1',
          parentId: 'p1',
          ts: TS,
          kind: 'action_started',
          callId: 'call-spill',
          tool: 'read_file',
          category: 'inspect',
          targetPath: '/Users/dev/.gemini/cache/agy-fast/spills/s1.txt',
          requiresApprovalHint: true,
        },
        {
          id: 'a2',
          parentId: 'a1',
          ts: TS,
          kind: 'action_started',
          callId: 'call-local',
          tool: 'read_file',
          category: 'inspect',
          targetPath: `${CWD}/.gitignore`,
        },
        {
          id: 'lc1',
          parentId: 'a2',
          ts: TS,
          kind: 'lifecycle',
          state: 'executing_tool',
        },
      ]),
    );

    expect(daemon.getSnapshots()[0]!.activeTool?.callId).toBe('call-spill');

    // observedElapsedMs = 1_000 < 2_500（即便 now - fact.ts 已达 31s），绝不提前误报
    now = TS + 31_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');

    // observedElapsedMs = 2_500 且 silenceMs = 2_500 -> 进入 waiting_user
    now = TS + 32_500;
    daemon.checkStalled();
    const snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('waiting_user');
    expect(snapshot.waitingPrompt).toBe('等待你在宿主窗口确认文件读取授权');
  });

  it('同批次并行发起工作区外 read_file（requiresApprovalHint）与普通 run_command 时，仍正确进入 waiting_user', () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      now: () => now,
    });

    daemon.handleBatch(
      agyBatch([
        agyMeta(),
        {
          id: 'a1',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-ext-read',
          tool: 'read_file',
          category: 'inspect',
          targetPath: '/Users/demo/.pi/agent/skills/macos-app-kit/SKILL.md',
          requiresApprovalHint: true,
        },
        {
          id: 'a2',
          parentId: 'a1',
          ts: TS,
          kind: 'action_started',
          callId: 'call-parallel-ls',
          tool: 'run_command',
          category: 'inspect',
          command: 'ls -la . macos',
        },
        {
          id: 'lc1',
          parentId: 'a2',
          ts: TS,
          kind: 'lifecycle',
          state: 'executing_tool',
        },
      ]),
    );

    now = TS + 2_600;
    daemon.checkStalled();
    const snapshot = daemon.getSnapshots()[0]!;
    expect(snapshot.liveState).toBe('waiting_user');
    expect(snapshot.waitingPrompt).toBe('等待你在宿主窗口确认文件读取授权');
  });

  it('同优先级同时间戳的两个未收尾工具按入队先后（FIFO）保留队首 callId', () => {
    const harness = createHarness();
    harness.daemon.handleBatch(
      agyBatch([
        agyMeta(),
        {
          id: 'a1',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-first',
          tool: 'read_file',
          category: 'inspect',
          targetPath: `${CWD}/a.ts`,
        },
        {
          id: 'a2',
          parentId: 'a1',
          ts: TS,
          kind: 'action_started',
          callId: 'call-second',
          tool: 'read_file',
          category: 'inspect',
          targetPath: `${CWD}/b.ts`,
        },
        { id: 'lc1', parentId: 'a2', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ]),
    );

    expect(harness.daemon.getSnapshots()[0]!.activeTool?.callId).toBe('call-first');
  });

  it('工作区外同步写文件工具在 3.6s 触发授权等待，工作区内写文件与伴随子代理则不误报', () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      now: () => now,
    });

    daemon.handleBatch(
      agyBatch([
        agyMeta(),
        {
          id: 'w1',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-write-1',
          tool: 'write_file',
          category: 'mutate',
          targetPath: '/tmp/external-new.ts',
        },
        { id: 'lc1', parentId: 'w1', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ]),
    );

    now = TS + 3_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');

    now = TS + 3_600;
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('waiting_user');
    expect(daemon.getSnapshots()[0]!.waitingPrompt).toBe('等待你在宿主窗口确认文件写入授权');

    // 工作区内写文件不触发假阳性 waiting_user
    let nowInternal = TS;
    const daemonInternal = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      now: () => nowInternal,
    });
    daemonInternal.handleBatch(
      agyBatch([
        agyMeta({ sessionId: 'agy-sess-internal' }),
        {
          id: 'w-int',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-write-internal',
          tool: 'write_file',
          category: 'mutate',
          targetPath: `${CWD}/src/new.ts`,
        },
        { id: 'lc-int', parentId: 'w-int', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { sessionId: 'agy-sess-internal' }),
    );
    nowInternal = TS + 5_000;
    daemonInternal.checkStalled();
    expect(daemonInternal.getSnapshots()[0]!.liveState).toBe('executing_tool');

    // 另一会话同时有未收尾 invoke_subagent 时，read_file 不误判为授权等待
    let now2 = TS;
    const daemonWithSubagent = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      now: () => now2,
    });
    daemonWithSubagent.handleBatch(
      agyBatch([
        agyMeta({ sessionId: 'agy-sess-2' }),
        {
          id: 'r1',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-read-ext',
          tool: 'read_file',
          category: 'inspect',
          targetPath: '/tmp/ext.txt',
          requiresApprovalHint: true,
        },
        {
          id: 'sub1',
          parentId: 'r1',
          ts: TS,
          kind: 'action_started',
          callId: 'call-sub-1',
          tool: 'invoke_subagent',
          category: 'other',
        },
        { id: 'lc1', parentId: 'sub1', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { sessionId: 'agy-sess-2' }),
    );

    now2 = TS + 5_000;
    daemonWithSubagent.checkStalled();
    expect(daemonWithSubagent.getSnapshots()[0]!.liveState).toBe('executing_tool');
  });

  it('高危 run_command 采用两步防假阳探针（2.8s + 1.5s）并在点允许后 2.5s 恢复，普通沙箱命令不误报', async () => {
    let now = TS;
    let probeVerdict: 'not_found' | 'alive' = 'not_found';
    const probeCalls: number[] = [];

    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      processProbe: {
        async probeCommand() {
          probeCalls.push(now);
          return probeVerdict === 'not_found'
            ? { verdict: 'not_found' }
            : { verdict: 'alive', pid: 4321, cpuPercent: 1.2, state: 'S', detail: 'sudo node scripts/deploy.js' };
        },
      },
      now: () => now,
    });

    daemon.handleBatch(
      agyBatch([
        agyMeta(),
        {
          id: 'cmd1',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-cmd-1',
          tool: 'run_command',
          category: 'other',
          command: 'sudo node scripts/deploy.js',
        },
        { id: 'lc1', parentId: 'cmd1', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ]),
    );

    // 1) 2.5s 时尚未到达 2.8s 首探阈值
    now = TS + 2_500;
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeCalls).toHaveLength(0);

    // 2) 2.8s 时第一次探针返回 not_found，保持 executing_tool 不立即误报
    now = TS + 2_800;
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeCalls).toHaveLength(1);
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');

    // 3) 未满 1.5s 间隔不发第二次探针
    now = TS + 3_500;
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeCalls).toHaveLength(1);
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');

    // 4) 跨过 1.5s 后（TS + 4_300）第二次确认仍 not_found -> waiting_user
    now = TS + 4_300;
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeCalls).toHaveLength(2);
    expect(daemon.getSnapshots()[0]!.liveState).toBe('waiting_user');
    expect(daemon.getSnapshots()[0]!.waitingPrompt).toBe('等待你在宿主窗口确认命令授权');

    // 5) 用户在宿主窗口点允许后，2.5s 内重探发现进程 alive -> 恢复 executing_tool
    probeVerdict = 'alive';
    now = TS + 6_800;
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeCalls).toHaveLength(3);
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');
    expect(daemon.getSnapshots()[0]!.waitingPrompt).toBeUndefined();
  });

  it('MCP 工具（无论是否附带 verify 命令）均不在 12s 快速超时中伪造授权等待', () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      now: () => now,
    });

    // 会话 1：非命令类 MCP 工具
    daemon.handleBatch(
      agyBatch([
        agyMeta({ sessionId: 'agy-mcp-1' }),
        {
          id: 'm1',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-mcp-1',
          tool: 'mcp_agy-fast_fast_read_slices',
          category: 'inspect',
          targetPath: '/tmp/ext.ts',
        },
        { id: 'lc1', parentId: 'm1', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { sessionId: 'agy-mcp-1', sourcePath: '/tmp/agy-mcp-1.jsonl' }),
    );

    // 会话 2：带 verify 命令的 apply_edits
    daemon.handleBatch(
      agyBatch([
        agyMeta({ sessionId: 'agy-mcp-2', cwd: `${CWD}-verify` }),
        {
          id: 'm2',
          parentId: 'agy-meta',
          ts: TS,
          kind: 'action_started',
          callId: 'call-apply-verify',
          tool: 'mcp_agy-fast_fast_apply_edits',
          category: 'mutate',
          targetPath: `${CWD}-verify/src/a.ts`,
          command: 'npm test',
        },
        { id: 'lc2', parentId: 'm2', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { sessionId: 'agy-mcp-2', cwd: `${CWD}-verify`, sourcePath: '/tmp/agy-mcp-2.jsonl' }),
    );

    now = TS + 12_500;
    daemon.checkStalled();

    const mcpSnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-mcp-1');
    const verifySnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-mcp-2');
    expect(mcpSnap?.liveState).toBe('executing_tool');
    expect(verifySnap?.liveState).toBe('executing_tool');
  });

  it('getActiveCountsBySource 仅统计运行/等待态会话，不把留存窗口内 idle 会话算作活跃', () => {
    const harness = createHarness();
    const { daemon } = harness;

    daemon.handleBatch(
      agyBatch(
        [
          agyMeta({ sessionId: 'agy-idle-1' }),
          { id: 'u1', parentId: 'agy-meta', ts: TS + 100, kind: 'user_prompt', text: 'done' },
          {
            id: 'n1',
            parentId: 'u1',
            ts: TS + 200,
            kind: 'assistant_note',
            text: 'finished',
            hasThinking: false,
            stopReason: 'stop',
          },
          { id: 'lc1', parentId: 'n1', ts: TS + 200, kind: 'lifecycle', state: 'idle' },
        ],
        { sessionId: 'agy-idle-1', sourcePath: '/tmp/agy-idle-1.jsonl' },
      ),
    );

    daemon.handleBeacon(
      beacon({
        kind: 'user_prompt_submit',
        agentType: 'pi',
        sessionId: 'pi-busy-1',
        ts: TS + 300,
      }),
    );

    const agySnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-idle-1');
    const piSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-busy-1');
    expect(agySnap?.isActive).toBe(true);
    expect(agySnap?.liveState).toBe('idle');
    expect(piSnap?.liveState).toBe('thinking');

    const counts = daemon.getActiveCountsBySource();
    expect(counts.get('antigravity') ?? 0).toBe(0);
    expect(counts.get('pi')).toBe(1);
    expect(daemon.getUsageBySource().get('antigravity')?.trackedSessions).toBe(1);
  });

  it('Antigravity 子代理（parentSessionId 非空）越界读取文件会在阈值后进入 waiting_user，显式提权命令亦放行', async () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      processProbe: {
        async probeCommand() {
          return { verdict: 'not_found' };
        },
      },
      now: () => now,
    });

    daemon.handleBatch(
      agyBatch(
        [
          agyMeta({ sessionId: 'agy-sub-read', parentSession: 'parent-1' }),
          {
            id: 'r-sub',
            parentId: 'agy-meta',
            ts: TS,
            kind: 'action_started',
            callId: 'call-sub-ext-read',
            tool: 'read_file',
            category: 'inspect',
            targetPath: '/tmp/external-secret.txt',
          },
          { id: 'lc-sub', parentId: 'r-sub', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
        ],
        { sessionId: 'agy-sub-read', sourcePath: '/tmp/agy-sub-read.jsonl' },
      ),
    );

    now = TS + 3_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-sub-read')?.liveState).toBe('executing_tool');

    now = TS + 3_600;
    daemon.checkStalled();
    const readSnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-sub-read');
    expect(readSnap?.liveState).toBe('waiting_user');
    expect(readSnap?.waitingPrompt).toBe('等待你在宿主窗口确认文件读取授权');

    // 显式提权（requiresApprovalHint: true）的终端命令同样允许探针确认后进入 waiting_user
    daemon.handleBatch(
      agyBatch(
        [
          agyMeta({ sessionId: 'agy-sub-bypass', parentSession: 'parent-1' }),
          {
            id: 'c-sub',
            parentId: 'agy-meta',
            ts: now,
            kind: 'action_started',
            callId: 'call-sub-bypass',
            tool: 'run_command',
            category: 'other',
            command: 'mcak dev',
            requiresApprovalHint: true,
          },
          { id: 'lc-sub-c', parentId: 'c-sub', ts: now, kind: 'lifecycle', state: 'executing_tool' },
        ],
        { sessionId: 'agy-sub-bypass', sourcePath: '/tmp/agy-sub-bypass.jsonl' },
      ),
    );

    now += 2_500;
    daemon.checkStalled();
    await Promise.resolve();
    const bypassSnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-sub-bypass');
    expect(bypassSnap?.liveState).toBe('waiting_user');
    expect(bypassSnap?.waitingPrompt).toBe('等待你在宿主窗口确认命令授权');
  });

  it('Antigravity 子代理调用无 requiresApprovalHint 的高危命令不会走启发式猜测进入 waiting_user', async () => {
    let now = TS;
    const probeCalls: number[] = [];
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      processProbe: {
        async probeCommand() {
          probeCalls.push(now);
          return { verdict: 'not_found' };
        },
      },
      now: () => now,
    });

    daemon.handleBatch(
      agyBatch(
        [
          agyMeta({ sessionId: 'agy-sub-heuristic', parentSession: 'parent-1' }),
          {
            id: 'c-sub-heur',
            parentId: 'agy-meta',
            ts: TS,
            kind: 'action_started',
            callId: 'call-sub-sudo',
            tool: 'run_command',
            category: 'other',
            command: 'sudo node scripts/deploy.js',
          },
          { id: 'lc-sub-heur', parentId: 'c-sub-heur', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
        ],
        { sessionId: 'agy-sub-heuristic', sourcePath: '/tmp/agy-sub-heuristic.jsonl' },
      ),
    );

    now = TS + 2_800;
    daemon.checkStalled();
    await Promise.resolve();
    now = TS + 4_500;
    daemon.checkStalled();
    await Promise.resolve();

    expect(probeCalls).toHaveLength(0);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-sub-heuristic')?.liveState).toBe(
      'executing_tool',
    );
  });
});

describe('LiveDaemon · V2 Evidence-Based Stall Pipeline', () => {
  it('默认生产模式下 thinking 静默 5 分钟保持 thinking，仅超过 10 分钟（600s）才标 stalled', () => {
    const harness = createHarness();
    const { daemon, setNow } = harness;

    daemon.handleBatch(
      batch(
        [
          { ...META_FACT, sessionId: 'sess-thinking-5m', agentType: 'claude_code' },
          { ...PROMPT_FACT, ts: TS },
        ],
        {
          sessionId: 'sess-thinking-5m',
          agentType: 'claude_code',
          sourcePath: '/tmp/claude-thinking-5m.jsonl',
        },
      ),
    );
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    // 5 分钟（300s < 600s）：保持 thinking，绝不误判 stalled
    setNow(TS + 300_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('thinking');

    // 超过 10 分钟（601s > 600s）：进入 stalled
    setNow(TS + 601_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('stalled');
  });

  it('非 AGY（如 Claude Code）主控等待活跃子任务或 task/invoke_subagent 工具时免于 stalled，且可从 stalled 自愈', () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      thinkingStallTimeoutMs: 10_000,
      stallTimeoutMs: 5_000,
      now: () => now,
    });

    // 1) Claude Code 主控（无子任务时超时变 stalled），随后子任务激活 -> 自愈回 thinking
    daemon.handleBatch(
      batch(
        [
          {
            id: 'cc-meta',
            parentId: null,
            ts: TS,
            kind: 'session_meta',
            sessionId: 'cc-parent',
            cwd: CWD,
            agentType: 'claude_code',
          },
          { id: 'cc-p1', parentId: 'cc-meta', ts: TS, kind: 'user_prompt', text: 'orchestrate' },
        ],
        {
          sessionId: 'cc-parent',
          agentType: 'claude_code',
          sourcePath: '/tmp/cc-parent.jsonl',
        },
      ),
    );

    now = TS + 11_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'cc-parent')?.liveState).toBe('stalled');

    // 启动子任务后，主控自愈回 thinking，且持续超过 thinkingStallTimeoutMs 仍豁免
    daemon.handleBatch(
      batch(
        [
          {
            id: 'cc-child-meta',
            parentId: null,
            ts: now,
            kind: 'session_meta',
            sessionId: 'cc-child',
            cwd: CWD,
            agentType: 'claude_code',
            parentSession: 'cc-parent',
          },
          {
            id: 'cc-child-a1',
            parentId: 'cc-child-meta',
            ts: now,
            kind: 'action_started',
            callId: 'call-child-1',
            tool: 'read_file',
            category: 'inspect',
            targetPath: `${CWD}/src/a.ts`,
          },
        ],
        {
          sessionId: 'cc-child',
          agentType: 'claude_code',
          sourcePath: '/tmp/cc-child.jsonl',
        },
      ),
    );

    now = TS + 30_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'cc-parent')?.liveState).toBe('thinking');

    // 2) Claude Code 会话正在 executing_tool 等待 `task` 委派工具时同样豁免 stalled
    daemon.handleBatch(
      batch(
        [
          {
            id: 'cc-task-meta',
            parentId: null,
            ts: now,
            kind: 'session_meta',
            sessionId: 'cc-task-holder',
            cwd: '/Users/dev/other-repo',
            agentType: 'claude_code',
          },
          {
            id: 'cc-task-a1',
            parentId: 'cc-task-meta',
            ts: now,
            kind: 'action_started',
            callId: 'call-task-1',
            tool: 'task',
            category: 'other',
          },
        ],
        {
          sessionId: 'cc-task-holder',
          agentType: 'claude_code',
          cwd: '/Users/dev/other-repo',
          sourcePath: '/tmp/cc-task-holder.jsonl',
        },
      ),
    );

    now = TS + 50_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'cc-task-holder')?.liveState).toBe(
      'executing_tool',
    );
  });

  it('shell 命令 processProbe 返回 verdict=running 时在 1x~3x 及超过 3x SLO 后仍保持 executing_tool（不误报 stalled）', async () => {
    let now = TS;
    const probeCalls: number[] = [];
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      processProbe: {
        async probeCommand() {
          probeCalls.push(now);
          return {
            verdict: 'running',
            pid: 7788,
            cpuPercent: 18.5,
            state: 'R',
            detail: 'python3 scripts/bench.py · CPU 18.5%',
          };
        },
      },
      now: () => now,
    });

    // 普通命令走 T2 60s SLO
    daemon.handleBatch(
      batch([
        META_FACT,
        PROMPT_FACT,
        {
          id: 'f-run-1',
          parentId: 'f2',
          ts: TS + 1_000,
          kind: 'action_started',
          callId: 'call-run-1',
          tool: 'bash',
          category: 'other',
          command: 'python3 scripts/bench.py',
        },
      ]),
    );

    // 70s (> 1x 60s SLO)：触发探针并因 verdict='running' 放行保持 executing_tool
    now = TS + 71_000;
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeCalls).toHaveLength(1);
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');

    // 150s (2.5x < 3x 180s SLO)：仍保持 executing_tool
    now = TS + 151_000;
    daemon.checkStalled();
    await Promise.resolve();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');

    // 185s (>= 3x 180s SLO)：新四态模型下 verdict='running' 代表进程仍在推进，不误报 stalled
    now = TS + 186_000;
    daemon.checkStalled();
    await Promise.resolve();
    expect(daemon.getSnapshots()[0]!.liveState).toBe('executing_tool');
    expect(daemon.getSnapshots()[0]!.stalledDiagnosis).toBeUndefined();
  });

  it('records vigil_auto compaction beacons into autoCompactAuditStore and broadcasts snapshots', () => {
    const { daemon, ipc } = createHarness();
    // harness_native must NOT pollute the vigil_auto audit ledger
    daemon.handleBeacon(
      beacon({
        kind: 'compact_end',
        ts: TS + 1_000,
        compaction: {
          triggerSource: 'harness_native',
          outcome: 'succeeded',
          tokensBefore: 200_000,
          tokensAfter: 80_000,
        },
      }),
    );
    expect(ipc.messages.filter((m) => m.type === 'auto_compact_audit_snapshot')).toHaveLength(0);

    // succeeded
    daemon.handleBeacon(
      beacon({
        kind: 'compact_end',
        ts: TS + 5_000,
        compaction: {
          triggerSource: 'vigil_auto',
          outcome: 'succeeded',
          tokensBefore: 480_000,
          tokensAfter: 120_000,
          thresholdTokens: 460_000,
          durationMs: 4_500,
          circuitState: 'cooldown',
        },
      }),
    );
    // failed with timedOut: true -> classified as 'timed_out'
    daemon.handleBeacon(
      beacon({
        kind: 'compact_end',
        ts: TS + 10_000,
        compaction: {
          triggerSource: 'vigil_auto',
          outcome: 'failed',
          timedOut: true,
          errorMessage: 'auto-compact timed out after 30000ms',
          tokensBefore: 490_000,
          thresholdTokens: 460_000,
          durationMs: 30_000,
          circuitState: 'backoff',
        },
      }),
    );
    // skipped
    daemon.handleBeacon(
      beacon({
        kind: 'compact_skipped',
        ts: TS + 15_000,
        compaction: {
          triggerSource: 'vigil_auto',
          outcome: 'skipped',
          skipReason: 'turn_or_time_cooldown',
          circuitState: 'cooldown',
        },
      }),
    );

    const auditBroadcasts = ipc.messages.filter((m) => m.type === 'auto_compact_audit_snapshot');
    expect(auditBroadcasts).toHaveLength(3);
    const last = auditBroadcasts[auditBroadcasts.length - 1]!;
    if (last.type !== 'auto_compact_audit_snapshot') throw new Error('unreachable');
    expect(last.snapshot.summary.totalTriggered).toBe(2);
    expect(last.snapshot.summary.succeededCount).toBe(1);
    expect(last.snapshot.summary.timedOutCount).toBe(1);
    expect(last.snapshot.summary.skippedCount).toBe(1);
    expect(last.snapshot.summary.totalReclaimedTokens).toBe(360_000);
    const timedOutRec = last.snapshot.records.find((r) => r.outcome === 'timed_out');
    expect(timedOutRec?.timedOut).toBe(true);
    expect(timedOutRec?.errorMessage).toContain('timed out');
    expect(timedOutRec?.projectName).toBe('api-server');
  });

  it('records headless harness_native compaction beacons while still ignoring interactive ones', () => {
    const { daemon, ipc } = createHarness();

    // Interactive harness_native stays ignored
    daemon.handleBeacon(
      beacon({
        sessionId: 'sess-interactive',
        sessionPath: '/Users/dev/.pi/agent/sessions/--Users-dev-repo--/interactive.jsonl',
        cwd: '/Users/dev/repo',
        kind: 'compact_end',
        ts: TS + 1_000,
        compaction: {
          triggerSource: 'harness_native',
          outcome: 'succeeded',
          tokensBefore: 210_000,
          tokensAfter: 90_000,
        },
      }),
    );
    expect(ipc.messages.filter((m) => m.type === 'auto_compact_audit_snapshot')).toHaveLength(0);

    // Headless harness_native (via .multica/pi-sessions/ path) IS recorded and broadcast
    daemon.handleBeacon(
      beacon({
        sessionId: 'sess-headless-native',
        sessionPath: '/Users/dev/.multica/pi-sessions/run-99/session.jsonl',
        cwd: '/Users/dev/work/search-api',
        kind: 'compact_end',
        ts: TS + 5_000,
        compaction: {
          triggerSource: 'harness_native',
          outcome: 'succeeded',
          tokensBefore: 250_000,
          tokensAfter: 80_000,
          durationMs: 3_200,
          thresholdTokens: 240_000,
        },
      }),
    );

    const broadcasts = ipc.messages.filter((m) => m.type === 'auto_compact_audit_snapshot');
    expect(broadcasts).toHaveLength(1);
    const last = broadcasts[0]!;
    if (last.type !== 'auto_compact_audit_snapshot') throw new Error('unreachable');
    expect(last.snapshot.records).toHaveLength(1);
    const rec = last.snapshot.records[0]!;
    expect(rec.triggerSource).toBe('harness_native');
    expect(rec.id).toContain(':harness_native:');
    expect(rec.outcome).toBe('succeeded');
    expect(rec.tokensBefore).toBe(250_000);
    expect(rec.tokensAfter).toBe(80_000);
    expect(rec.reclaimedTokens).toBe(170_000);
    expect(rec.durationMs).toBe(3_200);
    expect(rec.thresholdTokens).toBe(240_000);
    expect(rec.projectName).toBe('search-api');
  });
});

// ============================================================================
// IPC Slimming, Batch Workspaces Dedup, Cache Cleanup & Focus Log Quietness
// ============================================================================

describe('LiveDaemon · IPC 瘦身、缓存清理与焦点日志静默', () => {
  it('批量 emitSessionUpdates 仅在末条附带 workspaces，且 workspaces 未变时省略', () => {
    const harness = createHarness();
    const { daemon, ipc } = harness;
    const internal = daemon as unknown as {
      records: Map<string, unknown>;
      emitSessionUpdates: (records: readonly unknown[]) => void;
      lastBroadcastWorkspacesJson: string | undefined;
    };

    daemon.handleBeacon(beacon({ kind: 'user_prompt_submit', sessionId: 'batch-a', cwd: '/Users/dev/proj-a', sessionPath: '/tmp/a.jsonl' }));
    daemon.handleBeacon(beacon({ kind: 'user_prompt_submit', sessionId: 'batch-b', cwd: '/Users/dev/proj-b', sessionPath: '/tmp/b.jsonl' }));
    const allRecords = [...internal.records.values()];
    expect(allRecords).toHaveLength(2);

    // 1) 重置去重指纹后批量发送 2 条记录：仅末条携带 workspaces
    ipc.messages.length = 0;
    internal.lastBroadcastWorkspacesJson = undefined;
    internal.emitSessionUpdates(allRecords);
    const firstBatch = ipc.messages.filter(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> => m.type === 'session_update',
    );
    expect(firstBatch).toHaveLength(2);
    expect(firstBatch[0]!.workspaces).toBeUndefined();
    expect(firstBatch[1]!.workspaces).toHaveLength(2);

    // 2) workspaces 未变时再次批量广播：全部省略 workspaces
    ipc.messages.length = 0;
    internal.emitSessionUpdates(allRecords);
    const secondBatch = ipc.messages.filter(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> => m.type === 'session_update',
    );
    expect(secondBatch).toHaveLength(2);
    expect(secondBatch[0]!.workspaces).toBeUndefined();
    expect(secondBatch[1]!.workspaces).toBeUndefined();

    // 3) broadcastSnapshot() 重置指纹后，下一次 session_update 重新附带 workspaces
    daemon.broadcastSnapshot();
    ipc.messages.length = 0;
    internal.emitSessionUpdates([allRecords[0]!]);
    const afterSnap = ipc.messages.filter(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> => m.type === 'session_update',
    );
    expect(afterSnap).toHaveLength(1);
    expect(afterSnap[0]!.workspaces).toHaveLength(2);
  });

  it('compactSnapshotForWire 剥离 episodes/alerts 的 factIds 并截断超长文本字段', () => {
    const harness = createHarness();
    const { daemon } = harness;
    const internal = daemon as unknown as {
      compactSnapshotForWire: (snapshot: LiveSessionSnapshot) => LiveSessionSnapshot;
    };
    const longPrompt = 'p'.repeat(600);
    const longDetail = 'd'.repeat(400);
    const longFiles = Array.from({ length: 30 }, (_, i) => `/Users/dev/repo/file-${i}.ts`);
    const raw: LiveSessionSnapshot = {
      sessionId: 'slim-1',
      agentType: 'pi',
      cwd: CWD,
      sourcePath: SESSION_PATH,
      projectName: 'api-server',
      liveState: 'running_tool',
      headline: 'running',
      lastActivityAt: TS,
      isActive: true,
      projection: {
        sessionId: 'slim-1',
        agentType: 'pi',
        cwd: CWD,
        lifecycleState: 'running_tool',
        health: 'watch',
        currentTurnPrompt: longPrompt,
        firstPrompt: longPrompt,
        episodes: [
          makeEpisode({
            factIds: ['f1', 'f2', 'f3'],
            touchedFiles: longFiles,
            inspectedFiles: longFiles,
            ruleAlerts: [makeAlert({ factIds: ['f1'], detail: longDetail })],
          }),
        ],
        turns: [],
        alerts: [makeAlert({ factIds: ['f1', 'f2'], detail: longDetail })],
        annotations: [],
        summary: { ...EMPTY_SUMMARY, uniqueTouchedFiles: longFiles },
        pendingL2Triggers: [],
      },
    };
    const slim = internal.compactSnapshotForWire(raw);
    expect(slim.projection.currentTurnPrompt.length).toBeLessThanOrEqual(300);
    expect(slim.projection.firstPrompt!.length).toBeLessThanOrEqual(300);
    expect(slim.projection.episodes[0]!.factIds).toEqual([]);
    expect(slim.projection.episodes[0]!.touchedFiles).toHaveLength(20);
    expect(slim.projection.episodes[0]!.ruleAlerts[0]!.factIds).toEqual([]);
    expect(slim.projection.episodes[0]!.ruleAlerts[0]!.detail.length).toBeLessThanOrEqual(240);
    expect(slim.projection.alerts[0]!.factIds).toEqual([]);
    expect(slim.projection.alerts[0]!.detail.length).toBeLessThanOrEqual(240);
    // uniqueTouchedFiles count is read by macOS summary chips, so it must stay intact
    expect(slim.projection.summary.uniqueTouchedFiles).toHaveLength(30);
  });

  it('removeRecord 清理关联 Map 缓存并重置 workspaces 指纹；seenProjectDirs 上限 256', () => {
    const harness = createHarness();
    const { daemon, ipc } = harness;
    const internal = daemon as unknown as {
      records: Map<string, { sessionId: string; aliases: Set<string> }>;
      sessionTitles: Map<string, string>;
      autoCompactReceiptsBySessionId: Map<string, unknown>;
      recordedSubagentKills: Map<string, number>;
      recordedKillAllByParent: Map<string, number>;
      seenProjectDirs: Set<string>;
      lastBroadcastWorkspacesJson: string | undefined;
      recordSeenProjectDir: (dir: string) => void;
      removeRecord: (record: unknown) => void;
    };

    daemon.handleBeacon(beacon({ kind: 'session_start', sessionId: 'rm-1', cwd: CWD }));
    const record = [...internal.records.values()].find((r) => r.sessionId === 'rm-1')!;
    record.aliases.add('rm-1-alias');
    internal.sessionTitles.set('rm-1', 'Title');
    internal.sessionTitles.set('rm-1-alias', 'Alias Title');
    internal.autoCompactReceiptsBySessionId.set('rm-1', { id: 'rcpt' });
    internal.recordedSubagentKills.set('rm-1', TS);
    internal.recordedKillAllByParent.set('rm-1', TS);
    internal.lastBroadcastWorkspacesJson = '[{"id":"ws"}]';

    ipc.messages.length = 0;
    internal.removeRecord(record);

    expect(internal.sessionTitles.has('rm-1')).toBe(false);
    expect(internal.sessionTitles.has('rm-1-alias')).toBe(false);
    expect(internal.autoCompactReceiptsBySessionId.has('rm-1')).toBe(false);
    expect(internal.recordedSubagentKills.has('rm-1')).toBe(false);
    expect(internal.recordedKillAllByParent.has('rm-1')).toBe(false);
    expect(internal.lastBroadcastWorkspacesJson).toBeUndefined();
    const removed = ipc.messages.find((m) => m.type === 'session_removed');
    expect(removed?.type === 'session_removed' ? removed.workspaces : undefined).toBeDefined();

    for (let i = 0; i < 300; i += 1) {
      internal.recordSeenProjectDir(`/Users/dev/project-${i}`);
    }
    expect(internal.seenProjectDirs.size).toBe(256);
    expect(internal.seenProjectDirs.has('/Users/dev/project-0')).toBe(false);
    expect(internal.seenProjectDirs.has('/Users/dev/project-299')).toBe(true);
  });

  it('前台仅切换 frontmostBundleId 时不刷屏日志，presence/mode 变化或开启 VIGIL_DEBUG_FOCUS 才记录', async () => {
    const harness = createHarness();
    const { daemon, ipc, logs } = harness;
    const prevDebug = process.env['VIGIL_DEBUG_FOCUS'];
    delete process.env['VIGIL_DEBUG_FOCUS'];
    try {
      await daemon.start();
      const handler = ipc.handlers!.onClientFocusState!;
      logs.length = 0;

      // 首次上报（prev === undefined）记录一次
      handler({
        frontmostBundleId: 'com.google.Chrome',
        deferralMode: 'always_prompt',
        presenceState: 'active',
        updatedAt: TS,
      });
      expect(logs.filter((l) => l.includes('前台焦点状态更新：'))).toHaveLength(1);

      // 仅切换 App（Cmd-Tab）：不写日志
      handler({
        frontmostBundleId: 'com.google.Antigravity',
        deferralMode: 'always_prompt',
        presenceState: 'active',
        updatedAt: TS + 1_000,
      });
      expect(logs.filter((l) => l.includes('前台焦点状态更新：'))).toHaveLength(1);

      // presenceState 变化：写日志
      handler({
        frontmostBundleId: 'com.google.Antigravity',
        deferralMode: 'always_prompt',
        presenceState: 'idle',
        updatedAt: TS + 2_000,
      });
      expect(logs.filter((l) => l.includes('前台焦点状态更新：'))).toHaveLength(2);

      // 开启 VIGIL_DEBUG_FOCUS=1 后仅切换 App 也会记录
      process.env['VIGIL_DEBUG_FOCUS'] = '1';
      handler({
        frontmostBundleId: 'com.google.Chrome',
        deferralMode: 'always_prompt',
        presenceState: 'idle',
        updatedAt: TS + 3_000,
      });
      expect(logs.filter((l) => l.includes('前台焦点状态更新：'))).toHaveLength(3);
    } finally {
      if (prevDebug === undefined) {
        delete process.env['VIGIL_DEBUG_FOCUS'];
      } else {
        process.env['VIGIL_DEBUG_FOCUS'] = prevDebug;
      }
      await daemon.stop();
    }
  });
});
