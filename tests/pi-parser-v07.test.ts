import { describe, expect, it } from 'vitest';

import { parsePiSessionJsonl } from '../src/adapters/pi-jsonl/parser.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  FactEvent,
} from '../src/domain/types.js';
import type {
  BeaconEvent,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LlmUsageSummary,
  LiveFactsBatch,
  LiveIngestionPort,
  LiveSessionSnapshot,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';
import type { L2DiagnosisRequest, SemanticAnnotation } from '../src/domain/types.js';

/**
 * Pi v0.7 适配器实证增强（0 Token）：
 *
 *  - `edit` / `write` 的载荷 → addedLines / removedLines / changedSymbols
 *  - Pi 内置 `subagent` 工具 → subagentName / subagentTask / subagentId + 合成 command
 *  - `toolResult` → 一行具象 outputSummary（测试数 / 构建成功 / 编译错误首行 / 子代理状态）
 *  - LiveDaemon：未配对的 action_started 让 activeTool 保留**真实 startedAt**（不重置为 now）
 *  - LiveDaemon：checkStalled 超时后切 stalled 并广播
 */

type Json = Record<string, unknown>;

const TS0 = '2026-01-01T10:00:00.000Z';
const TS0_MS = Date.parse(TS0);

function toJsonl(rows: readonly Json[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function header(overrides: Json = {}): Json {
  return {
    type: 'session',
    version: 3,
    id: 'sess-v07',
    timestamp: TS0,
    cwd: '/work/proj',
    ...overrides,
  };
}

function userEntry(id: string, parentId: string | null, text: string, ts = TS0): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.parse(ts) },
  };
}

function assistantEntry(
  id: string,
  parentId: string | null,
  content: readonly Json[],
  ts = TS0,
): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: ts,
    message: {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'test',
      model: 'test/model-x',
      stopReason: 'toolUse',
      timestamp: Date.parse(ts),
    },
  };
}

function toolCall(callId: string, name: string, args: Json): Json {
  return { type: 'toolCall', id: callId, name, arguments: args };
}

function toolResultEntry(
  id: string,
  parentId: string | null,
  callId: string,
  toolName: string,
  text: string,
  overrides: Json = {},
  ts = TS0,
): Json {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: ts,
    message: {
      role: 'toolResult',
      toolCallId: callId,
      toolName,
      content: [{ type: 'text', text }],
      isError: false,
      ...overrides,
    },
  };
}

function assistantTextEntry(
  id: string,
  parentId: string | null,
  text: string,
  ts = TS0,
): Json {
  return assistantEntry(id, parentId, [{ type: 'text', text }], ts);
}

function factsOf(events: readonly FactEvent[]): {
  started: readonly ActionStartedFact[];
  finished: readonly ActionFinishedFact[];
  notes: readonly AssistantNoteFact[];
} {
  return {
    started: events.filter((event): event is ActionStartedFact => event.kind === 'action_started'),
    finished: events.filter(
      (event): event is ActionFinishedFact => event.kind === 'action_finished',
    ),
    notes: events.filter((event): event is AssistantNoteFact => event.kind === 'assistant_note'),
  };
}

// ============================================================================
// 1) edit / write → 0-Token 行数与符号统计
// ============================================================================

describe('Pi 解析器 · 符号级代码改动统计（0 Token）', () => {
  it('edit 计算 addedLines / removedLines / changedSymbols', () => {
    const content = toJsonl([
      header(),
      userEntry('u1', null, '修一下 login 的返回码'),
      assistantEntry('a1', 'u1', [
        toolCall('call-edit', 'edit', {
          path: 'src/auth.ts',
          oldText: 'function login() {\n  return 500;\n}',
          newText: 'function login() {\n  return 200;\n}',
        }),
      ]),
      toolResultEntry('r1', 'a1', 'call-edit', 'edit', 'Edited src/auth.ts'),
    ]);

    const { events } = parsePiSessionJsonl(content, '/tmp/sess-v07.jsonl');
    const [edit] = factsOf(events).started;
    expect(edit?.tool).toBe('edit');
    expect(edit?.addedLines).toBe(1);
    expect(edit?.removedLines).toBe(1);
    expect(edit?.changedSymbols).toContain('login');
  });

  it('edit 支持 snake_case 的 old_string / new_string', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-edit', 'edit', {
          file_path: 'src/util.ts',
          old_string: 'export function alpha() {}\n',
          new_string: 'export function alpha() {}\nexport function beta() {\n  return 1;\n}\n',
        }),
      ]),
    ]);

    const [edit] = factsOf(parsePiSessionJsonl(content).events).started;
    expect(edit?.addedLines).toBe(3);
    expect(edit?.removedLines).toBe(0);
    expect(edit?.changedSymbols).toEqual(expect.arrayContaining(['alpha', 'beta']));
  });

  it('write 把 content 当作全新文件统计行数与符号', () => {
    const payload = 'export const NAME = "x";\nexport function render() {\n  return NAME;\n}';
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-write', 'write', { path: 'src/new-view.ts', content: payload }),
      ]),
    ]);

    const [write] = factsOf(parsePiSessionJsonl(content).events).started;
    expect(write?.tool).toBe('write');
    expect(write?.addedLines).toBe(4);
    expect(write?.removedLines).toBe(0);
    expect(write?.changedSymbols).toContain('render');
  });

  it('无载荷的 inspect 工具不会伪造改动统计', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [toolCall('call-read', 'read', { path: 'src/auth.ts' })]),
    ]);

    const [read] = factsOf(parsePiSessionJsonl(content).events).started;
    expect(read?.tool).toBe('read');
    expect(read?.addedLines).toBeUndefined();
    expect(read?.removedLines).toBeUndefined();
    expect(read?.changedSymbols).toBeUndefined();
  });
});

// ============================================================================
// 2) Pi 内置 subagent 工具 → 结构化元信息
// ============================================================================

describe('Pi 解析器 · 内置 subagent 元信息', () => {
  it('派发 subagent 时提取 agent / task / id，并合成 command', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-sub', 'subagent', {
          agent: 'worker',
          id: 'f5a7565f',
          task: '重构 turn-projector 的 timeline 字段\n要求保持既有测试全绿',
        }),
      ]),
    ]);

    const [sub] = factsOf(parsePiSessionJsonl(content).events).started;
    expect(sub?.tool).toBe('subagent');
    expect(sub?.subagentName).toBe('worker');
    expect(sub?.subagentId).toBe('f5a7565f');
    // 只取首行，且 <= 100 字
    expect(sub?.subagentTask).toBe('重构 turn-projector 的 timeline 字段');
    expect((sub?.subagentTask ?? '').length).toBeLessThanOrEqual(100);
    expect(sub?.command).toBe('subagent worker f5a7565f');
  });

  it('仅 action=status + id 的进度查询也能被领域层追踪', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-sub', 'subagent', { action: 'status', id: 'f5a7565f' }),
      ]),
    ]);

    const [sub] = factsOf(parsePiSessionJsonl(content).events).started;
    expect(sub?.subagentId).toBe('f5a7565f');
    expect(sub?.subagentName).toBeUndefined();
    expect(sub?.subagentTask).toBeUndefined();
    expect(sub?.command).toBe('subagent status f5a7565f');
  });

  it('超长 task 只保留首行前 100 字', () => {
    const longTask = `${'很长的任务描述'.repeat(40)}\n第二行不该出现`;
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [toolCall('call-sub', 'subagent', { agent: 'worker', task: longTask })]),
    ]);

    const [sub] = factsOf(parsePiSessionJsonl(content).events).started;
    expect(sub?.subagentTask).toBeDefined();
    expect((sub?.subagentTask ?? '').length).toBeLessThanOrEqual(100);
    expect(sub?.subagentTask).not.toContain('第二行不该出现');
  });

  it('subagent 的 toolResult 用 details.status 生成一行摘要', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-sub', 'subagent', { action: 'status', id: 'f5a7565f' }),
      ]),
      toolResultEntry('r1', 'a1', 'call-sub', 'subagent', 'Subagent is still working', {
        details: { id: 'f5a7565f', status: 'running' },
      }),
    ]);

    const [finished] = factsOf(parsePiSessionJsonl(content).events).finished;
    expect(finished?.tool).toBe('subagent');
    expect(finished?.outputSummary).toBe('running');
  });

  it('subagent 结果没有结构化 status 时退化为正文状态词', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [toolCall('call-sub', 'subagent', { action: 'status', id: 'abc' })]),
      toolResultEntry('r1', 'a1', 'call-sub', 'subagent', 'status: completed\nresult: 394 tests passed'),
    ]);

    const [finished] = factsOf(parsePiSessionJsonl(content).events).finished;
    expect(finished?.outputSummary).toBe('completed');
  });

  it('批量 tasks / agents fan-out 提取可读聚合名称与首条任务摘要', () => {
    const twoTasks = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-batch-2', 'subagent', {
          tasks: [
            { agent: 'scout', task: '扫描仓库目录结构\n第二行忽略' },
            { agent: 'reviewer', task: '审查关键变更' },
          ],
        }),
      ]),
    ]);
    const [subTwo] = factsOf(parsePiSessionJsonl(twoTasks).events).started;
    expect(subTwo?.subagentName).toBe('scout · reviewer');
    expect(subTwo?.subagentTask).toBe('扫描仓库目录结构');

    const fourTasks = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-batch-4', 'subagent', {
          agents: [
            { name: 'a', prompt: '任务 A' },
            { name: 'b', prompt: '任务 B' },
            { name: 'c', prompt: '任务 C' },
            { name: 'd', prompt: '任务 D' },
          ],
        }),
      ]),
    ]);
    const [subFour] = factsOf(parsePiSessionJsonl(fourTasks).events).started;
    expect(subFour?.subagentName).toBe('并行 4 个子任务');
    expect(subFour?.subagentTask).toBe('任务 A');
  });

  it('buildSubagents 过滤孤立 subagent status 裸 UUID 行，并通过输出 ID 别名收敛真实子任务状态', () => {
    const uuid = '1234abcd-1234-4567-89ab-1234567890ef';
    const content = toJsonl([
      header(),
      userEntry('u1', null, '派发子任务并轮询状态'),
      assistantEntry('a1', 'u1', [
        toolCall('call-dispatch', 'subagent', { agent: 'worker', task: '重构聚合逻辑' }),
      ]),
      toolResultEntry(
        'r1',
        'a1',
        'call-dispatch',
        'subagent',
        `started async subagent, id: ${uuid}`,
        { details: { status: `running (id: ${uuid})` } },
      ),
      assistantEntry('a2', 'r1', [
        toolCall('call-poll-match', 'subagent', { action: 'status', id: uuid }),
        toolCall('call-poll-orphan', 'subagent', {
          action: 'status',
          id: 'deadbeef-0000-4000-8000-000000000000',
        }),
      ]),
      toolResultEntry('r2', 'a2', 'call-poll-match', 'subagent', 'completed', {
        details: { status: 'completed' },
      }),
      toolResultEntry('r3', 'r2', 'call-poll-orphan', 'subagent', 'running', {
        details: { status: 'running' },
      }),
    ]);

    const engine = new SessionEngine();
    engine.appendAll(parsePiSessionJsonl(content).events);
    const turn = engine.getProjection().turns[0]!;

    expect(turn.subagents).toHaveLength(1);
    expect(turn.subagents![0]).toMatchObject({
      id: 'call-dispatch',
      name: 'worker',
      taskSnippet: '重构聚合逻辑',
      status: 'done',
      detail: 'completed',
    });
    expect(turn.timeline?.some((step) => step.label.includes('deadbeef'))).toBe(false);
    expect(turn.timeline?.some((step) => step.label === '查询子任务状态')).toBe(true);
  });

  it('解析 Pi 嵌套 workflow schema：{ workflow: "parallel", args: { tasks: [...] } } 与单任务 nested args', () => {
    const parallelContent = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-nested-parallel', 'subagent', {
          workflow: 'parallel',
          args: {
            tasks: [
              {
                agent: 'scout',
                task: '你是子代理，不读流程 skill\n\n仓库：agentBuild 请调研 turn-projector 的降噪逻辑',
              },
              { agent: 'reviewer', task: '审查关键变更' },
            ],
          },
        }),
      ]),
    ]);
    const [nestedParallel] = factsOf(parsePiSessionJsonl(parallelContent).events).started;
    expect(nestedParallel?.subagentName).toBe('scout · reviewer');
    expect(nestedParallel?.subagentTask).toBe('你是子代理，不读流程 skill');
    expect(nestedParallel?.command).toBe('subagent scout · reviewer');

    const singleContent = toJsonl([
      header(),
      assistantEntry('a1', null, [
        toolCall('call-nested-single', 'subagent', {
          workflow: 'single',
          args: {
            agent: 'worker',
            task: '排查构建失败根因\n第二行忽略',
          },
        }),
      ]),
    ]);
    const [nestedSingle] = factsOf(parsePiSessionJsonl(singleContent).events).started;
    expect(nestedSingle?.subagentName).toBe('worker');
    expect(nestedSingle?.subagentTask).toBe('排查构建失败根因');
    expect(nestedSingle?.command).toBe('subagent worker');
  });
});

// ============================================================================
// 3) toolResult → 具象验证/报错摘要
// ============================================================================

describe('Pi 解析器 · 验证与报错摘要', () => {
  it('测试输出 → 「测试 N 项通过」', () => {
    const vitestOutput = [
      ' RUN  v3.2.7 /work/proj',
      '      Tests  394 passed (394)',
      '   Duration  600ms',
    ].join('\n');
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [toolCall('call-verify', 'bash', { command: 'npx vitest run' })]),
      toolResultEntry('r1', 'a1', 'call-verify', 'bash', vitestOutput),
    ]);

    const [finished] = factsOf(parsePiSessionJsonl(content).events).finished;
    expect(finished?.outputSummary).toBe('测试 394 项通过');
  });

  it('构建成功 → 「构建成功」', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [toolCall('call-build', 'bash', { command: 'npm run build' })]),
      toolResultEntry('r1', 'a1', 'call-build', 'bash', 'Built app bundle: /work/proj/dist'),
    ]);

    const [finished] = factsOf(parsePiSessionJsonl(content).events).finished;
    expect(finished?.outputSummary).toBe('构建成功');
  });

  it('编译错误首行带上 TS 错误码', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [toolCall('call-tc', 'bash', { command: 'npm run typecheck' })]),
      toolResultEntry(
        'r1',
        'a1',
        'call-tc',
        'bash',
        'src/domain/types.ts(12,3): error TS2399: Duplicate identifier\nmore noise follows',
        { isError: true },
      ),
    ]);

    const [finished] = factsOf(parsePiSessionJsonl(content).events).finished;
    expect(finished?.isError).toBe(true);
    expect(finished?.outputSummary).toContain('TS2399');
    // 既有 errorSummary / errorFingerprint 行为不回归
    expect(finished?.errorSummary).toContain('TS2399');
    expect(finished?.errorFingerprint).toBeDefined();
  });

  it('无验证信号的普通输出不伪造 outputSummary', () => {
    const content = toJsonl([
      header(),
      assistantEntry('a1', null, [toolCall('call-read', 'read', { path: 'src/auth.ts' })]),
      toolResultEntry('r1', 'a1', 'call-read', 'read', '1  function login() {}'),
    ]);

    const [finished] = factsOf(parsePiSessionJsonl(content).events).finished;
    expect(finished?.outputSummary).toBeUndefined();
  });
});

// ============================================================================
// 4) LiveDaemon：真实 startedAt + stalled 广播（端口桩，无 I/O）
// ============================================================================

class StubIngestion implements LiveIngestionPort {
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
}

class StubDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'stub-diagnoser';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann-${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'grounded_progress',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'pending',
      oneLineSummary: 'stub',
      createdAt: request.episode.startedAt,
    };
  }
  getUsageSummary(): LlmUsageSummary | undefined {
    return undefined;
  }
}

class StubIpc implements IpcServerPort {
  readonly socketPath = '/tmp/agentpulse-v07-stub.sock';
  readonly messages: IpcServerMessage[] = [];
  async start(_handlers: IpcServerHandlers): Promise<void> {}
  broadcast(message: IpcServerMessage): void {
    this.messages.push(message);
  }
  async stop(): Promise<void> {}

  lastUpdate(): LiveSessionSnapshot | undefined {
    const updates = this.messages.filter(
      (message): message is Extract<IpcServerMessage, { type: 'session_update' }> =>
        message.type === 'session_update',
    );
    return updates[updates.length - 1]?.session;
  }
}

function createDaemon(config: { readonly stallTimeoutMs?: number } = {}): {
  daemon: LiveDaemon;
  ipc: StubIpc;
  setNow: (value: number) => void;
} {
  const ipc = new StubIpc();
  let now = TS0_MS;
  const daemon = new LiveDaemon({
    ingestion: new StubIngestion(),
    ipc,
    diagnoser: new StubDiagnoser(),
    createEngine: () => new SessionEngine(),
    ...(config.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: config.stallTimeoutMs }),
    now: () => now,
  });
  return {
    daemon,
    ipc,
    setNow: (value: number) => {
      now = value;
    },
  };
}

function batchOf(events: readonly FactEvent[]): LiveFactsBatch {
  return {
    sessionId: 'sess-v07',
    agentType: 'pi',
    cwd: '/work/proj',
    sourcePath: '/tmp/sess-v07.jsonl',
    events,
    warnings: [],
  };
}

describe('LiveDaemon · 事实驱动的当前步骤耗时', () => {
  it('未配对的 action_started 保留真实 startedAt，后续批次不会重置为 now()', () => {
    const { daemon, setNow } = createDaemon();
    const startTs = TS0_MS + 2_000;

    const first = parsePiSessionJsonl(
      toJsonl([
        header(),
        userEntry('u1', null, '改一下 login'),
        assistantEntry('a1', 'u1', [
          toolCall('call-edit', 'edit', {
            path: 'src/auth.ts',
            oldText: 'function login() {\n  return 500;\n}',
            newText: 'function login() {\n  return 200;\n}',
          }),
        ], new Date(startTs).toISOString()),
        toolResultEntry(
          'r1',
          'a1',
          'call-edit',
          'edit',
          'Edited src/auth.ts',
          {},
          new Date(startTs + 500).toISOString(),
        ),
      ]),
    );
    // 先只喂到 action_started（这就是「已开始、未结束」的实时形态）
    const startedOnly = first.events.filter(
      (event) => event.kind !== 'action_finished' && event.kind !== 'assistant_note',
    );
    daemon.handleBatch(batchOf(startedOnly));

    let snapshot = daemon.getSnapshots()[0];
    expect(snapshot?.liveState).toBe('executing_tool');
    expect(snapshot?.activeTool?.toolName).toBe('edit');
    expect(snapshot?.activeTool?.startedAt).toBe(startTs);

    // 8 秒后又来一批事实（同一步骤仍未有配对 finished）：已耗时必须是 8s+ 而不是 0
    setNow(TS0_MS + 10_000);
    daemon.handleBatch(
      batchOf([
        {
          kind: 'assistant_note',
          id: 'a1:note-late',
          parentId: null,
          ts: TS0_MS + 10_000,
          text: '还在改',
          hasThinking: true,
        } satisfies AssistantNoteFact,
      ]),
    );

    snapshot = daemon.getSnapshots()[0];
    expect(snapshot?.activeTool?.startedAt).toBe(startTs);
    expect((daemon.getSnapshots()[0]?.activeTool?.startedAt ?? 0)).toBeLessThan(TS0_MS + 10_000);

    // 配对 finished 之后活跃工具清空
    daemon.handleBatch(
      batchOf(
        first.events.filter(
          (event) => event.kind === 'action_finished' || event.kind === 'assistant_note',
        ),
      ),
    );
    snapshot = daemon.getSnapshots()[0];
    expect(snapshot?.activeTool).toBeUndefined();
  });

  it('checkStalled 超时切到 stalled 并立刻广播更新', () => {
    const { daemon, ipc, setNow } = createDaemon({ stallTimeoutMs: 5_000 });

    const parsed = parsePiSessionJsonl(
      toJsonl([
        header(),
        userEntry('u1', null, '跑一下 typecheck'),
        assistantEntry('a1', 'u1', [toolCall('call-bash', 'bash', { command: 'npm run typecheck' })]),
      ]),
    );
    daemon.handleBatch(batchOf(parsed.events));
    expect(daemon.getSnapshots()[0]?.liveState).toBe('executing_tool');

    setNow(TS0_MS + 4_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]?.liveState).toBe('executing_tool');

    setNow(TS0_MS + 6_000);
    daemon.checkStalled();
    expect(daemon.getSnapshots()[0]?.liveState).toBe('stalled');
    expect(ipc.lastUpdate()?.liveState).toBe('stalled');
  });
});

// ============================================================================
// 5) 回归护栏：beacon 的重发 tool_start 不把耗时清零
// ============================================================================

describe('LiveDaemon · beacon 重发 tool_start', () => {
  it('同一 callId 的重复 tool_start 保留最早 startedAt', () => {
    const { daemon } = createDaemon();
    const base: BeaconEvent = {
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-beacon',
      sessionPath: '/tmp/sess-beacon.jsonl',
      cwd: '/work/proj',
      ts: TS0_MS,
      toolName: 'bash',
      toolCallId: 'call-1',
      commandSnippet: 'npm test',
    };

    daemon.handleBeacon(base);
    expect(daemon.getSnapshots()[0]?.activeTool?.startedAt).toBe(TS0_MS);

    daemon.handleBeacon({ ...base, ts: TS0_MS + 15_000 });
    expect(daemon.getSnapshots()[0]?.activeTool?.startedAt).toBe(TS0_MS);
  });
});
