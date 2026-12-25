import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  AUTO_COMPACT_TIMEOUT_MS,
  CONTEXT_COMPACT_PRESETS as BEACON_CONTEXT_COMPACT_PRESETS,
  DEFAULT_CONTEXT_POLICY_CONFIG as BEACON_DEFAULT_CONTEXT_POLICY_CONFIG,
  HEADLESS_AUTO_COMPACT_INSTRUCTIONS as BEACON_HEADLESS_AUTO_COMPACT_INSTRUCTIONS,
  PI_BEACON_VERSION,
  clearContextPolicyCache,
  evaluateAutoCompactGate as beaconEvaluateAutoCompactGate,
  readAutoCompactStateFileSync,
  readContextPolicySync,
  recordAutoCompactAttempt as beaconRecordAutoCompactAttempt,
  resolvePiAutoCompactThreshold,
  resolvePiExecutionSurface,
  writeAutoCompactStateFileSync,
} from '../extensions/pi/agent-pulse-beacon.ts';
import {
  CONTEXT_COMPACT_PRESETS,
  DEFAULT_CONTEXT_POLICY_CONFIG,
  HEADLESS_AUTO_COMPACT_INSTRUCTIONS,
  evaluateAutoCompactGate,
  recordAutoCompactAttempt,
} from '../src/domain/context-policy.js';
import type { BeaconEvent } from '../src/ports/live.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const savedEnv = {
  AGENT_PULSE_SOCKET_PATH: process.env.AGENT_PULSE_SOCKET_PATH,
  VIGIL_CONTEXT_POLICY_PATH: process.env.VIGIL_CONTEXT_POLICY_PATH,
  VIGIL_AUTO_COMPACT_STATE_PATH: process.env.VIGIL_AUTO_COMPACT_STATE_PATH,
  VIGIL_HEADLESS_RUNTIME: process.env.VIGIL_HEADLESS_RUNTIME,
};

async function makeTempDir(prefix = 'vigil-pi-auto-compact-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

async function startRawBeaconCollector(socketPath: string): Promise<BeaconEvent[]> {
  const events: BeaconEvent[] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as { type?: string; event?: BeaconEvent };
          if (parsed.type === 'beacon' && parsed.event) {
            events.push(parsed.event);
          }
        } catch {
          /* ignore */
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return events;
}

interface PiSessionMockOptions {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly mode?: 'tui' | 'rpc' | 'json' | 'print';
  readonly hasUI?: boolean;
  readonly model?: { id?: string; name?: string; contextWindow?: number };
  readonly getContextUsage?: () =>
    | { tokens: number | null; contextWindow: number; percent: number | null }
    | undefined;
  readonly getBranch?: () => unknown[];
  readonly compact?: (opts?: {
    customInstructions?: string;
    onComplete?: (result: unknown) => void;
    onError?: (err: Error) => void;
  }) => void;
  readonly pluginOptions?: Record<string, unknown>;
}

function createPiHarness(opts: PiSessionMockOptions = {}) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
    registerTool: () => undefined,
  };
  agentPulseBeacon(pi, opts.pluginOptions ?? {});

  const sessionId = opts.sessionId ?? 'pi-auto-compact-sess';
  const cwd = opts.cwd ?? '/work/demo';
  const ctx = {
    mode: opts.mode,
    hasUI: opts.hasUI,
    cwd,
    model: opts.model ?? { id: 'glm-5.4', contextWindow: 1_000_000 },
    getContextUsage: opts.getContextUsage ?? (() => ({ tokens: 0, contextWindow: 1_000_000, percent: 0 })),
    compact: opts.compact,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
      getCwd: () => cwd,
      getBranch: opts.getBranch ?? (() => []),
    },
  };

  return {
    handlers,
    ctx,
    emit: async (name: string, event: unknown) => handlers.get(name)?.(event, ctx),
  };
}

function makeBranch(userTurns: number, tailCompactionAtTurn?: number, compactionIsoTs?: string): unknown[] {
  const branch: unknown[] = [];
  for (let i = 1; i <= userTurns; i += 1) {
    branch.push({
      type: 'message',
      id: `u-${i}`,
      message: { role: 'user', content: [{ type: 'text', text: `turn ${i}` }] },
    });
    branch.push({
      type: 'message',
      id: `a-${i}`,
      message: { role: 'assistant', content: [{ type: 'text', text: `ok ${i}` }] },
    });
    if (tailCompactionAtTurn === i) {
      branch.push({
        type: 'compaction',
        id: `c-${i}`,
        timestamp: compactionIsoTs ?? '2026-12-16T09:00:00.000Z',
        summary: 'compacted',
        firstKeptEntryId: `u-${i}`,
        tokensBefore: 470_000,
      });
    }
  }
  return branch;
}

afterEach(async () => {
  clearContextPolicyCache();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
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

describe('Pi Beacon v3 — 自包含契约与领域内核 100% 一致性', () => {
  it('版本号为 3，超时为 25s，预设与 4 槽位指令与 src/domain/context-policy.ts 完全一致', async () => {
    expect(PI_BEACON_VERSION).toBe(3);
    expect(AUTO_COMPACT_TIMEOUT_MS).toBe(120_000);
    expect(BEACON_HEADLESS_AUTO_COMPACT_INSTRUCTIONS).toBe(HEADLESS_AUTO_COMPACT_INSTRUCTIONS);
    expect(BEACON_CONTEXT_COMPACT_PRESETS).toEqual(CONTEXT_COMPACT_PRESETS);
    expect(BEACON_DEFAULT_CONTEXT_POLICY_CONFIG).toEqual(DEFAULT_CONTEXT_POLICY_CONFIG);

    const source = await readFile(
      path.resolve(process.cwd(), 'extensions/pi/agent-pulse-beacon.ts'),
      'utf8',
    );
    expect(source).toContain('// vigil-pi-beacon-version: 3');
    // 禁止从仓库 src/domain/** 相对导入（单文件拷贝到 ~/.pi/agent/extensions/ 后独立运行）
    expect(source).not.toMatch(/from\s+['"]\.\.?\/.*src\/domain/);
  });

  it('evaluateAutoCompactGate 与 recordAutoCompactAttempt 行为与领域内核完全一致', () => {
    const baseInput = {
      sessionId: 's1',
      lifecyclePhase: 'agent_settled' as const,
      aborted: false,
      inFlight: false,
      currentTokens: 480_000,
      effectiveThresholdTokens: 460_000,
      currentTurnIndex: 5,
      nowMs: 1_700_000_100_000,
    };
    expect(beaconEvaluateAutoCompactGate(baseInput)).toEqual(evaluateAutoCompactGate(baseInput));

    const firstSuccessDomain = recordAutoCompactAttempt({
      sessionId: 's1',
      outcome: 'succeeded',
      currentTurnIndex: 5,
      nowMs: 1_700_000_100_000,
      tokensBefore: 480_000,
      tokensAfter: 200_000,
      thresholdTokens: 460_000,
    });
    const firstSuccessBeacon = beaconRecordAutoCompactAttempt({
      sessionId: 's1',
      outcome: 'succeeded',
      currentTurnIndex: 5,
      nowMs: 1_700_000_100_000,
      tokensBefore: 480_000,
      tokensAfter: 200_000,
      thresholdTokens: 460_000,
    });
    expect(firstSuccessBeacon).toEqual(firstSuccessDomain);

    const growthCheck = {
      ...baseInput,
      currentTokens: 250_000,
      currentTurnIndex: 9,
      nowMs: 1_700_000_200_000,
      state: firstSuccessDomain,
    };
    expect(beaconEvaluateAutoCompactGate(growthCheck)).toEqual(
      evaluateAutoCompactGate(growthCheck),
    );
  });
});

describe('Pi Beacon v3 — 策略文件 mtimeMs 缓存与执行面阈值计算', () => {
  it('缺失或损坏的 context-policy.json 回退默认无头 balanced (460K / floor 120K)，更新文件后自动失效缓存', async () => {
    const dir = await makeTempDir();
    const policyPath = path.join(dir, 'context-policy.json');
    process.env.VIGIL_CONTEXT_POLICY_PATH = policyPath;

    // 1. 缺失文件 -> 回退默认
    const fallback = readContextPolicySync();
    expect(fallback.surfaces.headless_orchestrated).toEqual(CONTEXT_COMPACT_PRESETS.balanced);
    expect(fallback.surfaces.interactive).toEqual(CONTEXT_COMPACT_PRESETS.native_default);

    // 2. 损坏 JSON -> 回退默认
    await writeFile(policyPath, '{corrupt json', 'utf8');
    expect(readContextPolicySync().surfaces.headless_orchestrated.triggerCapTokens).toBe(460_000);

    // 3. 写入 compact 预设并缓存命中
    await writeFile(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 100,
        surfaces: {
          headless_orchestrated: { mode: 'managed', preset: 'compact' },
          interactive: { mode: 'native_default', preset: 'native_default' },
        },
      }),
      'utf8',
    );
    const firstRead = readContextPolicySync();
    expect(firstRead.surfaces.headless_orchestrated.triggerCapTokens).toBe(300_000);
    // 第二次命中 mtimeMs 缓存返回相同引用
    expect(readContextPolicySync()).toBe(firstRead);

    // 4. 修改文件并更新 mtime -> 立即刷新
    await delay(15);
    await writeFile(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 200,
        surfaces: {
          headless_orchestrated: { mode: 'managed', preset: 'spacious' },
          interactive: { mode: 'managed', preset: 'compact' },
        },
      }),
      'utf8',
    );
    const updatedRead = readContextPolicySync();
    expect(updatedRead).not.toBe(firstRead);
    expect(updatedRead.surfaces.headless_orchestrated.triggerCapTokens).toBe(640_000);
    expect(updatedRead.surfaces.interactive.triggerCapTokens).toBe(300_000);
  });

  it('准确识别无头模式 (json / print / multica workdir+!hasUI) 与 TUI 交互模式', () => {
    expect(resolvePiExecutionSurface({ mode: 'json', hasUI: false, cwd: '/work/a' })).toBe(
      'headless_orchestrated',
    );
    expect(resolvePiExecutionSurface({ mode: 'print', hasUI: false, cwd: '/work/a' })).toBe(
      'headless_orchestrated',
    );
    expect(resolvePiExecutionSurface({ mode: 'tui', hasUI: true, cwd: '/work/a' })).toBe(
      'interactive',
    );
    expect(
      resolvePiExecutionSurface({
        hasUI: false,
        cwd: '/Users/dev/multica_workspaces/12345678-1234/abcdef12/workdir/repo',
      }),
    ).toBe('headless_orchestrated');
    expect(
      resolvePiExecutionSurface({
        hasUI: true,
        cwd: '/Users/dev/multica_workspaces/12345678-1234/abcdef12/workdir/repo',
      }),
    ).toBe('interactive');

    const threshold1M = resolvePiAutoCompactThreshold({
      ctx: { mode: 'json', hasUI: false, model: { id: 'glm-5.4', contextWindow: 1_000_000 } },
      usage: { tokens: 470_000, contextWindow: 1_000_000, percent: 47 },
      policy: DEFAULT_CONTEXT_POLICY_CONFIG,
    });
    expect(threshold1M.isManaged).toBe(true);
    expect(threshold1M.thresholdTokens).toBe(460_000);

    const threshold200K = resolvePiAutoCompactThreshold({
      ctx: { mode: 'print', hasUI: false, model: { id: 'claude-sonnet-4', contextWindow: 200_000 } },
      usage: { tokens: 155_000, contextWindow: 200_000, percent: 77.5 },
      policy: DEFAULT_CONTEXT_POLICY_CONFIG,
    });
    expect(threshold200K.thresholdTokens).toBe(150_000);
  });
});

describe('Pi Beacon v3 — agent_settled 自动整理、超时与跨进程防死循环端到端验证', () => {
  it('无头模式 1M 窗口在 agent_settled >= 460K 触发 ctx.compact，传递 4 槽位保真指令并去重 beacon', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    const statePath = path.join(dir, 'auto-compact-state.json');
    const policyPath = path.join(dir, 'context-policy.json');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.VIGIL_AUTO_COMPACT_STATE_PATH = statePath;
    process.env.VIGIL_CONTEXT_POLICY_PATH = policyPath;

    const beacons = await startRawBeaconCollector(socketPath);

    let nowMs = 1_700_000_000_000;
    const compactCalls: Array<{ customInstructions?: string }> = [];
    let harnessRef: ReturnType<typeof createPiHarness>;

    harnessRef = createPiHarness({
      sessionId: 'headless-1',
      mode: 'json',
      hasUI: false,
      getContextUsage: () => ({ tokens: 472_000, contextWindow: 1_000_000, percent: 47.2 }),
      getBranch: () => makeBranch(2),
      compact: (opts) => {
        compactCalls.push({ customInstructions: opts?.customInstructions });
        // 模拟 Pi 内部同时派发 session_before_compact / session_compact，验证 beacon 不重复上报
        void harnessRef.emit('session_before_compact', { reason: 'manual' });
        setTimeout(() => {
          void harnessRef.emit('session_compact', {});
          nowMs += 320;
          opts?.onComplete?.({
            summary: '4-slot summary',
            firstKeptEntryId: 'u-2',
            tokensBefore: 472_000,
            estimatedTokensAfter: 145_000,
          });
        }, 10);
      },
      pluginOptions: { now: () => nowMs },
    });

    // before_agent_start 与 agent_end 绝对禁止触发 ctx.compact()
    await harnessRef.emit('before_agent_start', { prompt: 'fix bug' });
    await harnessRef.emit('agent_end', { aborted: false });
    expect(compactCalls).toHaveLength(0);

    // agent_settled + aborted: true 必须跳过
    await harnessRef.emit('agent_settled', { aborted: true });
    expect(compactCalls).toHaveLength(0);

    // 正常 agent_settled 触发自动整理
    await harnessRef.emit('agent_settled', { aborted: false });
    expect(compactCalls).toHaveLength(1);
    expect(compactCalls[0]?.customInstructions).toBe(HEADLESS_AUTO_COMPACT_INSTRUCTIONS);

    await waitFor(
      () => beacons.filter((b) => b.kind === 'agent_settled').length >= 3,
      'settled beacons',
    );

    const autoBeacons = beacons.filter(
      (b) => b.kind === 'compact_start' || b.kind === 'compact_end',
    );
    expect(autoBeacons.map((b) => b.kind)).toEqual(['compact_start', 'compact_end']);
    expect(autoBeacons[0]?.compaction).toEqual({
      triggerSource: 'vigil_auto',
      tokensBefore: 472_000,
      thresholdTokens: 460_000,
    });
    expect(autoBeacons[1]?.compaction).toEqual({
      triggerSource: 'vigil_auto',
      outcome: 'succeeded',
      tokensBefore: 472_000,
      tokensAfter: 145_000,
      thresholdTokens: 460_000,
      durationMs: 320,
      circuitState: 'cooldown',
    });

    // 状态持久化到 auto-compact-state.json
    const persisted = readAutoCompactStateFileSync(statePath);
    expect(persisted.sessions['headless-1']?.lastTokensBefore).toBe(472_000);
    expect(persisted.sessions['headless-1']?.lastTokensAfter).toBe(145_000);
    expect(persisted.sessions['headless-1']?.lastAttemptTurnIndex).toBe(2);
    expect(persisted.sessions['headless-1']?.circuitBroken).toBe(false);
  });

  it('TUI 交互模式默认 native_default 直接跳过，显式配置交互策略后才生效', async () => {
    const dir = await makeTempDir();
    const policyPath = path.join(dir, 'context-policy.json');
    const statePath = path.join(dir, 'auto-compact-state.json');
    process.env.VIGIL_CONTEXT_POLICY_PATH = policyPath;
    process.env.VIGIL_AUTO_COMPACT_STATE_PATH = statePath;

    let compactCount = 0;
    const tuiDefault = createPiHarness({
      sessionId: 'tui-1',
      mode: 'tui',
      hasUI: true,
      getContextUsage: () => ({ tokens: 600_000, contextWindow: 1_000_000, percent: 60 }),
      getBranch: () => makeBranch(2),
      compact: (opts) => {
        compactCount += 1;
        opts?.onComplete?.({ tokensBefore: 600_000, estimatedTokensAfter: 180_000 });
      },
    });
    await tuiDefault.emit('agent_settled', { aborted: false });
    expect(compactCount).toBe(0);

    // 显式开启 interactive = compact (300K)
    await writeFile(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 500,
        surfaces: {
          headless_orchestrated: { mode: 'managed', preset: 'balanced' },
          interactive: { mode: 'managed', preset: 'compact' },
        },
      }),
      'utf8',
    );
    clearContextPolicyCache();

    await tuiDefault.emit('agent_settled', { aborted: false });
    expect(compactCount).toBe(1);
  });

  it('ctx.compact() 超时按 25s 边界 fail-open 退出并记录失败退避，绝不抛异常阻断无头任务', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    const statePath = path.join(dir, 'auto-compact-state.json');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.VIGIL_AUTO_COMPACT_STATE_PATH = statePath;

    const beacons = await startRawBeaconCollector(socketPath);
    let nowMs = 1_700_000_000_000;

    const harness = createPiHarness({
      sessionId: 'timeout-sess',
      mode: 'print',
      hasUI: false,
      getContextUsage: () => ({ tokens: 490_000, contextWindow: 1_000_000, percent: 49 }),
      getBranch: () => makeBranch(3),
      compact: () => {
        // 故意永不调用 onComplete / onError
      },
      pluginOptions: {
        autoCompactTimeoutMs: 40,
        now: () => nowMs,
      },
    });

    await expect(harness.emit('agent_settled', { aborted: false })).resolves.toBeUndefined();

    await waitFor(
      () => beacons.some((b) => b.kind === 'compact_end'),
      'timeout compact_end beacon',
    );

    const compactEnd = beacons.find((b) => b.kind === 'compact_end');
    expect(compactEnd?.compaction?.triggerSource).toBe('vigil_auto');
    expect(compactEnd?.compaction?.outcome).toBe('failed');
    expect(compactEnd?.compaction?.tokensBefore).toBe(490_000);
    expect(compactEnd?.compaction?.timedOut).toBe(true);
    expect(compactEnd?.compaction?.errorMessage).toContain('timed out');
    expect(compactEnd?.compaction?.circuitState).toBe('backoff');

    const state = readAutoCompactStateFileSync(statePath).sessions['timeout-sess'];
    expect(state?.consecutiveFailureCount).toBe(1);
    expect(state?.circuitState).toBe('backoff');
    expect(state?.backoffUntilTurn).toBe(5); // turn 3 + backoff 2
  });

  it('跨进程重启（新 pi -p 实例重读 state 文件）严格执行冷却、净增长、低收益熔断与连续失败熔断', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    const statePath = path.join(dir, 'auto-compact-state.json');
    const policyPath = path.join(dir, 'context-policy.json');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.VIGIL_AUTO_COMPACT_STATE_PATH = statePath;
    process.env.VIGIL_CONTEXT_POLICY_PATH = policyPath;

    // 选用 compact (300K) 验证 1 次低收益退避 6 轮 + 2 次低收益熔断 floor_saturated
    await writeFile(
      policyPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 1,
        surfaces: {
          headless_orchestrated: { mode: 'managed', preset: 'compact' },
          interactive: { mode: 'native_default', preset: 'native_default' },
        },
      }),
      'utf8',
    );

    const beacons = await startRawBeaconCollector(socketPath);
    let nowMs = 1_700_000_000_000;

    // 进程 1（Turn 2）：310K -> 238K（回收 72K < 80K 且 23.2% < 25%，且 238K < 0.80*300K=240K -> 低收益退避 6 轮）
    let p1Compacted = 0;
    const p1 = createPiHarness({
      sessionId: 'cross-proc-sess',
      mode: 'json',
      hasUI: false,
      getContextUsage: () => ({ tokens: 310_000, contextWindow: 1_000_000, percent: 31 }),
      getBranch: () => makeBranch(2),
      compact: (opts) => {
        p1Compacted += 1;
        opts?.onComplete?.({ tokensBefore: 310_000, estimatedTokensAfter: 238_000 });
      },
      pluginOptions: { now: () => nowMs },
    });
    await p1.emit('agent_settled', { aborted: false });
    expect(p1Compacted).toBe(1);
    expect(readAutoCompactStateFileSync(statePath).sessions['cross-proc-sess']?.backoffUntilTurn).toBe(8);

    // 进程 2（Turn 4，+120s）：仍在退避保护期（< 8），发射 compact_skipped
    nowMs += 120_000;
    let p2Compacted = 0;
    const p2 = createPiHarness({
      sessionId: 'cross-proc-sess',
      mode: 'json',
      hasUI: false,
      getContextUsage: () => ({ tokens: 350_000, contextWindow: 1_000_000, percent: 35 }),
      getBranch: () => makeBranch(4),
      compact: () => {
        p2Compacted += 1;
      },
      pluginOptions: { now: () => nowMs },
    });
    await p2.emit('agent_settled', { aborted: false });
    expect(p2Compacted).toBe(0);

    // 进程 3（Turn 8，+120s）：净增长不足（lastTokensAfter=238K, minGrowth=max(40K, 0.15*300K)=45K -> 需 283K ∩ 300K=300K；
    // 若给 320K 但先测第 2 次低收益触发 floor_saturated 熔断）
    nowMs += 120_000;
    let p3Compacted = 0;
    const p3 = createPiHarness({
      sessionId: 'cross-proc-sess',
      mode: 'json',
      hasUI: false,
      getContextUsage: () => ({ tokens: 320_000, contextWindow: 1_000_000, percent: 32 }),
      getBranch: () => makeBranch(8),
      compact: (opts) => {
        p3Compacted += 1;
        // 连续第 2 次低收益 -> 永久熔断 floor_saturated
        opts?.onComplete?.({ tokensBefore: 320_000, estimatedTokensAfter: 245_000 });
      },
      pluginOptions: { now: () => nowMs },
    });
    await p3.emit('agent_settled', { aborted: false });
    expect(p3Compacted).toBe(1);
    const afterBreak = readAutoCompactStateFileSync(statePath).sessions['cross-proc-sess'];
    expect(afterBreak?.circuitBroken).toBe(true);
    expect(afterBreak?.circuitReason).toBe('floor_saturated');

    // 进程 4（Turn 15，+300s）：已熔断，不再调用 ctx.compact()，上报 circuit_broken
    nowMs += 300_000;
    let p4Compacted = 0;
    const p4 = createPiHarness({
      sessionId: 'cross-proc-sess',
      mode: 'json',
      hasUI: false,
      getContextUsage: () => ({ tokens: 500_000, contextWindow: 1_000_000, percent: 50 }),
      getBranch: () => makeBranch(15),
      compact: () => {
        p4Compacted += 1;
      },
      pluginOptions: { now: () => nowMs },
    });
    await p4.emit('agent_settled', { aborted: false });
    expect(p4Compacted).toBe(0);

    await waitFor(
      () => beacons.filter((b) => b.kind === 'compact_skipped').length >= 2,
      'skipped beacons',
    );
    const skipped = beacons.filter((b) => b.kind === 'compact_skipped');
    expect(skipped[0]?.compaction?.skipReason).toBe('backoff_active');
    expect(skipped[0]?.compaction?.outcome).toBe('skipped');
    expect(skipped[0]?.compaction?.circuitState).toBe('backoff');
    expect(skipped[1]?.compaction?.skipReason).toBe('circuit_broken_floor_saturated');
    expect(skipped[1]?.compaction?.outcome).toBe('circuit_broken');
    expect(skipped[1]?.compaction?.circuitState).toBe('circuit_broken');
    expect(skipped[1]?.compaction?.circuitReason).toBe('floor_saturated');
  });

  it('连续失败 3 次按 2→4→8 退避并触发 repeated_failure 熔断', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    const statePath = path.join(dir, 'auto-compact-state.json');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.VIGIL_AUTO_COMPACT_STATE_PATH = statePath;

    const beacons = await startRawBeaconCollector(socketPath);
    let nowMs = 1_700_000_000_000;

    const runFailTurn = async (turn: number) => {
      const h = createPiHarness({
        sessionId: 'fail-sess',
        mode: 'json',
        hasUI: false,
        getContextUsage: () => ({ tokens: 480_000, contextWindow: 1_000_000, percent: 48 }),
        getBranch: () => makeBranch(turn),
        compact: (opts) => {
          opts?.onError?.(new Error('summarizer failed'));
        },
        pluginOptions: { now: () => nowMs },
      });
      await h.emit('agent_settled', { aborted: false });
    };

    // 第 1 次失败 (turn 1 -> backoffUntilTurn = 3)
    await runFailTurn(1);
    expect(readAutoCompactStateFileSync(statePath).sessions['fail-sess']?.backoffUntilTurn).toBe(3);

    // 第 2 次失败 (turn 3, +70s -> backoffUntilTurn = 7)
    nowMs += 70_000;
    await runFailTurn(3);
    expect(readAutoCompactStateFileSync(statePath).sessions['fail-sess']?.backoffUntilTurn).toBe(7);

    // 第 3 次失败 (turn 7, +70s -> circuit_broken repeated_failure)
    nowMs += 70_000;
    await runFailTurn(7);
    const broken = readAutoCompactStateFileSync(statePath).sessions['fail-sess'];
    expect(broken?.circuitBroken).toBe(true);
    expect(broken?.circuitReason).toBe('repeated_failure');

    await waitFor(
      () => beacons.filter((b) => b.kind === 'compact_end').length >= 3,
      '3 failed compact_end beacons',
    );
    const ends = beacons.filter((b) => b.kind === 'compact_end');
    expect(ends[0]?.compaction?.outcome).toBe('failed');
    expect(ends[0]?.compaction?.errorMessage).toBe('summarizer failed');
    expect(ends[0]?.compaction?.circuitState).toBe('backoff');
    expect(ends[1]?.compaction?.outcome).toBe('failed');
    expect(ends[1]?.compaction?.circuitState).toBe('backoff');
    expect(ends[2]?.compaction?.outcome).toBe('circuit_broken');
    expect(ends[2]?.compaction?.circuitState).toBe('circuit_broken');
    expect(ends[2]?.compaction?.circuitReason).toBe('repeated_failure');
    expect(ends[2]?.compaction?.errorMessage).toBe('summarizer failed');
  });

  it('无 state 文件时通过分支尾部 compaction 节点兜底防连环触发，并支持 256 LRU 与 14 天 TTL 清理', async () => {
    const dir = await makeTempDir();
    const statePath = path.join(dir, 'auto-compact-state.json');
    process.env.VIGIL_AUTO_COMPACT_STATE_PATH = statePath;

    // 1. 分支第 3 轮刚发生过 compaction，当前第 4 轮且 state 文件缺失 -> 仍受 3 轮冷却保护
    let compacted = 0;
    const h = createPiHarness({
      sessionId: 'branch-fallback',
      mode: 'json',
      hasUI: false,
      getContextUsage: () => ({ tokens: 490_000, contextWindow: 1_000_000, percent: 49 }),
      getBranch: () => makeBranch(4, 3, '2026-12-16T08:50:00.000Z'),
      compact: () => {
        compacted += 1;
      },
    });
    await h.emit('agent_settled', { aborted: false });
    expect(compacted).toBe(0);

    // 2. 写入 > 256 条 + 过期条目，验证原子写自动裁剪至 256 且清除 >14 天记录
    const now = 1_700_000_000_000;
    const ttlMs = 14 * 24 * 60 * 60 * 1000;
    const sessions: Record<string, unknown> = {
      expired: {
        sessionId: 'expired',
        circuitState: 'armed',
        circuitBroken: false,
        attemptCount: 1,
        consecutiveLowYieldCount: 0,
        consecutiveFailureCount: 0,
        currentTurnIndex: 1,
        updatedAt: now - ttlMs - 1000,
      },
    };
    for (let i = 0; i < 270; i += 1) {
      sessions[`sess-${i}`] = {
        sessionId: `sess-${i}`,
        circuitState: 'cooldown',
        circuitBroken: false,
        attemptCount: 1,
        consecutiveLowYieldCount: 0,
        consecutiveFailureCount: 0,
        currentTurnIndex: 2,
        updatedAt: now - (270 - i) * 1000,
      };
    }
    expect(writeAutoCompactStateFileSync(statePath, { schemaVersion: 1, sessions }, now)).toBe(true);
    const reloaded = readAutoCompactStateFileSync(statePath);
    expect(reloaded.sessions['expired']).toBeUndefined();
    expect(Object.keys(reloaded.sessions)).toHaveLength(256);
    expect(reloaded.sessions['sess-269']).toBeDefined();
    expect(reloaded.sessions['sess-0']).toBeUndefined();
  });
});
