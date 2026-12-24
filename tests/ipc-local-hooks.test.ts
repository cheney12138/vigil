import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import type {
  LocalHookItem,
  LocalHookMutationAction,
  LocalHookMutationResult,
  LocalHooksSnapshot,
} from '../src/domain/types.js';
import type { IpcClientMessage, IpcServerMessage } from '../src/ports/index.js';

const TEMP_DIRS: string[] = [];
const CLEANUPS: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of CLEANUPS.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

async function makeTempDir(prefix = 'vigil-local-hooks-ipc-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeHookItem(overrides: Partial<LocalHookItem> = {}): LocalHookItem {
  return {
    id: 'claude-code:user:stop-blocker',
    name: 'stop-blocker',
    agentType: 'claude-code',
    originKind: 'user_config',
    status: 'active',
    isVigil: false,
    events: ['Stop'],
    matchers: ['*'],
    commandPreview: 'node /tmp/stop-blocker.js',
    configPath: '/tmp/.claude/settings.json',
    displayConfigPath: '~/.claude/settings.json',
    entryCount: 1,
    riskLevel: 'high',
    conflicts: [
      {
        code: 'blocking_stop',
        level: 'high',
        label: 'Stop 阻断风险',
        reason: '挂载在 Stop 阶段，可能阻断结束',
      },
    ],
    canMute: true,
    canUninstall: true,
    ...overrides,
  };
}

function makeSnapshot(items: readonly LocalHookItem[], scannedAt = 1_750_000_000_000): LocalHooksSnapshot {
  const externalCount = items.filter((i) => !i.isVigil).length;
  const vigilCount = items.filter((i) => i.isVigil).length;
  const mutedCount = items.filter((i) => i.status === 'muted').length;
  const conflictCount = items.filter((i) => i.conflicts.length > 0).length;
  const blockingStopCount = items.filter((i) =>
    i.conflicts.some((c) => c.code === 'blocking_stop'),
  ).length;
  return {
    scannedAt,
    summary: {
      totalCount: items.length,
      externalCount,
      vigilCount,
      mutedCount,
      conflictCount,
      blockingStopCount,
    },
    items,
  };
}

describe('UnixSocketServer local_hooks_* IPC', () => {
  it('local_hooks_refresh 返回 local_hooks_update 快照并同步给已订阅客户端', async () => {
    const tmp = await makeTempDir();
    const socketPath = path.join(tmp, 'daemon.sock');

    const snapshot = makeSnapshot([makeHookItem()]);
    const onLocalHooksRefresh = vi.fn(async () => snapshot);

    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());
    await server.start({
      getSnapshot: () => [],
      getLocalHooksSnapshot: () => snapshot,
      onBeacon: () => undefined,
      onLocalHooksRefresh,
    });

    const requester = new UnixSocketClient({ socketPath, autoSubscribe: false, reconnect: false });
    const reqMessages: IpcServerMessage[] = [];
    requester.onMessage((msg) => reqMessages.push(msg));
    CLEANUPS.push(() => requester.close());
    await requester.connect();

    const subscriber = new UnixSocketClient({ socketPath, autoSubscribe: true, reconnect: false });
    const subMessages: IpcServerMessage[] = [];
    subscriber.onMessage((msg) => subMessages.push(msg));
    CLEANUPS.push(() => subscriber.close());
    await subscriber.connect();

    // Wait for initial snapshot + getLocalHooksSnapshot delivery on subscribe
    await waitFor(
      () =>
        subMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'local_hooks_update' }> =>
            m.type === 'local_hooks_update',
        ),
      'initial local_hooks_update on subscribe',
    );
    subMessages.length = 0;

    requester.send({ type: 'local_hooks_refresh' });

    const reqUpdate = await waitFor(
      () =>
        reqMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'local_hooks_update' }> =>
            m.type === 'local_hooks_update',
        ),
      'requester local_hooks_update',
    );
    expect(reqUpdate.snapshot).toEqual(snapshot);

    const reqAck = await waitFor(
      () =>
        reqMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'local_hooks_refresh',
        ),
      'local_hooks_refresh ack',
    );
    expect(reqAck.ok).toBe(true);

    const subBroadcast = await waitFor(
      () =>
        subMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'local_hooks_update' }> =>
            m.type === 'local_hooks_update',
        ),
      'subscriber broadcast local_hooks_update',
    );
    expect(subBroadcast.snapshot).toEqual(snapshot);
    expect(onLocalHooksRefresh).toHaveBeenCalledTimes(1);
  });

  it('local_hooks_mutate 对 mute / restore / uninstall 返回 local_hooks_mutate_result 并广播 local_hooks_update', async () => {
    const tmp = await makeTempDir();
    const socketPath = path.join(tmp, 'daemon.sock');

    let currentItems: LocalHookItem[] = [makeHookItem()];
    const onLocalHooksMutate = vi.fn(
      async ({
        hookId,
        action,
      }: {
        readonly hookId: string;
        readonly action: LocalHookMutationAction;
      }): Promise<LocalHookMutationResult> => {
        if (action === 'mute') {
          currentItems = currentItems.map((item) =>
            item.id === hookId ? { ...item, status: 'muted', mutedAt: 1_750_000_001_000 } : item,
          );
        } else if (action === 'restore') {
          currentItems = currentItems.map((item) =>
            item.id === hookId ? { ...item, status: 'active' } : item,
          );
        } else {
          currentItems = currentItems.filter((item) => item.id !== hookId);
        }
        return {
          ok: true,
          action,
          hookId,
          message: `已完成 ${action}`,
          snapshot: makeSnapshot(currentItems, 1_750_000_002_000),
        };
      },
    );

    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onLocalHooksMutate,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const clientMsgs: IpcServerMessage[] = [];
    client.onMessage((msg) => clientMsgs.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    const watcher = new UnixSocketClient({ socketPath, reconnect: false });
    const watcherMsgs: IpcServerMessage[] = [];
    watcher.onMessage((msg) => watcherMsgs.push(msg));
    CLEANUPS.push(() => watcher.close());
    await watcher.connect();

    await waitFor(
      () => clientMsgs.find((m) => m.type === 'snapshot') && watcherMsgs.find((m) => m.type === 'snapshot'),
      'both clients subscribed',
    );

    const actions: readonly LocalHookMutationAction[] = ['mute', 'restore', 'uninstall'];
    for (const action of actions) {
      clientMsgs.length = 0;
      watcherMsgs.length = 0;

      client.send({
        type: 'local_hooks_mutate',
        hookId: 'claude-code:user:stop-blocker',
        action,
      });

      const mutateResult = await waitFor(
        () =>
          clientMsgs.find(
            (m): m is Extract<IpcServerMessage, { type: 'local_hooks_mutate_result' }> =>
              m.type === 'local_hooks_mutate_result',
          ),
        `mutate_result for ${action}`,
      );
      expect(mutateResult.result.ok).toBe(true);
      expect(mutateResult.result.action).toBe(action);
      expect(mutateResult.result.hookId).toBe('claude-code:user:stop-blocker');

      const clientUpdate = await waitFor(
        () =>
          clientMsgs.find(
            (m): m is Extract<IpcServerMessage, { type: 'local_hooks_update' }> =>
              m.type === 'local_hooks_update',
          ),
        `client update for ${action}`,
      );
      const watcherUpdate = await waitFor(
        () =>
          watcherMsgs.find(
            (m): m is Extract<IpcServerMessage, { type: 'local_hooks_update' }> =>
              m.type === 'local_hooks_update',
          ),
        `watcher broadcast update for ${action}`,
      );
      expect(clientUpdate.snapshot).toEqual(mutateResult.result.snapshot);
      expect(watcherUpdate.snapshot).toEqual(mutateResult.result.snapshot);

      const ack = await waitFor(
        () =>
          clientMsgs.find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'local_hooks_mutate',
          ),
        `ack for ${action}`,
      );
      expect(ack.ok).toBe(true);
      expect(ack.message).toBe(`已完成 ${action}`);
    }

    expect(onLocalHooksMutate).toHaveBeenCalledTimes(3);
  });

  it('local_hooks_mutate 对空 hookId 或非法 action 返回 ack(ok: false) 校验错误', async () => {
    const tmp = await makeTempDir();
    const socketPath = path.join(tmp, 'daemon.sock');

    const onLocalHooksMutate = vi.fn();
    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onLocalHooksMutate,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    client.send({
      type: 'local_hooks_mutate',
      hookId: '   ',
      action: 'mute',
    });

    const emptyIdAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'local_hooks_mutate',
        ),
      'empty hookId ack',
    );
    expect(emptyIdAck.ok).toBe(false);
    expect(emptyIdAck.message).toContain('hookId');

    received.length = 0;
    client.send({
      type: 'local_hooks_mutate',
      hookId: 'claude-code:user:stop-blocker',
      action: 'delete_all',
    } as unknown as IpcClientMessage);

    const invalidActionAck = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'local_hooks_mutate',
        ),
      'invalid action ack',
    );
    expect(invalidActionAck.ok).toBe(false);
    expect(invalidActionAck.message).toContain('action');
    expect(onLocalHooksMutate).not.toHaveBeenCalled();
  });

  it('处理器未配置或抛异常时 fail-safe 返回 ack(ok: false) 且保持连接可用', async () => {
    const tmp = await makeTempDir();
    const socketPath1 = path.join(tmp, 'unconfigured.sock');
    const socketPath2 = path.join(tmp, 'throwing.sock');

    // 1. 未注册处理器
    const serverUnconfigured = new UnixSocketServer({ socketPath: socketPath1 });
    CLEANUPS.push(() => serverUnconfigured.stop());
    await serverUnconfigured.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
    });

    const client1 = new UnixSocketClient({ socketPath: socketPath1, reconnect: false });
    const msgs1: IpcServerMessage[] = [];
    client1.onMessage((msg) => msgs1.push(msg));
    CLEANUPS.push(() => client1.close());
    await client1.connect();

    client1.send({ type: 'local_hooks_refresh' });
    const unconfRefreshAck = await waitFor(
      () =>
        msgs1.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'local_hooks_refresh',
        ),
      'unconfigured refresh ack',
    );
    expect(unconfRefreshAck.ok).toBe(false);
    expect(unconfRefreshAck.message).toContain('未启用');

    client1.send({
      type: 'local_hooks_mutate',
      hookId: 'hook-1',
      action: 'mute',
    });
    const unconfMutateAck = await waitFor(
      () =>
        msgs1.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'local_hooks_mutate',
        ),
      'unconfigured mutate ack',
    );
    expect(unconfMutateAck.ok).toBe(false);

    // 2. 处理器抛异常
    const serverThrowing = new UnixSocketServer({ socketPath: socketPath2 });
    CLEANUPS.push(() => serverThrowing.stop());
    await serverThrowing.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onLocalHooksRefresh: async () => {
        throw new Error('disk read failure');
      },
      onLocalHooksMutate: async () => {
        throw new Error('permission denied');
      },
    });

    const client2 = new UnixSocketClient({ socketPath: socketPath2, reconnect: false });
    const msgs2: IpcServerMessage[] = [];
    client2.onMessage((msg) => msgs2.push(msg));
    CLEANUPS.push(() => client2.close());
    await client2.connect();

    client2.send({ type: 'local_hooks_refresh' });
    const throwRefreshAck = await waitFor(
      () =>
        msgs2.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'local_hooks_refresh',
        ),
      'throwing refresh ack',
    );
    expect(throwRefreshAck.ok).toBe(false);
    expect(throwRefreshAck.message).toContain('disk read failure');

    client2.send({
      type: 'local_hooks_mutate',
      hookId: 'hook-1',
      action: 'restore',
    });
    const throwMutateAck = await waitFor(
      () =>
        msgs2.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'local_hooks_mutate',
        ),
      'throwing mutate ack',
    );
    expect(throwMutateAck.ok).toBe(false);
    expect(throwMutateAck.message).toContain('permission denied');

    // 连接仍然存活，ping 应正常回复 pong
    client2.send({ type: 'ping' });
    const pong = await waitFor(
      () => msgs2.find((m) => m.type === 'pong'),
      'pong after errors',
    );
    expect(pong.type).toBe('pong');
  });

  it('透传 totalRejectedCount，并在 context_ablation_archive/restore 成功后向全部订阅方广播 context_ablation_snapshot', async () => {
    const tmp = await makeTempDir();
    const socketPath = path.join(tmp, 'daemon-sync.sock');

    const ablationSnapshot = {
      scannedAt: 1_750_000_000_000,
      windowDays: 30,
      scannedSessionsCount: 4,
      totalAssetsCount: 35,
      alwaysInPromptTokens: 1200,
      lazySkillIndexTokens: 300,
      duplicateGroups: [],
      assets: [],
      archivedAssets: [],
    };
    const workbenchSnapshot = {
      candidates: [],
      rejectedCandidates: [],
      totalRejectedCount: 42,
      distillPolicy: {
        strictness: 'balanced' as const,
        autoDeliveryContractsEnabled: false,
        idleJudgeBudgetPerDay: 20,
      },
      legacyAuditFindings: [],
      idleBudgetStatus: {
        dailyLimit: 20,
        usedToday: 0,
        remainingToday: 20,
        pendingSemanticCount: 0,
      },
      livePrompts: [],
      unreadCandidateCount: 0,
      generatedAt: 1_750_000_000_000,
    };

    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());
    await server.start({
      getSnapshot: () => [],
      getAssetCandidates: () => [],
      getAssetWorkbenchSnapshot: () => workbenchSnapshot as never,
      onBeacon: () => undefined,
      onContextAblationArchive: async ({ assetId }) => ({
        ok: true,
        action: 'archive',
        assetId,
        snapshot: ablationSnapshot as never,
      }),
      onContextAblationRestore: async ({ assetId }) => ({
        ok: true,
        action: 'restore',
        assetId,
        snapshot: ablationSnapshot as never,
      }),
    });

    const requester = new UnixSocketClient({ socketPath, autoSubscribe: false, reconnect: false });
    const reqMessages: IpcServerMessage[] = [];
    requester.onMessage((msg) => reqMessages.push(msg));
    CLEANUPS.push(() => requester.close());
    await requester.connect();

    const subscriber = new UnixSocketClient({ socketPath, autoSubscribe: true, reconnect: false });
    const subMessages: IpcServerMessage[] = [];
    subscriber.onMessage((msg) => subMessages.push(msg));
    CLEANUPS.push(() => subscriber.close());
    await subscriber.connect();

    const initialCandidates = await waitFor(
      () =>
        subMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update',
        ),
      'initial asset_candidates_update with totalRejectedCount',
    );
    expect(initialCandidates.totalRejectedCount).toBe(42);
    subMessages.length = 0;

    requester.send({
      type: 'context_ablation_archive',
      requestId: 'req-arch-1',
      assetId: 'skill-zombie-1',
    });

    const archiveResult = await waitFor(
      () =>
        reqMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'context_ablation_action_result' }> =>
            m.type === 'context_ablation_action_result' && m.requestId === 'req-arch-1',
        ),
      'archive action result',
    );
    expect(archiveResult.ok).toBe(true);

    const subArchiveSnap = await waitFor(
      () =>
        subMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'context_ablation_snapshot' }> =>
            m.type === 'context_ablation_snapshot' && m.ok,
        ),
      'subscriber broadcast context_ablation_snapshot after archive',
    );
    expect(subArchiveSnap.snapshot?.totalAssetsCount).toBe(35);

    subMessages.length = 0;
    requester.send({
      type: 'context_ablation_restore',
      requestId: 'req-rest-1',
      assetId: 'skill-zombie-1',
    });

    const restoreResult = await waitFor(
      () =>
        reqMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'context_ablation_action_result' }> =>
            m.type === 'context_ablation_action_result' && m.requestId === 'req-rest-1',
        ),
      'restore action result',
    );
    expect(restoreResult.ok).toBe(true);

    const subRestoreSnap = await waitFor(
      () =>
        subMessages.find(
          (m): m is Extract<IpcServerMessage, { type: 'context_ablation_snapshot' }> =>
            m.type === 'context_ablation_snapshot' && m.ok,
        ),
      'subscriber broadcast context_ablation_snapshot after restore',
    );
    expect(subRestoreSnap.snapshot?.totalAssetsCount).toBe(35);
  });
});
