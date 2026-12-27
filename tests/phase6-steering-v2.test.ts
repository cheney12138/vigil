import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  clearHeadlessSteeringSync,
  consumeHeadlessSteeringSync,
  enqueueHeadlessSteeringSync,
  normalizeSessionId,
  peekHeadlessSteeringSync,
  steeringFilePathForCwd,
  steeringFilePathForTarget,
} from '../src/adapters/headless-steering/fs-steering-store.js';
import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import {
  SessionEngine,
  buildWorkspaceSummaries,
  resolveWaveSteeringCapabilities,
} from '../src/domain/index.js';
import type {
  IpcServerMessage,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const INTERACTIVE_REPO = '/Users/dev/interactive-repo';

async function makeTempDir(prefix = 'vigil-phase6-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(probe: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function makeRunningSession(input: {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly baseTs: number;
}) {
  const engine = new SessionEngine();
  engine.appendAll([
    {
      id: `${input.sessionId}-f1`,
      parentId: null,
      ts: input.baseTs,
      kind: 'session_meta',
      sessionId: input.sessionId,
      cwd: input.cwd,
      agentType: input.agentType,
    },
    {
      id: `${input.sessionId}-f2`,
      parentId: `${input.sessionId}-f1`,
      ts: input.baseTs + 100,
      kind: 'user_prompt',
      text: input.prompt,
    },
    {
      id: `${input.sessionId}-f3`,
      parentId: `${input.sessionId}-f2`,
      ts: input.baseTs + 200,
      kind: 'action_started',
      callId: `${input.sessionId}-c1`,
      tool: 'Read',
      category: 'inspect',
    },
  ]);

  return {
    sessionId: input.sessionId,
    agentType: input.agentType,
    cwd: input.cwd,
    projectName: path.basename(input.cwd),
    isActive: true,
    lastActivityAt: input.baseTs + 200,
    liveState: 'executing_tool' as const,
    headline: 'Reading',
    projection: engine.getProjection(),
  };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 6A Steering V2：双粒度槽位与能力矩阵', () => {
  it('1. 同目录双开 Session A & Session B 互不覆盖，各自精准消费', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');

    expect(steeringFilePathForTarget(INTERACTIVE_REPO, 'sess-a', steeringDir)).not.toBe(
      steeringFilePathForTarget(INTERACTIVE_REPO, 'sess-b', steeringDir),
    );
    expect(steeringFilePathForTarget(INTERACTIVE_REPO, undefined, steeringDir)).toBe(
      steeringFilePathForCwd(INTERACTIVE_REPO, steeringDir),
    );
    expect(steeringFilePathForTarget(INTERACTIVE_REPO, 'Unknown', steeringDir)).toBe(
      steeringFilePathForCwd(INTERACTIVE_REPO, steeringDir),
    );

    const a = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      sessionId: 'sess-a',
      mode: 'soft_inject',
      message: 'Session A 指令',
      nowMs: 1_000,
      steeringDir,
    });
    const b = enqueueHeadlessSteeringSync({
      cwd: `${INTERACTIVE_REPO}/`,
      sessionId: 'sess-b',
      mode: 'hard_brake',
      message: 'Session B 急停',
      nowMs: 1_050,
      steeringDir,
    });

    expect(a.sessionId).toBe('sess-a');
    expect(b.sessionId).toBe('sess-b');
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-a',
        nowMs: 1_100,
        steeringDir,
      })?.id,
    ).toBe(a.id);
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-b',
        nowMs: 1_100,
        steeringDir,
      })?.id,
    ).toBe(b.id);

    const consumedA = consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
      sessionId: 'sess-a',
      nowMs: 1_200,
      steeringDir,
    });
    expect(consumedA?.id).toBe(a.id);
    expect(consumedA?.sessionId).toBe('sess-a');

    // Session B 完好无损
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-b',
        nowMs: 1_300,
        steeringDir,
      })?.id,
    ).toBe(b.id);

    const consumedB = consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
      callerSessionId: 'sess-b',
      nowMs: 1_400,
      steeringDir,
    });
    expect(consumedB?.id).toBe(b.id);
    expect(consumedB?.mode).toBe('hard_brake');
  });

  it('2. 无 callerSessionId 或 unknown 严禁冒领任何定向槽，无 sessionId 时仅可消费通配槽', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');

    expect(normalizeSessionId(undefined)).toBeUndefined();
    expect(normalizeSessionId('   ')).toBeUndefined();
    expect(normalizeSessionId('unknown')).toBeUndefined();
    expect(normalizeSessionId('UNKNOWN')).toBeUndefined();
    expect(normalizeSessionId('  sess-real  ')).toBe('sess-real');

    const targeted = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      sessionId: 'sess-target',
      mode: 'hard_brake',
      message: '定向急停',
      nowMs: 2_000,
      steeringDir,
    });

    // 无 sessionId / unknown / 空串均不能消费定向槽
    expect(
      consumeHeadlessSteeringSync(INTERACTIVE_REPO, { nowMs: 2_100, steeringDir }),
    ).toBeUndefined();
    expect(
      consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
        callerSessionId: 'unknown',
        nowMs: 2_100,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(
      consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: '   ',
        nowMs: 2_100,
        steeringDir,
      }),
    ).toBeUndefined();

    // 再写入一个通配槽指令
    const wildcard = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      mode: 'soft_inject',
      message: '通配指令',
      nowMs: 2_200,
      steeringDir,
    });

    // 未传 sessionId 仅消费通配槽，定向槽保持不变
    const consumedWildcard = consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
      nowMs: 2_300,
      steeringDir,
    });
    expect(consumedWildcard?.id).toBe(wildcard.id);

    const consumedTargeted = consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
      sessionId: 'sess-target',
      nowMs: 2_400,
      steeringDir,
    });
    expect(consumedTargeted?.id).toBe(targeted.id);
  });

  it('3. modes: ["hard_brake"] 不消费也不删除同槽 soft_inject，但正常消费 hard_brake', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');

    // Case A: 只有 soft_inject（位于主槽）时，modes: ['hard_brake'] 不得删除它
    const softOnly = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      sessionId: 'sess-modes',
      mode: 'soft_inject',
      message: '保留的软注入',
      nowMs: 3_000,
      steeringDir,
    });
    expect(
      consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-modes',
        modes: ['hard_brake'],
        nowMs: 3_100,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-modes',
        nowMs: 3_150,
        steeringDir,
      })?.id,
    ).toBe(softOnly.id);

    // Case B: 再追加 hard_brake（soft_inject 退居 .soft.json），modes: ['hard_brake'] 只消费 hard_brake
    const brake = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      sessionId: 'sess-modes',
      mode: 'hard_brake',
      message: '仅消费急停',
      nowMs: 3_200,
      steeringDir,
    });
    const gotBrake = consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
      sessionId: 'sess-modes',
      modes: ['hard_brake'],
      nowMs: 3_300,
      steeringDir,
    });
    expect(gotBrake?.id).toBe(brake.id);
    expect(gotBrake?.mode).toBe('hard_brake');

    // 原先排队的 soft_inject 仍在，且 modes: ['hard_brake'] 仍不会误删
    expect(
      consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-modes',
        modes: ['hard_brake'],
        nowMs: 3_350,
        steeringDir,
      }),
    ).toBeUndefined();
    const gotSoft = consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
      sessionId: 'sess-modes',
      modes: ['soft_inject'],
      nowMs: 3_400,
      steeringDir,
    });
    expect(gotSoft?.id).toBe(softOnly.id);
  });

  it('4. clearHeadlessSteeringSync 传 sessionId 只清除对应会话，不误删同目录其他会话与通配槽', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');

    const a = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      sessionId: 'sess-a',
      mode: 'soft_inject',
      message: 'A',
      nowMs: 4_000,
      steeringDir,
    });
    const b = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      sessionId: 'sess-b',
      mode: 'hard_brake',
      message: 'B',
      nowMs: 4_010,
      steeringDir,
    });
    const w = enqueueHeadlessSteeringSync({
      cwd: INTERACTIVE_REPO,
      mode: 'soft_inject',
      message: 'Wildcard',
      nowMs: 4_020,
      steeringDir,
    });

    expect(
      clearHeadlessSteeringSync(INTERACTIVE_REPO, { steeringDir, sessionId: 'sess-a' }),
    ).toBe(true);
    expect(
      clearHeadlessSteeringSync(INTERACTIVE_REPO, { steeringDir, sessionId: 'sess-a' }),
    ).toBe(false);

    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-a',
        fallbackToCwdWildcard: false,
        nowMs: 4_100,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-b',
        fallbackToCwdWildcard: false,
        nowMs: 4_100,
        steeringDir,
      })?.id,
    ).toBe(b.id);
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        nowMs: 4_100,
        steeringDir,
      })?.id,
    ).toBe(w.id);

    // 不传 sessionId 仅清通配槽，不影响 sess-b
    expect(clearHeadlessSteeringSync(INTERACTIVE_REPO, { steeringDir })).toBe(true);
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'sess-b',
        fallbackToCwdWildcard: false,
        nowMs: 4_200,
        steeringDir,
      })?.id,
    ).toBe(b.id);
    expect(a.id).toBeTruthy();
  });

  it('5. resolveWaveSteeringCapabilities 覆盖全部 7 家 Agent 与大小写/未知兜底', () => {
    for (const agent of ['claude', 'Claude-Code', ' workbuddy ', 'DSH', 'codex', 'pi', 'pi-agent']) {
      expect(resolveWaveSteeringCapabilities(agent)).toEqual({
        canSoftInject: true,
        canHardBrake: true,
        canStopAutoBlock: true,
        preferredDeliveryAction: 'soft_inject',
      });
    }

    for (const agent of ['antigravity', 'AGY']) {
      expect(resolveWaveSteeringCapabilities(agent)).toEqual({
        canSoftInject: true,
        canHardBrake: true,
        canStopAutoBlock: false,
        preferredDeliveryAction: 'soft_inject',
      });
    }

    for (const agent of ['copilot', 'Copilot-CLI']) {
      expect(resolveWaveSteeringCapabilities(agent)).toEqual({
        canSoftInject: false,
        canHardBrake: true,
        canStopAutoBlock: false,
        preferredDeliveryAction: 'copy',
        note: '当前客户端不支持静默软注入，仅支持工具调用急停',
      });
    }

    expect(resolveWaveSteeringCapabilities(undefined)).toEqual({
      canSoftInject: false,
      canHardBrake: false,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'copy',
    });
    expect(resolveWaveSteeringCapabilities('   ')).toEqual({
      canSoftInject: false,
      canHardBrake: false,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'copy',
    });
    expect(resolveWaveSteeringCapabilities('unknown-client')).toEqual({
      canSoftInject: false,
      canHardBrake: false,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'copy',
    });
  });

  it('6. buildWorkspaceSummaries 为常规交互式运行中 wave 挂载 steeringCapabilities 与按 sessionId 隔离的 pendingHeadlessSteering', () => {
    const sessClaude = makeRunningSession({
      sessionId: 'int-claude-1',
      agentType: 'claude-code',
      cwd: INTERACTIVE_REPO,
      prompt: '实现后端模块 A',
      baseTs: 1_000,
    });
    const sessAgy = makeRunningSession({
      sessionId: 'int-agy-2',
      agentType: 'antigravity',
      cwd: INTERACTIVE_REPO,
      prompt: '审查模块 B',
      baseTs: 100_000,
    });

    const steerClaude = {
      id: 'st-claude',
      sessionId: 'int-claude-1',
      mode: 'soft_inject' as const,
      message: '请补齐 Vitest',
      createdAt: 1_500,
    };
    const steerAgy = {
      id: 'st-agy',
      sessionId: 'int-agy-2',
      mode: 'hard_brake' as const,
      message: '暂停当前修改',
      createdAt: 100_500,
    };

    const workspaces = buildWorkspaceSummaries([sessClaude, sessAgy], {
      pendingSteeringBySessionId: new Map([
        ['int-claude-1', steerClaude],
        ['int-agy-2', steerAgy],
      ]),
    });

    expect(workspaces).toHaveLength(1);
    const waves = workspaces[0]!.waves;
    const claudeWave = waves.find((w) => w.primarySessionId === 'int-claude-1');
    const agyWave = waves.find((w) => w.primarySessionId === 'int-agy-2');

    expect(claudeWave?.executionSurface).toBeUndefined();
    expect(claudeWave?.steeringCapabilities).toEqual({
      canSoftInject: true,
      canHardBrake: true,
      canStopAutoBlock: true,
      preferredDeliveryAction: 'soft_inject',
    });
    expect(claudeWave?.pendingHeadlessSteering).toEqual(steerClaude);

    expect(agyWave?.executionSurface).toBeUndefined();
    expect(agyWave?.steeringCapabilities).toEqual({
      canSoftInject: true,
      canHardBrake: true,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'soft_inject',
    });
    expect(agyWave?.pendingHeadlessSteering).toEqual(steerAgy);
  });

  it('7. UnixSocketServer + LiveDaemon 支持交互式同目录双会话按 sessionId enqueue / clear 与磁盘消费后自动消失', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'daemon.sock');
    const guardConfigPath = path.join(dir, 'guard-config.json');
    const steeringDir = path.join(dir, 'steering');
    await mkdir(steeringDir, { recursive: true });

    const noopIngestion: LiveIngestionPort = {
      start: async () => undefined,
      stop: async () => undefined,
    };
    const noopDiagnoser: SemanticDiagnoserPort = {
      name: 'noop',
      diagnose: async () => {
        throw new Error('unused');
      },
    };

    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: noopIngestion,
      ipc: server,
      diagnoser: noopDiagnoser,
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: dir,
      guardConfigPath,
      steeringDir,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const p1 = path.join(dir, 's1.jsonl');
    const p2 = path.join(dir, 's2.jsonl');
    await writeFile(p1, '', 'utf8');
    await writeFile(p2, '', 'utf8');

    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'claude-code',
      sessionId: 'int-s1',
      sessionPath: p1,
      cwd: INTERACTIVE_REPO,
      ts: 1_000,
    });
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'claude-code',
      sessionId: 'int-s1',
      cwd: INTERACTIVE_REPO,
      toolName: 'Read',
      toolCallId: 'tc-s1',
      ts: 1_100,
    });

    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'codex',
      sessionId: 'int-s2',
      sessionPath: p2,
      cwd: INTERACTIVE_REPO,
      ts: 400_000,
    });
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'codex',
      sessionId: 'int-s2',
      cwd: INTERACTIVE_REPO,
      toolName: 'Bash',
      toolCallId: 'tc-s2',
      ts: 400_100,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    await client.connect();
    cleanups.push(() => client.close());
    client.send({ type: 'subscribe' });

    client.send({
      type: 'headless_steer_enqueue',
      requestId: 'enq-s1',
      cwd: INTERACTIVE_REPO,
      sessionId: 'int-s1',
      mode: 'soft_inject',
      message: '只改 s1',
    });
    client.send({
      type: 'headless_steer_enqueue',
      requestId: 'enq-s2',
      cwd: INTERACTIVE_REPO,
      sessionId: 'int-s2',
      mode: 'hard_brake',
      message: '急停 s2',
    });

    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'snapshot' &&
            m.workspaces?.some((w) => {
              const w1 = w.waves.find((wave) => wave.primarySessionId === 'int-s1');
              const w2 = w.waves.find((wave) => wave.primarySessionId === 'int-s2');
              return (
                w1?.pendingHeadlessSteering?.message === '只改 s1' &&
                w2?.pendingHeadlessSteering?.message === '急停 s2' &&
                w1?.steeringCapabilities?.canSoftInject === true &&
                w2?.steeringCapabilities?.canHardBrake === true
              );
            }),
        ),
      'snapshot with per-session steering',
    );

    // 模拟 Hook 消费 int-s1 磁盘槽位，再请求 snapshot 时 int-s1 排队条自动消失，int-s2 仍保留
    const consumedS1 = consumeHeadlessSteeringSync(INTERACTIVE_REPO, {
      sessionId: 'int-s1',
      steeringDir,
    });
    expect(consumedS1?.message).toBe('只改 s1');

    received.length = 0;
    client.send({ type: 'get_snapshot' });
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'snapshot' &&
            m.workspaces?.some((w) => {
              const w1 = w.waves.find((wave) => wave.primarySessionId === 'int-s1');
              const w2 = w.waves.find((wave) => wave.primarySessionId === 'int-s2');
              return (
                w1?.pendingHeadlessSteering === undefined &&
                w2?.pendingHeadlessSteering?.message === '急停 s2'
              );
            }),
        ),
      'snapshot after s1 consumed',
    );

    // 通过 IPC clear int-s2
    received.length = 0;
    client.send({
      type: 'headless_steer_clear',
      requestId: 'clr-s2',
      cwd: INTERACTIVE_REPO,
      sessionId: 'int-s2',
    });
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === 'headless_control_result' &&
            m.requestId === 'clr-s2' &&
            m.action === 'steer_clear' &&
            m.ok,
        ),
      'clr-s2 result',
    );
    expect(
      peekHeadlessSteeringSync(INTERACTIVE_REPO, {
        sessionId: 'int-s2',
        fallbackToCwdWildcard: false,
        steeringDir,
      }),
    ).toBeUndefined();
  });

  it('8. 跨 CWD 同一 sessionId 可被 peek / consume / clear 发现，不同 sessionId 严格隔离', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');
    const repoCwd = '/work/project/train_mrn_app_grabticket';
    const workdirCwd = '/multica_workspaces/ws1/49b9b99e/workdir';

    const soft = enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'sess-multica-1',
      mode: 'soft_inject',
      message: '请使用项目内已有的缓存工具',
      nowMs: 5_000,
      steeringDir,
    });

    // 不同 sessionId 在 workdirCwd 下严禁 peek / consume / clear
    expect(
      peekHeadlessSteeringSync(workdirCwd, {
        sessionId: 'sess-multica-2',
        nowMs: 5_100,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(
      consumeHeadlessSteeringSync(workdirCwd, {
        callerSessionId: 'sess-multica-2',
        nowMs: 5_100,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(
      clearHeadlessSteeringSync(workdirCwd, {
        sessionId: 'sess-multica-2',
        steeringDir,
      }),
    ).toBe(false);

    // 同一 sessionId 在 workdirCwd 下可跨目录 peek & consume
    expect(
      peekHeadlessSteeringSync(workdirCwd, {
        sessionId: 'sess-multica-1',
        fallbackToCwdWildcard: false,
        nowMs: 5_150,
        steeringDir,
      })?.id,
    ).toBe(soft.id);

    const consumed = consumeHeadlessSteeringSync(workdirCwd, {
      callerSessionId: 'sess-multica-1',
      nowMs: 5_200,
      steeringDir,
    });
    expect(consumed?.id).toBe(soft.id);
    expect(consumed?.message).toBe('请使用项目内已有的缓存工具');

    // 再次写入后从 workdirCwd 调用 clearHeadlessSteeringSync 应精确清理
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'sess-multica-1',
      mode: 'hard_brake',
      message: '停止当前改动',
      nowMs: 5_300,
      steeringDir,
    });
    expect(
      clearHeadlessSteeringSync(workdirCwd, {
        sessionId: 'sess-multica-1',
        steeringDir,
      }),
    ).toBe(true);
    expect(
      peekHeadlessSteeringSync(repoCwd, {
        sessionId: 'sess-multica-1',
        fallbackToCwdWildcard: false,
        nowMs: 5_400,
        steeringDir,
      }),
    ).toBeUndefined();
  });
});
