import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import {
  CostWorkshopService,
  type CostAuditReportPayload,
} from '../src/adapters/smartflow/cost-workshop.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  CostAuditSnapshot,
  IpcServerMessage,
  LiveFactsBatch,
  LiveIngestionPort,
} from '../src/ports/index.js';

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

async function makeTempDir(prefix = 'vigil-cost-workshop-'): Promise<string> {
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

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeReport(overrides?: Partial<CostAuditReportPayload>): CostAuditReportPayload {
  return {
    generatedAt: 1_736_000_123_000,
    days: 7,
    sinceMs: 1_735_395_323_000,
    totals: {
      taskCount: 4,
      sessionCount: 2,
      subagentCallCount: 3,
      burnInput: 12_000,
      burnOutput: 3_400,
      cacheRead: 80_000,
      cacheWrite: 15_000,
      subagentBurnTokens: 4_200,
      estimatedWastedBurnTokens: 3_100,
      wasteRatio: 0.2,
      costUsd: 0.42,
    },
    byAgent: [
      {
        agent: 'claude',
        taskCount: 3,
        subagentCallCount: 2,
        burnInput: 9_000,
        burnOutput: 2_600,
        cacheRead: 60_000,
        cacheWrite: 10_000,
        estimatedWastedBurnTokens: 2_500,
      },
    ],
    behaviorInsights: [
      {
        id: 'insight-1',
        kind: 'giant_tool_snowball',
        severity: 'high',
        title: '大工具结果滚雪球',
        evidence: '2 个任务单次工具返回超过 40KB',
        suggestion: '使用分页读取或 grep 过滤',
        affectedTaskCount: 2,
        estimatedSaveableBurnTokens: 2_000,
        actionKind: 'habit_tip',
        sampleTaskIds: ['task-1'],
      },
    ],
    topTasks: [
      {
        taskId: 'task-1',
        sessionId: 'claude:s1',
        agent: 'claude',
        projectKey: 'agentBuild',
        intentTitle: '修复构建错误',
        startedAt: 1_736_000_000_000,
        endedAt: 1_736_000_060_000,
        durationMs: 60_000,
        scale: 'M',
        mutatedFiles: 3,
        verifiedPass: true,
        turnCount: 6,
        mainBurnInput: 6_000,
        mainBurnOutput: 1_500,
        mainCacheRead: 40_000,
        mainCacheWrite: 8_000,
        totalBurnInput: 9_000,
        totalBurnOutput: 2_200,
        totalCacheRead: 50_000,
        totalCacheWrite: 9_000,
        costUsd: 0.25,
        subagents: [],
        subagentBurnTokens: 3_700,
        failedSubagentCount: 0,
        duplicateReadCount: 1,
        estimatedWastedBurnTokens: 1_800,
        wasteRatio: 0.16,
        findings: [],
        topTools: [{ tool: 'read_file', calls: 5, avgBurnPerCall: 400, totalResultBytes: 12_000 }],
        turnTimeline: [],
      },
    ],
    ...overrides,
  };
}

class NoopIngestion implements LiveIngestionPort {
  async start(_onBatch: (batch: LiveFactsBatch) => void): Promise<void> {}
  async stop(): Promise<void> {}
}

describe('CostWorkshopService & Cost Audit IPC', () => {
  it('状态流转 idle -> analyzing -> ready，且 analyzing 期间保留上一次数据', async () => {
    const snapshots: CostAuditSnapshot[] = [];
    const d1 = createDeferred<CostAuditReportPayload>();
    const d2 = createDeferred<CostAuditReportPayload>();
    let callCount = 0;

    const service = new CostWorkshopService({
      onSnapshotChange: (snap) => snapshots.push(snap),
      runAuditOverride: async () => {
        callCount += 1;
        return callCount === 1 ? d1.promise : d2.promise;
      },
    });

    const initial = service.getSnapshot();
    expect(initial.status).toBe('idle');
    expect(initial.days).toBe(7);
    expect(initial.totals.taskCount).toBe(0);
    expect(initial.topTasks).toEqual([]);

    const p1 = service.refresh({ days: 7, sync: false });
    expect(service.getSnapshot().status).toBe('analyzing');
    expect(snapshots.map((s) => s.status)).toEqual(['analyzing']);

    const report1 = makeReport();
    d1.resolve(report1);
    const ready1 = await p1;
    expect(ready1.status).toBe('ready');
    expect(ready1.totals.taskCount).toBe(4);
    expect(ready1.topTasks).toHaveLength(1);
    expect(snapshots.map((s) => s.status)).toEqual(['analyzing', 'ready']);

    // 第二次刷新切换 days=14 时，analyzing 态应保留上一次的 totals 和 topTasks，避免 UI 闪烁白屏
    const p2 = service.refresh({ days: 14, sync: true });
    const analyzing2 = service.getSnapshot();
    expect(analyzing2.status).toBe('analyzing');
    expect(analyzing2.days).toBe(14);
    expect(analyzing2.totals.taskCount).toBe(4);
    expect(analyzing2.topTasks).toHaveLength(1);

    d2.resolve(
      makeReport({
        days: 14,
        totals: { ...report1.totals, taskCount: 9 },
      }),
    );
    const ready2 = await p2;
    expect(ready2.status).toBe('ready');
    expect(ready2.days).toBe(14);
    expect(ready2.totals.taskCount).toBe(9);
  });

  it('同参数并发 refresh 复用单飞 Promise；切换 days 丢弃旧代际响应与旧错误', async () => {
    const snapshots: CostAuditSnapshot[] = [];
    const calls: Array<{ days: number; sync: boolean }> = [];
    const deferreds = new Map<number, ReturnType<typeof createDeferred<CostAuditReportPayload>>>();

    const service = new CostWorkshopService({
      onSnapshotChange: (snap) => snapshots.push(snap),
      runAuditOverride: async (days, sync) => {
        calls.push({ days, sync });
        const d = createDeferred<CostAuditReportPayload>();
        deferreds.set(days, d);
        return d.promise;
      },
    });

    // 1. 同参数单飞复用
    const p7a = service.refresh({ days: 7, sync: false });
    const p7b = service.refresh({ days: 7, sync: false });
    expect(p7a).toBe(p7b);
    expect(calls).toEqual([{ days: 7, sync: false }]);

    // 2. 切换 days=30：旧代际 days=7 即使晚到或报错也不应覆盖 days=30 的结果
    const p30 = service.refresh({ days: 30, sync: false });
    expect(calls).toEqual([
      { days: 7, sync: false },
      { days: 30, sync: false },
    ]);

    const d30 = deferreds.get(30)!;
    d30.resolve(
      makeReport({
        days: 30,
        generatedAt: 1_736_000_999_000,
        totals: { ...makeReport().totals, taskCount: 30 },
      }),
    );
    await p30;
    expect(service.getSnapshot().status).toBe('ready');
    expect(service.getSnapshot().days).toBe(30);
    expect(service.getSnapshot().totals.taskCount).toBe(30);

    // 旧代际 days=7 晚到 reject：应被静默丢弃
    const d7 = deferreds.get(7)!;
    d7.reject(new Error('stale failure'));
    await p7a;

    expect(service.getSnapshot().status).toBe('ready');
    expect(service.getSnapshot().days).toBe(30);
    expect(service.getSnapshot().errorMessage).toBeUndefined();
    expect(snapshots.at(-1)?.status).toBe('ready');
    expect(snapshots.at(-1)?.days).toBe(30);
  });

  it('异常降级为 error 态并填充 errorMessage，days 越界自动限幅 1..90', async () => {
    const snapshots: CostAuditSnapshot[] = [];
    const observedDays: number[] = [];

    const service = new CostWorkshopService({
      now: () => 1_736_000_555_000,
      onSnapshotChange: (snap) => snapshots.push(snap),
      runAuditOverride: async (days) => {
        observedDays.push(days);
        throw new Error('trace.db 损坏');
      },
    });

    const errSnap = await service.refresh({ days: 365 });
    expect(observedDays).toEqual([90]);
    expect(errSnap.status).toBe('error');
    expect(errSnap.days).toBe(90);
    expect(errSnap.updatedAt).toBe(1_736_000_555_000);
    expect(errSnap.errorMessage).toContain('trace.db 损坏');
    expect(snapshots.map((s) => s.status)).toEqual(['analyzing', 'error']);

    // 非法 days（负数/NaN）回落 defaultDays=7
    const errSnap2 = await service.refresh({ days: -5 });
    expect(observedDays).toEqual([90, 7]);
    expect(errSnap2.days).toBe(7);
  });

  it('真实 execFile 异步执行自定义 CLI 脚本并解析 JSON 参数', async () => {
    const tmp = await makeTempDir();
    const fakeCli = path.join(tmp, 'fake-smartflow-cli.mjs');
    const fakeDb = path.join(tmp, 'trace.db');
    const report = makeReport({ days: 14 });
    await writeFile(
      fakeCli,
      `const args = process.argv.slice(2);
if (!args.includes('cost-audit') || !args.includes('--json') || !args.includes('--sync')) {
  console.error('missing flags: ' + JSON.stringify(args));
  process.exit(2);
}
console.log(JSON.stringify(${JSON.stringify(report)}));
`,
      'utf8',
    );

    const service = new CostWorkshopService({
      cliPath: fakeCli,
      dbPath: fakeDb,
    });

    const snap = await service.refresh({ days: 14, sync: true });
    expect(snap.status).toBe('ready');
    expect(snap.days).toBe(14);
    expect(snap.totals.taskCount).toBe(4);
    expect(snap.topTasks[0]?.taskId).toBe('task-1');
  });

  it('UnixSocketServer 正确解析并分发 cost_audit_refresh（含非法字段过滤）与广播 cost_audit_snapshot', async () => {
    const tmp = await makeTempDir('vigil-cost-ipc-');
    const socketPath = path.join(tmp, 'daemon.sock');

    const initialCostSnap: CostAuditSnapshot = {
      status: 'idle',
      days: 7,
      updatedAt: 0,
      totals: {
        taskCount: 0,
        sessionCount: 0,
        subagentCallCount: 0,
        burnInput: 0,
        burnOutput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        subagentBurnTokens: 0,
        estimatedWastedBurnTokens: 0,
        wasteRatio: 0,
      },
      byAgent: [],
      behaviorInsights: [],
      topTasks: [],
    };

    const refreshCalls: Array<{ days?: number; sync?: boolean }> = [];
    const server = new UnixSocketServer({ socketPath });
    CLEANUPS.push(() => server.stop());

    await server.start({
      getSnapshot: () => [],
      getCostAuditSnapshot: () => initialCostSnap,
      onBeacon: () => undefined,
      onCostAuditRefresh: (days, sync) => {
        refreshCalls.push({ days, sync });
      },
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    // 握手订阅后应立即收到初始 cost_audit_snapshot
    const initialMsg = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'cost_audit_snapshot' }> =>
            m.type === 'cost_audit_snapshot',
        ),
      'initial cost_audit_snapshot',
    );
    expect(initialMsg.snapshot.status).toBe('idle');

    // 1. 合法参数
    client.send({ type: 'cost_audit_refresh', days: 14, sync: true });
    await waitFor(() => refreshCalls.length >= 1, 'valid cost_audit_refresh');
    expect(refreshCalls[0]).toEqual({ days: 14, sync: true });

    // 2. 非法字段过滤：days <= 0 / 字符串，sync 非布尔均应过滤为 undefined
    client.send({
      type: 'cost_audit_refresh',
      days: -3 as unknown as number,
      sync: 'yes' as unknown as boolean,
    });
    await waitFor(() => refreshCalls.length >= 2, 'filtered cost_audit_refresh');
    expect(refreshCalls[1]).toEqual({ days: undefined, sync: undefined });

    // 3. 广播 cost_audit_snapshot
    const readySnap: CostAuditSnapshot = {
      ...initialCostSnap,
      status: 'ready',
      days: 14,
      updatedAt: 1_736_000_123_000,
      totals: makeReport().totals,
    };
    server.broadcast({ type: 'cost_audit_snapshot', snapshot: readySnap });

    const pushed = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'cost_audit_snapshot' }> =>
            m.type === 'cost_audit_snapshot' && m.snapshot.status === 'ready',
        ),
      'broadcast cost_audit_snapshot ready',
    );
    expect(pushed.snapshot.days).toBe(14);
    expect(pushed.snapshot.totals.taskCount).toBe(4);
  });

  it('LiveDaemon + UnixSocketServer + CostWorkshopService 握手自动首刷与客户端手动刷新端到端贯通', async () => {
    const tmp = await makeTempDir('vigil-cost-daemon-');
    const socketPath = path.join(tmp, 'daemon.sock');

    const runSpy = vi.fn(async (days: number, _sync: boolean) =>
      makeReport({
        days,
        totals: { ...makeReport().totals, taskCount: days * 2 },
      }),
    );

    const server = new UnixSocketServer({ socketPath });
    const costWorkshop = new CostWorkshopService({
      runAuditOverride: runSpy,
    });

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: server,
      diagnoser: { name: 'noop', diagnose: async () => { throw new Error('unused'); } },
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: tmp,
      vigilRoot: path.join(tmp, '.vigil'),
      costWorkshop,
    });
    CLEANUPS.push(() => daemon.stop());
    await daemon.start();

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    CLEANUPS.push(() => client.close());
    await client.connect();

    // 握手时当前为 idle：立即下发 idle 快照并自动异步触发 refresh({ days: 7, sync: false })
    const ready7 = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'cost_audit_snapshot' }> =>
            m.type === 'cost_audit_snapshot' && m.snapshot.status === 'ready',
        ),
      'auto initial cost_audit_snapshot ready',
    );
    expect(ready7.snapshot.days).toBe(7);
    expect(ready7.snapshot.totals.taskCount).toBe(14);
    expect(runSpy).toHaveBeenCalledWith(7, false);

    // 客户端请求切换 days=30 & sync=true
    client.send({ type: 'cost_audit_refresh', days: 30, sync: true });
    const ready30 = await waitFor(
      () =>
        received.find(
          (m): m is Extract<IpcServerMessage, { type: 'cost_audit_snapshot' }> =>
            m.type === 'cost_audit_snapshot' &&
            m.snapshot.status === 'ready' &&
            m.snapshot.days === 30,
        ),
      'manual cost_audit_refresh ready',
    );
    expect(ready30.snapshot.totals.taskCount).toBe(60);
    expect(runSpy).toHaveBeenLastCalledWith(30, true);
  });
});
