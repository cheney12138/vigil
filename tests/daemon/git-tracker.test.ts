import { describe, expect, it, vi } from 'vitest';

import { SessionEngine } from '../../src/domain/index.js';
import type { WorkspaceGroundTruth } from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';
import type { GroundTruthPort } from '../../src/ports/index.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { GitWorkspaceTracker } from '../../src/app/daemon/git-tracker.js';

function makeTruth(
  cwd: string,
  overrides: Partial<WorkspaceGroundTruth> = {},
): WorkspaceGroundTruth {
  return {
    cwd,
    isGitRepo: true,
    branch: 'main',
    headCommit: 'abc1234',
    modifiedFiles: [],
    untrackedFiles: [],
    fileDeltas: [],
    capturedAt: 1000,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('GitWorkspaceTracker', () => {
  it('按 minRefreshMs 节流，并在 in-flight 期间合并重复请求', async () => {
    let now = 10_000;
    const pending = deferred<WorkspaceGroundTruth>();
    const inspect = vi.fn<GroundTruthPort['inspect']>().mockReturnValueOnce(pending.promise);
    const onUpdated = vi.fn<(cwdKey: string) => void>();

    const tracker = new GitWorkspaceTracker({
      groundTruth: { inspect },
      onUpdated,
      now: () => now,
      minRefreshMs: 3500,
    });

    tracker.observeWorkspace('/Users/dev/repo/', { waveKey: 'turn-1', isBusy: true });
    // 同一时间窗口内再次触发且仍在 in-flight：不应并发启动第二个 inspect
    tracker.observeWorkspace('/Users/dev/repo', { waveKey: 'turn-1', isBusy: true });
    expect(inspect).toHaveBeenCalledTimes(1);

    pending.resolve(
      makeTruth('/Users/dev/repo/', {
        modifiedFiles: ['a.ts'],
        fileDeltas: [{ path: 'a.ts', status: 'modified', addedLines: 2, removedLines: 0 }],
      }),
    );
    await flushMicrotasks();

    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(onUpdated).toHaveBeenCalledWith('/Users/dev/repo');

    // 未超过 minRefreshMs（+2000ms < 3500ms）且非 forceRefresh：节流跳过
    now += 2000;
    tracker.observeWorkspace('/Users/dev/repo', { waveKey: 'turn-1', isBusy: true });
    expect(inspect).toHaveBeenCalledTimes(1);

    // 超过 minRefreshMs（再 +2000ms => 总 4000ms >= 3500ms）：允许再次 inspect
    now += 2000;
    inspect.mockResolvedValueOnce(
      makeTruth('/Users/dev/repo', {
        modifiedFiles: ['a.ts'],
        fileDeltas: [{ path: 'a.ts', status: 'modified', addedLines: 3, removedLines: 0 }],
      }),
    );
    tracker.observeWorkspace('/Users/dev/repo', { waveKey: 'turn-1', isBusy: false });
    await flushMicrotasks();

    expect(inspect).toHaveBeenCalledTimes(2);
    expect(onUpdated).toHaveBeenCalledTimes(2);
  });

  it('in-flight 期间收到 forceRefresh 时会在完成后立即补跑一次', async () => {
    let now = 10_000;
    const first = deferred<WorkspaceGroundTruth>();
    const second = deferred<WorkspaceGroundTruth>();
    const inspect = vi
      .fn<GroundTruthPort['inspect']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const onUpdated = vi.fn();

    const tracker = new GitWorkspaceTracker({
      groundTruth: { inspect },
      onUpdated,
      now: () => now,
      minRefreshMs: 5000,
    });

    tracker.observeWorkspace('/Users/dev/repo', { waveKey: 'turn-1', isBusy: true });
    // 仍在 in-flight 时发生 busy -> idle 结算，带 forceRefresh: true
    tracker.observeWorkspace('/Users/dev/repo', {
      waveKey: 'turn-1',
      isBusy: false,
      forceRefresh: true,
    });
    expect(inspect).toHaveBeenCalledTimes(1);

    first.resolve(makeTruth('/Users/dev/repo', { capturedAt: now }));
    await flushMicrotasks();

    // 第一个刚结束，马上补跑第二个（即使只过了 0ms < minRefreshMs）
    expect(inspect).toHaveBeenCalledTimes(2);

    second.resolve(
      makeTruth('/Users/dev/repo', {
        modifiedFiles: ['settled.ts'],
        fileDeltas: [{ path: 'settled.ts', status: 'modified', addedLines: 5, removedLines: 1 }],
        capturedAt: now + 50,
      }),
    );
    await flushMicrotasks();

    expect(onUpdated).toHaveBeenCalledTimes(2);
    expect(tracker.getGitTruthMap().get('/Users/dev/repo')?.latest.modifiedFiles).toEqual([
      'settled.ts',
    ]);
  });

  it('非 Git 仓库按 nonRepoBackoffMs 退避（包括 forceRefresh）', async () => {
    let now = 50_000;
    const inspect = vi
      .fn<GroundTruthPort['inspect']>()
      .mockResolvedValue(makeTruth('/Users/dev/plain', { isGitRepo: false, branch: undefined, headCommit: undefined }));
    const onUpdated = vi.fn();

    const tracker = new GitWorkspaceTracker({
      groundTruth: { inspect },
      onUpdated,
      now: () => now,
      minRefreshMs: 1000,
      nonRepoBackoffMs: 30_000,
    });

    tracker.observeWorkspace('/Users/dev/plain', { isBusy: true });
    await flushMicrotasks();
    expect(inspect).toHaveBeenCalledTimes(1);

    // 10s 后即便带 forceRefresh 也不应再次探测非 git 目录
    now += 10_000;
    tracker.observeWorkspace('/Users/dev/plain', { isBusy: false, forceRefresh: true });
    await flushMicrotasks();
    expect(inspect).toHaveBeenCalledTimes(1);

    // 超过 30s 后允许再次探测
    now += 25_000;
    tracker.observeWorkspace('/Users/dev/plain', { isBusy: false });
    await flushMicrotasks();
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('切换 waveKey 时立即冻结当前 latest 作为新波次的 baseline', async () => {
    let now = 10_000;
    const snap1 = makeTruth('/Users/dev/repo', {
      modifiedFiles: ['base.ts'],
      fileDeltas: [{ path: 'base.ts', status: 'modified', addedLines: 1, removedLines: 0 }],
    });
    const snap2 = makeTruth('/Users/dev/repo', {
      modifiedFiles: ['base.ts', 'wave2.ts'],
      fileDeltas: [
        { path: 'base.ts', status: 'modified', addedLines: 1, removedLines: 0 },
        { path: 'wave2.ts', status: 'added', addedLines: 10, removedLines: 0 },
      ],
    });
    const inspect = vi
      .fn<GroundTruthPort['inspect']>()
      .mockResolvedValueOnce(snap1)
      .mockResolvedValueOnce(snap2);

    const tracker = new GitWorkspaceTracker({
      groundTruth: { inspect },
      onUpdated: vi.fn(),
      now: () => now,
      minRefreshMs: 1000,
    });

    // 首次观察 turn-1：等 inspect 返回后自动把 snap1 设为 turn-1 baseline
    tracker.observeWorkspace('/Users/dev/repo', { waveKey: 'turn-1', isBusy: true });
    await flushMicrotasks();

    let entry = tracker.getGitTruthMap().get('/Users/dev/repo');
    expect(entry?.baseline).toEqual(snap1);
    expect(entry?.baselineWaveKey).toBe('turn-1');

    // 进入 turn-2（即使还在节流窗口内，baseline 也必须立刻冻结为 snap1）
    now += 200;
    tracker.observeWorkspace('/Users/dev/repo', { waveKey: 'turn-2', isBusy: true });
    entry = tracker.getGitTruthMap().get('/Users/dev/repo');
    expect(entry?.baseline).toEqual(snap1);
    expect(entry?.baselineWaveKey).toBe('turn-2');
    expect(inspect).toHaveBeenCalledTimes(1);

    // 超过节流后再次刷新，latest 更新为 snap2，而 turn-2 的 baseline 仍保持 snap1
    now += 2000;
    tracker.observeWorkspace('/Users/dev/repo', { waveKey: 'turn-2', isBusy: false });
    await flushMicrotasks();

    entry = tracker.getGitTruthMap().get('/Users/dev/repo');
    expect(entry?.latest).toEqual(snap2);
    expect(entry?.baseline).toEqual(snap1);
    expect(entry?.baselineWaveKey).toBe('turn-2');
  });

  it('指纹未变化时不触发多余 onUpdated 广播', async () => {
    let now = 10_000;
    const inspect = vi
      .fn<GroundTruthPort['inspect']>()
      .mockResolvedValueOnce(makeTruth('/Users/dev/repo', { capturedAt: 1000 }))
      .mockResolvedValueOnce(makeTruth('/Users/dev/repo', { capturedAt: 5000 }))
      .mockResolvedValueOnce(
        makeTruth('/Users/dev/repo', {
          capturedAt: 9000,
          untrackedFiles: ['new.ts'],
          fileDeltas: [{ path: 'new.ts', status: 'untracked', addedLines: 4, removedLines: 0 }],
        }),
      );
    const onUpdated = vi.fn();

    const tracker = new GitWorkspaceTracker({
      groundTruth: { inspect },
      onUpdated,
      now: () => now,
      minRefreshMs: 1000,
    });

    tracker.observeWorkspace('/Users/dev/repo', { isBusy: true });
    await flushMicrotasks();
    expect(onUpdated).toHaveBeenCalledTimes(1);

    // capturedAt 变了但内容没变 -> 不应再回调 onUpdated
    now += 2000;
    tracker.observeWorkspace('/Users/dev/repo', { isBusy: true });
    await flushMicrotasks();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(onUpdated).toHaveBeenCalledTimes(1);

    // 文件内容变了 -> 触发第二次 onUpdated
    now += 2000;
    tracker.observeWorkspace('/Users/dev/repo', { isBusy: false });
    await flushMicrotasks();
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(onUpdated).toHaveBeenCalledTimes(2);
  });

  it('stop() 后即使在途 inspect 返回也不再回调 onUpdated，且忽略空 cwd', async () => {
    const pending = deferred<WorkspaceGroundTruth>();
    const inspect = vi.fn<GroundTruthPort['inspect']>().mockReturnValueOnce(pending.promise);
    const onUpdated = vi.fn();

    const tracker = new GitWorkspaceTracker({
      groundTruth: { inspect },
      onUpdated,
    });

    tracker.observeWorkspace('   ', { isBusy: true });
    expect(inspect).not.toHaveBeenCalled();

    tracker.observeWorkspace('C:\\work\\repo\\', {
      waveKey: 'turn-1',
      isBusy: true,
      forceRefresh: true,
    });
    expect(inspect).toHaveBeenCalledTimes(1);

    tracker.stop();
    pending.resolve(makeTruth('C:\\work\\repo\\'));
    await flushMicrotasks();

    expect(onUpdated).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(tracker.getGitTruthMap().size).toBe(0);
  });

  it('LiveDaemon 接线：busy -> settled 触发 forceRefresh 并广播更新，stop() 阻止后续回调', async () => {
    let now = 20_000;
    const repoCwd = '/Users/dev/live-repo';
    const settledInspect = deferred<WorkspaceGroundTruth>();
    const inspect = vi
      .fn<GroundTruthPort['inspect']>()
      .mockResolvedValueOnce(
        makeTruth(repoCwd, {
          modifiedFiles: ['init.ts'],
          fileDeltas: [{ path: 'init.ts', status: 'modified', addedLines: 1, removedLines: 0 }],
          capturedAt: now,
        }),
      )
      .mockReturnValueOnce(settledInspect.promise);

    const messages: IpcServerMessage[] = [];
    const ingestion: LiveIngestionPort = {
      async start() {},
      async stop() {},
    };
    const ipc: IpcServerPort = {
      socketPath: '/tmp/git-tracker-daemon-test.sock',
      async start(_handlers: IpcServerHandlers) {},
      broadcast(message: IpcServerMessage) {
        messages.push(message);
      },
      async stop() {},
    };
    const diagnoser: SemanticDiagnoserPort = {
      name: 'noop',
      async diagnose() {
        throw new Error('not called');
      },
    };

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser,
      createEngine: () => new SessionEngine(),
      groundTruth: { inspect },
      now: () => now,
    });

    await daemon.start();

    const batch1: LiveFactsBatch = {
      sessionId: 'sess-git',
      agentType: 'pi',
      cwd: repoCwd,
      sourcePath: '/tmp/sess-git.jsonl',
      events: [
        {
          id: 'f1',
          parentId: null,
          ts: now,
          kind: 'session_meta',
          sessionId: 'sess-git',
          cwd: repoCwd,
          agentType: 'pi',
        },
        {
          id: 'f2',
          parentId: 'f1',
          ts: now + 100,
          kind: 'user_prompt',
          text: 'edit file',
        },
      ],
      warnings: [],
    };
    daemon.handleBatch(batch1);
    await flushMicrotasks();

    expect(inspect).toHaveBeenCalledTimes(1);
    const messagesAfterFirstGit = messages.length;

    // 仍在 3500ms 节流期内，但从 thinking -> idle（agent_settled）应触发 forceRefresh
    now += 500;
    daemon.handleBeacon({
      kind: 'agent_settled',
      agentType: 'pi',
      sessionId: 'sess-git',
      sessionPath: '/tmp/sess-git.jsonl',
      cwd: repoCwd,
      ts: now,
    });
    expect(inspect).toHaveBeenCalledTimes(2);

    settledInspect.resolve(
      makeTruth(repoCwd, {
        modifiedFiles: ['init.ts', 'done.ts'],
        fileDeltas: [
          { path: 'done.ts', status: 'added', addedLines: 4, removedLines: 0 },
          { path: 'init.ts', status: 'modified', addedLines: 1, removedLines: 0 },
        ],
        capturedAt: now,
      }),
    );
    await flushMicrotasks();

    expect(messages.length).toBeGreaterThan(messagesAfterFirstGit);
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg?.type).toBe('session_update');

    await daemon.stop();
  });
});
