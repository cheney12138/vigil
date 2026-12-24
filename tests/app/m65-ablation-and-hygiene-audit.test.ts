import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { createFsContextAblationAdapter } from '../../src/adapters/managed-artifacts/fs-context-ablation.js';
import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import { main } from '../../src/app/cli.js';
import { ImmuneTraceCoordinator } from '../../src/app/daemon/immune-trace-coordinator.js';
import {
  runContextAblationCommand,
  runHygieneAuditCommand,
} from '../../src/app/immune-cli.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  ContextAblationSnapshot,
  SessionHygieneAuditSnapshot,
  SessionHygieneReport,
  WorkWave,
  WorkspaceSummary,
} from '../../src/domain/types.js';
import type {
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-m65-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ControlledIngestion implements LiveIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

async function sendIpcRequest(
  socketPath: string,
  payload: Record<string, unknown>,
  expectedType: string,
): Promise<IpcServerMessage> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`IPC 请求超时：${expectedType}`));
    }, 5000);

    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line) as IpcServerMessage;
          if (msg.type === expectedType) {
            clearTimeout(timer);
            socket.destroy();
            resolve(msg);
            return;
          }
        }
        idx = buffer.indexOf('\n');
      }
    });

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
  });
}

function setupAblationFixture(rootDir: string): {
  readonly homeDir: string;
  readonly vigilRoot: string;
  readonly projectDir: string;
  readonly zombieSkillMd: string;
  readonly activeSkillMd: string;
} {
  const homeDir = join(rootDir, 'home');
  const vigilRoot = join(rootDir, 'vigil');
  const projectDir = join(rootDir, 'project');

  const activeSkillDir = join(homeDir, '.claude', 'skills', 'active-skill');
  const zombieSkillDir = join(homeDir, '.claude', 'skills', 'zombie-skill');
  mkdirSync(activeSkillDir, { recursive: true });
  mkdirSync(zombieSkillDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  const activeSkillMd = join(activeSkillDir, 'SKILL.md');
  writeFileSync(
    activeSkillMd,
    `---\nname: active-skill\ndescription: Actively used skill in recent sessions\n---\n\n# Active Skill\nUse this workflow carefully.\n`,
    'utf8',
  );

  const zombieSkillMd = join(zombieSkillDir, 'SKILL.md');
  writeFileSync(
    zombieSkillMd,
    `---\nname: zombie-skill\ndescription: Unused zombie skill taking up index tokens\n---\n\n# Zombie Skill\nNever invoked by any agent.\n`,
    'utf8',
  );

  writeFileSync(
    join(projectDir, 'AGENTS.md'),
    [
      '# Project Guidelines',
      '- 严禁运行 git push --force 或 git reset --hard 破坏远端历史。',
      '- 改动完成后必须运行 npm run typecheck 验证类型安全。',
      '- 禁止在 src/domain/ 中直接引入 node:fs。',
    ].join('\n'),
    'utf8',
  );

  const piSessionsDir = join(homeDir, '.pi', 'agent', 'sessions');
  mkdirSync(piSessionsDir, { recursive: true });
  const nowIso = new Date().toISOString();

  // 3 Pi sessions so zombie detection threshold (ZOMBIE_MIN_SCANNED_SESSIONS = 3) is met.
  for (let i = 1; i <= 3; i += 1) {
    const lines: string[] = [
      JSON.stringify({ type: 'session', id: `pi-sess-${i}`, timestamp: nowIso, cwd: projectDir }),
    ];
    if (i <= 2) {
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `m-${i}`,
          timestamp: nowIso,
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                name: 'read_file',
                arguments: { path: activeSkillMd },
              },
            ],
          },
        }),
      );
    }
    writeFileSync(join(piSessionsDir, `session-${i}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
  }

  return {
    homeDir,
    vigilRoot,
    projectDir,
    zombieSkillMd,
    activeSkillMd,
  };
}

function makeRolloverWorkspace(params: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly turnCount: number;
  readonly timestamp: number;
  readonly reasonCode: SessionHygieneReport['reasons'][number]['code'];
  readonly compactionCount?: number;
  readonly recentMedianLatencyMs?: number;
}): WorkspaceSummary {
  const hygiene: SessionHygieneReport = {
    sessionId: params.sessionId,
    level: 'rollover_recommended',
    headline: '建议开启新会话',
    summary: `会话 ${params.sessionId} 上下文膨胀`,
    reasons: [
      {
        code: params.reasonCode,
        severity: 'alert',
        label: params.reasonCode,
        detail: '上下文或延迟超过阈值',
      },
    ],
    compactionCount: params.compactionCount ?? 1,
    latestContextTokens: 165_000,
    contextWindowTokens: 200_000,
    contextFillRatio: 0.825,
    sessionAgeHours: 1.5,
    turnCount: params.turnCount,
    recentMedianLatencyMs: params.recentMedianLatencyMs ?? 8_000,
    latencyDegradationRatio: 1.4,
  };

  const wave: WorkWave = {
    id: `wave:${params.sessionId}`,
    mode: 'single_turn',
    title: '开发任务',
    summary: '实现特性',
    userPrompt: '继续',
    agentTypes: ['pi'],
    startedAt: params.timestamp - 5_000,
    endedAt: params.timestamp,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'alert',
    evidenceLevel: 'verified_pass',
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/index.ts'],
    inspectedFiles: [],
    primarySessionId: params.sessionId,
    dominantPhase: 'mutating',
    microSteps: [],
    workers: [],
    sessionHygiene: hygiene,
  };

  return {
    id: `ws:${params.sessionId}`,
    projectName: 'demo',
    cwd: params.cwd,
    agentTypes: ['pi'],
    primarySessionId: params.sessionId,
    isBusy: false,
    activeWorkerCount: 0,
    totalSessionCount: 1,
    health: 'alert',
    lastActivityAt: params.timestamp,
    headline: '开发任务',
    waves: [wave],
  };
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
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

describe('M6.5 Track 2A: Context Ablation & Session Hygiene Audit', () => {
  it('scans, archives, and restores zombie skills cleanly via FsContextAblationAdapter', async () => {
    const root = makeTempDir('vigil-ablation-adapter-');
    const fixture = setupAblationFixture(root);

    const adapter = createFsContextAblationAdapter({
      homeDir: fixture.homeDir,
      vigilRoot: fixture.vigilRoot,
      defaultProjectDirs: [fixture.projectDir],
    });

    const initial = await adapter.scan({ windowDays: 30 });
    expect(initial.scannedSessionsCount).toBe(3);
    expect(initial.totalAssets).toBe(3);
    expect(initial.zombieCount).toBe(1);
    expect(initial.archivedCount).toBe(0);
    expect(initial.mechanicalCandidateCount).toBeGreaterThanOrEqual(2);

    const zombie = initial.items.find((i) => i.name === 'zombie-skill');
    const active = initial.items.find((i) => i.name === 'active-skill');
    const agentsDoc = initial.items.find((i) => i.name === 'AGENTS.md');

    expect(zombie?.verdict).toBe('zombie_unused');
    expect(zombie?.canArchive).toBe(true);
    expect(zombie?.openCount30d).toBe(0);
    expect(active?.verdict).toBe('active');
    expect(active?.openCount30d).toBe(2);
    expect(agentsDoc?.verdict).toBe('mechanical_candidate');
    expect(agentsDoc?.canArchive).toBe(false);
    expect(agentsDoc?.mechanicalCandidates.length).toBeGreaterThanOrEqual(2);

    // Archive zombie skill and verify refreshed snapshot
    const archiveRes = await adapter.archiveAsset(zombie!.id);
    expect(archiveRes.ok).toBe(true);
    expect(archiveRes.action).toBe('archive');
    expect(existsSync(fixture.zombieSkillMd)).toBe(false);
    expect(archiveRes.snapshot?.archivedCount).toBe(1);
    expect(archiveRes.snapshot?.zombieCount).toBe(0);

    // Restore zombie skill and verify full recovery
    const restoreRes = await adapter.restoreAsset(zombie!.id);
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.action).toBe('restore');
    expect(existsSync(fixture.zombieSkillMd)).toBe(true);
    expect(restoreRes.snapshot?.archivedCount).toBe(0);
    expect(restoreRes.snapshot?.zombieCount).toBe(1);
  });

  it('caches scan snapshot within TTL, deduplicates concurrent scans, and invalidates cache on archive/restore', async () => {
    const root = makeTempDir('vigil-ablation-cache-');
    const fixture = setupAblationFixture(root);
    let clock = 1_736_600_000_000;

    const adapter = createFsContextAblationAdapter({
      homeDir: fixture.homeDir,
      vigilRoot: fixture.vigilRoot,
      defaultProjectDirs: [fixture.projectDir],
      now: () => clock,
      cacheTtlMs: 60_000,
    });

    // 1. Concurrent scans share the same in-flight execution and return identical snapshot
    const [s1, s2] = await Promise.all([
      adapter.scan({ windowDays: 30 }),
      adapter.scan({ windowDays: 30 }),
    ]);
    expect(s1).toBe(s2);
    expect(s1.totalAssets).toBe(3);

    // 2. Subsequent scan within 60s TTL hits memory cache immediately (even if a new skill is added on disk)
    const extraSkillMd = join(fixture.homeDir, '.claude', 'skills', 'extra-skill', 'SKILL.md');
    mkdirSync(join(fixture.homeDir, '.claude', 'skills', 'extra-skill'), { recursive: true });
    writeFileSync(extraSkillMd, '---\nname: extra-skill\n---\nExtra\n', 'utf8');

    clock += 10_000;
    const cachedHit = await adapter.scan({ windowDays: 30 });
    expect(cachedHit).toBe(s1);
    expect(cachedHit.totalAssets).toBe(3);

    // 3. Explicit force: true bypasses cache and picks up the new skill
    const forced = await adapter.scan({ windowDays: 30, force: true });
    expect(forced.totalAssets).toBe(4);
    expect(forced.zombieCount).toBe(2);

    // 4. archiveAsset automatically invalidates cache and refreshes snapshot
    const zombie = forced.items.find((i) => i.name === 'zombie-skill')!;
    const archRes = await adapter.archiveAsset(zombie.id);
    expect(archRes.ok).toBe(true);
    expect(archRes.snapshot?.archivedCount).toBe(1);
    expect(archRes.snapshot?.zombieCount).toBe(1);

    const postArchiveCached = await adapter.scan({ windowDays: 30 });
    expect(postArchiveCached).toBe(archRes.snapshot);
    expect(postArchiveCached.archivedCount).toBe(1);
    expect(postArchiveCached.zombieCount).toBe(1);

    // 4b. restoreAsset also invalidates cache and refreshes snapshot
    const restRes = await adapter.restoreAsset(zombie.id);
    expect(restRes.ok).toBe(true);
    expect(restRes.snapshot?.archivedCount).toBe(0);
    expect(restRes.snapshot?.zombieCount).toBe(2);

    // 5. After TTL expires, scan refreshes automatically
    clock += 60_000;
    const expiredRescan = await adapter.scan({ windowDays: 30 });
    expect(expiredRescan.scannedAt).toBe(clock);
    expect(expiredRescan).not.toBe(restRes.snapshot);
  });

  it('tracks hygiene counterfactual settlements (compact, rollover, degraded, recovered, fp) and builds audit snapshot', () => {
    const dir = makeTempDir('vigil-hygiene-coord-');
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    let clock = 1_736_500_000_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => clock,
    });

    const decorated = coordinator.decorateWorkspacesWithHygieneTraces([
      makeRolloverWorkspace({
        sessionId: 'sess-compact',
        cwd: '/workspace/proj-a',
        turnCount: 10,
        timestamp: clock,
        reasonCode: 'context_fill_high',
        compactionCount: 0,
      }),
      makeRolloverWorkspace({
        sessionId: 'sess-rollover',
        cwd: '/workspace/proj-a',
        turnCount: 12,
        timestamp: clock,
        reasonCode: 'compaction_floor_high',
        compactionCount: 3,
      }),
      makeRolloverWorkspace({
        sessionId: 'sess-degraded',
        cwd: '/workspace/proj-b',
        turnCount: 14,
        timestamp: clock,
        reasonCode: 'latency_degraded',
        compactionCount: 2,
        recentMedianLatencyMs: 8_000,
      }),
      makeRolloverWorkspace({
        sessionId: 'sess-recovered',
        cwd: '/workspace/proj-b',
        turnCount: 16,
        timestamp: clock,
        reasonCode: 'context_fill_high',
        compactionCount: 0,
        recentMedianLatencyMs: 8_000,
      }),
      makeRolloverWorkspace({
        sessionId: 'sess-fp',
        cwd: '/workspace/proj-c',
        turnCount: 18,
        timestamp: clock,
        reasonCode: 'memory_drift_compounded',
        compactionCount: 4,
      }),
    ]);

    // All hygiene traces start as pending with hygieneLevel and reasonCodes persisted
    const compactTraceId = decorated[0]!.waves[0]!.sessionHygiene!.traceId!;
    const fpTraceId = decorated[4]!.waves[0]!.sessionHygiene!.traceId!;
    const initialCompact = store.getById(compactTraceId);
    expect(initialCompact?.counterfactual.status).toBe('pending');
    expect(initialCompact?.evidence.metrics?.hygieneLevel).toBe('rollover_recommended');
    expect(initialCompact?.evidence.metrics?.reasonCodes).toBe('context_fill_high');

    // 1. Adopted compaction
    const settledCompact = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-compact',
      facts: [
        {
          id: 'cmp-1',
          parentId: null,
          ts: clock + 5_000,
          kind: 'compaction',
          tokensBefore: 160_000,
        },
      ],
      nowMs: clock + 10_000,
    });
    expect(settledCompact).toBe(1);

    // 2. Passive idle (>= 10 minutes with no further work) must NOT be falsely credited as adopted_rolled_over
    const settledRollover = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-rollover',
      facts: [],
      nowMs: clock + 10 * 60_000 + 1_000,
    });
    expect(settledRollover).toBe(0);

    // 3. Ignored and latency degraded
    const settledDegraded = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-degraded',
      facts: [
        {
          id: 'deg-n1',
          parentId: null,
          ts: clock + 20_000,
          kind: 'assistant_note',
          text: 'step 1',
          hasThinking: false,
          responseDurationMs: 22_000,
        },
        {
          id: 'deg-n2',
          parentId: 'deg-n1',
          ts: clock + 45_000,
          kind: 'assistant_note',
          text: 'step 2',
          hasThinking: false,
          responseDurationMs: 24_000,
        },
      ],
      nowMs: clock + 50_000,
    });
    expect(settledDegraded).toBe(1);

    // 4. Ignored and self-recovered
    const settledRecovered = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-recovered',
      facts: [
        {
          id: 'rec-n1',
          parentId: null,
          ts: clock + 5_000,
          kind: 'assistant_note',
          text: 'fast 1',
          hasThinking: false,
          responseDurationMs: 3_000,
        },
        {
          id: 'rec-n2',
          parentId: 'rec-n1',
          ts: clock + 10_000,
          kind: 'assistant_note',
          text: 'fast 2',
          hasThinking: false,
          responseDurationMs: 4_000,
        },
      ],
      nowMs: clock + 12_000,
    });
    expect(settledRecovered).toBe(1);

    // 5. User marked false positive
    const fb = coordinator.submitFeedback(fpTraceId, 'false_positive', 'acceptable here');
    expect(fb.ok).toBe(true);

    clock += 11 * 60_000;
    const audit = coordinator.getHygieneSessionAudit(14);
    expect(audit.totalSessions).toBe(5);
    expect(audit.totalAlerts).toBe(5);
    expect(audit.adoptedCount).toBe(1);
    expect(audit.ignoredDegradedCount).toBe(1);
    expect(audit.ignoredRecoveredCount).toBe(1);
    expect(audit.falsePositiveCount).toBe(1);
    expect(audit.adoptionRate).toBeCloseTo(1 / 4, 5);
    expect(audit.falsePositiveRate).toBeCloseTo(1 / 5, 5);

    const bySession = new Map(audit.sessions.map((row) => [row.sessionId, row]));
    expect(bySession.get('sess-compact')?.outcome).toBe('adopted_compacted');
    expect(bySession.get('sess-compact')?.latestTier).toBe('compact_recoverable');
    expect(bySession.get('sess-rollover')?.outcome).toBe('pending');
    expect(bySession.get('sess-degraded')?.outcome).toBe('ignored_degraded');
    expect(bySession.get('sess-recovered')?.outcome).toBe('ignored_recovered');
    expect(bySession.get('sess-fp')?.outcome).toBe('false_positive');
  });

  it('runs ablation and hygiene-audit CLI commands in text, --json, and cli.ts main() modes', async () => {
    const root = makeTempDir('vigil-m65-cli-');
    const fixture = setupAblationFixture(root);
    const dbPath = join(root, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = Date.now();

    store.record({
      traceId: 'it_hygiene_cli_1',
      timestamp: nowMs - 60_000,
      sessionId: 'sess-cli-hyg-1',
      agent: 'pi',
      projectKey: fixture.projectDir,
      ruleId: 'context_fill_high',
      category: 'hygiene',
      mode: 'alert',
      evidence: {
        citedFactIds: [],
        summary: '上下文占用过高',
        metrics: {
          compactionCount: 0,
          contextFillRatio: 0.85,
          reasonCodes: 'context_fill_high',
        },
      },
      counterfactual: {
        status: 'confirmed_waste',
        evaluatedAt: nowMs - 30_000,
        note: '用户采纳并执行了压缩（adopted_compacted）',
      },
      userFeedback: 'none',
    });

    const ablationTextRes = await runContextAblationCommand({
      windowDays: 30,
      projectDirs: [fixture.projectDir],
      homeDir: fixture.homeDir,
      vigilRoot: fixture.vigilRoot,
    });
    expect(ablationTextRes.exitCode).toBe(0);
    expect(ablationTextRes.output).toContain('上下文与 Skill 消融体检报告');
    expect(ablationTextRes.output).toContain('zombie-skill');
    expect(ablationTextRes.output).toContain('AGENTS.md');

    const ablationJsonRes = await runContextAblationCommand({
      windowDays: 30,
      projectDirs: [fixture.projectDir],
      homeDir: fixture.homeDir,
      vigilRoot: fixture.vigilRoot,
      json: true,
    });
    expect(ablationJsonRes.exitCode).toBe(0);
    const ablationSnapshot = JSON.parse(ablationJsonRes.output) as ContextAblationSnapshot;
    expect(ablationSnapshot.zombieCount).toBe(1);
    expect(ablationSnapshot.scannedSessionsCount).toBe(3);

    const hygieneTextRes = runHygieneAuditCommand({
      sinceDays: 14,
      dbPath,
      now: () => nowMs,
    });
    expect(hygieneTextRes.exitCode).toBe(0);
    expect(hygieneTextRes.output).toContain('会话换窗与卫生审计账单');
    expect(hygieneTextRes.output).toContain('sess-cli-hyg-1');
    expect(hygieneTextRes.output).toContain('已采纳压缩');

    const hygieneJsonRes = runHygieneAuditCommand({
      sinceDays: 14,
      dbPath,
      json: true,
      now: () => nowMs,
    });
    expect(hygieneJsonRes.exitCode).toBe(0);
    const hygieneSnapshot = JSON.parse(hygieneJsonRes.output) as SessionHygieneAuditSnapshot;
    expect(hygieneSnapshot.totalSessions).toBe(1);
    expect(hygieneSnapshot.adoptedCount).toBe(1);
    expect(hygieneSnapshot.adoptionRate).toBe(1);

    // Smoke test main() subcommand routing
    expect(
      await main([
        'ablation',
        '--days',
        '30',
        '--project',
        fixture.projectDir,
        '--home',
        fixture.homeDir,
        '--vigil-root',
        fixture.vigilRoot,
        '--json',
      ]),
    ).toBe(0);
    expect(
      await main(['hygiene-audit', '--since-days', '14', '--db', dbPath, '--json']),
    ).toBe(0);
  });

  it('routes context_ablation_* and hygiene_session_audit over LiveDaemon UnixSocketServer IPC', async () => {
    const root = makeTempDir('vigil-m65-ipc-');
    const fixture = setupAblationFixture(root);
    const dbPath = join(root, 'trace.db');
    const socketPath = join(root, 'pulse.sock');
    const store = createImmuneTraceStore({ dbPath });
    const ingestion = new ControlledIngestion();
    const ipc = new UnixSocketServer({ socketPath });

    const nowMs = Date.now();
    store.record({
      traceId: 'it_hygiene_ipc_1',
      timestamp: nowMs - 30_000,
      sessionId: 'sess-ipc-hygiene',
      agent: 'pi',
      projectKey: fixture.projectDir,
      ruleId: 'compaction_floor_high',
      category: 'hygiene',
      mode: 'alert',
      evidence: {
        citedFactIds: [],
        summary: '压缩后基底过高',
        metrics: {
          compactionCount: 3,
          postCompactionFloorRatio: 0.52,
          reasonCodes: 'compaction_floor_high',
        },
      },
      counterfactual: {
        status: 'confirmed_waste',
        evaluatedAt: nowMs - 10_000,
        note: '会话在提醒后结束或切换新窗（adopted_rolled_over）',
      },
      userFeedback: 'none',
    });

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: fixture.homeDir,
      vigilRoot: fixture.vigilRoot,
      immuneTraceStore: store,
      runtimeStateStore: null,
    });

    await daemon.start();
    cleanupFns.push(async () => {
      await daemon.stop();
    });

    // Feed a session event so collectActiveProjectDirs() discovers fixture.projectDir
    ingestion.onBatch?.({
      sessionId: 'sess-ipc-ablation',
      agentType: 'pi',
      cwd: fixture.projectDir,
      sourcePath: join(root, 'live.jsonl'),
      events: [
        {
          id: 'm1',
          parentId: null,
          ts: nowMs - 2_000,
          kind: 'session_meta',
          sessionId: 'sess-ipc-ablation',
          cwd: fixture.projectDir,
          agentType: 'pi',
        },
      ],
      warnings: [],
    });

    // 1. context_ablation_scan
    const scanMsg = await sendIpcRequest(
      socketPath,
      { type: 'context_ablation_scan', requestId: 'req-scan', windowDays: 30 },
      'context_ablation_snapshot',
    );
    expect(scanMsg.type).toBe('context_ablation_snapshot');
    let zombieId = '';
    if (scanMsg.type === 'context_ablation_snapshot') {
      expect(scanMsg.ok).toBe(true);
      expect(scanMsg.requestId).toBe('req-scan');
      expect(scanMsg.snapshot?.zombieCount).toBe(1);
      expect(scanMsg.snapshot?.items.some((i) => i.name === 'AGENTS.md')).toBe(true);
      zombieId = scanMsg.snapshot?.items.find((i) => i.name === 'zombie-skill')?.id ?? '';
    }
    expect(zombieId.length).toBeGreaterThan(0);

    // 2. context_ablation_archive
    const archiveMsg = await sendIpcRequest(
      socketPath,
      { type: 'context_ablation_archive', requestId: 'req-arch', assetId: zombieId },
      'context_ablation_action_result',
    );
    expect(archiveMsg.type).toBe('context_ablation_action_result');
    if (archiveMsg.type === 'context_ablation_action_result') {
      expect(archiveMsg.ok).toBe(true);
      expect(archiveMsg.requestId).toBe('req-arch');
      expect(archiveMsg.result.action).toBe('archive');
      expect(archiveMsg.result.snapshot?.archivedCount).toBe(1);
      expect(archiveMsg.result.snapshot?.zombieCount).toBe(0);
    }

    // 3. context_ablation_restore
    const restoreMsg = await sendIpcRequest(
      socketPath,
      { type: 'context_ablation_restore', requestId: 'req-rest', assetId: zombieId },
      'context_ablation_action_result',
    );
    expect(restoreMsg.type).toBe('context_ablation_action_result');
    if (restoreMsg.type === 'context_ablation_action_result') {
      expect(restoreMsg.ok).toBe(true);
      expect(restoreMsg.requestId).toBe('req-rest');
      expect(restoreMsg.result.action).toBe('restore');
      expect(restoreMsg.result.snapshot?.archivedCount).toBe(0);
      expect(restoreMsg.result.snapshot?.zombieCount).toBe(1);
    }

    // 4. hygiene_session_audit
    const auditMsg = await sendIpcRequest(
      socketPath,
      { type: 'hygiene_session_audit', requestId: 'req-hyg', sinceDays: 14 },
      'hygiene_session_audit_result',
    );
    expect(auditMsg.type).toBe('hygiene_session_audit_result');
    if (auditMsg.type === 'hygiene_session_audit_result') {
      expect(auditMsg.ok).toBe(true);
      expect(auditMsg.requestId).toBe('req-hyg');
      expect(auditMsg.snapshot.totalSessions).toBe(1);
      expect(auditMsg.snapshot.adoptedCount).toBe(1);
      expect(auditMsg.snapshot.sessions[0]?.outcome).toBe('adopted_rolled_over');
    }

    // Invalid archive request cleanly returns ok: false
    const invalidMsg = await sendIpcRequest(
      socketPath,
      { type: 'context_ablation_archive', requestId: 'req-bad', assetId: '' },
      'context_ablation_action_result',
    );
    if (invalidMsg.type === 'context_ablation_action_result') {
      expect(invalidMsg.ok).toBe(false);
    }
  });
});
