import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  utimes,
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
import { reconcileWaveWithCheckpoint } from '../src/domain/work-wave.js';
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
    expect(vigilRefs).toMatch(
      new RegExp(`refs/vigil/checkpoints/[0-9a-f]{16}/${captured!.checkpointId}(?:\\r?\\n|$)`),
    );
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

  it('skips .gitignore ignored files during rollback and undoRollback when mixed with normal files', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-ignore-mix-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    await writeFile(path.join(repoDir, '.gitignore'), '.env.local\n', 'utf8');
    await git(repoDir, ['add', '.gitignore']);
    await git(repoDir, ['commit', '-m', 'add gitignore']);

    await writeFile(path.join(repoDir, '.env.local'), 'API_SECRET=keep-me\n', 'utf8');

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-ignore-mix');
    expect(captured).not.toBeNull();

    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "mutated";\n', 'utf8');
    await writeFile(path.join(repoDir, 'new-wave.ts'), 'export const n = 1;\n', 'utf8');

    const rb = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts', 'new-wave.ts', '.env.local'],
    });

    expect(rb.ok).toBe(true);
    expect(rb.restoredFiles).toEqual(['a.ts']);
    expect(rb.removedNewFiles).toEqual(['new-wave.ts']);
    expect(rb.skippedIgnoredFiles).toEqual(['.env.local']);
    expect(rb.summary).toContain('已跳过 1 个 .gitignore 忽略文件');
    expect(await readFile(path.join(repoDir, '.env.local'), 'utf8')).toBe('API_SECRET=keep-me\n');

    const undo = await adapter.undoRollback(captured!.checkpointId, repoDir);
    expect(undo.ok).toBe(true);
    expect(undo.restoredFiles).toEqual(['a.ts', 'new-wave.ts']);
    expect(await readFile(path.join(repoDir, '.env.local'), 'utf8')).toBe('API_SECRET=keep-me\n');
  });

  it('aborts with IGNORED_FILES_ONLY and cleans up safety ref when all target files are gitignored', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-ignore-only-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    await writeFile(path.join(repoDir, '.gitignore'), '.env.local\n', 'utf8');
    await git(repoDir, ['add', '.gitignore']);
    await git(repoDir, ['commit', '-m', 'add gitignore']);
    await writeFile(path.join(repoDir, '.env.local'), 'SECRET=123\n', 'utf8');

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-ignore-only');
    expect(captured).not.toBeNull();

    const rb = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['.env.local'],
    });

    expect(rb.ok).toBe(false);
    expect(rb.error).toBe('IGNORED_FILES_ONLY');
    expect(rb.skippedIgnoredFiles).toEqual(['.env.local']);
    expect(rb.safetyCheckpointId).toBeUndefined();
    expect(await readFile(path.join(repoDir, '.env.local'), 'utf8')).toBe('SECRET=123\n');

    const refsOut = (
      await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])
    ).trim();
    expect(refsOut).toMatch(
      new RegExp(`^refs/vigil/checkpoints/[0-9a-f]{16}/${captured!.checkpointId}$`),
    );
  });

  it('resolves case-insensitive paths (e.g. Readme.md -> README.md) without deleting tracked files', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-case-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);
    await git(repoDir, ['config', 'core.ignorecase', 'true']);

    await writeFile(path.join(repoDir, 'README.md'), '# Baseline README\n', 'utf8');
    await git(repoDir, ['add', 'README.md']);
    await git(repoDir, ['commit', '-m', 'add README.md']);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-case');
    expect(captured).not.toBeNull();

    await writeFile(path.join(repoDir, 'README.md'), '# Modified by wave\n', 'utf8');

    const rb = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['Readme.md'],
    });

    expect(rb.ok).toBe(true);
    expect(rb.restoredFiles).toEqual(['README.md']);
    expect(rb.removedNewFiles).toEqual([]);
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# Baseline README\n');

    // Also verify when README.md was deleted from disk before rollback with mismatched case
    await rm(path.join(repoDir, 'README.md'));
    const rbDeleted = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['readme.md'],
    });
    expect(rbDeleted.ok).toBe(true);
    expect(rbDeleted.restoredFiles).toEqual(['README.md']);
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# Baseline README\n');
  });

  it('aborts during pre-flight on DIRECTORY_CONFLICT, PATH_TYPE_CONFLICT, or READ_BLOB_FAILED without touching earlier files', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-preflight-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    await mkdir(path.join(repoDir, 'nested'), { recursive: true });
    await writeFile(path.join(repoDir, 'nested', 'inner.ts'), 'export const inner = 1;\n', 'utf8');
    await git(repoDir, ['add', 'nested/inner.ts']);
    await git(repoDir, ['commit', '-m', 'add nested file']);

    // Add an untracked loose-object file before capture for READ_BLOB_FAILED test
    await writeFile(path.join(repoDir, 'loose.ts'), 'export const loose = 1;\n', 'utf8');

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-preflight');
    expect(captured).not.toBeNull();

    // Mutate a.ts and replace b.ts with a non-empty directory
    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "keep-mutated";\n', 'utf8');
    await rm(path.join(repoDir, 'b.ts'));
    await mkdir(path.join(repoDir, 'b.ts'), { recursive: true });
    await writeFile(path.join(repoDir, 'b.ts', 'keep.txt'), 'important\n', 'utf8');

    const dirConflict = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts', 'b.ts'],
    });
    expect(dirConflict.ok).toBe(false);
    expect(dirConflict.error).toBe('DIRECTORY_CONFLICT:b.ts');
    expect(dirConflict.restoredFiles).toEqual([]);
    expect(dirConflict.removedNewFiles).toEqual([]);
    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe(
      'export const a = "keep-mutated";\n',
    );
    expect(await readFile(path.join(repoDir, 'b.ts', 'keep.txt'), 'utf8')).toBe('important\n');

    // Restore b.ts back to normal and test PATH_TYPE_CONFLICT on nested/inner.ts
    await rm(path.join(repoDir, 'b.ts'), { recursive: true, force: true });
    await writeFile(path.join(repoDir, 'b.ts'), 'export const b = 2;\n', 'utf8');
    await rm(path.join(repoDir, 'nested'), { recursive: true, force: true });
    await writeFile(path.join(repoDir, 'nested'), 'blocking regular file\n', 'utf8');

    const pathConflict = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts', 'nested/inner.ts'],
    });
    expect(pathConflict.ok).toBe(false);
    expect(pathConflict.error).toBe('PATH_TYPE_CONFLICT:nested/inner.ts');
    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe(
      'export const a = "keep-mutated";\n',
    );
    expect(await readFile(path.join(repoDir, 'nested'), 'utf8')).toBe('blocking regular file\n');

    // Test READ_BLOB_FAILED by mutating loose.ts (so safety snapshot hashes new content)
    // and deleting the baseline loose object from .git/objects
    const looseSha = (await git(repoDir, ['hash-object', 'loose.ts'])).trim();
    await writeFile(path.join(repoDir, 'loose.ts'), 'export const loose = 2;\n', 'utf8');
    const looseObjPath = path.join(repoDir, '.git', 'objects', looseSha.slice(0, 2), looseSha.slice(2));
    await rm(looseObjPath, { force: true });

    const blobMissing = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts', 'loose.ts'],
    });
    expect(blobMissing.ok).toBe(false);
    expect(blobMissing.error).toBe('READ_BLOB_FAILED:loose.ts');
    expect(blobMissing.restoredFiles).toEqual([]);
    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe(
      'export const a = "keep-mutated";\n',
    );

    const refsOut = (
      await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])
    ).trim();
    expect(refsOut).toMatch(
      new RegExp(`^refs/vigil/checkpoints/[0-9a-f]{16}/${captured!.checkpointId}$`),
    );
  });

  it('preserves restrictive 0o600 file permissions when rolling back 100644 files', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-perm-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const secretFile = path.join(repoDir, 'secret.txt');
    await writeFile(secretFile, 'v1-secret\n', 'utf8');
    await chmod(secretFile, 0o600);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-perm');
    expect(captured).not.toBeNull();

    await writeFile(secretFile, 'v2-secret\n', 'utf8');
    await chmod(secretFile, 0o600);

    const rb = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['secret.txt'],
    });
    expect(rb.ok).toBe(true);
    expect(await readFile(secretFile, 'utf8')).toBe('v1-secret\n');
    const restoredStat = await stat(secretFile);
    expect(restoredStat.mode & 0o777).toBe(0o600);
  });

  it('buckets refs by 16-hex repoHash across worktrees and prunes both bucketed and legacy flat refs', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-wt-main-');
    const worktreeParent = await makeTempDir('vigil-ckpt-wt-sub-');
    const worktreeDir = path.join(worktreeParent, 'wt-1');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    await git(repoDir, ['worktree', 'add', '-b', 'wt-branch', worktreeDir]);

    const mainReal = await realpath(repoDir);
    const wtReal = await realpath(worktreeDir);
    const mainHash = createHash('sha256').update(mainReal).digest('hex').slice(0, 16);
    const wtHash = createHash('sha256').update(wtReal).digest('hex').slice(0, 16);
    expect(mainHash).not.toBe(wtHash);

    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      maxRetainedCheckpoints: 1,
    });
    const capMain = await adapter.capture(repoDir, 'wave-main');
    const capWt = await adapter.capture(worktreeDir, 'wave-wt');
    expect(capMain).not.toBeNull();
    expect(capWt).not.toBeNull();

    const refsAfterBoth = (
      await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])
    )
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    expect(refsAfterBoth).toContain(`refs/vigil/checkpoints/${mainHash}/${capMain!.checkpointId}`);
    expect(refsAfterBoth).toContain(`refs/vigil/checkpoints/${wtHash}/${capWt!.checkpointId}`);

    // Inject a legacy flat ref + record without refName into main repo metadata, then trigger prune
    const headSha = (await git(repoDir, ['rev-parse', 'HEAD'])).trim();
    const legacyId = 'ckpt-legacy-flat-1';
    await git(repoDir, ['update-ref', `refs/vigil/checkpoints/${legacyId}`, headSha]);

    const mainMetaPath = path.join(metaDir, `${mainHash}.json`);
    const metaJson = JSON.parse(await readFile(mainMetaPath, 'utf8')) as {
      version: 1;
      repoRoot: string;
      records: Array<Record<string, unknown>>;
    };
    metaJson.records.push({
      checkpointId: legacyId,
      waveId: 'wave-legacy',
      cwd: mainReal,
      repoRoot: mainReal,
      treeSha: capMain!.treeSha,
      commitSha: headSha,
      capturedAt: capMain!.capturedAt - 10_000,
    });
    await writeFile(mainMetaPath, JSON.stringify(metaJson, null, 2), 'utf8');

    const capMain2 = await adapter.capture(repoDir, 'wave-main-2');
    expect(capMain2).not.toBeNull();

    const refsAfterPrune = (
      await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])
    )
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    expect(refsAfterPrune).not.toContain(`refs/vigil/checkpoints/${legacyId}`);
    expect(refsAfterPrune).not.toContain(`refs/vigil/checkpoints/${mainHash}/${capMain!.checkpointId}`);
    expect(refsAfterPrune).toContain(`refs/vigil/checkpoints/${mainHash}/${capMain2!.checkpointId}`);
    expect(refsAfterPrune).toContain(`refs/vigil/checkpoints/${wtHash}/${capWt!.checkpointId}`);
  });

  it('hydrates ready and rolled_back summaries via listForRepo on a fresh adapter while excluding safety snapshots', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-list-');
    const nonGitDir = await makeTempDir('vigil-ckpt-list-nongit-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    let nowMs = 1_735_000_000_000;
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      now: () => nowMs,
    });

    const cap1 = await adapter.capture(repoDir, 'wave-1');
    nowMs += 1_000;
    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "wave-1-edit";\n', 'utf8');
    const rb1 = await adapter.rollback({
      checkpointId: cap1!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts'],
    });
    expect(rb1.ok).toBe(true);

    nowMs += 2_000;
    const cap2 = await adapter.capture(repoDir, 'wave-2');
    expect(cap2).not.toBeNull();

    const freshAdapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    expect(await freshAdapter.listForRepo(nonGitDir)).toEqual([]);

    const summaries = await freshAdapter.listForRepo(repoDir);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toMatchObject({
      checkpointId: cap2!.checkpointId,
      waveId: 'wave-2',
      cwd: repoDir,
      capturedAt: cap2!.capturedAt,
      status: 'ready',
      rollbackFiles: [],
      canUndoRollback: false,
      anchorKind: 'wave_start',
    });
    expect(Object.prototype.hasOwnProperty.call(summaries[0], 'lastActionAt')).toBe(false);

    expect(summaries[1]).toMatchObject({
      checkpointId: cap1!.checkpointId,
      waveId: 'wave-1',
      cwd: repoDir,
      capturedAt: cap1!.capturedAt,
      status: 'rolled_back',
      rollbackFiles: ['a.ts'],
      canUndoRollback: true,
      lastActionAt: 1_735_000_001_000,
      anchorKind: 'wave_start',
    });
    expect(summaries.every((s) => !s.checkpointId.startsWith('safety-'))).toBe(true);
  });

  it('automatically completes both sides of a file rename during rollback and undoRollback', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-rename-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const oldContent = Array.from({ length: 12 }, (_, idx) => `export const line${idx} = ${idx};`).join('\n') + '\n';
    await writeFile(path.join(repoDir, 'old.ts'), oldContent, 'utf8');
    await git(repoDir, ['add', 'old.ts']);
    await git(repoDir, ['commit', '-m', 'add old.ts']);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-rename');
    expect(captured).not.toBeNull();

    // Plain filesystem mv old.ts -> new.ts (not git mv)
    await execFileAsync('mv', [path.join(repoDir, 'old.ts'), path.join(repoDir, 'new.ts')]);

    // Caller only reports the new path observed after the wave
    const rb = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['new.ts'],
    });
    expect(rb.ok).toBe(true);
    expect(rb.restoredFiles).toEqual(['old.ts']);
    expect(rb.removedNewFiles).toEqual(['new.ts']);
    expect(await readFile(path.join(repoDir, 'old.ts'), 'utf8')).toBe(oldContent);
    await expect(stat(path.join(repoDir, 'new.ts'))).rejects.toThrow();

    const undo = await adapter.undoRollback(captured!.checkpointId, repoDir);
    expect(undo.ok).toBe(true);
    expect(undo.restoredFiles).toEqual(['new.ts']);
    expect(undo.removedNewFiles).toEqual(['old.ts']);
    expect(await readFile(path.join(repoDir, 'new.ts'), 'utf8')).toBe(oldContent);
    await expect(stat(path.join(repoDir, 'old.ts'))).rejects.toThrow();
  });

  it('creates a preundo safety snapshot before undoRollback overwrites manual post-rollback edits and prunes it later', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-preundo-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    let nowMs = 1_735_000_000_000;
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      maxRetainedCheckpoints: 1,
      now: () => nowMs,
    });
    const cap1 = await adapter.capture(repoDir, 'wave-1');
    expect(cap1).not.toBeNull();

    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "wave-v2";\n', 'utf8');
    const rb = await adapter.rollback({
      checkpointId: cap1!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts'],
    });
    expect(rb.ok).toBe(true);

    // User makes manual edits after rollback before clicking undoRollback
    const manualPostRollback = 'export const a = "manual-after-rollback";\n';
    await writeFile(path.join(repoDir, 'a.ts'), manualPostRollback, 'utf8');

    const undo = await adapter.undoRollback(cap1!.checkpointId, repoDir);
    expect(undo.ok).toBe(true);
    expect(undo.safetyCheckpointId).toMatch(/^preundo-/);
    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe('export const a = "wave-v2";\n');

    const refsAfterUndo = (
      await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])
    )
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    const preUndoRef = refsAfterUndo.find((r) => r.endsWith(`/${undo.safetyCheckpointId}`));
    expect(preUndoRef).toBeDefined();
    // Old rollback safety-* ref should be pruned once undo clears lastRollback
    expect(refsAfterUndo.some((r) => r.endsWith(`/${rb.safetyCheckpointId}`))).toBe(false);
    // Manual post-rollback edit is preserved in the preundo-* ref
    expect(await git(repoDir, ['show', `${preUndoRef}:a.ts`])).toBe(manualPostRollback);

    // Subsequent checkpoint exceeding maxRetainedCheckpoints=1 should prune both cap1 and its preundo-* ref
    nowMs += 5_000;
    const cap2 = await adapter.capture(repoDir, 'wave-2');
    expect(cap2).not.toBeNull();

    const refsAfterPrune = (
      await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])
    )
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    expect(refsAfterPrune).toHaveLength(1);
    expect(refsAfterPrune[0]).toMatch(new RegExp(`/${cap2!.checkpointId}$`));
  });

  it('recovers stale metadata .lock files older than 30s without blocking capture', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-stalelock-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const repoReal = await realpath(repoDir);
    const repoHash = createHash('sha256').update(repoReal).digest('hex').slice(0, 16);
    const staleLockPath = path.join(metaDir, `${repoHash}.json.lock`);
    await writeFile(staleLockPath, 'dead-process-lock\n', 'utf8');
    const staleDate = new Date(Date.now() - 45_000);
    await utimes(staleLockPath, staleDate, staleDate);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-stale-lock');
    expect(captured).not.toBeNull();

    const metaFiles = await readdir(metaDir);
    expect(metaFiles).toEqual([`${repoHash}.json`]);
  });

  it('skips oversized (>5MB) untracked binaries, build dirs, and .dmg/.zip across capture and rollbackToAnchor without bloating .git/objects', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-bloat-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    // Pre-existing build/archive/oversized untracked artifacts
    await mkdir(path.join(repoDir, 'dist'), { recursive: true });
    await writeFile(path.join(repoDir, 'dist', 'bundle.js'), 'console.log("dist");\n', 'utf8');
    await mkdir(path.join(repoDir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    await writeFile(path.join(repoDir, 'Vigil.dmg'), 'fake-dmg-binary\n', 'utf8');
    await writeFile(path.join(repoDir, 'archive.ZIP'), 'fake-zip-binary\n', 'utf8');

    const oversizedBuf = Buffer.alloc(5 * 1024 * 1024 + 64, 0x61);
    const oversizedPath = path.join(repoDir, 'large-model.bin');
    await writeFile(oversizedPath, oversizedBuf);
    const oversizedBlobSha = (await git(repoDir, ['hash-object', oversizedPath])).trim();

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-bloat');
    expect(captured).not.toBeNull();
    expect(captured!.skippedOversizedUntracked).toEqual(
      expect.arrayContaining([
        'dist/bundle.js',
        'node_modules/pkg/index.js',
        'Vigil.dmg',
        'archive.ZIP',
        'large-model.bin',
      ]),
    );

    // Oversized binary & build artifacts must NOT be in the checkpoint tree or .git/objects
    const treeList = await git(repoDir, ['ls-tree', '-r', '--name-only', captured!.treeSha]);
    expect(treeList).not.toContain('large-model.bin');
    expect(treeList).not.toContain('dist/bundle.js');
    expect(treeList).not.toContain('node_modules/pkg/index.js');
    expect(treeList).not.toContain('Vigil.dmg');
    expect(treeList).not.toContain('archive.ZIP');

    let blobExistsInObjects = true;
    try {
      await git(repoDir, ['cat-file', '-e', `${oversizedBlobSha}^{blob}`]);
    } catch {
      blobExistsInObjects = false;
    }
    expect(blobExistsInObjects).toBe(false);

    const summaries = await adapter.listForRepo(repoDir);
    expect(summaries[0]?.skippedOversizedUntracked).toEqual(captured!.skippedOversizedUntracked);

    // Mutate tracked file + add post-anchor build/oversized artifact, then rollbackToAnchor
    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "mutated";\n', 'utf8');
    await writeFile(path.join(repoDir, 'dist', 'later.js'), 'console.log("later");\n', 'utf8');
    await writeFile(path.join(repoDir, 'post-large.bin'), Buffer.alloc(5 * 1024 * 1024 + 128, 0x62));

    const diff = await adapter.diffFromAnchor(repoDir, captured!.checkpointId);
    expect(diff.ok).toBe(true);
    expect(diff.files.map((f) => f.path)).toEqual(['a.ts']);

    const rb = await adapter.rollbackToAnchor(repoDir, captured!.checkpointId);
    expect(rb.ok).toBe(true);
    expect(rb.status).toBe('ok');
    expect(rb.restoredFiles).toEqual(['a.ts']);
    expect(rb.removedNewFiles).toEqual([]);

    // Skipped artifacts (both pre-anchor and post-anchor) MUST survive rollback untouched
    expect(await readFile(path.join(repoDir, 'dist', 'bundle.js'), 'utf8')).toBe('console.log("dist");\n');
    expect(await readFile(path.join(repoDir, 'dist', 'later.js'), 'utf8')).toBe('console.log("later");\n');
    expect(await readFile(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(await readFile(path.join(repoDir, 'Vigil.dmg'), 'utf8')).toBe('fake-dmg-binary\n');
    expect(await readFile(path.join(repoDir, 'archive.ZIP'), 'utf8')).toBe('fake-zip-binary\n');
    expect((await stat(oversizedPath)).size).toBe(oversizedBuf.length);
    expect((await stat(path.join(repoDir, 'post-large.bin'))).size).toBe(5 * 1024 * 1024 + 128);
  });

  it('blocks overlapping rollback by default with peerConflictPaths/safeRollbackPaths, preserves peer edits on selective rollback, and supports allowPeerOverlap override', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-peer-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-agent-a', {
      anchorKind: 'wave_start',
      sessionId: 'sess-a',
    });
    expect(captured).not.toBeNull();

    // Agent A mutates a.ts, creates only-a.ts; Agent B mutates b.ts and creates only-b.ts
    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "agent-a";\n', 'utf8');
    await writeFile(path.join(repoDir, 'only-a.ts'), 'export const onlyA = true;\n', 'utf8');
    await writeFile(path.join(repoDir, 'b.ts'), 'export const b = "agent-b";\n', 'utf8');
    await writeFile(path.join(repoDir, 'only-b.ts'), 'export const onlyB = true;\n', 'utf8');

    // 1. Default rollbackToAnchor blocks on peer conflict without touching disk or creating safety ref
    const blocked = await adapter.rollbackToAnchor(repoDir, captured!.checkpointId, {
      sessionTouchedPaths: ['a.ts', 'only-a.ts'],
      protectedPeerPaths: ['b.ts', 'only-b.ts'],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe('blocked_by_peer_conflict');
    expect(blocked.error).toBe('PEER_CONFLICT_BLOCKED');
    expect(blocked.safetyCheckpointId).toBeUndefined();
    expect(blocked.peerConflictPaths?.slice().sort()).toEqual(['b.ts', 'only-b.ts']);
    expect(blocked.safeRollbackPaths?.slice().sort()).toEqual(['a.ts', 'only-a.ts']);
    expect(blocked.bashUntrackedPaths).toBeUndefined();

    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe('export const a = "agent-a";\n');
    expect(await readFile(path.join(repoDir, 'b.ts'), 'utf8')).toBe('export const b = "agent-b";\n');
    expect(await readFile(path.join(repoDir, 'only-b.ts'), 'utf8')).toBe('export const onlyB = true;\n');

    // 2. Selective rollback using safeRollbackPaths rolls back only Agent A's exclusive files
    const selective = await adapter.rollbackToAnchor(repoDir, captured!.checkpointId, {
      filePaths: blocked.safeRollbackPaths,
      sessionTouchedPaths: ['a.ts', 'only-a.ts'],
      protectedPeerPaths: ['b.ts', 'only-b.ts'],
    });
    expect(selective.ok).toBe(true);
    expect(selective.status).toBe('ok');
    expect(selective.restoredFiles).toEqual(['a.ts']);
    expect(selective.removedNewFiles).toEqual(['only-a.ts']);

    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
    await expect(stat(path.join(repoDir, 'only-a.ts'))).rejects.toThrow();
    // Agent B's concurrent files MUST remain intact
    expect(await readFile(path.join(repoDir, 'b.ts'), 'utf8')).toBe('export const b = "agent-b";\n');
    expect(await readFile(path.join(repoDir, 'only-b.ts'), 'utf8')).toBe('export const onlyB = true;\n');

    // 3. Explicit allowPeerOverlap: true overrides the block and rolls back Agent B's files too
    const forced = await adapter.rollbackToAnchor(repoDir, captured!.checkpointId, {
      sessionTouchedPaths: ['a.ts'],
      protectedPeerPaths: ['b.ts', 'only-b.ts'],
      allowPeerOverlap: true,
    });
    expect(forced.ok).toBe(true);
    expect(forced.status).toBe('ok');
    expect(await readFile(path.join(repoDir, 'b.ts'), 'utf8')).toBe('export const b = 2;\n');
    await expect(stat(path.join(repoDir, 'only-b.ts'))).rejects.toThrow();
  });

  it('rolls back Bash-created/edited files outside sessionTouchedPaths and reports them in bashUntrackedPaths', async () => {
    const repoDir = await makeTempDir('vigil-ckpt-bash-');
    const metaDir = await makeTempDir('vigil-ckpt-meta-');
    await initRepoWithInitialCommit(repoDir);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-bash', {
      anchorKind: 'wave_start',
      sessionId: 'sess-bash',
    });
    expect(captured).not.toBeNull();

    // Agent explicitly edited a.ts via Write tool, while a Bash script modified b.ts and created generated.ts
    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = "tool-edit";\n', 'utf8');
    await writeFile(path.join(repoDir, 'b.ts'), 'export const b = "bash-edit";\n', 'utf8');
    await writeFile(path.join(repoDir, 'generated.ts'), 'export const gen = 1;\n', 'utf8');

    const rb = await adapter.rollbackToAnchor(repoDir, captured!.checkpointId, {
      sessionTouchedPaths: ['a.ts'],
      protectedPeerPaths: [],
    });
    expect(rb.ok).toBe(true);
    expect(rb.status).toBe('ok');
    expect(rb.bashUntrackedPaths?.slice().sort()).toEqual(['b.ts', 'generated.ts']);
    expect(rb.summary).toContain('含 2 个终端脚本改动文件');
    expect(rb.restoredFiles.slice().sort()).toEqual(['a.ts', 'b.ts']);
    expect(rb.removedNewFiles).toEqual(['generated.ts']);

    expect(await readFile(path.join(repoDir, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(await readFile(path.join(repoDir, 'b.ts'), 'utf8')).toBe('export const b = 2;\n');
    await expect(stat(path.join(repoDir, 'generated.ts'))).rejects.toThrow();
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
      mutationCount: 0,
      codeChanges: [],
    });
    tracker.observeWorkspaceWave(cwd, wave1);
    // Repeated refresh for the same waveId MUST NOT trigger duplicate capture
    tracker.observeWorkspaceWave(cwd, {
      ...wave1,
      mutationCount: 2,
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

  it('breaks the 50-file silent truncation across reconcileWaveWithCheckpoint and WaveCheckpointTracker.rollbackWave', async () => {
    const cwd = '/tmp/vigil-65-files-repo';
    const all65Files = Array.from({ length: 65 }, (_, idx) => `src/file-${String(idx + 1).padStart(2, '0')}.ts`);

    const wave65 = makeWave({
      id: 'wave-65',
      codeChanges: all65Files.map((filePath) => ({
        path: filePath,
        addedLines: 1,
        removedLines: 0,
        symbols: [],
      })),
    });

    const reconciled = reconcileWaveWithCheckpoint(
      wave65,
      {
        waveId: 'wave-65',
        checkpoint: {
          checkpointId: 'ckpt-65',
          waveId: 'wave-65',
          status: 'ready',
          capturedAt: 1_735_000_000_000,
          rollbackFileCount: 0,
          rollbackFiles: [],
          canUndoRollback: false,
        },
      },
      cwd,
    );
    expect(reconciled.checkpoint?.rollbackFiles).toHaveLength(50);
    expect(reconciled.checkpoint?.rollbackFileCount).toBe(65);

    const rollbackCalls: Array<readonly string[]> = [];
    const mockPort: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => ({
        checkpointId: 'ckpt-65',
        waveId,
        cwd: targetCwd,
        repoRoot: targetCwd,
        treeSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        capturedAt: 1_735_000_000_000,
      })),
      rollback: vi.fn(async (req) => {
        rollbackCalls.push(req.filePaths);
        return {
          ok: true,
          checkpointId: req.checkpointId,
          restoredFiles: req.filePaths,
          removedNewFiles: [],
          safetyCheckpointId: 'safety-65',
          summary: `已回退 ${req.filePaths.length} 个工作区文件`,
        };
      }),
      undoRollback: vi.fn(async (checkpointId: string) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '已撤销回退',
      })),
    };

    const tracker = new WaveCheckpointTracker({
      checkpointPort: mockPort,
      onUpdated: () => undefined,
    });
    tracker.ensureCheckpoint(cwd, 'wave-65');
    tracker.observeWorkspaceWave(cwd, wave65);
    await vi.waitFor(() => {
      expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    });

    // 1. Omitted filePaths -> full 65 files
    const resOmitted = await tracker.rollbackWave({ cwd, waveId: 'wave-65' });
    expect(resOmitted.ok).toBe(true);
    expect(rollbackCalls[0]).toEqual(all65Files);

    // 2. Legacy 50-file truncated preview list -> upgraded to full 65 files
    const resLegacy50 = await tracker.rollbackWave({
      cwd,
      waveId: 'wave-65',
      filePaths: all65Files.slice(0, 50),
    });
    expect(resLegacy50.ok).toBe(true);
    expect(rollbackCalls[1]).toEqual(all65Files);

    // 3. Explicit small subset -> exact subset rollback
    const resSubset = await tracker.rollbackWave({
      cwd,
      waveId: 'wave-65',
      filePaths: ['src/file-01.ts'],
    });
    expect(resSubset.ok).toBe(true);
    expect(rollbackCalls[2]).toEqual(['src/file-01.ts']);

    tracker.stop();
  });

  it('marks wave as rolled_back with canUndoRollback when rollback partially fails with a safetyCheckpointId', async () => {
    const cwd = '/tmp/vigil-partial-fail-repo';
    const updatedCwds: string[] = [];
    const mockPort: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => ({
        checkpointId: 'ckpt-partial',
        waveId,
        cwd: targetCwd,
        repoRoot: targetCwd,
        treeSha: 'cccccccccccccccccccccccccccccccccccccccc',
        capturedAt: 1_735_000_000_000,
      })),
      rollback: vi.fn(async (req) => ({
        ok: false,
        checkpointId: req.checkpointId,
        restoredFiles: ['src/a.ts'],
        removedNewFiles: [],
        safetyCheckpointId: 'safety-partial-1',
        summary: '部分文件回退失败：EACCES',
        error: 'EACCES',
      })),
      undoRollback: vi.fn(async (checkpointId: string) => ({
        ok: true,
        checkpointId,
        restoredFiles: ['src/a.ts'],
        removedNewFiles: [],
        summary: '已撤销回退',
      })),
    };

    const tracker = new WaveCheckpointTracker({
      checkpointPort: mockPort,
      onUpdated: (cwdKey) => updatedCwds.push(cwdKey),
    });
    tracker.ensureCheckpoint(cwd, 'wave-partial');
    tracker.observeWorkspaceWave(
      cwd,
      makeWave({
        id: 'wave-partial',
        codeChanges: [
          { path: 'src/a.ts', addedLines: 1, removedLines: 0, symbols: [] },
          { path: 'src/b.ts', addedLines: 1, removedLines: 0, symbols: [] },
        ],
      }),
    );
    await vi.waitFor(() => {
      expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    });

    const rb = await tracker.rollbackWave({ cwd, waveId: 'wave-partial' });
    expect(rb.ok).toBe(false);
    expect(rb.safetyCheckpointId).toBe('safety-partial-1');

    const info = tracker.getCheckpointInputMap().get(cwd)?.checkpoint;
    expect(info?.status).toBe('rolled_back');
    expect(info?.canUndoRollback).toBe(true);
    expect(info?.rollbackFiles).toEqual(['src/a.ts']);
    expect(updatedCwds.length).toBeGreaterThanOrEqual(2);

    tracker.stop();
  });

  it('clears stale rollbackFiles when a ready wave drops from non-empty observed files to empty, while preserving rolled_back records', async () => {
    const cwd = '/tmp/vigil-clear-stale-repo';
    const mockPort: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => ({
        checkpointId: `ckpt-${waveId}`,
        waveId,
        cwd: targetCwd,
        repoRoot: targetCwd,
        treeSha: 'dddddddddddddddddddddddddddddddddddddddd',
        capturedAt: 1_735_000_000_000,
      })),
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: req.filePaths,
        removedNewFiles: [],
        safetyCheckpointId: 'safety-stale',
        summary: `已回退 ${req.filePaths.length} 个文件`,
      })),
      undoRollback: vi.fn(async (checkpointId: string) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '已撤销回退',
      })),
    };

    const tracker = new WaveCheckpointTracker({
      checkpointPort: mockPort,
      onUpdated: () => undefined,
    });

    const waveWithTransient = makeWave({
      id: 'wave-transient',
      mutationCount: 0,
      codeChanges: [],
    });
    tracker.observeWorkspaceWave(cwd, waveWithTransient);
    await vi.waitFor(() => {
      expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    });
    tracker.observeWorkspaceWave(cwd, {
      ...waveWithTransient,
      mutationCount: 1,
      codeChanges: [{ path: '0', addedLines: 0, removedLines: 0, symbols: [] }],
    });
    expect(tracker.getCheckpointInputMap().get(cwd)?.checkpoint.rollbackFiles).toEqual(['0']);

    // Wave drops back to 0 observed files while still ready -> stale rollbackFiles must clear
    tracker.observeWorkspaceWave(cwd, {
      ...waveWithTransient,
      mutationCount: 0,
      codeChanges: [],
    });
    const cleared = tracker.getCheckpointInputMap().get(cwd)?.checkpoint;
    expect(cleared?.status).toBe('ready');
    expect(cleared?.rollbackFiles).toEqual([]);
    expect(cleared?.rollbackFileCount).toBe(0);

    // Rolled back wave keeps its rollbackFiles even if subsequent wave refresh reports []
    const waveRolledBack = makeWave({
      id: 'wave-rolled-back',
      mutationCount: 0,
      codeChanges: [],
    });
    tracker.observeWorkspaceWave(cwd, waveRolledBack);
    await vi.waitFor(() => {
      expect(tracker.getCheckpointInputMap().get(cwd)?.checkpoint.checkpointId).toBe(
        'ckpt-wave-rolled-back',
      );
    });
    tracker.observeWorkspaceWave(cwd, {
      ...waveRolledBack,
      mutationCount: 1,
      codeChanges: [{ path: 'src/a.ts', addedLines: 2, removedLines: 0, symbols: [] }],
    });
    const rb = await tracker.rollbackWave({ cwd, waveId: 'wave-rolled-back' });
    expect(rb.ok).toBe(true);
    tracker.observeWorkspaceWave(cwd, {
      ...waveRolledBack,
      mutationCount: 0,
      codeChanges: [],
    });
    const preserved = tracker.getCheckpointInputMap().get(cwd)?.checkpoint;
    expect(preserved?.status).toBe('rolled_back');
    expect(preserved?.rollbackFiles).toEqual(['src/a.ts']);

    tracker.stop();
  });
});
