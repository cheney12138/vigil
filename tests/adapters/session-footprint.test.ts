import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionEngine } from '../../src/domain/index.js';
import type { SessionDiskFootprint } from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
  SessionFootprintProbeInput,
  SessionFootprintProbePort,
} from '../../src/ports/index.js';
import {
  SessionFootprintRegistry,
  antigravityFootprintResolver,
  claudeCodeFootprintResolver,
  codexFootprintResolver,
  createDefaultSessionFootprintProbe,
  genericFallbackResolver,
  isSafeTrashablePath,
  piFootprintResolver,
} from '../../src/adapters/session-footprint/index.js';
import { SessionFootprintTracker } from '../../src/app/daemon/footprint-tracker.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix = 'vigil-footprint-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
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

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('isSafeTrashablePath security guard', () => {
  const guard = {
    homeDir: '/Users/alice',
    cwd: '/tmp/my-project',
    sourcePath: '/Users/alice/.gemini/antigravity/brain/sess-1/.system_generated/logs/transcript.jsonl',
  };

  it('allows explicit /tmp, /private/tmp, /var/folders, and Antigravity scratch paths', () => {
    expect(isSafeTrashablePath('/tmp/vigil-shot.png', guard)).toBe(true);
    expect(isSafeTrashablePath('/private/tmp/build-output.log', guard)).toBe(true);
    expect(isSafeTrashablePath('/var/folders/ab/cd/T/preview.webp', guard)).toBe(true);
    expect(
      isSafeTrashablePath('/Users/alice/.gemini/antigravity/brain/sess-1/scratch', guard),
    ).toBe(true);
    expect(
      isSafeTrashablePath('/Users/alice/.gemini/antigravity/brain/sess-1/scratch/debug.log', guard),
    ).toBe(true);
  });

  it('rejects /, homeDir, cwd, inside cwd, enclosing cwd, .git, traversal, and relative paths', () => {
    expect(isSafeTrashablePath('/', guard)).toBe(false);
    expect(isSafeTrashablePath('/Users/alice', guard)).toBe(false);
    expect(isSafeTrashablePath('/Users/alice/Documents/notes.md', guard)).toBe(false);
    expect(isSafeTrashablePath('/tmp/my-project', guard)).toBe(false);
    expect(isSafeTrashablePath('/tmp/my-project/src/index.ts', guard)).toBe(false);
    expect(isSafeTrashablePath('/private/tmp/my-project/src/index.ts', guard)).toBe(false);
    expect(isSafeTrashablePath('/tmp', guard)).toBe(false);
    expect(isSafeTrashablePath('/tmp/repo/.git/HEAD', guard)).toBe(false);
    expect(isSafeTrashablePath('relative/path.tmp', guard)).toBe(false);
    expect(isSafeTrashablePath('/tmp/../etc/passwd', guard)).toBe(false);
    expect(
      isSafeTrashablePath(
        '/Users/alice/.gemini/antigravity/brain/sess-1/scratch/../../etc/passwd',
        guard,
      ),
    ).toBe(false);
  });

  it('never allows sourcePath, ancestors/descendants of sourcePath, or AGY transcript logs', () => {
    expect(isSafeTrashablePath(guard.sourcePath, guard)).toBe(false);
    expect(
      isSafeTrashablePath('/Users/alice/.gemini/antigravity/brain/sess-1/.system_generated/logs', guard),
    ).toBe(false);
    expect(
      isSafeTrashablePath('/Users/alice/.gemini/antigravity/brain/sess-1', guard),
    ).toBe(false);
    expect(
      isSafeTrashablePath('/Users/alice/.gemini/antigravity/brain/sess-1/plan.md', guard),
    ).toBe(false);
    expect(
      isSafeTrashablePath('/Users/alice/.gemini/antigravity/brain/../evil/scratch', guard),
    ).toBe(false);

    const tmpSourceGuard = {
      homeDir: '/Users/alice',
      cwd: '/Users/alice/work/app',
      sourcePath: '/tmp/claude-session/sess-9.jsonl',
    };
    expect(isSafeTrashablePath('/tmp/claude-session/sess-9.jsonl', tmpSourceGuard)).toBe(false);
    expect(isSafeTrashablePath('/tmp/claude-session', tmpSourceGuard)).toBe(false);
  });

  it('rejects paths inside homeDir even when homeDir itself sits under /var/folders in tests', () => {
    const testGuard = {
      homeDir: '/var/folders/zz/test-home',
      cwd: '/var/folders/zz/test-project',
    };
    expect(
      isSafeTrashablePath(
        '/var/folders/zz/test-home/.gemini/antigravity/brain/s1/.system_generated/logs/transcript.jsonl',
        testGuard,
      ),
    ).toBe(false);
    expect(
      isSafeTrashablePath('/var/folders/zz/test-home/.claude/projects/foo/s1.jsonl', testGuard),
    ).toBe(false);
    expect(
      isSafeTrashablePath('/var/folders/zz/test-home/.gemini/antigravity/brain/s1/scratch', testGuard),
    ).toBe(true);
    expect(isSafeTrashablePath('/var/folders/zz/ephemeral/out.log', testGuard)).toBe(true);
  });
});

describe('SessionFootprintRegistry & agent resolvers', () => {
  it('measures Antigravity footprint without double-counting transcript or scratch inside brain', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'workspace');
    const ephemeralDir = path.join(root, 'ephemeral');
    const sessionId = 'conv-123_abc';

    const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', sessionId);
    const logsDir = path.join(brainDir, '.system_generated', 'logs');
    const scratchDir = path.join(brainDir, 'scratch');
    await mkdir(logsDir, { recursive: true });
    await mkdir(scratchDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(ephemeralDir, { recursive: true });

    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const planPath = path.join(brainDir, 'task.md');
    const scratchFile1 = path.join(scratchDir, 'a.tmp');
    const scratchFile2 = path.join(scratchDir, 'b.log');
    const observedTmp = path.join(ephemeralDir, 'screenshot.png');
    const projectFile = path.join(cwd, 'src.ts');

    await writeFile(transcriptPath, 'x'.repeat(100));
    await writeFile(planPath, 'y'.repeat(50));
    await writeFile(scratchFile1, 'z'.repeat(30));
    await writeFile(scratchFile2, 'w'.repeat(20));
    await writeFile(observedTmp, 'p'.repeat(40));
    await writeFile(projectFile, 'c'.repeat(999));

    const probe = createDefaultSessionFootprintProbe({ homeDir, now: () => 42_000 });
    const footprint = await probe.probe({
      sessionId,
      agentType: 'antigravity',
      cwd,
      sourcePath: transcriptPath,
      observedTempPaths: [observedTmp, projectFile, transcriptPath],
    });

    expect(footprint).toBeDefined();
    expect(footprint?.sessionFileBytes).toBe(100);
    expect(footprint?.artifactDirBytes).toBe(50);
    expect(footprint?.tempFileCount).toBe(3);
    expect(footprint?.tempFileBytes).toBe(90);
    expect(footprint?.totalBytes).toBe(240);
    expect(footprint?.inspectPath).toBe(brainDir);
    expect(footprint?.trashablePaths).toEqual([scratchDir, observedTmp]);
    expect(footprint?.trashablePaths).not.toContain(transcriptPath);
    expect(footprint?.trashablePaths).not.toContain(projectFile);
    expect(footprint?.measuredAt).toBe(42_000);
  });

  it('rejects path traversal in Antigravity sessionId', () => {
    const targets = antigravityFootprintResolver.resolveTargets(
      {
        sessionId: '../escape',
        agentType: 'agy',
        cwd: '/tmp/proj',
        sourcePath: '/tmp/safe/transcript.jsonl',
      },
      { homeDir: '/Users/alice' },
    );
    expect(targets.artifactPaths).toEqual([]);
    expect(targets.trashableCandidatePaths).toEqual([]);
    expect(targets.inspectPath).toBe('/tmp/safe');
  });

  it('resolves Claude Code sibling subagent dir and file-history safely', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'proj');
    const projectDir = path.join(homeDir, '.claude', 'projects', 'demo');
    const sessionId = 'claude-sess-1';
    const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
    const subagentsDir = path.join(projectDir, sessionId, 'subagents');
    const fileHistoryDir = path.join(homeDir, '.claude', 'file-history', sessionId);
    const ephemeralTmp = path.join(root, 'tmp-shot.png');

    await mkdir(subagentsDir, { recursive: true });
    await mkdir(fileHistoryDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeFile(jsonlPath, 'a'.repeat(120));
    await writeFile(path.join(subagentsDir, 'agent-1.jsonl'), 'b'.repeat(80));
    await writeFile(path.join(fileHistoryDir, 'v1'), 'c'.repeat(60));
    await writeFile(ephemeralTmp, 'd'.repeat(25));

    const probe = createDefaultSessionFootprintProbe({ homeDir, now: () => 50_000 });
    const footprint = await probe.probe({
      sessionId,
      agentType: 'claude-code',
      cwd,
      sourcePath: jsonlPath,
      observedTempPaths: [ephemeralTmp, jsonlPath],
    });

    expect(footprint).toEqual({
      sessionFileBytes: 120,
      artifactDirBytes: 140,
      tempFileCount: 1,
      tempFileBytes: 25,
      totalBytes: 285,
      inspectPath: projectDir,
      trashablePaths: [ephemeralTmp],
      measuredAt: 50_000,
    });
  });

  it('supports Pi, Codex, generic fallback for unknown agents, and 1-liner custom registration', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'repo');
    const logsDir = path.join(homeDir, 'logs');
    const piFile = path.join(logsDir, 'pi.jsonl');
    const codexFile = path.join(logsDir, 'codex.jsonl');
    const cursorFile = path.join(logsDir, 'cursor.sqlite');
    const customArtifactDir = path.join(homeDir, '.goose', 'artifacts', 'g1');
    const tmpLog = path.join(root, 'run.log');

    await mkdir(logsDir, { recursive: true });
    await mkdir(customArtifactDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeFile(piFile, '1'.repeat(10));
    await writeFile(codexFile, '2'.repeat(20));
    await writeFile(cursorFile, '3'.repeat(30));
    await writeFile(path.join(customArtifactDir, 'trace.json'), '4'.repeat(40));
    await writeFile(tmpLog, '5'.repeat(15));

    const probe = createDefaultSessionFootprintProbe({ homeDir, now: () => 999 });
    expect(probe.resolveForAgent('pi').id).toBe(piFootprintResolver.id);
    expect(probe.resolveForAgent('multica').id).toBe(piFootprintResolver.id);
    expect(probe.resolveForAgent('codex').id).toBe(codexFootprintResolver.id);
    expect(probe.resolveForAgent('cursor').id).toBe(genericFallbackResolver.id);
    expect(probe.resolveForAgent('opencode').id).toBe(genericFallbackResolver.id);

    const piFootprint = await probe.probe({
      sessionId: 'pi-1',
      agentType: 'pi',
      cwd,
      sourcePath: piFile,
      observedTempPaths: [tmpLog],
    });
    expect(piFootprint?.sessionFileBytes).toBe(10);
    expect(piFootprint?.tempFileBytes).toBe(15);
    expect(piFootprint?.totalBytes).toBe(25);

    const codexFootprint = await probe.probe({
      sessionId: 'codex-1',
      agentType: 'codex',
      cwd,
      sourcePath: codexFile,
    });
    expect(codexFootprint?.sessionFileBytes).toBe(20);
    expect(codexFootprint?.inspectPath).toBe(logsDir);

    const cursorFootprint = await probe.probe({
      sessionId: 'cursor-1',
      agentType: 'cursor',
      cwd,
      sourcePath: cursorFile,
      observedTempPaths: [tmpLog],
    });
    expect(cursorFootprint?.sessionFileBytes).toBe(30);
    expect(cursorFootprint?.tempFileBytes).toBe(15);
    expect(cursorFootprint?.totalBytes).toBe(45);

    // 1-liner extensibility for new Agent #N
    probe.register({
      id: 'goose',
      agentTypes: ['goose'],
      resolveTargets: (input, env) => ({
        artifactPaths: [path.join(env.homeDir, '.goose', 'artifacts', input.sessionId)],
        trashableCandidatePaths: [],
        inspectPath: path.join(env.homeDir, '.goose', 'artifacts', input.sessionId),
      }),
    });
    const gooseFootprint = await probe.probe({
      sessionId: 'g1',
      agentType: 'goose',
      cwd,
    });
    expect(gooseFootprint?.artifactDirBytes).toBe(40);
    expect(gooseFootprint?.inspectPath).toBe(customArtifactDir);
  });

  it('never follows symlinks and enforces maxWalkDepth, maxWalkEntries, and undefined on missing files', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'repo');
    const secretFile = path.join(root, 'secret.txt');
    const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', 's-sym');
    const scratchDir = path.join(brainDir, 'scratch');
    const deepDir = path.join(brainDir, 'l1', 'l2', 'l3', 'l4');

    await mkdir(scratchDir, { recursive: true });
    await mkdir(deepDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeFile(secretFile, 'S'.repeat(500));
    await writeFile(path.join(scratchDir, 'real.tmp'), 'R'.repeat(12));
    await writeFile(path.join(deepDir, 'too-deep.txt'), 'D'.repeat(200));
    await symlink(secretFile, path.join(scratchDir, 'evil-link.tmp'));

    const boundedProbe = new SessionFootprintRegistry({
      homeDir,
      maxWalkDepth: 3,
      maxWalkEntries: 50,
      resolvers: [antigravityFootprintResolver],
    });

    const footprint = await boundedProbe.probe({
      sessionId: 's-sym',
      agentType: 'antigravity',
      cwd,
    });
    expect(footprint?.tempFileCount).toBe(1);
    expect(footprint?.tempFileBytes).toBe(12);
    expect(footprint?.artifactDirBytes).toBe(0);
    expect(footprint?.totalBytes).toBe(12);

    // Entry cap check
    const tinyCapProbe = new SessionFootprintRegistry({
      homeDir,
      maxWalkDepth: 4,
      maxWalkEntries: 2,
      resolvers: [claudeCodeFootprintResolver],
    });
    const claudeDir = path.join(homeDir, '.claude', 'projects', 'p1');
    await mkdir(claudeDir, { recursive: true });
    const claudeFile = path.join(claudeDir, 'c1.jsonl');
    await writeFile(claudeFile, 'X'.repeat(25));
    const capped = await tinyCapProbe.probe({
      sessionId: 'c1',
      agentType: 'claude',
      cwd,
      sourcePath: claudeFile,
    });
    expect(capped?.sessionFileBytes).toBe(25);

    // Nothing exists => undefined
    const missing = await boundedProbe.probe({
      sessionId: 'does-not-exist',
      agentType: 'cursor',
      cwd,
      sourcePath: path.join(root, 'missing-dir', 'none.jsonl'),
    });
    expect(missing).toBeUndefined();
  });
});

describe('SessionFootprintTracker', () => {
  const sampleFootprint = (totalBytes: number, tempFileCount = 0): SessionDiskFootprint => ({
    sessionFileBytes: totalBytes,
    artifactDirBytes: 0,
    tempFileCount,
    tempFileBytes: 0,
    totalBytes,
    inspectPath: '/Users/alice/.claude/projects/demo',
    trashablePaths: [],
    measuredAt: 1000,
  });

  it('throttles by throttleMs, dedupes in-flight, and reruns once on forceRefresh', async () => {
    let now = 10_000;
    const first = deferred<SessionDiskFootprint | undefined>();
    const second = deferred<SessionDiskFootprint | undefined>();
    const probeFn = vi
      .fn<SessionFootprintProbePort['probe']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const onUpdated = vi.fn<(sessionId: string) => void>();

    const tracker = new SessionFootprintTracker({
      probe: { probe: probeFn },
      throttleMs: 60_000,
      now: () => now,
      onUpdated,
    });

    const input: SessionFootprintProbeInput = {
      sessionId: 's1',
      agentType: 'claude',
      cwd: '/Users/alice/app',
    };

    tracker.observeSession(input);
    tracker.observeSession(input);
    expect(probeFn).toHaveBeenCalledTimes(1);

    // Settle while first probe is still in flight => queued for follow-up refresh
    tracker.observeSession(input, { forceRefresh: true });

    first.resolve(sampleFootprint(100));
    await flushMicrotasks();

    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(probeFn).toHaveBeenCalledTimes(2);

    // Second returns identical footprint => no redundant onUpdated
    second.resolve(sampleFootprint(100));
    await flushMicrotasks();
    expect(onUpdated).toHaveBeenCalledTimes(1);

    // Within 60s throttle => skipped
    now += 30_000;
    tracker.observeSession(input);
    expect(probeFn).toHaveBeenCalledTimes(2);

    // Past 60s throttle & value changed => runs and fires onUpdated
    now += 35_000;
    probeFn.mockResolvedValueOnce(sampleFootprint(250, 1));
    tracker.observeSession(input);
    await flushMicrotasks();
    expect(probeFn).toHaveBeenCalledTimes(3);
    expect(onUpdated).toHaveBeenCalledTimes(2);
    expect(tracker.getFootprintMap().get('s1')?.totalBytes).toBe(250);
  });

  it('supports prune and stop without leaking late in-flight results', async () => {
    const pending = deferred<SessionDiskFootprint | undefined>();
    const probeFn = vi.fn<SessionFootprintProbePort['probe']>().mockReturnValue(pending.promise);
    const onUpdated = vi.fn();

    const tracker = new SessionFootprintTracker({
      probe: { probe: probeFn },
      onUpdated,
    });

    tracker.observeSession({ sessionId: 's1', agentType: 'pi', cwd: '/repo' });
    tracker.prune(new Set(['other']));
    pending.resolve(sampleFootprint(500));
    await flushMicrotasks();
    expect(tracker.getFootprintMap().size).toBe(0);
    expect(onUpdated).not.toHaveBeenCalled();

    const pendingStop = deferred<SessionDiskFootprint | undefined>();
    probeFn.mockReturnValueOnce(pendingStop.promise);
    tracker.observeSession({ sessionId: 's2', agentType: 'pi', cwd: '/repo' });
    tracker.stop();
    pendingStop.resolve(sampleFootprint(700));
    await flushMicrotasks();
    expect(tracker.getFootprintMap().size).toBe(0);
    expect(onUpdated).not.toHaveBeenCalled();
  });
});

describe('LiveDaemon SessionFootprintTracker wiring', () => {
  it('collects noise temp paths from facts, injects footprints into workspaces, and force-refreshes on settle', async () => {
    const root = await makeTempDir();
    const cwd = '/Users/dev/demo-repo';
    const messages: IpcServerMessage[] = [];
    const probeCalls: SessionFootprintProbeInput[] = [];

    const ingestion: LiveIngestionPort = {
      async start() {},
      async stop() {},
    };
    const ipc: IpcServerPort = {
      socketPath: path.join(root, 'vigil.sock'),
      async start(_handlers: IpcServerHandlers) {},
      broadcast(msg) {
        messages.push(msg);
      },
      async stop() {},
    };
    const diagnoser: SemanticDiagnoserPort = {
      name: 'noop',
      async diagnose() {
        throw new Error('not expected');
      },
    };
    const footprintProbe: SessionFootprintProbePort = {
      async probe(input) {
        probeCalls.push(input);
        return {
          sessionFileBytes: 1024,
          artifactDirBytes: 256,
          tempFileCount: input.observedTempPaths?.length ?? 0,
          tempFileBytes: 64,
          totalBytes: 1344,
          inspectPath: cwd,
          trashablePaths: [],
          measuredAt: 2000,
        };
      },
    };

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser,
      createEngine: () => new SessionEngine(),
      codexAppServerBridge: null,
      runtimeStateStore: null,
      footprintProbe,
      now: () => 2000,
    });

    const batch1: LiveFactsBatch = {
      agentType: 'claude-code',
      sessionId: 'sess-live-1',
      cwd,
      sourcePath: path.join(root, 'sess-live-1.jsonl'),
      events: [
        {
          kind: 'user_prompt',
          id: 'p1',
          parentId: null,
          ts: 1000,
          text: 'inspect logs',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'p1',
          ts: 1100,
          callId: 'c1',
          tool: 'Read',
          category: 'inspect',
          targetPath: '/tmp/vigil-shot.png',
        },
        {
          kind: 'action_started',
          id: 'a2',
          parentId: 'p1',
          ts: 1200,
          callId: 'c2',
          tool: 'Edit',
          category: 'mutate',
          targetPath: path.join(cwd, 'src/index.ts'),
        },
      ],
    };

    daemon.handleBatch(batch1);
    await flushMicrotasks();

    expect(probeCalls).toHaveLength(1);
    expect(probeCalls[0]?.observedTempPaths).toEqual(['/tmp/vigil-shot.png']);
    expect(messages.some((msg) => msg.type === 'session_update')).toBe(true);

    // Session settles => forceRefresh: true even within 60s throttle window
    daemon.handleBatch({
      agentType: 'claude-code',
      sessionId: 'sess-live-1',
      cwd,
      events: [
        {
          kind: 'action_finished',
          id: 'a1-end',
          parentId: 'p1',
          ts: 1300,
          callId: 'c1',
          tool: 'Read',
          isError: false,
        },
        {
          kind: 'action_finished',
          id: 'a2-end',
          parentId: 'p1',
          ts: 1400,
          callId: 'c2',
          tool: 'Edit',
          isError: false,
        },
        {
          kind: 'lifecycle',
          id: 'e1',
          parentId: 'p1',
          ts: 1500,
          state: 'idle',
        },
      ],
    });
    await flushMicrotasks();

    expect(probeCalls).toHaveLength(2);
    await daemon.stop();
  });
});
