import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  extractMatchingLinesChunked,
  readFileLinesChunked,
} from '../../src/adapters/shared/chunked-file-reader.js';
import { SmartFlowBackgroundSyncer } from '../../src/app/daemon/smartflow-syncer.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetWorkbenchSnapshot,
  FactEvent,
  SemanticAnnotation,
} from '../../src/domain/types.js';
import type {
  AssetWorkbenchPort,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];

function makeTempDirSync(prefix = 'vigil-slimdown-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeTempDir(prefix = 'vigil-slimdown-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

class StubIngestion implements LiveIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }
  async stop(): Promise<void> {
    this.onBatch = undefined;
  }
}

class StubIpc implements IpcServerPort {
  readonly socketPath = '/tmp/vigil-slimdown-stub.sock';
  handlers: IpcServerHandlers | undefined;
  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }
  broadcast(_message: IpcServerMessage): void {}
  async stop(): Promise<void> {
    this.handlers = undefined;
  }
}

class StubDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'stub';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `stub:${request.sessionId}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: 1,
    };
  }
}

describe('Track 1C: Daemon & Tailer Memory Slim-Down', () => {
  it('readFileLinesChunked handles split multi-byte UTF-8 CJK characters across 17-byte chunks and tracks exact nextOffset', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'utf8-chunked.jsonl');

    const line1 = JSON.stringify({ id: 1, msg: '你好世界：多字节字符边界测试' });
    const line2 = JSON.stringify({ id: 2, msg: '第二行中文内容确保不被截断' });
    const partialLine = '{"id":3,"msg":"未换行半行';
    const fullContent = `${line1}\n${line2}\n${partialLine}`;
    await writeFile(filePath, fullContent, 'utf8');

    const seenLines: string[] = [];
    const result = await readFileLinesChunked(
      filePath,
      (line) => {
        seenLines.push(line);
      },
      { chunkBytes: 17 },
    );

    expect(seenLines).toEqual([line1, line2]);
    expect(result.remainder).toBe(partialLine);
    expect(result.bytesRead).toBe(Buffer.byteLength(fullContent, 'utf8'));
    expect(result.nextOffset).toBe(
      result.bytesRead - Buffer.byteLength(partialLine, 'utf8'),
    );
    expect(result.remainderBytes.toString('utf8')).toBe(partialLine);
  });

  it('extractMatchingLinesChunked stops early and extracts only requested step_index lines', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'transcript_full.jsonl');

    const lines: string[] = [];
    for (let step = 0; step < 200; step += 1) {
      lines.push(
        JSON.stringify({
          step_index: step,
          type: 'PLANNER_RESPONSE',
          content: `payload-${step}-${'x'.repeat(200)}`,
        }),
      );
    }
    await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');

    const needed = new Set<number>([3, 12]);
    let inspectedCount = 0;
    const matches = await extractMatchingLinesChunked(
      filePath,
      (line) => {
        inspectedCount += 1;
        const parsed = JSON.parse(line) as { step_index?: number };
        if (typeof parsed.step_index === 'number' && needed.has(parsed.step_index)) {
          return parsed.step_index;
        }
        return undefined;
      },
      needed.size,
      undefined,
      { chunkBytes: 512 },
    );

    expect(matches.size).toBe(2);
    expect(JSON.parse(matches.get(3)!)).toMatchObject({ step_index: 3 });
    expect(JSON.parse(matches.get(12)!)).toMatchObject({ step_index: 12 });
    // Early termination: should stop around step 12 without scanning all 200 lines
    expect(inspectedCount).toBe(13);
  });

  it('LiveDaemon bounds record.facts on long sessions and evicts excess unpinned inactive sessions via LRU while preserving active and pinned sessions', async () => {
    const home = makeTempDirSync('vigil-daemon-mem-');
    const vigilRoot = path.join(home, '.vigil');
    let nowMs = 1_740_000_000_000;
    const ingestion = new StubIngestion();
    const ipc = new StubIpc();

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new StubDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
      now: () => nowMs,
    });
    await daemon.start();

    try {
      // 1) Long session > 600 facts -> bounded cleanly
      const longFacts: FactEvent[] = [
        {
          id: 'long-meta',
          parentId: null,
          ts: nowMs,
          kind: 'session_meta',
          sessionId: 'sess-long',
          cwd: path.join(home, 'repo-long'),
          agentType: 'claude-code',
        },
        {
          id: 'long-prompt',
          parentId: 'long-meta',
          ts: nowMs + 1,
          kind: 'user_prompt',
          text: 'run long task',
        },
      ];
      let prevId = 'long-prompt';
      for (let i = 0; i < 750; i += 1) {
        const startId = `long-start-${i}`;
        const endId = `long-end-${i}`;
        longFacts.push(
          {
            id: startId,
            parentId: prevId,
            ts: nowMs + 10 + i * 2,
            kind: 'action_started',
            callId: `call-${i}`,
            tool: 'read_file',
            category: 'inspect',
          },
          {
            id: endId,
            parentId: startId,
            ts: nowMs + 11 + i * 2,
            kind: 'action_finished',
            callId: `call-${i}`,
            tool: 'read_file',
            isError: false,
            durationMs: 1,
          },
        );
        prevId = endId;
      }
      daemon.handleBatch({
        sessionId: 'sess-long',
        agentType: 'claude-code',
        cwd: path.join(home, 'repo-long'),
        sourcePath: path.join(home, 'long.jsonl'),
        events: longFacts,
        reset: true,
        warnings: [],
      });

      const internalRecords = (
        daemon as unknown as {
          records: Map<string, { sessionId: string; facts: readonly FactEvent[]; isActive: boolean }>;
        }
      ).records;
      const longRecord = [...internalRecords.values()].find((r) => r.facts.length > 0 && r.facts.at(-1)?.id === prevId);
      expect(longRecord).toBeDefined();
      expect(longRecord!.facts.length).toBeLessThanOrEqual(600);
      expect(longRecord!.facts.length).toBe(400);

      // 2) Create 12 inactive unpinned sessions + 1 pinned inactive session + keep sess-long active
      // Mark mountedAntigravitySessionIds so sess-pinned is pinned
      ipc.handlers?.onClientFocusState?.({
        updatedAt: nowMs,
        mountedAntigravitySessionIds: ['sess-pinned'],
      });

      const oldActivityBase = nowMs - 40 * 60 * 1000; // 40m ago (> 30m IDLE_INACTIVE_AFTER_MS, < 45m evictIdleAfterMs)
      for (let i = 0; i < 12; i += 1) {
        const sid = `sess-old-${i}`;
        const ts = oldActivityBase + i * 1_000;
        daemon.handleBatch({
          sessionId: sid,
          agentType: 'claude-code',
          cwd: path.join(home, `repo-${i}`),
          sourcePath: path.join(home, `old-${i}.jsonl`),
          events: [
            {
              id: `${sid}-meta`,
              parentId: null,
              ts,
              kind: 'session_meta',
              sessionId: sid,
              cwd: path.join(home, `repo-${i}`),
              agentType: 'claude-code',
            },
            {
              id: `${sid}-idle`,
              parentId: `${sid}-meta`,
              ts: ts + 100,
              kind: 'lifecycle',
              state: 'idle',
            },
          ],
          reset: true,
          warnings: [],
        });
      }

      // Pinned inactive session with oldest timestamp (would be evicted if not pinned)
      daemon.handleBatch({
        sessionId: 'sess-pinned',
        agentType: 'antigravity',
        cwd: path.join(home, 'repo-pinned'),
        sourcePath: path.join(home, 'pinned.jsonl'),
        events: [
          {
            id: 'pinned-meta',
            parentId: null,
            ts: oldActivityBase - 10_000,
            kind: 'session_meta',
            sessionId: 'sess-pinned',
            cwd: path.join(home, 'repo-pinned'),
            agentType: 'antigravity',
          },
          {
            id: 'pinned-idle',
            parentId: 'pinned-meta',
            ts: oldActivityBase - 9_000,
            kind: 'lifecycle',
            state: 'idle',
          },
        ],
        reset: true,
        warnings: [],
      });

      // Run checkStalled() -> evicts oldest 4 of the 12 unpinned inactive sessions (leaving default cap 8)
      daemon.checkStalled();

      const remainingIds = new Set(
        [...internalRecords.values()].map((r) => r.sessionId),
      );
      expect(remainingIds.has('sess-long')).toBe(true);
      expect(remainingIds.has('sess-pinned')).toBe(true);
      // Oldest 4 unpinned (0, 1, 2, 3) must be evicted; newest 8 (4..11) must remain
      for (let i = 0; i < 4; i += 1) {
        expect(remainingIds.has(`sess-old-${i}`)).toBe(false);
      }
      for (let i = 4; i < 12; i += 1) {
        expect(remainingIds.has(`sess-old-${i}`)).toBe(true);
      }
    } finally {
      await daemon.stop();
    }

    // 3) Verify custom maxInactiveRecords override works cleanly
    const customDaemon = new LiveDaemon({
      ingestion: new StubIngestion(),
      ipc: new StubIpc(),
      diagnoser: new StubDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
      maxInactiveRecords: 3,
      now: () => nowMs,
    });
    await customDaemon.start();
    try {
      const oldBase = nowMs - 40 * 60 * 1000;
      for (let i = 0; i < 5; i += 1) {
        const sid = `sess-custom-${i}`;
        const ts = oldBase + i * 1_000;
        customDaemon.handleBatch({
          sessionId: sid,
          agentType: 'claude-code',
          cwd: path.join(home, `repo-custom-${i}`),
          sourcePath: path.join(home, `custom-${i}.jsonl`),
          events: [
            {
              id: `${sid}-meta`,
              parentId: null,
              ts,
              kind: 'session_meta',
              sessionId: sid,
              cwd: path.join(home, `repo-custom-${i}`),
              agentType: 'claude-code',
            },
            {
              id: `${sid}-idle`,
              parentId: `${sid}-meta`,
              ts: ts + 100,
              kind: 'lifecycle',
              state: 'idle',
            },
          ],
          reset: true,
          warnings: [],
        });
      }
      customDaemon.checkStalled();
      const customIds = new Set(customDaemon.getSnapshots().map((s) => s.sessionId));
      expect(customIds.has('sess-custom-0')).toBe(false);
      expect(customIds.has('sess-custom-1')).toBe(false);
      expect(customIds.has('sess-custom-2')).toBe(true);
      expect(customIds.has('sess-custom-3')).toBe(true);
      expect(customIds.has('sess-custom-4')).toBe(true);
    } finally {
      await customDaemon.stop();
    }
  });

  it('LiveDaemon avoids duplicate startup getWorkbenchSnapshot() scan during v2 migration fallback', async () => {
    const home = makeTempDirSync('vigil-wb-dedupe-');
    const vigilRoot = path.join(home, '.vigil');
    let snapshotCalls = 0;
    let migrated = false;

    const makeSnap = (): AssetWorkbenchSnapshot => ({
      candidates: [],
      rejectedCandidates: [],
      distillPolicy: {
        autoDeliveryContractsEnabled: false,
        idleSemanticBudgetPerDay: 5,
        autoSemanticJudgeEnabled: false,
      },
      legacyAuditFindings: [],
      idleBudgetStatus: {
        dailyLimit: 5,
        usedToday: 0,
        pendingSemanticCount: 0,
        hasLlmConfigured: false,
      },
      livePrompts: [],
      unreadCandidateCount: 0,
    });

    const workbench: AssetWorkbenchPort = {
      listCandidates: () => [],
      applyDecision: (d: AssetDecisionRequest): AssetDecisionResult => ({
        candidateId: d.candidateId,
        action: d.action,
        ok: true,
        message: 'ok',
      }),
      getWorkbenchSnapshot: () => {
        snapshotCalls += 1;
        return makeSnap();
      },
      needsV2MigrationScan: () => !migrated,
      markV2MigrationCompleted: () => {
        migrated = true;
      },
    };

    const daemon = new LiveDaemon({
      ingestion: new StubIngestion(),
      ipc: new StubIpc(),
      diagnoser: new StubDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      runtimeStateStore: null,
      codexAppServerBridge: null,
      v2MigrationDelayMs: 10,
    });
    await daemon.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(migrated).toBe(true);
      // 1st call at start(), refreshAssetCandidates() after migration -> 2 total (NOT 3 from duplicate loadAssetWorkbenchSnapshotSafe!)
      expect(snapshotCalls).toBe(2);
    } finally {
      await daemon.stop();
    }
  });

  it('SmartFlowBackgroundSyncer.runCompactNow() invokes compact CLI cleanly, fail-opens on error, and auto-compacts after 24h', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-13T00:00:00.000Z'));
      const calls: Array<readonly string[]> = [];
      const errors: string[] = [];
      let shouldFailCompact = false;

      const syncer = new SmartFlowBackgroundSyncer({
        onError: (detail) => errors.push(detail),
        runner: async (args) => {
          calls.push(args);
          if (args[0] === 'compact' && shouldFailCompact) {
            throw new Error('compact locked');
          }
          if (args[0] === 'compact') {
            return JSON.stringify({ ok: true, purged: 12 });
          }
          return JSON.stringify({
            totals: { syncedFiles: 0, newTurns: 0, newInvocations: 0 },
            byAgent: [],
          });
        },
      });

      // 1) Initial runOnce() does not invoke compact
      await syncer.runOnce();
      expect(calls).toEqual([['sync', '--days', '14', '--json']]);

      // 2) runCompactNow() invokes exact CLI contract
      const ok = await syncer.runCompactNow();
      expect(ok).toBe(true);
      expect(calls[1]).toEqual(['compact', '--retain-days', '45', '--json']);

      // 3) Error in compact fails open without throwing and reports via onError
      shouldFailCompact = true;
      const failed = await syncer.runCompactNow();
      expect(failed).toBe(false);
      expect(errors).toEqual(['smartflow compact error: compact locked']);

      // 4) Advance 24h -> next runOnce() triggers auto-compact automatically
      shouldFailCompact = false;
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1);
      await syncer.runOnce();
      expect(calls.slice(-2)).toEqual([
        ['sync', '--days', '14', '--json'],
        ['compact', '--retain-days', '45', '--json'],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
