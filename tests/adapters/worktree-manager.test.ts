import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GitWaveCheckpointAdapter } from '../../src/adapters/git-ground-truth/wave-checkpoint.js';
import {
  GitWorktreeManager,
  sanitizeSlug,
} from '../../src/adapters/git-ground-truth/worktree-manager.js';
import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import type { IpcServerMessage } from '../../src/ports/index.js';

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

async function initRepo(parentDir: string, name = 'repo'): Promise<{
  readonly repoDir: string;
  readonly metaDir: string;
}> {
  const repoDir = path.join(parentDir, name);
  const metaDir = path.join(parentDir, 'meta');
  await mkdir(repoDir, { recursive: true });
  await mkdir(metaDir, { recursive: true });

  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(path.join(repoDir, 'README.md'), '# Vigil Test Repo\nline 2\n', 'utf8');
  await writeFile(path.join(repoDir, 'shared.ts'), 'export const value = 1;\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);

  return {
    repoDir: await realpath(repoDir),
    metaDir: await realpath(metaDir),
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

describe('sanitizeSlug', () => {
  it('normalizes special characters, collapses dashes, enforces 32 chars, and falls back to task', () => {
    expect(sanitizeSlug('Feat/Add_Auth--Flow!')).toBe('feat-add-auth-flow');
    expect(sanitizeSlug('___***___')).toBe('task');
    expect(sanitizeSlug('a'.repeat(50))).toBe('a'.repeat(32));
  });
});

describe('GitWorktreeManager (real git integration)', () => {
  it('creates an isolated worktree under .vigil-worktrees/ with vigil/* branch and resolves mainRepoRoot from subdir', async () => {
    const suiteDir = await makeTempDir('vigil-wt-create-');
    const { repoDir, metaDir } = await initRepo(suiteDir);
    const subDir = path.join(repoDir, 'packages', 'sub');
    await mkdir(subDir, { recursive: true });

    const checkpointAdapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const manager = new GitWorktreeManager({
      checkpointAdapter,
      now: () => 1_735_000_000_000,
    });

    const created = await manager.createIsolatedWorktree({
      repoRoot: subDir,
      branchSlug: 'Phase6B Feature!!',
    });

    expect(created.ok).toBe(true);
    expect(created.action).toBe('create');
    expect(created.mainRepoRoot).toBe(repoDir);
    expect(created.branch).toMatch(/^vigil\/phase6b-feature-/);
    expect(created.worktreePath).toBeDefined();
    expect(created.worktreePath!).toContain(`${path.sep}.vigil-worktrees${path.sep}`);

    const info = await stat(created.worktreePath!);
    expect(info.isDirectory()).toBe(true);
    expect(await readFile(path.join(created.worktreePath!, 'shared.ts'), 'utf8')).toBe(
      'export const value = 1;\n',
    );
  });

  it('inspectWorktreeDiff counts ahead commits, dirty files, and line deltas accurately', async () => {
    const suiteDir = await makeTempDir('vigil-wt-inspect-');
    const { repoDir, metaDir } = await initRepo(suiteDir);

    const manager = new GitWorktreeManager({
      checkpointAdapter: new GitWaveCheckpointAdapter({ metadataDir: metaDir }),
      now: () => 1_735_000_001_000,
    });

    const created = await manager.createIsolatedWorktree({
      repoRoot: repoDir,
      branchSlug: 'diff-check',
    });
    expect(created.ok).toBe(true);
    const wtPath = created.worktreePath!;

    await writeFile(path.join(wtPath, 'feature.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    await writeFile(path.join(wtPath, 'shared.ts'), 'export const value = 42;\n', 'utf8');
    await git(wtPath, ['add', 'feature.ts', 'shared.ts']);
    await git(wtPath, ['commit', '-m', 'implement feature']);

    // Add an untracked dirty file to verify dirtyFileCount & changedFiles include it
    await writeFile(path.join(wtPath, 'scratch.txt'), 'line 1\nline 2\nline 3\n', 'utf8');

    const inspected = await manager.inspectWorktreeDiff({ worktreePath: wtPath });
    expect(inspected.ok).toBe(true);
    expect(inspected.action).toBe('inspect');
    expect(inspected.diffSummary).toBeDefined();
    expect(inspected.diffSummary!.branch).toBe(created.branch);
    expect(inspected.diffSummary!.baseRef).toBe('main');
    expect(inspected.diffSummary!.aheadCommitCount).toBeGreaterThanOrEqual(1);
    expect(inspected.diffSummary!.dirtyFileCount).toBe(1);
    expect(inspected.diffSummary!.changedFiles).toEqual(['feature.ts', 'scratch.txt', 'shared.ts']);
    expect(inspected.diffSummary!.addedLines).toBe(6);
    expect(inspected.diffSummary!.removedLines).toBe(1);
  });

  it('requires safety checkpoint before mergeWorktreeBack and merges new files into main repo', async () => {
    const suiteDir = await makeTempDir('vigil-wt-merge-ok-');
    const { repoDir, metaDir } = await initRepo(suiteDir);

    const realAdapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captureSpy = vi.spyOn(realAdapter, 'capture');
    const manager = new GitWorktreeManager({
      checkpointAdapter: realAdapter,
      now: () => 1_735_000_002_000,
    });

    const created = await manager.createIsolatedWorktree({
      repoRoot: repoDir,
      branchSlug: 'safe-merge',
    });
    expect(created.ok).toBe(true);
    const wtPath = created.worktreePath!;
    const branch = created.branch!;

    await writeFile(path.join(wtPath, 'new-module.ts'), 'export const ok = true;\n', 'utf8');
    await git(wtPath, ['add', 'new-module.ts']);
    await git(wtPath, ['commit', '-m', 'add new module']);

    // Main repo dirty protection check
    await writeFile(path.join(repoDir, 'dirty-main.txt'), 'uncommitted\n', 'utf8');
    const blockedDirtyMain = await manager.mergeWorktreeBack({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      branch,
    });
    expect(blockedDirtyMain.ok).toBe(false);
    expect(blockedDirtyMain.error).toBe('主仓存在未提交变更，请先提交或暂存后再合回');
    expect(captureSpy).not.toHaveBeenCalled();
    await rm(path.join(repoDir, 'dirty-main.txt'));

    // Successful merge_no_ff with mandatory checkpoint
    const merged = await manager.mergeWorktreeBack({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      branch,
      strategy: 'merge_no_ff',
    });

    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(captureSpy).toHaveBeenCalledWith(repoDir, expect.stringMatching(/^worktree-merge-/));
    expect(merged.ok).toBe(true);
    expect(merged.checkpointRef).toMatch(/^ckpt-worktree-merge-/);
    expect(await readFile(path.join(repoDir, 'new-module.ts'), 'utf8')).toBe(
      'export const ok = true;\n',
    );
  });

  it('aborts mergeWorktreeBack when checkpointAdapter.capture returns null', async () => {
    const suiteDir = await makeTempDir('vigil-wt-ckpt-fail-');
    const { repoDir } = await initRepo(suiteDir);

    const failingCheckpoint = {
      capture: vi.fn(async () => null),
    };
    const manager = new GitWorktreeManager({
      checkpointAdapter: failingCheckpoint,
      now: () => 1_735_000_003_000,
    });

    const created = await manager.createIsolatedWorktree({
      repoRoot: repoDir,
      branchSlug: 'ckpt-fail',
    });
    expect(created.ok).toBe(true);
    const wtPath = created.worktreePath!;
    const branch = created.branch!;

    await writeFile(path.join(wtPath, 'never-merged.ts'), 'export const nope = true;\n', 'utf8');
    await git(wtPath, ['add', 'never-merged.ts']);
    await git(wtPath, ['commit', '-m', 'add never-merged']);

    const merged = await manager.mergeWorktreeBack({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      branch,
    });

    expect(failingCheckpoint.capture).toHaveBeenCalledTimes(1);
    expect(merged.ok).toBe(false);
    expect(merged.error).toBe('主仓安全快照创建失败，已中止合回');
    await expect(stat(path.join(repoDir, 'never-merged.ts'))).rejects.toThrow();
  });

  it('automatically aborts conflicted merge, reports exact conflictFiles, and leaves main repo 100% clean', async () => {
    const suiteDir = await makeTempDir('vigil-wt-conflict-');
    const { repoDir, metaDir } = await initRepo(suiteDir);

    const manager = new GitWorktreeManager({
      checkpointAdapter: new GitWaveCheckpointAdapter({ metadataDir: metaDir }),
      now: () => 1_735_000_004_000,
    });

    const created = await manager.createIsolatedWorktree({
      repoRoot: repoDir,
      branchSlug: 'conflict-branch',
    });
    expect(created.ok).toBe(true);
    const wtPath = created.worktreePath!;
    const branch = created.branch!;

    // Edit shared.ts differently on both worktree and main
    await writeFile(path.join(wtPath, 'shared.ts'), 'export const value = 999;\n', 'utf8');
    await git(wtPath, ['add', 'shared.ts']);
    await git(wtPath, ['commit', '-m', 'worktree edit shared']);

    await writeFile(path.join(repoDir, 'shared.ts'), 'export const value = 123;\n', 'utf8');
    await git(repoDir, ['add', 'shared.ts']);
    await git(repoDir, ['commit', '-m', 'main edit shared']);

    const merged = await manager.mergeWorktreeBack({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      branch,
    });

    expect(merged.ok).toBe(false);
    expect(merged.checkpointRef).toMatch(/^ckpt-worktree-merge-/);
    expect(merged.conflictFiles).toEqual(['shared.ts']);

    // Verify main repo has no MERGE_HEAD and zero dirty/unmerged paths
    const statusAfter = await git(repoDir, ['status', '--porcelain=v1']);
    expect(statusAfter.trim()).toBe('');
    await expect(
      execFileAsync('git', ['rev-parse', '--verify', 'MERGE_HEAD'], { cwd: repoDir }),
    ).rejects.toThrow();
    expect(await readFile(path.join(repoDir, 'shared.ts'), 'utf8')).toBe(
      'export const value = 123;\n',
    );

    // Also verify squash conflict leaves main repo clean via git reset --merge
    const squashConflict = await manager.mergeWorktreeBack({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      branch,
      strategy: 'squash',
    });
    expect(squashConflict.ok).toBe(false);
    expect(squashConflict.conflictFiles).toEqual(['shared.ts']);
    expect((await git(repoDir, ['status', '--porcelain=v1'])).trim()).toBe('');
  });

  it('blocks removeWorktree on dirty worktree, refuses removing main repo, and cleans up clean worktree + branch', async () => {
    const suiteDir = await makeTempDir('vigil-wt-remove-');
    const { repoDir, metaDir } = await initRepo(suiteDir);

    const manager = new GitWorktreeManager({
      checkpointAdapter: new GitWaveCheckpointAdapter({ metadataDir: metaDir }),
      now: () => 1_735_000_005_000,
    });

    // Main repo removal must always be refused
    const removeMain = await manager.removeWorktree({
      mainRepoRoot: repoDir,
      worktreePath: repoDir,
      force: true,
    });
    expect(removeMain.ok).toBe(false);
    expect(removeMain.error).toBe('CANNOT_REMOVE_MAIN_REPO');

    const created = await manager.createIsolatedWorktree({
      repoRoot: repoDir,
      branchSlug: 'cleanup-me',
    });
    expect(created.ok).toBe(true);
    const wtPath = created.worktreePath!;
    const branch = created.branch!;

    // Make worktree dirty
    await writeFile(path.join(wtPath, 'unsaved.ts'), 'export const unsaved = true;\n', 'utf8');

    const blockedRemove = await manager.removeWorktree({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      deleteBranch: true,
    });
    expect(blockedRemove.ok).toBe(false);
    expect(blockedRemove.error).toBe('DIRTY_WORKTREE');
    expect((await stat(wtPath)).isDirectory()).toBe(true);

    // Commit change, merge back, then cleanly remove worktree + branch
    await git(wtPath, ['add', 'unsaved.ts']);
    await git(wtPath, ['commit', '-m', 'save unsaved']);
    const merged = await manager.mergeWorktreeBack({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      branch,
    });
    expect(merged.ok).toBe(true);

    const removed = await manager.removeWorktree({
      mainRepoRoot: repoDir,
      worktreePath: wtPath,
      deleteBranch: true,
    });
    expect(removed.ok).toBe(true);
    expect(removed.action).toBe('remove');
    await expect(stat(wtPath)).rejects.toThrow();

    // Branch should be deleted after merge
    await expect(
      git(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]),
    ).rejects.toThrow();
  });
});

describe('UnixSocketServer worktree IPC routing', () => {
  it('routes worktree_create / inspect / merge_back / remove over NDJSON socket and validates bad requests', async () => {
    const suiteDir = await makeTempDir('vigil-wt-ipc-');
    const { repoDir, metaDir } = await initRepo(suiteDir);
    const socketPath = path.join(suiteDir, 'vigil-wt.sock');

    const manager = new GitWorktreeManager({
      checkpointAdapter: new GitWaveCheckpointAdapter({ metadataDir: metaDir }),
      now: () => 1_735_000_006_000,
    });

    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onWorktreeCreate: (input) => manager.createIsolatedWorktree(input),
      onWorktreeInspect: (input) => manager.inspectWorktreeDiff(input),
      onWorktreeMergeBack: (input) => manager.mergeWorktreeBack(input),
      onWorktreeRemove: (input) => manager.removeWorktree(input),
    });

    const received: IpcServerMessage[] = [];
    const client = new UnixSocketClient({
      socketPath,
      reconnect: false,
    });
    const unsubscribe = client.onMessage((msg) => {
      received.push(msg);
    });

    try {
      await client.connect();

      // 1. Create
      client.send({
        type: 'worktree_create',
        requestId: 'req-create',
        repoRoot: repoDir,
        branchSlug: 'ipc-flow',
      });
      await vi.waitFor(
        () => {
          expect(
            received.some(
              (m) => m.type === 'worktree_action_result' && m.requestId === 'req-create',
            ),
          ).toBe(true);
        },
        { timeout: 5000 },
      );
      const createMsg = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'worktree_action_result' }> =>
          m.type === 'worktree_action_result' && m.requestId === 'req-create',
      )!;
      expect(createMsg.result.ok).toBe(true);
      const wtPath = createMsg.result.worktreePath!;
      const branch = createMsg.result.branch!;

      // Commit file in worktree
      await writeFile(path.join(wtPath, 'ipc-added.ts'), 'export const ipc = 1;\n', 'utf8');
      await git(wtPath, ['add', 'ipc-added.ts']);
      await git(wtPath, ['commit', '-m', 'add via ipc']);

      // 2. Inspect
      client.send({
        type: 'worktree_inspect',
        requestId: 'req-inspect',
        worktreePath: wtPath,
      });
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) => m.type === 'worktree_action_result' && m.requestId === 'req-inspect',
          ),
        ).toBe(true);
      });
      const inspectMsg = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'worktree_action_result' }> =>
          m.type === 'worktree_action_result' && m.requestId === 'req-inspect',
      )!;
      expect(inspectMsg.result.ok).toBe(true);
      expect(inspectMsg.result.diffSummary?.aheadCommitCount).toBe(1);

      // 3. Merge back (squash)
      client.send({
        type: 'worktree_merge_back',
        requestId: 'req-merge',
        mainRepoRoot: repoDir,
        worktreePath: wtPath,
        branch,
        strategy: 'squash',
      });
      await vi.waitFor(
        () => {
          expect(
            received.some(
              (m) => m.type === 'worktree_action_result' && m.requestId === 'req-merge',
            ),
          ).toBe(true);
        },
        { timeout: 5000 },
      );
      const mergeMsg = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'worktree_action_result' }> =>
          m.type === 'worktree_action_result' && m.requestId === 'req-merge',
      )!;
      expect(mergeMsg.result.ok).toBe(true);
      expect(mergeMsg.result.checkpointRef).toMatch(/^ckpt-worktree-merge-/);
      expect(await readFile(path.join(repoDir, 'ipc-added.ts'), 'utf8')).toBe(
        'export const ipc = 1;\n',
      );

      // 4. Remove
      client.send({
        type: 'worktree_remove',
        requestId: 'req-remove',
        mainRepoRoot: repoDir,
        worktreePath: wtPath,
      });
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) => m.type === 'worktree_action_result' && m.requestId === 'req-remove',
          ),
        ).toBe(true);
      });
      const removeMsg = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'worktree_action_result' }> =>
          m.type === 'worktree_action_result' && m.requestId === 'req-remove',
      )!;
      expect(removeMsg.result.ok).toBe(true);

      // 5. Invalid request validation
      client.send({
        type: 'worktree_create',
        requestId: 'req-bad',
        repoRoot: '',
        branchSlug: '',
      });
      await vi.waitFor(() => {
        expect(
          received.some((m) => m.type === 'worktree_action_result' && m.requestId === 'req-bad'),
        ).toBe(true);
      });
      const badMsg = received.find(
        (m): m is Extract<IpcServerMessage, { type: 'worktree_action_result' }> =>
          m.type === 'worktree_action_result' && m.requestId === 'req-bad',
      )!;
      expect(badMsg.result.ok).toBe(false);
      expect(badMsg.result.error).toBe('INVALID_REQUEST');
    } finally {
      unsubscribe();
      client.close();
      await server.stop();
    }
  });
});
