import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GitGroundTruthAdapter } from '../../src/adapters/git-ground-truth/index.js';
import { GitWaveCheckpointAdapter } from '../../src/adapters/git-ground-truth/wave-checkpoint.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import {
  main as runCliMain,
  runFlightTimelineCommand,
  runImmuneStatusCommand,
} from '../../src/app/cli.js';
import { WaveCheckpointTracker } from '../../src/app/daemon/checkpoint-tracker.js';
import { ImmuneTraceCoordinator } from '../../src/app/daemon/immune-trace-coordinator.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine, buildFlightAnchorLabel } from '../../src/domain/index.js';
import type {
  FlightAnchorDiffResult,
  FlightTimelineSnapshot,
  ImmuneAuditSummarySnapshot,
  ImmuneTraceRecord,
  WorkWave,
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

function makeTempDir(prefix = 'vigil-m7-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(rootDir: string): string {
  const repoDir = join(rootDir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'vigil-test@example.com'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Vigil Test'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  writeFileSync(join(repoDir, 'app.ts'), 'export const version = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.ts'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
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

async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const val = await fn();
    if (val) {
      return val;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function sendIpcRequest<T extends IpcServerMessage>(
  socketPath: string,
  payload: Record<string, unknown>,
  predicate: (msg: IpcServerMessage) => msg is T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`IPC 请求超时：${JSON.stringify(payload)}`));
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
          if (predicate(msg)) {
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

function makeWave(overrides: Partial<WorkWave> & { readonly id: string }): WorkWave {
  return {
    mode: 'single_turn',
    title: '测试波次',
    summary: '实现特性',
    userPrompt: '修改 app.ts',
    agentTypes: ['claude-code'],
    startedAt: 1_736_700_000_000,
    isRunning: true,
    runningWorkerCount: 1,
    totalWorkerCount: 1,
    health: 'normal',
    evidenceLevel: 'unverified_mutation',
    actionCount: 1,
    mutationCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    dominantPhase: 'exploring',
    microSteps: [],
    workers: [],
    ...overrides,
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
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe('M7 Stage 2 Track 2A: Flight Recorder, Immune IPC & CLI Diagnostics', () => {
  it('WaveCheckpointTracker records all 4 anchor kinds, populates WaveCheckpointInfo, diffs & rolls back with safety snapshot', async () => {
    const root = makeTempDir('vigil-m7-tracker-');
    const repoDir = initTempGitRepo(root);
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: join(root, 'ckpt-meta'),
    });
    let nowMs = 1_736_700_000_000;
    const updatedCwds: string[] = [];

    const tracker = new WaveCheckpointTracker({
      checkpointPort: adapter,
      onUpdated: (cwdKey) => updatedCwds.push(cwdKey),
      now: () => nowMs,
    });
    cleanupFns.push(() => tracker.stop());

    const waveId = 'wave:single:sess-1:turn-1';
    tracker.observeWorkspaceWave(
      repoDir,
      makeWave({
        id: waveId,
        primarySessionId: 'sess-1',
        mutationCount: 0,
      }),
    );

    await waitFor(() => tracker.hasActiveCheckpoint(repoDir));
    let info = tracker.getCheckpointInputMap().get(repoDir)?.checkpoint;
    expect(info?.anchorCount).toBe(1);
    expect(info?.latestAnchorKind).toBe('wave_start');
    expect(info?.latestAnchorLabel).toBe('波次开始');

    // Mutate file and capture pre_compact, pre_subagent_merge, pre_immune_action
    nowMs += 3000;
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 2;\n', 'utf8');
    const compactRes = await tracker.captureAnchor({
      cwd: repoDir,
      waveId,
      sessionId: 'sess-1',
      anchorKind: 'pre_compact',
      label: buildFlightAnchorLabel('pre_compact', { contextFillRatio: 0.84 }),
      dedupeUnchangedTree: true,
    });
    expect(compactRes).not.toBeNull();

    // Debounce suppresses immediate duplicate pre_compact within 1.8s
    nowMs += 500;
    const debounced = await tracker.captureAnchor({
      cwd: repoDir,
      waveId,
      sessionId: 'sess-1',
      anchorKind: 'pre_compact',
      label: buildFlightAnchorLabel('pre_compact', { contextFillRatio: 0.85 }),
      dedupeUnchangedTree: true,
    });
    expect(debounced).toBeNull();

    nowMs += 3000;
    writeFileSync(join(repoDir, 'extra.ts'), 'export const extra = true;\n', 'utf8');
    const mergeRes = await tracker.captureAnchor({
      cwd: repoDir,
      waveId,
      sessionId: 'sess-1',
      anchorKind: 'pre_subagent_merge',
      label: buildFlightAnchorLabel('pre_subagent_merge', { subagentRole: 'audit-core' }),
      dedupeUnchangedTree: true,
    });
    expect(mergeRes).not.toBeNull();

    nowMs += 3000;
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 999;\n', 'utf8');
    const immuneRes = await tracker.captureAnchor({
      cwd: repoDir,
      waveId,
      sessionId: 'sess-1',
      anchorKind: 'pre_immune_action',
      label: buildFlightAnchorLabel('pre_immune_action', { ruleLabel: 'shadow_evidence_tamper' }),
      dedupeUnchangedTree: false,
    });
    expect(immuneRes).not.toBeNull();

    info = tracker.getCheckpointInputMap().get(repoDir)?.checkpoint;
    expect(info?.anchorCount).toBe(4);
    expect(info?.latestAnchorKind).toBe('pre_immune_action');
    expect(info?.latestAnchorLabel).toBe('毁证据熔断前');

    const timeline = await tracker.listFlightTimeline({ cwd: repoDir, waveId });
    expect(timeline.totalAnchors).toBe(4);
    expect(timeline.anchors.map((a) => a.anchorKind)).toEqual([
      'pre_immune_action',
      'pre_subagent_merge',
      'pre_compact',
      'wave_start',
    ]);

    // Diff wave_start anchor against working tree
    const waveStartAnchor = timeline.anchors.find((a) => a.anchorKind === 'wave_start')!;
    const diff = await tracker.diffFlightAnchor({
      cwd: repoDir,
      checkpointId: waveStartAnchor.checkpointId,
    });
    expect(diff.ok).toBe(true);
    expect(diff.totalChangedFiles).toBe(2);
    expect(diff.files.map((f) => f.path).sort()).toEqual(['app.ts', 'extra.ts']);

    // Rollback to pre_compact (where app.ts was version = 2 and extra.ts did not exist)
    const compactAnchor = timeline.anchors.find((a) => a.anchorKind === 'pre_compact')!;
    const rollbackOutcome = await tracker.rollbackToFlightAnchor({
      cwd: repoDir,
      checkpointId: compactAnchor.checkpointId,
      waveId,
      reason: '回退至压缩前健康锚点',
    });
    expect(rollbackOutcome.result.ok).toBe(true);
    expect(rollbackOutcome.result.safetyCheckpointId).toMatch(/^safety-/u);
    expect(readFileSync(join(repoDir, 'app.ts'), 'utf8')).toBe('export const version = 2;\n');
    expect(existsSync(join(repoDir, 'extra.ts'))).toBe(false);

    const postInfo = tracker.getCheckpointInputMap().get(repoDir)?.checkpoint;
    expect(postInfo?.status).toBe('rolled_back');
    expect(postInfo?.canUndoRollback).toBe(true);
    expect(rollbackOutcome.timeline?.latestRollbackAnchorId).toBe(compactAnchor.checkpointId);
    expect(updatedCwds.length).toBeGreaterThanOrEqual(4);

    // Hydrate a fresh WaveCheckpointTracker from persisted repo metadata
    const hydratedTracker = new WaveCheckpointTracker({
      checkpointPort: adapter,
      onUpdated: () => undefined,
      now: () => nowMs,
    });
    cleanupFns.push(() => hydratedTracker.stop());
    hydratedTracker.observeWorkspaceWave(repoDir, makeWave({ id: 'wave:single:sess-1:turn-2' }));
    const hydratedTimeline = await hydratedTracker.listFlightTimeline({ cwd: repoDir });
    expect(hydratedTimeline.totalAnchors).toBe(4);
  }, 15_000);

  it('LiveDaemon wires 4 automatic anchors, IPC round-trips, immuneRuleModes broadcast, and memory hygiene', async () => {
    const root = makeTempDir('vigil-m7-daemon-');
    const repoDir = initTempGitRepo(root);
    const homeDir = join(root, 'home');
    mkdirSync(homeDir, { recursive: true });
    const guardConfigPath = join(homeDir, '.agentpulse', 'guard-config.json');
    const socketPath = join(root, 'vigil.sock');
    const dbPath = join(root, 'trace.db');
    const traceStore = createImmuneTraceStore({ dbPath });

    let nowMs = 1_736_700_000_000;
    const ingestion = new ControlledIngestion();
    const ipc = new UnixSocketServer({ socketPath });
    const checkpointAdapter = new GitWaveCheckpointAdapter({
      metadataDir: join(root, 'ckpt-meta'),
    });

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      groundTruth: new GitGroundTruthAdapter(),
      waveCheckpoint: checkpointAdapter,
      waveDiffFetcher: false,
      immuneTraceStore: traceStore,
      homeDir,
      guardConfigPath,
      runtimeStateStore: null,
      now: () => nowMs,
    });

    await daemon.start();
    cleanupFns.push(async () => {
      await daemon.stop();
    });

    // Subscribe a long-lived client to observe immune_audit_summary_result broadcasts
    const broadcastEvents: IpcServerMessage[] = [];
    const subscriber = createConnection(socketPath);
    subscriber.setEncoding('utf8');
    let subBuf = '';
    subscriber.on('data', (chunk: string) => {
      subBuf += chunk;
      let idx = subBuf.indexOf('\n');
      while (idx !== -1) {
        const line = subBuf.slice(0, idx).trim();
        subBuf = subBuf.slice(idx + 1);
        if (line.length > 0) {
          broadcastEvents.push(JSON.parse(line) as IpcServerMessage);
        }
        idx = subBuf.indexOf('\n');
      }
    });
    await new Promise<void>((resolve) => {
      subscriber.on('connect', () => {
        subscriber.write(`${JSON.stringify({ type: 'subscribe' })}\n`);
        resolve();
      });
    });
    cleanupFns.push(() => {
      subscriber.destroy();
    });

    // 1) wave_start via user_prompt_submit beacon + batch facts (check memory-hygiene in-place append)
    const batch1: LiveFactsBatch = {
      sessionId: 'sess-parent',
      agentType: 'claude-code',
      cwd: repoDir,
      sourcePath: join(root, 'parent.jsonl'),
      events: [
        {
          id: 'f-prompt-1',
          parentId: null,
          ts: nowMs,
          kind: 'user_prompt',
          text: '请修改 app.ts 并运行测试',
        },
        {
          id: 'f-act-1',
          parentId: 'f-prompt-1',
          ts: nowMs + 100,
          kind: 'action_started',
          callId: 'c-1',
          tool: 'Write',
          category: 'mutate',
          targetPath: 'app.ts',
        },
      ],
      warnings: [],
    };
    ingestion.onBatch!(batch1);

    // Wait for async wave_start baseline capture to settle before mutating workspace files
    await waitFor(async () => {
      const resp = await sendIpcRequest(
        socketPath,
        { type: 'flight_timeline_list', requestId: 'ft-init', cwd: repoDir },
        (m): m is Extract<IpcServerMessage, { type: 'flight_timeline_result' }> =>
          m.type === 'flight_timeline_result' && m.requestId === 'ft-init',
      );
      return resp.snapshot.anchors.some((a) => a.anchorKind === 'wave_start');
    });

    const internalRecords = (daemon as unknown as {
      records: Map<string, { facts: unknown[]; lastActivityAt: number; isActive: boolean }>;
    }).records;
    const parentRec = [...internalRecords.values()][0]!;
    const initialFactsRef = parentRec.facts;

    // Second batch appends in-place without O(N^2) array spread copy
    nowMs += 2000;
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 2;\n', 'utf8');
    ingestion.onBatch!({
      sessionId: 'sess-parent',
      agentType: 'claude-code',
      cwd: repoDir,
      sourcePath: join(root, 'parent.jsonl'),
      events: [
        {
          id: 'f-act-1-done',
          parentId: 'f-act-1',
          ts: nowMs,
          kind: 'action_finished',
          callId: 'c-1',
          tool: 'Write',
          category: 'mutate',
          isError: false,
        },
        {
          id: 'f-compact-1',
          parentId: 'f-act-1-done',
          ts: nowMs + 50,
          kind: 'compaction',
          tokensBefore: 160_000,
          summarySnippet: 'compacted',
        },
      ],
      warnings: [],
    });
    expect(parentRec.facts).toBe(initialFactsRef);
    expect(parentRec.facts.length).toBe(4);

    // 2) pre_subagent_merge when a child subagent transitions from running to idle
    nowMs += 2500;
    writeFileSync(join(repoDir, 'sub.ts'), 'export const sub = 1;\n', 'utf8');
    ingestion.onBatch!({
      sessionId: 'sess-child',
      agentType: 'claude-code',
      cwd: repoDir,
      sourcePath: join(root, 'child.jsonl'),
      events: [
        {
          id: 'c-meta',
          parentId: null,
          ts: nowMs,
          kind: 'session_meta',
          agentType: 'claude-code',
          cwd: repoDir,
          parentSession: 'sess-parent',
          subagentType: 'verifier',
        },
        {
          id: 'c-prompt',
          parentId: 'c-meta',
          ts: nowMs + 10,
          kind: 'user_prompt',
          text: 'verify code',
        },
      ],
      warnings: [],
    });
    nowMs += 100;
    ingestion.onBatch!({
      sessionId: 'sess-child',
      agentType: 'claude-code',
      cwd: repoDir,
      sourcePath: join(root, 'child.jsonl'),
      events: [
        {
          id: 'c-end',
          parentId: 'c-prompt',
          ts: nowMs,
          kind: 'lifecycle',
          state: 'idle',
        },
      ],
      warnings: [],
    });

    // 3) pre_immune_action via interaction_request with requiresSafetyCheckpoint / immune_guard
    nowMs += 2500;
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 3;\n', 'utf8');
    const pendingPromise = daemon.handleInteractionRequest(
      {
        requestId: 'req-immune-1',
        kind: 'permission',
        origin: 'vigil_policy_hook',
        transport: 'protocol_hook',
        presentationMode: 'policy_gate',
        policyRuleLabel: 'shadow_evidence_tamper',
        agentType: 'claude-code',
        sessionId: 'sess-parent',
        cwd: repoDir,
        projectName: 'repo',
        toolName: 'Bash',
        createdAt: nowMs,
        expiresAt: nowMs + 5000,
        command: 'git commit --no-verify',
        reason: '检测到绕过校验门禁',
        requiresSafetyCheckpoint: true,
      } as unknown as Parameters<LiveDaemon['handleInteractionRequest']>[0],
      { hasSubscribers: true },
    );
    await waitFor(() =>
      daemon.getPendingInteractions().some((item) => item.requestId === 'req-immune-1'),
    );
    daemon.handleInteractionResponse({
      requestId: 'req-immune-1',
      action: 'allow',
    });
    await pendingPromise;

    // Wait for all 4 anchors to appear over IPC flight_timeline_list
    const timelineMsg = await waitFor(async () => {
      const resp = await sendIpcRequest(
        socketPath,
        { type: 'flight_timeline_list', requestId: 'ft-1', cwd: repoDir },
        (m): m is Extract<IpcServerMessage, { type: 'flight_timeline_result' }> =>
          m.type === 'flight_timeline_result' && m.requestId === 'ft-1',
      );
      const kinds = new Set(resp.snapshot.anchors.map((a) => a.anchorKind));
      if (
        kinds.has('wave_start') &&
        kinds.has('pre_compact') &&
        kinds.has('pre_subagent_merge') &&
        kinds.has('pre_immune_action')
      ) {
        return resp;
      }
      return undefined;
    });

    const snapshot: FlightTimelineSnapshot = timelineMsg.snapshot;
    expect(snapshot.totalAnchors).toBeGreaterThanOrEqual(4);
    const waveStartAnchors = snapshot.anchors.filter((a) => a.anchorKind === 'wave_start');
    const waveStart = waveStartAnchors[waveStartAnchors.length - 1]!;

    // IPC flight_anchor_diff round-trip
    const diffMsg = await sendIpcRequest(
      socketPath,
      {
        type: 'flight_anchor_diff',
        requestId: 'fd-1',
        cwd: repoDir,
        checkpointId: waveStart.checkpointId,
      },
      (m): m is Extract<IpcServerMessage, { type: 'flight_anchor_diff_result' }> =>
        m.type === 'flight_anchor_diff_result' && m.requestId === 'fd-1',
    );
    const diff: FlightAnchorDiffResult = diffMsg.diff;
    expect(diff.ok).toBe(true);
    expect(diff.totalChangedFiles).toBe(2);

    // IPC flight_rollback_anchor round-trip
    const rollbackMsg = await sendIpcRequest(
      socketPath,
      {
        type: 'flight_rollback_anchor',
        requestId: 'fr-1',
        cwd: repoDir,
        checkpointId: waveStart.checkpointId,
        reason: 'IPC 测试回滚',
      },
      (m): m is Extract<IpcServerMessage, { type: 'flight_rollback_result' }> =>
        m.type === 'flight_rollback_result' && m.requestId === 'fr-1',
    );
    expect(rollbackMsg.result.ok).toBe(true);
    expect(rollbackMsg.result.safetyCheckpointId).toMatch(/^safety-/u);
    expect(rollbackMsg.timeline?.latestRollbackAnchorId).toBe(waveStart.checkpointId);
    expect(readFileSync(join(repoDir, 'app.ts'), 'utf8')).toBe('export const version = 1;\n');
    expect(existsSync(join(repoDir, 'sub.ts'))).toBe(false);

    // IPC runtime_guardrail_config with immuneRuleModes -> updates guard-config.json & broadcasts immune_audit_summary_result
    const ackMsg = await sendIpcRequest(
      socketPath,
      {
        type: 'runtime_guardrail_config',
        immuneRuleModes: { shadow_loop_breaker: 'soft_block' },
      },
      (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
        m.type === 'ack' && m.requestType === 'runtime_guardrail_config',
    );
    expect(ackMsg.ok).toBe(true);

    const guardRaw = JSON.parse(readFileSync(guardConfigPath, 'utf8')) as {
      immuneRuleModes?: Record<string, string>;
    };
    expect(guardRaw.immuneRuleModes).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    const broadcastedSummary = await waitFor(() =>
      broadcastEvents.find(
        (m): m is Extract<IpcServerMessage, { type: 'immune_audit_summary_result' }> =>
          m.type === 'immune_audit_summary_result' &&
          m.summary.activeModes?.shadow_loop_breaker === 'soft_block',
      ),
    );
    expect(broadcastedSummary.ok).toBe(true);
    expect(broadcastedSummary.summary.activeModes?.shadow_loop_breaker).toBe('soft_block');

    // 4) Memory hygiene: checkStalled settles idle session to inactive and evicts >4h idle unpinned sessions
    nowMs += 100;
    ingestion.onBatch!({
      sessionId: 'sess-parent',
      agentType: 'claude-code',
      cwd: repoDir,
      sourcePath: join(root, 'parent.jsonl'),
      events: [
        {
          id: 'f-parent-idle',
          parentId: 'f-compact-1',
          ts: nowMs,
          kind: 'lifecycle',
          state: 'idle',
        },
      ],
      warnings: [],
    });
    nowMs += 5 * 60 * 60 * 1000;
    daemon.checkStalled();
    daemon.checkStalled();
    expect(internalRecords.size).toBe(0);
  }, 15_000);

  it('ImmuneTraceCoordinator.getAuditSummary populates activeModes, executionMode, and graduationGapReason', () => {
    const root = makeTempDir('vigil-m7-coord-');
    const homeDir = join(root, 'home');
    const agentpulseDir = join(homeDir, '.agentpulse');
    mkdirSync(agentpulseDir, { recursive: true });
    writeFileSync(
      join(agentpulseDir, 'guard-config.json'),
      JSON.stringify({
        immuneRuleModes: {
          shadow_loop_breaker: 'soft_block',
          shadow_unverified_stop: 'shadow',
          shadow_evidence_tamper: 'shadow',
        },
      }),
      'utf8',
    );

    const dbPath = join(root, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = 1_736_700_000_000;
    const trace: ImmuneTraceRecord = {
      traceId: 'it_loop_1',
      timestamp: nowMs - 1000,
      sessionId: 'sess-1',
      agent: 'claude-code',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f1'],
        summary: '连续 4 次相同报错',
        commandNormalized: 'npm test',
        errorFingerprint: 'TS2322',
      },
      counterfactual: {
        status: 'confirmed_waste',
        evaluatedAt: nowMs,
        extraFailureSteps: 1,
        extraWastedMs: 4200,
      },
      userFeedback: 'none',
    };
    store.record(trace);

    const coordinator = new ImmuneTraceCoordinator({
      store,
      homeDir,
      now: () => nowMs,
    });

    const summary = coordinator.getAuditSummary(30);
    expect(summary.totalTraces).toBe(1);
    expect(summary.activeModes).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'shadow',
      shadow_checklist_incomplete: 'shadow',
    });
    const loopRule = summary.rules.find((r) => r.ruleId === 'shadow_loop_breaker');
    expect(loopRule?.executionMode).toBe('soft_block');
    expect(loopRule?.graduationGapReason).toBe('样本观察中（当前 1/10 次）');
  });

  it('CLI commands immune-status --json and flight-timeline --json produce valid structured JSON', async () => {
    const root = makeTempDir('vigil-m7-cli-');
    const repoDir = initTempGitRepo(root);
    const guardConfigPath = join(root, 'guard-config.json');
    const dbPath = join(root, 'trace.db');
    writeFileSync(
      guardConfigPath,
      JSON.stringify({
        immuneRuleModes: {
          shadow_loop_breaker: 'shadow',
          shadow_unverified_stop: 'soft_block',
          shadow_evidence_tamper: 'shadow',
        },
      }),
      'utf8',
    );

    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: join(root, 'ckpt-meta'),
    });
    await adapter.capture(repoDir, 'wave:cli:1', {
      anchorKind: 'wave_start',
      label: '波次开始',
    });

    let immuneOut = '';
    const immuneCode = runImmuneStatusCommand({
      days: 7,
      dbPath,
      guardConfigPath,
      json: true,
      stdout: {
        write(chunk: string) {
          immuneOut += chunk;
        },
      },
    });
    expect(immuneCode).toBe(0);
    const parsedImmune = JSON.parse(immuneOut) as ImmuneAuditSummarySnapshot;
    expect(parsedImmune.totalTraces).toBe(0);
    expect(parsedImmune.activeModes?.shadow_unverified_stop).toBe('soft_block');

    let timelineOut = '';
    const timelineCode = await runFlightTimelineCommand({
      cwd: repoDir,
      json: true,
      stdout: {
        write(chunk: string) {
          timelineOut += chunk;
        },
      },
    });
    expect(timelineCode).toBe(0);
    const parsedTimeline = JSON.parse(timelineOut) as FlightTimelineSnapshot;
    expect(parsedTimeline.cwd).toBe(repoDir);
    expect(Array.isArray(parsedTimeline.anchors)).toBe(true);

    // Sanity check CLI main parser dispatch for immune-status --json
    const exitCode = await runCliMain([
      'immune-status',
      '--days',
      '7',
      '--db',
      dbPath,
      '--guard-config',
      guardConfigPath,
      '--json',
    ]);
    expect(exitCode).toBe(0);
  });

  it('IPC flight_rollback_anchor blocks on concurrent peer overlap, supports selective safeRollbackPaths, and allows explicit allowPeerOverlap override', async () => {
    const root = makeTempDir('vigil-m7-peer-ipc-');
    const repoDir = initTempGitRepo(root);
    writeFileSync(join(repoDir, 'shared.ts'), 'export const shared = 0;\n', 'utf8');
    writeFileSync(join(repoDir, 'peer.ts'), 'export const peer = 0;\n', 'utf8');
    execFileSync('git', ['add', 'shared.ts', 'peer.ts'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add shared and peer'], { cwd: repoDir, stdio: 'ignore' });

    const socketPath = join(root, 'vigil.sock');
    let nowMs = 1_736_800_000_000;
    const ingestion = new ControlledIngestion();
    const ipc = new UnixSocketServer({ socketPath });
    const checkpointAdapter = new GitWaveCheckpointAdapter({
      metadataDir: join(root, 'ckpt-meta'),
    });

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      groundTruth: new GitGroundTruthAdapter(),
      waveCheckpoint: checkpointAdapter,
      waveDiffFetcher: false,
      homeDir: join(root, 'home'),
      runtimeStateStore: null,
      now: () => nowMs,
    });
    await daemon.start();
    cleanupFns.push(async () => {
      await daemon.stop();
    });

    // Session A starts and captures clean wave_start baseline
    ingestion.onBatch!({
      sessionId: 'sess-a',
      agentType: 'claude-code',
      cwd: repoDir,
      sourcePath: join(root, 'sess-a.jsonl'),
      events: [
        { id: 'a-prompt', parentId: null, ts: nowMs, kind: 'user_prompt', text: 'modify app.ts' },
      ],
      warnings: [],
    });

    const timelineMsg = await waitFor(async () => {
      const resp = await sendIpcRequest(
        socketPath,
        { type: 'flight_timeline_list', requestId: 'ft-peer-1', cwd: repoDir, sessionId: 'sess-a' },
        (m): m is Extract<IpcServerMessage, { type: 'flight_timeline_result' }> =>
          m.type === 'flight_timeline_result' && m.requestId === 'ft-peer-1',
      );
      return resp.snapshot.anchors.find((a) => a.anchorKind === 'wave_start');
    });

    // Session A mutates app.ts & shared.ts (plus a Bash-created bash-side.ts)
    nowMs += 1000;
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 10;\n', 'utf8');
    writeFileSync(join(repoDir, 'shared.ts'), 'export const shared = 10;\n', 'utf8');
    writeFileSync(join(repoDir, 'bash-side.ts'), 'export const bashSide = true;\n', 'utf8');
    ingestion.onBatch!({
      sessionId: 'sess-a',
      agentType: 'claude-code',
      cwd: repoDir,
      sourcePath: join(root, 'sess-a.jsonl'),
      events: [
        {
          id: 'a-act-1',
          parentId: 'a-prompt',
          ts: nowMs,
          kind: 'action_started',
          callId: 'a-c1',
          tool: 'Write',
          category: 'mutate',
          targetPath: 'app.ts',
        },
        {
          id: 'a-act-2',
          parentId: 'a-prompt',
          ts: nowMs + 10,
          kind: 'action_started',
          callId: 'a-c2',
          tool: 'Write',
          category: 'mutate',
          targetPath: 'shared.ts',
        },
      ],
      warnings: [],
    });

    // Session B concurrently mutates shared.ts & peer.ts in the same repo
    nowMs += 500;
    writeFileSync(join(repoDir, 'shared.ts'), 'export const shared = 20;\n', 'utf8');
    writeFileSync(join(repoDir, 'peer.ts'), 'export const peer = 20;\n', 'utf8');
    ingestion.onBatch!({
      sessionId: 'sess-b',
      agentType: 'codex',
      cwd: repoDir,
      sourcePath: join(root, 'sess-b.jsonl'),
      events: [
        { id: 'b-prompt', parentId: null, ts: nowMs, kind: 'user_prompt', text: 'modify shared & peer' },
        {
          id: 'b-act-1',
          parentId: 'b-prompt',
          ts: nowMs + 10,
          kind: 'action_started',
          callId: 'b-c1',
          tool: 'Write',
          category: 'mutate',
          targetPath: 'shared.ts',
        },
        {
          id: 'b-act-2',
          parentId: 'b-prompt',
          ts: nowMs + 20,
          kind: 'action_started',
          callId: 'b-c2',
          tool: 'Write',
          category: 'mutate',
          targetPath: 'peer.ts',
        },
      ],
      warnings: [],
    });

    // 1) Default IPC flight_rollback_anchor blocks due to peer conflict
    const blockedResp = await sendIpcRequest(
      socketPath,
      {
        type: 'flight_rollback_anchor',
        requestId: 'fr-peer-block',
        cwd: repoDir,
        checkpointId: timelineMsg.checkpointId,
        waveId: timelineMsg.waveId,
      },
      (m): m is Extract<IpcServerMessage, { type: 'flight_rollback_result' }> =>
        m.type === 'flight_rollback_result' && m.requestId === 'fr-peer-block',
    );
    expect(blockedResp.result.ok).toBe(false);
    expect(blockedResp.status).toBe('blocked_by_peer_conflict');
    expect(blockedResp.result.status).toBe('blocked_by_peer_conflict');
    expect(blockedResp.peerConflictPaths?.slice().sort()).toEqual(['peer.ts', 'shared.ts']);
    expect(blockedResp.safeRollbackPaths?.slice().sort()).toEqual(['app.ts', 'bash-side.ts']);
    expect(blockedResp.bashUntrackedPaths).toEqual(['bash-side.ts']);
    expect(readFileSync(join(repoDir, 'app.ts'), 'utf8')).toBe('export const version = 10;\n');
    expect(readFileSync(join(repoDir, 'shared.ts'), 'utf8')).toBe('export const shared = 20;\n');
    expect(readFileSync(join(repoDir, 'peer.ts'), 'utf8')).toBe('export const peer = 20;\n');

    // 2) Selective rollback with safeRollbackPaths rolls back A's files + Bash artifact, preserving B's files
    const selectiveResp = await sendIpcRequest(
      socketPath,
      {
        type: 'flight_rollback_anchor',
        requestId: 'fr-peer-selective',
        cwd: repoDir,
        checkpointId: timelineMsg.checkpointId,
        waveId: timelineMsg.waveId,
        filePaths: blockedResp.safeRollbackPaths,
      },
      (m): m is Extract<IpcServerMessage, { type: 'flight_rollback_result' }> =>
        m.type === 'flight_rollback_result' && m.requestId === 'fr-peer-selective',
    );
    expect(selectiveResp.result.ok).toBe(true);
    expect(selectiveResp.status).toBe('ok');
    expect(selectiveResp.bashUntrackedPaths).toEqual(['bash-side.ts']);
    expect(readFileSync(join(repoDir, 'app.ts'), 'utf8')).toBe('export const version = 1;\n');
    expect(existsSync(join(repoDir, 'bash-side.ts'))).toBe(false);
    expect(readFileSync(join(repoDir, 'shared.ts'), 'utf8')).toBe('export const shared = 20;\n');
    expect(readFileSync(join(repoDir, 'peer.ts'), 'utf8')).toBe('export const peer = 20;\n');

    // 3) Explicit allowPeerOverlap: true forces rollback of peer-touched files as well
    const forcedResp = await sendIpcRequest(
      socketPath,
      {
        type: 'flight_rollback_anchor',
        requestId: 'fr-peer-force',
        cwd: repoDir,
        checkpointId: timelineMsg.checkpointId,
        waveId: timelineMsg.waveId,
        allowPeerOverlap: true,
      },
      (m): m is Extract<IpcServerMessage, { type: 'flight_rollback_result' }> =>
        m.type === 'flight_rollback_result' && m.requestId === 'fr-peer-force',
    );
    expect(forcedResp.result.ok).toBe(true);
    expect(forcedResp.status).toBe('ok');
    expect(readFileSync(join(repoDir, 'shared.ts'), 'utf8')).toBe('export const shared = 0;\n');
    expect(readFileSync(join(repoDir, 'peer.ts'), 'utf8')).toBe('export const peer = 0;\n');
  }, 15_000);
});
