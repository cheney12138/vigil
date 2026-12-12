import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { JsonlUsageLedger, LlmConfigManager } from '../src/adapters/diagnoser/index.js';
import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { L2Coordinator } from '../src/app/daemon/l2-coordinator.js';
import type { SessionRecord } from '../src/app/daemon/session-helpers.js';
import {
  DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
  MAX_DAILY_AUTO_DIAGNOSE_LIMIT,
} from '../src/domain/llm-config.js';
import { SessionEngine } from '../src/domain/session-engine.js';
import type { FactEvent, L2DiagnosisRequest, SemanticAnnotation } from '../src/domain/types.js';
import type { IpcServerMessage, SemanticDiagnoserPort } from '../src/ports/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-phase3-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeSessionRecord(sessionId = 'sess-quota-1'): SessionRecord {
  const engine = new SessionEngine();
  return {
    key: `pi:${sessionId}`,
    sessionId,
    aliases: new Set([sessionId]),
    agentType: 'pi',
    cwd: '/tmp/vigil-test-project',
    projectName: 'vigil-test-project',
    isActive: true,
    lastActivityAt: Date.now(),
    liveState: 'idle',
    activeToolFromFacts: true,
    pendingToolCalls: new Map(),
    beaconDriven: false,
    hasSeenRealActivity: true,
    engine,
    facts: [],
    diagnosedEpisodes: new Set(),
    diagnosedTurnSignatures: new Set(),
    autoDiagnosedAlertKeys: new Set(),
    previewedRunningTurns: new Set(),
    inFlightEpisodes: new Set(),
    l2Issued: 0,
    draining: false,
  };
}

function appendClosedTurn(record: SessionRecord, turnNum: number, baseTs: number): void {
  const events: FactEvent[] = [];
  if (turnNum === 1) {
    events.push({
      id: `meta-${turnNum}`,
      parentId: null,
      ts: baseTs,
      kind: 'session_meta',
      sessionId: record.sessionId,
      cwd: record.cwd,
      agentType: record.agentType,
    });
  }
  const promptId = `prompt-${turnNum}`;
  const callId = `call-${turnNum}`;
  const actStartId = `act-start-${turnNum}`;
  const actEndId = `act-end-${turnNum}`;
  const noteId = `note-${turnNum}`;
  events.push(
    {
      id: promptId,
      parentId: null,
      ts: baseTs + 10,
      kind: 'user_prompt',
      text: `Fix issue #${turnNum}`,
    },
    {
      id: actStartId,
      parentId: promptId,
      ts: baseTs + 20,
      kind: 'action_started',
      callId,
      tool: 'edit',
      category: 'mutate',
      targetPath: `src/file-${turnNum}.ts`,
    },
    {
      id: actEndId,
      parentId: actStartId,
      ts: baseTs + 30,
      kind: 'action_finished',
      callId,
      tool: 'edit',
      isError: false,
    },
    {
      id: noteId,
      parentId: actEndId,
      ts: baseTs + 40,
      kind: 'assistant_note',
      text: `Completed fix #${turnNum}`,
      hasThinking: false,
      stopReason: 'end_turn',
    },
  );
  record.facts = [...record.facts, ...events];
  record.engine.appendAll(events);
}

function appendErrorLoopTurn(record: SessionRecord, turnNum: number, baseTs: number): void {
  const events: FactEvent[] = [];
  if (turnNum === 1) {
    events.push({
      id: `meta-err-${turnNum}`,
      parentId: null,
      ts: baseTs,
      kind: 'session_meta',
      sessionId: record.sessionId,
      cwd: record.cwd,
      agentType: record.agentType,
    });
  }
  const promptId = `err-prompt-${turnNum}`;
  events.push({
    id: promptId,
    parentId: null,
    ts: baseTs + 10,
    kind: 'user_prompt',
    text: `Run failing test #${turnNum}`,
  });

  let prevId = promptId;
  for (let i = 1; i <= 4; i += 1) {
    const callId = `err-call-${turnNum}-${i}`;
    const startId = `err-start-${turnNum}-${i}`;
    const endId = `err-end-${turnNum}-${i}`;
    events.push(
      {
        id: startId,
        parentId: prevId,
        ts: baseTs + 20 + i * 10,
        kind: 'action_started',
        callId,
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        id: endId,
        parentId: startId,
        ts: baseTs + 25 + i * 10,
        kind: 'action_finished',
        callId,
        tool: 'bash',
        isError: true,
        errorFingerprint: 'TS2304:cannot-find-name',
        errorSummary: 'error TS2304: Cannot find name Foo',
      },
    );
    prevId = endId;
  }
  events.push({
    id: `err-note-${turnNum}`,
    parentId: prevId,
    ts: baseTs + 80,
    kind: 'assistant_note',
    text: `Still failing on test #${turnNum}`,
    hasThinking: false,
    stopReason: 'end_turn',
  });

  record.facts = [...record.facts, ...events];
  record.engine.appendAll(events);
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

// ============================================================================
// 1. 六边形架构纯净度静态校验
// ============================================================================

describe('hexagonal purity invariants (Phase 3 W3-D)', () => {
  it('ensures src/domain/session-engine.ts has zero imports from ../ports/', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const sessionEngineSrc = readFileSync(
      path.join(repoRoot, 'src/domain/session-engine.ts'),
      'utf8',
    );
    expect(sessionEngineSrc).not.toMatch(/from\s+['"](?:\.\.\/)+ports/);
    expect(sessionEngineSrc).not.toContain('implements SessionEnginePort');
  });

  it('ensures src/ports/** only imports ../domain/types.js from domain and never imports node:/adapters/app', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const portsDir = path.join(repoRoot, 'src/ports');
    const portFiles = readdirSync(portsDir).filter((name) => name.endsWith('.ts'));
    expect(portFiles.length).toBeGreaterThan(0);

    for (const file of portFiles) {
      const content = readFileSync(path.join(portsDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:node:|(?:\.\.\/)+(?:adapters|app))/);

      const domainImports = [...content.matchAll(/from\s+['"]((?:\.\.\/)+domain[^'"]*)['"]/gu)].map(
        (m) => m[1],
      );
      for (const spec of domainImports) {
        expect(spec).toBe('../domain/types.js');
      }
    }
  });

  it('ensures AssetWorkbenchPort formally exposes all 4 Phase 2 optional sync methods', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const portsIndexSrc = readFileSync(path.join(repoRoot, 'src/ports/index.ts'), 'utf8');
    expect(portsIndexSrc).toContain('reconcileDiskTruth?():');
    expect(portsIndexSrc).toContain('syncExternalPolicyRuleDeleted?(ruleId: string):');
    expect(portsIndexSrc).toContain('syncExternalPolicyRuleUpserted?(');
    expect(portsIndexSrc).toContain('recordRetrospectiveDismissalNegativeSample?(params:');
  });
});

// ============================================================================
// 2. dailyAutoDiagnoseLimit 持久化、Clamp 与 IPC 校验
// ============================================================================

describe('LlmConfigManager & UnixSocketServer dailyAutoDiagnoseLimit', () => {
  it('defaults to 40, clamps 0..500 integer, supports 0 (pause), and ignores NaN/Infinity', () => {
    const dir = makeTempDir();
    const modelsJsonPath = path.join(dir, 'models.json');
    const secretsJsonPath = path.join(dir, 'secrets.json');

    const mgr = new LlmConfigManager({
      vigilRoot: dir,
      modelsJsonPath,
      secretsJsonPath,
      piModelsJsonPath: path.join(dir, 'missing-pi.json'),
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc.db'),
      env: {},
    });

    expect(DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT).toBe(40);
    expect(MAX_DAILY_AUTO_DIAGNOSE_LIMIT).toBe(500);
    expect(mgr.getSnapshot().dailyAutoDiagnoseLimit).toBe(40);
    expect(mgr.getDailyAutoDiagnoseLimit()).toBe(40);

    // 设为 0（暂停自动旁路诊断）
    const pauseRes = mgr.save({ dailyAutoDiagnoseLimit: 0 });
    expect(pauseRes.ok).toBe(true);
    expect(pauseRes.snapshot?.dailyAutoDiagnoseLimit).toBe(0);

    // 负数 clamp 到 0
    const negRes = mgr.save({ dailyAutoDiagnoseLimit: -25 });
    expect(negRes.snapshot?.dailyAutoDiagnoseLimit).toBe(0);

    // 超过 500 clamp 到 500，浮点向下取整
    const highRes = mgr.save({ dailyAutoDiagnoseLimit: 999.9 });
    expect(highRes.snapshot?.dailyAutoDiagnoseLimit).toBe(500);

    const floatRes = mgr.save({ dailyAutoDiagnoseLimit: 120.7 });
    expect(floatRes.snapshot?.dailyAutoDiagnoseLimit).toBe(120);

    // NaN / Infinity 不得破坏已有值
    const nanRes = mgr.save({ dailyAutoDiagnoseLimit: Number.NaN });
    expect(nanRes.snapshot?.dailyAutoDiagnoseLimit).toBe(120);

    // 持久化落盘并在新实例重新加载后一致
    const reloaded = new LlmConfigManager({
      vigilRoot: dir,
      modelsJsonPath,
      secretsJsonPath,
      piModelsJsonPath: path.join(dir, 'missing-pi.json'),
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc.db'),
      env: {},
    });
    expect(reloaded.getSnapshot().dailyAutoDiagnoseLimit).toBe(120);
  });

  it('keeps backward compatibility with legacy models.json missing dailyAutoDiagnoseLimit', () => {
    const dir = makeTempDir();
    const modelsJsonPath = path.join(dir, 'models.json');
    writeFileSync(
      modelsJsonPath,
      JSON.stringify({ version: 1, enabled: true, profiles: [], updatedAt: 1000 }),
      'utf8',
    );

    const mgr = new LlmConfigManager({
      vigilRoot: dir,
      modelsJsonPath,
      secretsJsonPath: path.join(dir, 'secrets.json'),
      piModelsJsonPath: path.join(dir, 'missing-pi.json'),
      claudeSettingsPath: path.join(dir, 'missing-claude.json'),
      codexConfigPath: path.join(dir, 'missing-codex.toml'),
      ccSwitchDbPath: path.join(dir, 'missing-cc.db'),
      env: {},
    });
    expect(mgr.getSnapshot().dailyAutoDiagnoseLimit).toBe(40);
  });

  it('UnixSocketServer forwards finite dailyAutoDiagnoseLimit and strips invalid values', async () => {
    const dir = makeTempDir();
    const socketPath = path.join(dir, 'daemon.sock');
    const receivedConfigs: unknown[] = [];

    const server = new UnixSocketServer({ socketPath });
    cleanups.push(() => server.stop());

    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onLlmConfigSave: async (config) => {
        receivedConfigs.push(config);
        return { ok: true, message: 'ok' };
      },
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    cleanups.push(() => client.close());
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => messages.push(msg));
    await client.connect();

    // 1) 有效有限数字透传
    client.send({
      type: 'llm_config_save',
      requestId: 'req-valid',
      config: { dailyAutoDiagnoseLimit: 100 },
    });
    await vi.waitFor(() => {
      expect(
        messages.some((m) => m.type === 'llm_config_save_result' && m.requestId === 'req-valid'),
      ).toBe(true);
    });
    expect(receivedConfigs[0]).toEqual({ dailyAutoDiagnoseLimit: 100 });

    // 2) 非有限数字/非法类型剥离
    client.send({
      type: 'llm_config_save',
      requestId: 'req-invalid',
      config: { enabled: true, dailyAutoDiagnoseLimit: 'invalid' as unknown as number },
    });
    await vi.waitFor(() => {
      expect(
        messages.some((m) => m.type === 'llm_config_save_result' && m.requestId === 'req-invalid'),
      ).toBe(true);
    });
    expect(receivedConfigs[1]).toEqual({ enabled: true });
  });
});

// ============================================================================
// 3. L2Coordinator 每日旁路配额隔离门控
// ============================================================================

describe('L2Coordinator independent daily auto-diagnose quota', () => {
  it('blocks alert_review & episode_closed once daily limit is reached, while keeping manual_request 100% unblocked', async () => {
    let nowMs = new Date(2026, 3, 10, 10, 0, 0).getTime();
    let dailyLimit = 2;
    const calls: L2DiagnosisRequest['reason'][] = [];
    const logs: string[] = [];

    const diagnoser: SemanticDiagnoserPort = {
      name: 'mock-diagnoser',
      async diagnose(request): Promise<SemanticAnnotation> {
        calls.push(request.reason);
        return {
          id: `ann:${request.turn?.id ?? request.episode.id}:${calls.length}`,
          targetEpisodeId: request.episode.id,
          targetTurnId: request.turn?.id,
          contentHash: request.turn?.contentHash,
          verdict: 'grounded_progress',
          confidence: 'high',
          citedFactIds: [],
          verificationStatus: 'accepted',
          oneLineSummary: `diag:${request.reason}`,
          createdAt: nowMs,
        };
      },
    };

    const coordinator = new L2Coordinator({
      diagnoser,
      l2AutoMode: 'all_turns',
      maxL2PerSession: 20,
      maxTurnsAutoDiagnose: 10,
      getDailyAutoDiagnoseLimit: () => dailyLimit,
      nowMs: () => nowMs,
      onSessionUpdated: () => undefined,
      log: (msg) => logs.push(msg),
    });

    const record = makeSessionRecord('sess-daily-cap');

    // 第 1 次：episode_closed -> 放行 (1/2)
    appendClosedTurn(record, 1, nowMs);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual(['episode_closed']);

    // 第 2 次：alert_review -> 放行 (2/2)
    appendErrorLoopTurn(record, 2, nowMs + 1_000);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual(['episode_closed', 'alert_review']);

    // 第 3 次：episode_closed -> 达到上限 2/2，必须零远端调用拦截！
    appendClosedTurn(record, 3, nowMs + 2_000);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual(['episode_closed', 'alert_review']);

    // 第 4 次再次触发，同天内仅打一次限流提醒，不刷屏
    appendClosedTurn(record, 4, nowMs + 3_000);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual(['episode_closed', 'alert_review']);
    const quotaLogsDay1 = logs.filter((line) => line.includes('已达今日上限'));
    expect(quotaLogsDay1).toHaveLength(1);

    // 手动点击诊断 (manual_request) 绝对不受每日旁路限流影响
    await coordinator.requestDiagnose(record, record.sessionId, undefined, 'turn-4');
    expect(calls).toEqual(['episode_closed', 'alert_review', 'manual_request']);

    // 调高上限后（2 -> 3），当天立即恢复自动诊断（之前被跳过的 turn 也能恢复）
    dailyLimit = 3;
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual(['episode_closed', 'alert_review', 'manual_request', 'episode_closed']);

    // 跨天重置后，新的一天额度恢复为 0/3
    nowMs = new Date(2026, 3, 11, 9, 0, 0).getTime();
    appendClosedTurn(record, 5, nowMs);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual([
      'episode_closed',
      'alert_review',
      'manual_request',
      'episode_closed',
      'episode_closed',
    ]);
  });

  it('pauses all auto-diagnose when limit is 0 while still allowing manual_request', async () => {
    const nowMs = new Date(2026, 3, 10, 14, 0, 0).getTime();
    const calls: L2DiagnosisRequest['reason'][] = [];

    const diagnoser: SemanticDiagnoserPort = {
      name: 'mock-diagnoser',
      async diagnose(request): Promise<SemanticAnnotation> {
        calls.push(request.reason);
        return {
          id: `ann:${request.episode.id}`,
          targetEpisodeId: request.episode.id,
          targetTurnId: request.turn?.id,
          contentHash: request.turn?.contentHash,
          verdict: 'grounded_progress',
          confidence: 'high',
          citedFactIds: [],
          verificationStatus: 'accepted',
          oneLineSummary: 'ok',
          createdAt: nowMs,
        };
      },
    };

    const coordinator = new L2Coordinator({
      diagnoser,
      l2AutoMode: 'alerts_only',
      maxL2PerSession: 10,
      maxTurnsAutoDiagnose: 4,
      getDailyAutoDiagnoseLimit: () => 0,
      nowMs: () => nowMs,
      onSessionUpdated: () => undefined,
      log: () => undefined,
    });

    const record = makeSessionRecord('sess-paused');
    appendErrorLoopTurn(record, 1, nowMs);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual([]);

    await coordinator.requestDiagnose(record, record.sessionId);
    expect(calls).toEqual(['manual_request']);
  });

  it('resumes daily count across process restarts from usageLedger (excluding manual/retrospective & local_hit)', async () => {
    const dir = makeTempDir();
    const ledgerPath = path.join(dir, 'usage-ledger.jsonl');
    const day1Ms = new Date(2026, 3, 10, 11, 0, 0).getTime();

    const ledger = new JsonlUsageLedger({ filePath: ledgerPath });
    // 写入 1 次 alert_review remote_call + 1 次 episode_closed degraded（计入当日配额 = 2）
    ledger.record({
      ts: day1Ms - 60_000,
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'prev-sess',
      targetId: 't1',
      reason: 'alert_review',
      outcome: 'remote_call',
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      promptCacheHitTokens: 0,
      latencyMs: 200,
    });
    ledger.record({
      ts: day1Ms - 30_000,
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'prev-sess',
      targetId: 't2',
      reason: 'episode_closed',
      outcome: 'degraded',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptCacheHitTokens: 0,
      latencyMs: 100,
    });
    // local_hit、manual_request、project_retrospective 均不计入旁路限流额度
    ledger.record({
      ts: day1Ms - 20_000,
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'prev-sess',
      targetId: 't3',
      reason: 'alert_review',
      outcome: 'local_hit',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptCacheHitTokens: 0,
      latencyMs: 1,
    });
    ledger.record({
      ts: day1Ms - 10_000,
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'prev-sess',
      targetId: 't4',
      reason: 'project_retrospective',
      outcome: 'remote_call',
      promptTokens: 5000,
      completionTokens: 1000,
      totalTokens: 6000,
      promptCacheHitTokens: 0,
      latencyMs: 1200,
    });
    ledger.record({
      ts: day1Ms - 5_000,
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'prev-sess',
      targetId: 't5',
      reason: 'manual_request',
      outcome: 'remote_call',
      promptTokens: 200,
      completionTokens: 50,
      totalTokens: 250,
      promptCacheHitTokens: 0,
      latencyMs: 300,
    });

    const restartedLedger = new JsonlUsageLedger({ filePath: ledgerPath });
    const calls: string[] = [];
    let currentNow = day1Ms;

    const coordinator = new L2Coordinator({
      diagnoser: {
        name: 'mock',
        async diagnose(request): Promise<SemanticAnnotation> {
          calls.push(request.reason);
          return {
            id: `ann:${request.episode.id}`,
            targetEpisodeId: request.episode.id,
            targetTurnId: request.turn?.id,
            contentHash: request.turn?.contentHash,
            verdict: 'grounded_progress',
            confidence: 'high',
            citedFactIds: [],
            verificationStatus: 'accepted',
            oneLineSummary: 'ok',
            createdAt: currentNow,
          };
        },
      },
      usageLedger: restartedLedger,
      l2AutoMode: 'all_turns',
      maxL2PerSession: 10,
      maxTurnsAutoDiagnose: 4,
      getDailyAutoDiagnoseLimit: () => 2,
      nowMs: () => currentNow,
      onSessionUpdated: () => undefined,
      log: () => undefined,
    });

    expect(coordinator.getDailyAutoDiagnoseStatus().usedToday).toBe(2);

    const record = makeSessionRecord('sess-restarted');
    appendClosedTurn(record, 1, currentNow);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual([]);

    // 跨入次日后，ledger 的 today 归零，自动诊断恢复
    currentNow = new Date(2026, 3, 11, 8, 30, 0).getTime();
    expect(coordinator.getDailyAutoDiagnoseStatus().usedToday).toBe(0);
    coordinator.schedule(record);
    await flushMicrotasks();
    expect(calls).toEqual(['episode_closed']);
  });
});
