import { execFile } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GitWaveCheckpointAdapter } from '../src/adapters/git-ground-truth/wave-checkpoint.js';
import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { WaveCheckpointTracker } from '../src/app/daemon/checkpoint-tracker.js';
import { InteractionBroker } from '../src/app/daemon/interaction-broker.js';
import type { WorkWave } from '../src/domain/types.js';
import type { IpcServerMessage, WaveCheckpointPort } from '../src/ports/index.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout;
}

async function initRepoWithInitialCommit(repoDir: string): Promise<void> {
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(path.join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
  await writeFile(path.join(repoDir, 'b.ts'), 'export const b = 2;\n', 'utf8');
  await writeFile(path.join(repoDir, 'staged.ts'), 'export const staged = 0;\n', 'utf8');
  await writeFile(path.join(repoDir, 'unrelated.ts'), 'export const unrelated = 0;\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-1',
    title: '实现功能',
    startedAt: 1_735_000_000_000,
    isRunning: true,
    health: 'healthy',
    workers: [],
    touchedFiles: [],
    codeChanges: [],
    actionCount: 1,
    verifyPassCount: 0,
    verifyFailCount: 0,
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('GitWaveCheckpointAdapter (real git integration)', () => {
  it('captures wave snapshot with zero pollution to git log, branch, stash, and .git/index', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-test-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    // Pre-existing staged change in .git/index
    await writeFile(path.join(repoDir, 'staged.ts'), 'export const staged = 1;\n', 'utf8');
    await git(repoDir, ['add', 'staged.ts']);
    // Pre-existing unrelated dirty file
    await writeFile(path.join(repoDir, 'unrelated.ts'), 'export const unrelated = 99;\n', 'utf8');
    // Pre-existing untracked file
    await writeFile(path.join(repoDir, 'pre-untracked.txt'), 'keep me\n', 'utf8');

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-1');

    expect(captured).not.toBeNull();
    expect(captured!.waveId).toBe('wave-1');
    expect(captured!.treeSha).toMatch(/^[0-9a-f]{40}$/u);

    const logOutput = (await git(repoDir, ['log', '--oneline'])).trim();
    expect(logOutput.split('\n')).toHaveLength(1);
    expect(logOutput).toContain('initial commit');

    const branchesTagsLog = (await git(repoDir, ['log', '--branches', '--tags', '--oneline'])).trim();
    expect(branchesTagsLog.split('\n')).toHaveLength(1);
    expect(branchesTagsLog).toContain('initial commit');

    const branchOutput = (await git(repoDir, ['branch', '-a'])).trim();
    expect(branchOutput).toBe('* main');

    const tagOutput = (await git(repoDir, ['tag'])).trim();
    expect(tagOutput).toBe('');

    const stashOutput = (await git(repoDir, ['stash', 'list'])).trim();
    expect(stashOutput).toBe('');

    const cachedNames = (await git(repoDir, ['diff', '--cached', '--name-only'])).trim();
    expect(cachedNames).toBe('staged.ts');

    const vigilRefs = (await git(repoDir, ['for-each-ref', 'refs/vigil/checkpoints'])).trim();
    expect(vigilRefs).toContain(`refs/vigil/checkpoints/${captured!.checkpointId}`);
  });

  it('performs scoped rollback while preserving unrelated dirty files, removing new wave files, and keeping .git/index untouched', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-test-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    // Pre-existing staged change in .git/index
    await writeFile(path.join(repoDir, 'staged.ts'), 'export const staged = 1;\n', 'utf8');
    await git(repoDir, ['add', 'staged.ts']);
    // Baseline content for a.ts and b.ts
    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "baseline";\n', 'utf8');

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-1');
    expect(captured).not.toBeNull();

    // Simulate Wave 1 mutations + an unrelated dirty edit
    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "wave-edited";\n', 'utf8');
    await rm(path.join(repoDir, 'b.ts'));
    await writeFile(path.join(repoDir, 'c.ts'), 'export const c = "new-wave-file";\n', 'utf8');
    await writeFile(
      path.join(repoDir, 'unrelated.ts'),
      'export const unrelated = "user-dirty";\n',
      'utf8',
    );

    const rollbackResult = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts', 'b.ts', 'c.ts'],
    });

    expect(rollbackResult.ok).toBe(true);
    expect(rollbackResult.safetyCheckpointId).toBeTruthy();
    expect(rollbackResult.restoredFiles).toEqual(['a.ts', 'b.ts']);
    expect(rollbackResult.removedNewFiles).toEqual(['c.ts']);

    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe(
      'export const a = "baseline";\n',
    );
    expect(await readFile(path.join(repoDir, 'b.ts'), 'utf8')).toBe('export const b = 2;\n');
    await expect(stat(path.join(repoDir, 'c.ts'))).rejects.toThrow();

    // Unrelated file & staged index MUST remain untouched
    expect(await readFile(path.join(repoDir, 'unrelated.ts'), 'utf8')).toBe(
      'export const unrelated = "user-dirty";\n',
    );
    expect((await git(repoDir, ['diff', '--cached', '--name-only'])).trim()).toBe('staged.ts');
    expect(await git(repoDir, ['diff', '--cached', '--', 'staged.ts'])).toContain(
      '+export const staged = 1;',
    );
  });

  it('losslessly undoes rollback, restoring wave edits and newly created files byte-for-byte', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-test-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-undo');
    expect(captured).not.toBeNull();

    const waveAContent = 'export const a = "wave-v2";\n';
    const waveCContent = 'export const c = "created-by-wave";\n';
    await writeFile(path.join(repoDir, 'a.ts'), waveAContent, 'utf8');
    await rm(path.join(repoDir, 'b.ts'));
    await writeFile(path.join(repoDir, 'c.ts'), waveCContent, 'utf8');
    await writeFile(
      path.join(repoDir, 'unrelated.ts'),
      'export const unrelated = "untouched";\n',
      'utf8',
    );

    const rb = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts', 'b.ts', 'c.ts'],
    });
    expect(rb.ok).toBe(true);

    // Reload via fresh adapter instance to also verify metadata persistence across restarts
    const freshAdapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const undo = await freshAdapter.undoRollback(captured!.checkpointId, repoDir);
    expect(undo.ok).toBe(true);
    expect(undo.restoredFiles).toEqual(['a.ts', 'c.ts']);
    expect(undo.removedNewFiles).toEqual(['b.ts']);

    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe(waveAContent);
    await expect(stat(path.join(repoDir, 'b.ts'))).rejects.toThrow();
    expect(await readFile(path.join(repoDir, 'c.ts'), 'utf8')).toBe(waveCContent);
    expect(await readFile(path.join(repoDir, 'unrelated.ts'), 'utf8')).toBe(
      'export const unrelated = "untouched";\n',
    );
  });

  it('preserves executable permissions and symlinks across rollback and undo', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-test-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const scriptPath = path.join(repoDir, 'run.sh');
    await writeFile(scriptPath, '#!/bin/sh\necho v1\n', 'utf8');
    await chmod(scriptPath, 0o755);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-mode');
    expect(captured).not.toBeNull();

    await writeFile(scriptPath, '#!/bin/sh\necho v2\n', 'utf8');
    await chmod(scriptPath, 0o644);
    await git(repoDir, ['status']);

    const rb = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['run.sh'],
    });
    expect(rb.ok).toBe(true);
    expect(await readFile(scriptPath, 'utf8')).toBe('#!/bin/sh\necho v1\n');
    const restoredStat = await stat(scriptPath);
    expect(restoredStat.mode & 0o111).not.toBe(0);

    // Also verify symlink is not broken if committed/untracked
    const linkTarget = 'a.ts';
    const linkPath = path.join(repoDir, 'alias.ts');
    await execFileAsync('ln', ['-s', linkTarget, linkPath]);
    const cap2 = await adapter.capture(repoDir, 'wave-sym');
    await rm(linkPath);
    await writeFile(linkPath, 'not a symlink\n', 'utf8');
    const rb2 = await adapter.rollback({
      checkpointId: cap2!.checkpointId,
      cwd: repoDir,
      filePaths: ['alias.ts'],
    });
    expect(rb2.ok).toBe(true);
    const linkStat = await lstat(linkPath);
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(await readlink(linkPath)).toBe(linkTarget);
  });

  it('rejects path traversal and .git internal paths without touching anything', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-test-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const escapePath = path.join(path.dirname(repoDir), 'outside-secret.txt');
    await writeFile(escapePath, 'do-not-touch\n', 'utf8');
    tempDirs.push(escapePath);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-sec');
    expect(captured).not.toBeNull();

    const headBefore = await readFile(path.join(repoDir, '.git', 'HEAD'), 'utf8');
    const res = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['../outside-secret.txt', '.git/HEAD', '.git', ''],
    });

    expect(res.ok).toBe(false);
    expect(res.error).toBe('NO_VALID_FILES');
    expect(await readFile(escapePath, 'utf8')).toBe('do-not-touch\n');
    expect(await readFile(path.join(repoDir, '.git', 'HEAD'), 'utf8')).toBe(headBefore);
  });

  it('returns null cleanly when capturing in a non-git directory', async () => {
    const nonGitDir = await makeTempDir('vigil-nongit-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await writeFile(path.join(nonGitDir, 'note.txt'), 'hello\n', 'utf8');

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(nonGitDir, 'w1');
    expect(captured).toBeNull();
  });
});

describe('WaveCheckpointTracker & InteractionBroker linkage', () => {
  it('deduplicates capture per waveId, tracks active/rolled_back/undone transitions, and upgrades approval reversibility', async () => {
    let nowMs = 1_735_000_000_000;
    const updatedCwds: string[] = [];
    const cwd = '/tmp/vigil-tracker-repo';

    let captureCount = 0;
    const mockPort: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => {
        captureCount += 1;
        return {
          checkpointId: `ckpt-${waveId}-${captureCount}`,
          waveId,
          cwd: targetCwd,
          repoRoot: targetCwd,
          treeSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          capturedAt: nowMs,
        };
      }),
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: ['src/a.ts'],
        removedNewFiles: ['src/new.ts'],
        safetyCheckpointId: 'safety-1',
        summary: '已回退 1 个文件，清理 1 个新建文件',
      })),
      undoRollback: vi.fn(async (checkpointId: string) => ({
        ok: true,
        checkpointId,
        restoredFiles: ['src/new.ts'],
        removedNewFiles: [],
        safetyCheckpointId: 'safety-1',
        summary: '已撤销回退，恢复 1 个文件至回退前状态',
      })),
    };

    const tracker = new WaveCheckpointTracker({
      checkpointPort: mockPort,
      onUpdated: (cwdKey) => updatedCwds.push(cwdKey),
      now: () => nowMs,
    });

    expect(tracker.hasActiveCheckpoint(cwd)).toBe(false);

    const wave1 = makeWave({
      id: 'wave-1',
      codeChanges: [{ path: 'src/a.ts', addedLines: 5, removedLines: 1, symbols: [] }],
    });
    tracker.observeWorkspaceWave(cwd, wave1);
    // Repeated refresh for the same waveId MUST NOT trigger duplicate capture
    tracker.observeWorkspaceWave(cwd, {
      ...wave1,
      codeChanges: [
        { path: 'src/a.ts', addedLines: 5, removedLines: 1, symbols: [] },
        { path: 'src/new.ts', addedLines: 3, removedLines: 0, symbols: [] },
      ],
    });

    // Wait for async capture microtask
    await vi.waitFor(() => {
      expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    });
    expect(mockPort.capture).toHaveBeenCalledTimes(1);
    expect(updatedCwds).toContain(cwd);

    const inputMap = tracker.getCheckpointInputMap();
    expect(inputMap.get(cwd)?.checkpoint.status).toBe('ready');
    expect(inputMap.get(cwd)?.checkpoint.checkpointId).toBe('ckpt-wave-1-1');

    // Verify InteractionBroker automatically upgrades local workspace edits to reversible_snapshot
    const broker = new InteractionBroker({
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: () => undefined,
      now: () => nowMs,
      log: () => undefined,
      hasActiveWaveCheckpoint: (targetCwd) => tracker.hasActiveCheckpoint(targetCwd),
    });

    const permissionPromise = broker.handleRequest(
      {
        requestId: 'req-edit-1',
        kind: 'permission',
        agentType: 'pi',
        sessionId: 'sess-1',
        cwd,
        projectName: 'repo',
        toolName: 'Edit',
        command: `${cwd}/src/a.ts`,
        createdAt: nowMs,
        expiresAt: nowMs + 60_000,
      },
      { hasSubscribers: true },
    );
    await vi.waitFor(() => {
      expect(broker.getPendingInteractions()).toHaveLength(1);
    });
    const pending = broker.getPendingInteractions();
    expect(pending[0]?.brief?.reversibility).toBe('reversible_snapshot');
    broker.handleResponse({ requestId: 'req-edit-1', action: 'allow' });
    await permissionPromise;

    nowMs += 5_000;
    const rbResult = await tracker.rollbackWave({ cwd, waveId: 'wave-1' });
    expect(rbResult.ok).toBe(true);
    expect(mockPort.rollback).toHaveBeenCalledWith({
      checkpointId: 'ckpt-wave-1-1',
      cwd,
      filePaths: ['src/a.ts', 'src/new.ts'],
    });
    const rolledBackState = tracker.getCheckpointInputMap().get(cwd)?.checkpoint;
    expect(rolledBackState?.status).toBe('rolled_back');
    expect(rolledBackState?.canUndoRollback).toBe(true);
    expect(tracker.hasActiveCheckpoint(cwd)).toBe(false);

    nowMs += 5_000;
    const undoResult = await tracker.undoWaveRollback({ cwd, waveId: 'wave-1' });
    expect(undoResult.ok).toBe(true);
    const undoneState = tracker.getCheckpointInputMap().get(cwd)?.checkpoint;
    expect(undoneState?.status).toBe('undone');
    expect(undoneState?.canUndoRollback).toBe(false);
    expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);

    tracker.stop();
  });

  it('routes rollback_wave_checkpoint and undo_wave_rollback over UnixSocketServer IPC', async () => {
    const sockDir = await makeTempDir('vigil-ckpt-sock-');
    const socketPath = path.join(sockDir, 'daemon.sock');
    const server = new UnixSocketServer({ socketPath });
    const received: IpcServerMessage[] = [];

    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onRollbackWaveCheckpoint: async (req) => ({
        ok: true,
        summary: `已回退 ${req.filePaths?.length ?? 0} 个文件`,
        restoredCount: req.filePaths?.length ?? 0,
        removedCount: 1,
      }),
      onUndoWaveRollback: async (req) => ({
        ok: true,
        summary: `已撤销 ${req.waveId} 回退`,
        restoredCount: 1,
        removedCount: 0,
      }),
    });

    const client = new UnixSocketClient({ socketPath });
    client.onMessage((msg) => received.push(msg));
    try {
      await client.connect();
      client.send({
        type: 'rollback_wave_checkpoint',
        requestId: 'rb-req-1',
        cwd: '/tmp/repo',
        waveId: 'wave-1',
        checkpointId: 'ckpt-1',
        filePaths: ['src/a.ts', 'src/b.ts'],
      });
      await vi.waitFor(() => {
        expect(
          received.some((m) => m.type === 'wave_checkpoint_result' && m.requestId === 'rb-req-1'),
        ).toBe(true);
      });
      const rbMsg = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'wave_checkpoint_result' }> =>
          m.type === 'wave_checkpoint_result' && m.requestId === 'rb-req-1',
      );
      expect(rbMsg?.action).toBe('rollback');
      expect(rbMsg?.ok).toBe(true);
      expect(rbMsg?.restoredCount).toBe(2);
      expect(rbMsg?.removedCount).toBe(1);

      client.send({
        type: 'undo_wave_rollback',
        requestId: 'undo-req-1',
        cwd: '/tmp/repo',
        waveId: 'wave-1',
        checkpointId: 'ckpt-1',
      });
      await vi.waitFor(() => {
        expect(
          received.some((m) => m.type === 'wave_checkpoint_result' && m.requestId === 'undo-req-1'),
        ).toBe(true);
      });
      const undoMsg = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'wave_checkpoint_result' }> =>
          m.type === 'wave_checkpoint_result' && m.requestId === 'undo-req-1',
      );
      expect(undoMsg?.action).toBe('undo');
      expect(undoMsg?.ok).toBe(true);
      expect(undoMsg?.restoredCount).toBe(1);
    } finally {
      await client.close();
      await server.stop();
    }
  });
});
