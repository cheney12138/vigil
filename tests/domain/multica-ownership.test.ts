import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { MulticaIssueResolver } from '../../src/adapters/multica/issue-resolver.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import {
  deriveMulticaContextFromFacts,
  resolveMulticaIssueOwnership,
  resolveWorkspaceOwnership,
} from '../../src/domain/multica.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import { buildWorkspaceSummaries, type WorkWaveSessionInput } from '../../src/domain/work-wave.js';
import type {
  FactEvent,
  MulticaIssueContext,
  SessionProjection,
  TurnProjection,
} from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  OutboundNotifierPort,
  RemoteNotifyConfigStorePort,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';
import { DEFAULT_REMOTE_NOTIFY_CONFIG } from '../../src/domain/remote-notify.js';

const TS = 1_736_000_000_000;
const WS_ID = '11111111-2222-3333-4444-555555555555';
const ROOT_ID = 'aaaa1111-bbbb-2222-cccc-333333333100';
const CHILD_ID = 'aaaa1111-bbbb-2222-cccc-333333333101';

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    startedAt: TS,
    endedAt: TS + 10_000,
    isRunning: false,
    userPrompt: '实现功能',
    dominantPhase: 'mutating',
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    microSteps: [],
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/app.ts'],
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
      totalFacts: 2,
      totalActions: 2,
      totalMutations: 1,
      totalVerifies: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      probeCount: 0,
      errorCount: 0,
      compactionCount: 0,
      uniqueTouchedFiles: ['src/app.ts'],
      overallHealth: 'healthy',
    },
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
}

describe('Multica 通用归属推导与工作区聚合', () => {
  it('resolveMulticaIssueOwnership 按责任人 > 发起人 > 成员指派人 > 成员创建者 > 别名/标签优先级判定', () => {
    // 1. responsibleUserId 优先于其他所有字段
    expect(
      resolveMulticaIssueOwnership({
        currentUserId: 'u-me',
        responsibleUserId: 'u-other',
        initiatorUserId: 'u-me',
        assigneeType: 'member',
        assigneeId: 'u-me',
        creatorType: 'member',
        creatorId: 'u-me',
      }),
    ).toEqual({ ownership: 'others', ownerUserId: 'u-other' });

    expect(
      resolveMulticaIssueOwnership({
        currentUserId: 'u-me',
        responsibleUserId: 'u-me',
        initiatorUserId: 'u-other',
      }),
    ).toEqual({ ownership: 'mine', ownerUserId: 'u-me' });

    // 2. initiatorUserId 次之
    expect(
      resolveMulticaIssueOwnership({
        currentUserId: 'u-me',
        initiatorUserId: 'u-me',
        assigneeType: 'member',
        assigneeId: 'u-other',
      }),
    ).toEqual({ ownership: 'mine', ownerUserId: 'u-me' });

    // 3. assigneeType === 'member' && assigneeId
    expect(
      resolveMulticaIssueOwnership({
        currentUserId: 'u-me',
        assigneeType: 'member',
        assigneeId: 'u-other',
        creatorType: 'member',
        creatorId: 'u-me',
      }),
    ).toEqual({ ownership: 'others', ownerUserId: 'u-other' });

    // 非 member（如 agent）跳过，回落到 creatorType === 'member'
    expect(
      resolveMulticaIssueOwnership({
        currentUserId: 'u-me',
        assigneeType: 'agent',
        assigneeId: 'agent-1',
        creatorType: 'member',
        creatorId: 'u-me',
      }),
    ).toEqual({ ownership: 'mine', ownerUserId: 'u-me' });

    // 5. 无成员 ID（或无 currentUserId）时，通过 identityAliases / currentUserName / currentUserEmail 前缀匹配 assigneeName 或 labels
    expect(
      resolveMulticaIssueOwnership({
        currentUserEmail: 'alice.chen@example.com',
        assigneeType: 'agent',
        assigneeId: 'agent-1',
        labels: ['backend', 'Alice.Chen'],
      }),
    ).toEqual({ ownership: 'mine' });

    expect(
      resolveMulticaIssueOwnership({
        currentUserName: 'Bob',
        identityAliases: ['bob-dev'],
        assigneeName: 'BOB-DEV',
      }),
    ).toEqual({ ownership: 'mine' });

    // 6. 均未命中返回 unknown（若存在成员 ID 仍透传 ownerUserId）
    expect(
      resolveMulticaIssueOwnership({
        responsibleUserId: 'u-someone',
        currentUserName: 'Alice',
        labels: ['urgent'],
      }),
    ).toEqual({ ownership: 'unknown', ownerUserId: 'u-someone' });
  });

  it('resolveWorkspaceOwnership、deriveMulticaContextFromFacts 与 buildWorkspaceSummaries 透传归属元数据', () => {
    expect(
      resolveWorkspaceOwnership({
        isMulticaWorkspace: false,
        hasInteractiveWave: false,
        waveIssues: [],
      }),
    ).toEqual({ ownership: 'mine' });

    expect(
      resolveWorkspaceOwnership({
        isMulticaWorkspace: true,
        hasInteractiveWave: true,
        multicaRequirement: { issueId: CHILD_ID, ownership: 'others', ownerName: 'Colleague' },
        waveIssues: [],
      }),
    ).toEqual({ ownership: 'mine' });

    expect(
      resolveWorkspaceOwnership({
        isMulticaWorkspace: true,
        hasInteractiveWave: false,
        multicaRequirement: { issueId: CHILD_ID, ownership: 'others', ownerName: 'Alice' },
        waveIssues: [{ issueId: ROOT_ID, ownership: 'mine', ownerName: 'Me' }],
      }),
    ).toEqual({ ownership: 'mine', ownerName: 'Alice' });

    expect(
      resolveWorkspaceOwnership({
        isMulticaWorkspace: true,
        hasInteractiveWave: false,
        multicaRequirement: { issueId: CHILD_ID, ownership: 'others', ownerName: 'Colleague' },
        waveIssues: [],
      }),
    ).toEqual({ ownership: 'others', ownerName: 'Colleague' });

    const cwd = `/Users/dev/multica_workspaces/${WS_ID}/abc123def/workdir`;
    const events: FactEvent[] = [
      {
        kind: 'user_prompt',
        id: 'p1',
        parentId: null,
        ts: TS,
        text: `You are running as a local coding agent for a Multica workspace.\nYour assigned issue ID is: ${CHILD_ID}`,
      },
    ];
    const existing: MulticaIssueContext = {
      issueId: CHILD_ID,
      identifier: 'TRA-101',
      rootIssueId: ROOT_ID,
      rootIdentifier: 'TRA-100',
      ownership: 'others',
      ownerUserId: 'u-colleague',
      ownerName: 'Colleague',
    };
    const merged = deriveMulticaContextFromFacts(cwd, events, existing);
    expect(merged?.ownership).toBe('others');
    expect(merged?.ownerUserId).toBe('u-colleague');
    expect(merged?.ownerName).toBe('Colleague');

    const sess: WorkWaveSessionInput = {
      sessionId: 'sess-others',
      agentType: 'pi',
      cwd,
      projectName: 'workdir',
      liveState: 'executing_tool',
      lastActivityAt: TS,
      headline: '工作中',
      multicaIssue: merged,
      projection: makeProjection({
        sessionId: 'sess-others',
        lifecycleState: 'executing_tool',
        turns: [makeTurn({ isRunning: true })],
      }),
    };
    const summaries = buildWorkspaceSummaries([sess]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.ownership).toBe('others');
    expect(summaries[0]?.ownerName).toBe('Colleague');
  });
});

describe('MulticaIssueResolver · 身份与成员归属解析 + 30 分钟缓存', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('解析 auth status 与 workspace member list，回退 rootIssue 字段并缓存 30 分钟', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vigil-multica-own-'));
    tempDirs.push(tmp);
    const configPath = join(tmp, 'config.json');
    let nowMs = 1_700_000_000_000;

    const execCli = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'workspace' && args[1] === 'list') {
        return JSON.stringify([{ id: WS_ID, slug: 'demo-ws' }]);
      }
      if (args[0] === 'workspace' && args[1] === 'member' && args[2] === 'list') {
        return JSON.stringify([
          { user_id: 'u-me', name: 'Alice', email: 'alice@example.com' },
          { user_id: 'u-bob', name: 'Bob', email: 'bob@example.com' },
        ]);
      }
      if (args[0] === 'auth' && args[1] === 'status') {
        return 'Logged in\nUser: Alice (alice@example.com)\n';
      }
      if (args[0] === 'issue' && args[1] === 'get') {
        if (args[2] === CHILD_ID) {
          return JSON.stringify({
            id: CHILD_ID,
            identifier: 'TRA-101',
            title: '子任务',
            status: 'in_progress',
            status_category: 'started',
            parent_issue_id: ROOT_ID,
            assignee_type: 'agent',
            assignee_id: 'agent-pi',
            creator_type: 'agent',
            creator_id: 'agent-pi',
          });
        }
        if (args[2] === ROOT_ID) {
          return JSON.stringify({
            id: ROOT_ID,
            identifier: 'TRA-100',
            title: '根需求',
            responsible_party: { user_id: 'u-bob' },
          });
        }
      }
      if (args[0] === 'issue' && args[1] === 'tree') {
        return JSON.stringify({ issues: [] });
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const resolver = new MulticaIssueResolver({
      configPath,
      execCli,
      now: () => nowMs,
    });

    const cwd = `/Users/dev/multica_workspaces/${WS_ID}/abc123def/workdir`;
    const ctx1 = await resolver.resolveIssueContext({ cwd, issueId: CHILD_ID });
    expect(ctx1?.ownership).toBe('others');
    expect(ctx1?.ownerUserId).toBe('u-bob');
    expect(ctx1?.ownerName).toBe('Bob');

    // Issue TTL 为 90s，推进 120s 后会重新查 issue，但 auth/members 仍命中 30 分钟缓存
    nowMs += 120_000;
    await resolver.resolveIssueContext({ cwd, issueId: CHILD_ID });
    const authCalls = execCli.mock.calls.filter((c) => c[0][0] === 'auth');
    const memberCalls = execCli.mock.calls.filter(
      (c) => c[0][0] === 'workspace' && c[0][1] === 'member',
    );
    expect(authCalls).toHaveLength(1);
    expect(memberCalls).toHaveLength(1);
  });

  it('auth status 或 member list 失败时静默降级为 unknown 而不抛错', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vigil-multica-degrade-'));
    tempDirs.push(tmp);
    const execCli = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'workspace' && args[1] === 'list') {
        return JSON.stringify([{ id: WS_ID, slug: 'demo-ws' }]);
      }
      if (args[0] === 'auth' || (args[0] === 'workspace' && args[1] === 'member')) {
        throw new Error('not logged in');
      }
      if (args[0] === 'issue' && args[1] === 'get') {
        return JSON.stringify({
          id: ROOT_ID,
          identifier: 'TRA-200',
          title: '降级测试',
          responsible_party: { user_id: 'u-bob' },
        });
      }
      if (args[0] === 'issue' && args[1] === 'tree') {
        return JSON.stringify({ issues: [] });
      }
      throw new Error('unknown');
    });

    const resolver = new MulticaIssueResolver({
      configPath: join(tmp, 'missing.json'),
      execCli,
    });
    const ctx = await resolver.resolveIssueContext({
      cwd: `/Users/dev/multica_workspaces/${WS_ID}/def456abc/workdir`,
      issueId: ROOT_ID,
    });
    expect(ctx).toBeDefined();
    expect(ctx?.ownership).toBe('unknown');
    expect(ctx?.ownerUserId).toBe('u-bob');
  });
});

describe('LiveDaemon · 只看我的聚焦过滤、持久化、折叠态与远程告警静默联动', () => {
  const tempDirs: string[] = [];
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('IPC focus_filter_update 持久化到 focus-filter.json (0o600)，并联动折叠态红绿灯、远程告警静默与最活跃会话查找', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'vigil-focus-filter-'));
    tempDirs.push(baseDir);
    const homeDir = join(baseDir, 'home');
    const vigilRoot = join(baseDir, 'vigil');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(vigilRoot, { recursive: true });

    const socketPath = join(baseDir, 'daemon.sock');
    const ipcServer = new UnixSocketServer({ socketPath });

    let onBatch: ((batch: LiveFactsBatch) => void) | undefined;
    const ingestion: LiveIngestionPort = {
      start: async (cb) => {
        onBatch = cb;
      },
      stop: async () => undefined,
    };
    const diagnoser: SemanticDiagnoserPort = {
      name: 'noop',
      diagnose: async () => {
        throw new Error('noop');
      },
    };
    const sentNotifies: { title: string; summary: string }[] = [];
    const outboundNotifier: OutboundNotifierPort = {
      send: async (channel, message) => {
        sentNotifies.push({ title: message.title, summary: message.summary });
        return {
          channelId: channel.id,
          channelName: channel.name,
          kind: channel.kind,
          ok: true,
          latencyMs: 1,
        };
      },
    };
    const notifyConfigStore: RemoteNotifyConfigStorePort = {
      load: () => ({
        ...DEFAULT_REMOTE_NOTIFY_CONFIG,
        enabled: true,
        quietHours: { enabled: false, start: '23:00', end: '08:00' },
        channels: [
          {
            id: 'webhook-1',
            name: 'Webhook',
            kind: 'webhook',
            enabled: true,
            url: 'https://example.com/hook',
          },
        ],
      }),
      save: (cfg) => cfg,
    };

    const othersIssueId = 'bbbb1111-2222-3333-4444-555555555001';
    const mineIssueId = 'bbbb1111-2222-3333-4444-555555555002';
    const othersCwd = join(baseDir, 'multica_workspaces', WS_ID, 'aaaa1111', 'workdir');
    const mineCwd = join(baseDir, 'multica_workspaces', WS_ID, 'bbbb2222', 'workdir');
    mkdirSync(othersCwd, { recursive: true });
    mkdirSync(mineCwd, { recursive: true });

    const multicaResolver = {
      resolveIssueContext: async (input: { readonly issueId?: string; readonly cwd: string }) => {
        if (input.issueId === othersIssueId || input.cwd === othersCwd) {
          return {
            workspaceId: WS_ID,
            issueId: othersIssueId,
            identifier: 'TRA-301',
            title: '同事任务',
            rootIssueId: othersIssueId,
            rootIdentifier: 'TRA-301',
            ownership: 'others' as const,
            ownerUserId: 'u-colleague',
            ownerName: 'Colleague',
          };
        }
        return {
          workspaceId: WS_ID,
          issueId: mineIssueId,
          identifier: 'TRA-302',
          title: '我的任务',
          rootIssueId: mineIssueId,
          rootIdentifier: 'TRA-302',
          ownership: 'mine' as const,
          ownerUserId: 'u-me',
          ownerName: 'Alice',
        };
      },
    };

    const nowMs = Date.now();
    const daemon = new LiveDaemon({
      ingestion,
      ipc: ipcServer,
      diagnoser,
      createEngine: () => new SessionEngine(),
      multicaResolver,
      homeDir,
      vigilRoot,
      notifyConfigStore,
      outboundNotifier,
      runtimeStateStore: null,
      codexAppServerBridge: null,
      stallTimeoutMs: 5_000,
      now: () => nowMs,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 先订阅 IPC 拿到广播
    const receivedMessages: IpcServerMessage[] = [];
    const client = connect(socketPath);
    cleanups.push(() => {
      client.destroy();
    });
    await new Promise<void>((resolve) => {
      client.on('connect', () => {
        client.write(`${JSON.stringify({ type: 'subscribe' })}\n`);
        resolve();
      });
    });
    let buffer = '';
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) {
          receivedMessages.push(JSON.parse(line) as IpcServerMessage);
        }
        nl = buffer.indexOf('\n');
      }
    });

    // 投喂一个同事的多任务（正在运行），以及一个我的任务（已空闲）
    onBatch?.({
      sessionId: 'sess-others-busy',
      agentType: 'pi',
      cwd: othersCwd,
      sourcePath: join(othersCwd, 'sess.jsonl'),
      warnings: [],
      events: [
        {
          kind: 'user_prompt',
          id: 'p-o',
          parentId: null,
          ts: nowMs - 20_000,
          text: `You are running as a local coding agent for a Multica workspace.\nYour assigned issue ID is: ${othersIssueId}`,
        },
        {
          kind: 'action_started',
          id: 'a-o',
          parentId: 'p-o',
          ts: nowMs - 10_000,
          callId: 'c-o',
          tool: 'bash',
          category: 'other',
          command: 'sleep 10',
        },
      ],
    });
    onBatch?.({
      sessionId: 'sess-mine-idle',
      agentType: 'pi',
      cwd: mineCwd,
      sourcePath: join(mineCwd, 'sess.jsonl'),
      warnings: [],
      events: [
        {
          kind: 'user_prompt',
          id: 'p-m',
          parentId: null,
          ts: nowMs - 30_000,
          text: `You are running as a local coding agent for a Multica workspace.\nYour assigned issue ID is: ${mineIssueId}`,
        },
        {
          kind: 'lifecycle',
          id: 'e-m',
          parentId: 'p-m',
          ts: nowMs - 25_000,
          state: 'idle',
        },
      ],
    });
    await flushMicrotasks();

    // 未开启「只看我的」时：折叠态应反映同事忙碌任务（activeTaskCount === 1）
    expect(daemon.getNotchPillState().activeTaskCount).toBe(1);
    expect(daemon.getNotchPillState().workspaceCount).toBe(2);

    // 发送 focus_filter_update 开启 focusMineOnly
    client.write(
      `${JSON.stringify({
        type: 'focus_filter_update',
        focusMineOnly: true,
        claimedKeys: [],
        identityAliases: ['alice'],
      })}\n`,
    );
    await vi.waitFor(() => {
      const lastSnap = [...receivedMessages].reverse().find((m) => m.type === 'snapshot');
      expect(lastSnap?.type).toBe('snapshot');
      expect(lastSnap?.notch?.activeTaskCount).toBe(0);
      // 依然下发全量 workspaces 以便 UI 展示「已隐 N」
      expect(lastSnap?.workspaces).toHaveLength(2);
    });

    // 验证配置文件原子落盘且权限 0o600
    const filterPath = join(homeDir, '.agentpulse', 'focus-filter.json');
    const saved = JSON.parse(readFileSync(filterPath, 'utf8')) as {
      focusMineOnly: boolean;
      identityAliases: string[];
    };
    expect(saved.focusMineOnly).toBe(true);
    expect(saved.identityAliases).toEqual(['alice']);
    if (process.platform !== 'win32') {
      expect(statSync(filterPath).mode & 0o777).toBe(0o600);
    }

    // 验证远程告警静默：同事的会话即使 stalled 也绝不发送远程通知
    const internals = daemon as unknown as {
      findRecord: (id: string) => unknown;
      notifySessionStalled: (record: unknown, summary: string) => void;
      findMostRecentActiveSession: () => { sessionId: string } | undefined;
    };
    const othersRecord = internals.findRecord('sess-others-busy');
    expect(othersRecord).toBeDefined();
    internals.notifySessionStalled(othersRecord, '同事任务卡住');
    await flushMicrotasks();
    expect(sentNotifies).toHaveLength(0);

    // 验证 findMostRecentActiveSession 跳过同事任务，仅命中自己的活跃会话
    expect(internals.findMostRecentActiveSession()?.sessionId).toBe('sess-mine-idle');

    // 验证认领 claimedKeys 后同事任务恢复到折叠态红绿灯
    client.write(
      `${JSON.stringify({
        type: 'focus_filter_update',
        focusMineOnly: true,
        claimedKeys: ['TRA-301'],
      })}\n`,
    );
    await vi.waitFor(() => {
      expect(daemon.getNotchPillState().activeTaskCount).toBe(1);
    });

    // 验证重启新 LiveDaemon 实例能自动加载持久化的 focus-filter.json
    await daemon.stop();
    const daemon2 = new LiveDaemon({
      ingestion: { start: async () => undefined, stop: async () => undefined },
      ipc: {
        socketPath: join(baseDir, 'noop.sock'),
        start: async (_h: IpcServerHandlers) => undefined,
        broadcast: () => undefined,
        stop: async () => undefined,
      },
      diagnoser,
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon2.start();
    cleanups.push(() => daemon2.stop());
    const internals2 = daemon2 as unknown as {
      focusFilter: { focusMineOnly: boolean; claimedKeys: string[]; identityAliases: string[] };
    };
    expect(internals2.focusFilter.focusMineOnly).toBe(true);
    expect(internals2.focusFilter.claimedKeys).toEqual(['TRA-301']);
    expect(internals2.focusFilter.identityAliases).toEqual(['alice']);
  });
});
