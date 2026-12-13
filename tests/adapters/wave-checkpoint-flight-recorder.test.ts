import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { GitWaveCheckpointAdapter } from '../../src/adapters/git-ground-truth/wave-checkpoint.js';
import type { FlightAnchorKind } from '../../src/domain/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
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
}

function initRepoWithFiles(repoDir: string, files: Record<string, string>): void {
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'user.name', 'Test User']);
  gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
  gitSync(repoDir, ['add', '.']);
  gitSync(repoDir, ['commit', '-m', 'initial commit']);
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function listVigilRefs(repoDir: string): string[] {
  return gitSync(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('GitWaveCheckpointAdapter Flight Recorder (M7 Track 1B)', () => {
  it('1. maintains zero pollution to .git/index, HEAD, git log, and git status across capture and diffFromAnchor', async () => {
    const repoDir = makeTempDir('vigil-m7-zeropollute-');
    const metaDir = makeTempDir('vigil-m7-meta-');
    initRepoWithFiles(repoDir, {
      'src/a.ts': 'export const a = 1;\n',
      'src/staged.ts': 'export const staged = 0;\n',
    });

    // Stage a real edit in .git/index and also leave an unstaged edit + untracked file
    writeFileSync(path.join(repoDir, 'src/staged.ts'), 'export const staged = 1;\n', 'utf8');
    gitSync(repoDir, ['add', 'src/staged.ts']);
    writeFileSync(path.join(repoDir, 'src/a.ts'), 'export const a = 2;\n', 'utf8');
    writeFileSync(path.join(repoDir, 'untracked.txt'), 'draft\n', 'utf8');

    const headBefore = gitSync(repoDir, ['rev-parse', 'HEAD']).trim();
    const logBefore = gitSync(repoDir, ['log', '--branches', '--tags', '--oneline']).trim();
    const statusBefore = gitSync(repoDir, ['status', '--porcelain']);
    const indexPath = path.join(repoDir, '.git', 'index');
    const indexStatBefore = statSync(indexPath);
    const indexShaBefore = sha256File(indexPath);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const anchor1 = await adapter.capture(repoDir, 'wave-zp', {
      anchorKind: 'wave_start',
      sessionId: 'sess-zp',
      label: '波次开始',
    });
    expect(anchor1).not.toBeNull();

    writeFileSync(path.join(repoDir, 'src/a.ts'), 'export const a = 3;\n', 'utf8');
    const diffRes = await adapter.diffFromAnchor(repoDir, anchor1!.checkpointId);
    expect(diffRes.ok).toBe(true);
    expect(diffRes.totalChangedFiles).toBe(1);

    // Restore src/a.ts so status matches pre-test state as well
    writeFileSync(path.join(repoDir, 'src/a.ts'), 'export const a = 2;\n', 'utf8');

    const indexStatAfter = statSync(indexPath);
    expect(indexStatAfter.mtimeMs).toBe(indexStatBefore.mtimeMs);
    expect(sha256File(indexPath)).toBe(indexShaBefore);
    expect(gitSync(repoDir, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
    expect(gitSync(repoDir, ['log', '--branches', '--tags', '--oneline']).trim()).toBe(logBefore);
    expect(gitSync(repoDir, ['status', '--porcelain'])).toBe(statusBefore);
  });

  it('2. captures all 4 anchor kinds with diffFromPrev & metadata and supports legacy record fallback', async () => {
    const repoDir = makeTempDir('vigil-m7-kinds-');
    const metaDir = makeTempDir('vigil-m7-meta-');
    initRepoWithFiles(repoDir, {
      'a.ts': 'export const a = 1;\n',
      'b.ts': 'export const b = 2;\n',
      'remove-me.ts': 'export const gone = true;\n',
    });

    let nowMs = 1_740_000_000_000;
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      now: () => nowMs,
    });

    const kinds: readonly FlightAnchorKind[] = [
      'wave_start',
      'pre_compact',
      'pre_subagent_merge',
      'pre_immune_action',
    ];

    const c1 = await adapter.capture(repoDir, 'wave-1', {
      anchorKind: kinds[0],
      sessionId: 'sess-1',
      label: '波次开始',
      factRange: { fromFactId: 'f-1', toFactId: 'f-5', factCount: 5 },
      topologySummary: {
        totalNodes: 2,
        runningNodes: 1,
        blockedNodes: 0,
        activeNodeLabels: ['lead'],
      },
    });
    expect(c1).not.toBeNull();
    expect(c1!.anchorKind).toBe('wave_start');
    expect(c1!.diffFromPrev).toBeUndefined();

    // Mutate across 8 files (> 6 sampleFiles cap) before second capture
    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 10;\n', 'utf8');
    rmSync(path.join(repoDir, 'remove-me.ts'));
    for (let i = 1; i <= 6; i += 1) {
      writeFileSync(path.join(repoDir, `extra-${i}.ts`), `export const e${i} = ${i};\n`, 'utf8');
    }

    const c2 = await adapter.capture(repoDir, 'wave-1', {
      anchorKind: kinds[1],
      sessionId: 'sess-1',
      label: '压缩前 · 上下文 82%',
    });
    expect(c2).not.toBeNull();
    expect(c2!.anchorKind).toBe('pre_compact');
    expect(c2!.diffFromPrev).toEqual({
      changedFileCount: 8,
      addedCount: 6,
      modifiedCount: 1,
      deletedCount: 1,
      sampleFiles: expect.any(Array),
    });
    expect(c2!.diffFromPrev!.sampleFiles).toHaveLength(6);

    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'b.ts'), 'export const b = 20;\n', 'utf8');
    const c3 = await adapter.capture(repoDir, 'wave-1', {
      anchorKind: kinds[2],
      sessionId: 'sess-1',
      label: '子任务合流前 · worker-1',
    });
    expect(c3!.anchorKind).toBe('pre_subagent_merge');
    expect(c3!.diffFromPrev?.modifiedCount).toBe(1);

    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'c.ts'), 'export const c = 30;\n', 'utf8');
    const c4 = await adapter.capture(repoDir, 'wave-1', {
      anchorKind: kinds[3],
      sessionId: 'sess-1',
      label: '毁证据熔断前',
    });
    expect(c4!.anchorKind).toBe('pre_immune_action');
    expect(c4!.diffFromPrev?.addedCount).toBe(1);

    // Inject a legacy JSON record without anchorKind to verify backward-compatible fallback
    const realRepo = gitSync(repoDir, ['rev-parse', '--show-toplevel']).trim();
    const realRepoResolved = await import('node:fs/promises').then((fs) => fs.realpath(realRepo));
    const repoHash = createHash('sha256').update(realRepoResolved).digest('hex').slice(0, 16);
    const metaFile = path.join(metaDir, `${repoHash}.json`);
    const metaJson = JSON.parse(readFileSync(metaFile, 'utf8')) as {
      version: 1;
      repoRoot: string;
      records: Array<Record<string, unknown>>;
    };
    metaJson.records.push({
      checkpointId: 'ckpt-legacy-no-kind',
      waveId: 'wave-legacy',
      cwd: repoDir,
      repoRoot: realRepoResolved,
      treeSha: c1!.treeSha,
      commitSha: gitSync(repoDir, ['rev-parse', 'HEAD']).trim(),
      capturedAt: 1_739_000_000_000,
    });
    writeFileSync(metaFile, JSON.stringify(metaJson, null, 2), 'utf8');

    const freshAdapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const listed = await freshAdapter.listForRepo(repoDir);
    expect(listed).toHaveLength(5);
    expect(listed.map((r) => r.anchorKind)).toEqual([
      'pre_immune_action',
      'pre_subagent_merge',
      'pre_compact',
      'wave_start',
      'wave_start',
    ]);
    expect(listed[3]?.factRange).toEqual({ fromFactId: 'f-1', toFactId: 'f-5', factCount: 5 });
    expect(listed[3]?.topologySummary?.activeNodeLabels).toEqual(['lead']);
    expect(listed[4]?.checkpointId).toBe('ckpt-legacy-no-kind');
    expect(listed[4]?.anchorKind).toBe('wave_start');
  });

  it('3. deduplicates unchanged tree with dedupeUnchangedTree and protects shared Git refs during pruning', async () => {
    const repoDir = makeTempDir('vigil-m7-dedupe-');
    const metaDir = makeTempDir('vigil-m7-meta-');
    initRepoWithFiles(repoDir, {
      'app.ts': 'export const app = "v1";\n',
    });

    let nowMs = 1_740_000_000_000;
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      maxRetainedCheckpoints: 2,
      now: () => nowMs,
    });

    const a1 = await adapter.capture(repoDir, 'wave-1', {
      anchorKind: 'wave_start',
      label: '波次开始',
    });
    expect(a1).not.toBeNull();
    expect(listVigilRefs(repoDir)).toHaveLength(1);

    // Capture unchanged tree with dedupeUnchangedTree: true
    nowMs += 1_000;
    const a2 = await adapter.capture(repoDir, 'wave-1', {
      anchorKind: 'pre_compact',
      label: '压缩前',
      dedupeUnchangedTree: true,
    });
    expect(a2).not.toBeNull();
    expect(a2!.treeSha).toBe(a1!.treeSha);
    expect(a2!.noCodeDiff).toBe(true);
    expect(a2!.diffFromPrev).toEqual({
      changedFileCount: 0,
      addedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      sampleFiles: [],
    });
    // Still only 1 Git ref!
    expect(listVigilRefs(repoDir)).toHaveLength(1);

    // Mutate file and capture a3 (wave_start) with maxRetainedCheckpoints=2:
    // a1 is pruned, while a2 (which shares a1's Git ref) and a3 are retained.
    // The shared ref from a1 MUST NOT be deleted because a2 still references it!
    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'app.ts'), 'export const app = "v2";\n', 'utf8');
    const a3 = await adapter.capture(repoDir, 'wave-2', {
      anchorKind: 'wave_start',
      label: '波次 2',
    });
    expect(a3).not.toBeNull();

    const refsAfterFirstPrune = listVigilRefs(repoDir);
    expect(refsAfterFirstPrune).toHaveLength(2);

    // Verify retained a2 still diffs & rolls back cleanly using the preserved shared ref
    const diffFromA2 = await adapter.diffFromAnchor(repoDir, a2!.checkpointId);
    expect(diffFromA2.ok).toBe(true);
    expect(diffFromA2.totalChangedFiles).toBe(1);

    // Now capture a4 & a5 with edits so a2 is also pruned; shared ref should finally be deleted!
    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'app.ts'), 'export const app = "v3";\n', 'utf8');
    await adapter.capture(repoDir, 'wave-3', { anchorKind: 'wave_start' });
    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'app.ts'), 'export const app = "v4";\n', 'utf8');
    await adapter.capture(repoDir, 'wave-4', { anchorKind: 'wave_start' });

    const refsAfterFullPrune = listVigilRefs(repoDir);
    expect(refsAfterFullPrune).toHaveLength(2);
    expect(refsAfterFullPrune.some((r) => r.endsWith(`/${a1!.checkpointId}`))).toBe(false);
  });

  it('4. computes diffFromAnchor against working_tree and previous_anchor with numstat, bounds, and truncation', async () => {
    const repoDir = makeTempDir('vigil-m7-diff-');
    const metaDir = makeTempDir('vigil-m7-meta-');
    initRepoWithFiles(repoDir, {
      '.gitignore': '*.log\n.env.local\n',
      'keep.ts': 'line1\nline2\nline3\n',
      'to-delete.ts': 'bye\nline2\n',
    });

    let nowMs = 1_740_000_000_000;
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      now: () => nowMs,
    });

    const a1 = await adapter.capture(repoDir, 'wave-diff', { anchorKind: 'wave_start' });
    expect(a1).not.toBeNull();

    // Clean working tree matches anchor
    const cleanDiff = await adapter.diffFromAnchor(repoDir, a1!.checkpointId);
    expect(cleanDiff).toEqual({
      ok: true,
      checkpointId: a1!.checkpointId,
      compareTarget: 'working_tree',
      totalChangedFiles: 0,
      files: [],
      truncated: false,
      summary: '与当前工作区完全一致',
    });

    // Mutate working tree: modify keep.ts, delete to-delete.ts, add new.ts, and create ignored files
    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'keep.ts'), 'line1\nline2-edited\nline3\nline4\n', 'utf8');
    rmSync(path.join(repoDir, 'to-delete.ts'));
    writeFileSync(path.join(repoDir, 'new.ts'), 'export const n1 = 1;\nexport const n2 = 2;\n', 'utf8');
    writeFileSync(path.join(repoDir, 'debug.log'), 'ignored log\n', 'utf8');
    writeFileSync(path.join(repoDir, '.env.local'), 'SECRET=1\n', 'utf8');

    const wtDiff = await adapter.diffFromAnchor(repoDir, a1!.checkpointId);
    expect(wtDiff.ok).toBe(true);
    expect(wtDiff.compareTarget).toBe('working_tree');
    expect(wtDiff.totalChangedFiles).toBe(3);
    expect(wtDiff.truncated).toBe(false);
    expect(wtDiff.summary).toBe('相对当前工作区：修改 1、新增 1、删除 1 个文件');

    const byPath = new Map(wtDiff.files.map((f) => [f.path, f]));
    expect(byPath.get('keep.ts')?.changeKind).toBe('modified');
    expect(byPath.get('keep.ts')?.additions).toBe(2);
    expect(byPath.get('keep.ts')?.deletions).toBe(1);
    expect(byPath.get('keep.ts')?.patchPreview).toContain('+line2-edited');

    expect(byPath.get('new.ts')?.changeKind).toBe('added');
    expect(byPath.get('new.ts')?.additions).toBe(2);
    expect(byPath.get('new.ts')?.deletions).toBe(0);

    expect(byPath.get('to-delete.ts')?.changeKind).toBe('deleted');
    expect(byPath.get('to-delete.ts')?.additions).toBe(0);
    expect(byPath.get('to-delete.ts')?.deletions).toBe(2);

    // Ignored files must not leak into diff
    expect(byPath.has('debug.log')).toBe(false);
    expect(byPath.has('.env.local')).toBe(false);

    // Capture a2 and test compareToCheckpointId + maxFiles/maxPatchChars truncation
    const a2 = await adapter.capture(repoDir, 'wave-diff', { anchorKind: 'pre_compact' });
    expect(a2).not.toBeNull();

    const anchorVsPrev = await adapter.diffFromAnchor(repoDir, a2!.checkpointId, {
      compareToCheckpointId: a1!.checkpointId,
      maxFiles: 2,
      maxPatchChars: 120,
    });
    expect(anchorVsPrev.ok).toBe(true);
    expect(anchorVsPrev.compareTarget).toBe('previous_anchor');
    expect(anchorVsPrev.totalChangedFiles).toBe(3);
    expect(anchorVsPrev.files).toHaveLength(2);
    expect(anchorVsPrev.truncated).toBe(true);

    const missingAnchor = await adapter.diffFromAnchor(repoDir, 'nonexistent-ckpt');
    expect(missingAnchor.ok).toBe(false);
    expect(missingAnchor.error).toBe('CHECKPOINT_NOT_FOUND');

    const missingCompare = await adapter.diffFromAnchor(repoDir, a2!.checkpointId, {
      compareToCheckpointId: 'nonexistent-prev',
    });
    expect(missingCompare.ok).toBe(false);
    expect(missingCompare.error).toBe('COMPARE_CHECKPOINT_NOT_FOUND');
  });

  it('5. performs full-tree rollbackToAnchor with safety snapshot, preserves .gitignore files, and supports undoRollback', async () => {
    const repoDir = makeTempDir('vigil-m7-rb-');
    const metaDir = makeTempDir('vigil-m7-meta-');
    initRepoWithFiles(repoDir, {
      '.gitignore': '.env.local\n*.log\n',
      'src/main.ts': 'export const main = "clean";\n',
      'src/deleted-later.ts': 'export const keep = true;\n',
    });
    writeFileSync(path.join(repoDir, '.env.local'), 'TOKEN=keep-secret\n', 'utf8');
    writeFileSync(path.join(repoDir, 'ignored.log'), 'keep-log\n', 'utf8');

    let nowMs = 1_740_000_000_000;
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      now: () => nowMs,
    });

    const anchor = await adapter.capture(repoDir, 'wave-rb', {
      anchorKind: 'pre_immune_action',
      label: '熔断前快照',
    });
    expect(anchor).not.toBeNull();

    // Verify no-op rollback when working tree is already clean
    const noopRb = await adapter.rollbackToAnchor(repoDir, anchor!.checkpointId);
    expect(noopRb.ok).toBe(true);
    expect(noopRb.restoredFiles).toEqual([]);
    expect(noopRb.removedNewFiles).toEqual([]);
    expect(noopRb.safetyCheckpointId).toBeUndefined();

    // Mutate files + add both tracked-eligible and gitignored files + delete file
    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'src/main.ts'), 'export const main = "corrupted";\n', 'utf8');
    rmSync(path.join(repoDir, 'src/deleted-later.ts'));
    writeFileSync(path.join(repoDir, 'src/untracked-new.ts'), 'export const extra = 1;\n', 'utf8');
    writeFileSync(path.join(repoDir, 'src/tracked-new.ts'), 'export const tracked = 2;\n', 'utf8');
    gitSync(repoDir, ['add', 'src/tracked-new.ts']);
    writeFileSync(path.join(repoDir, 'new-ignored.log'), 'must-survive\n', 'utf8');

    // Roll back from a nested cwd to also verify repoRoot-relative path handling
    const nestedCwd = path.join(repoDir, 'src');
    const rb = await adapter.rollbackToAnchor(nestedCwd, anchor!.checkpointId);
    expect(rb.ok).toBe(true);
    expect(rb.safetyCheckpointId).toMatch(/^safety-/u);
    expect(rb.restoredFiles.slice().sort()).toEqual(['src/deleted-later.ts', 'src/main.ts']);
    expect(rb.removedNewFiles.slice().sort()).toEqual(['src/tracked-new.ts', 'src/untracked-new.ts']);

    expect(readFileSync(path.join(repoDir, 'src/main.ts'), 'utf8')).toBe(
      'export const main = "clean";\n',
    );
    expect(readFileSync(path.join(repoDir, 'src/deleted-later.ts'), 'utf8')).toBe(
      'export const keep = true;\n',
    );
    expect(() => statSync(path.join(repoDir, 'src/untracked-new.ts'))).toThrow();
    expect(() => statSync(path.join(repoDir, 'src/tracked-new.ts'))).toThrow();

    // .gitignore files MUST NOT be deleted or overwritten
    expect(readFileSync(path.join(repoDir, '.env.local'), 'utf8')).toBe('TOKEN=keep-secret\n');
    expect(readFileSync(path.join(repoDir, 'ignored.log'), 'utf8')).toBe('keep-log\n');
    expect(readFileSync(path.join(repoDir, 'new-ignored.log'), 'utf8')).toBe('must-survive\n');

    // listForRepo reflects rolled_back + safetyCheckpointId
    const summaries = await adapter.listForRepo(repoDir);
    const rolledSummary = summaries.find((s) => s.checkpointId === anchor!.checkpointId);
    expect(rolledSummary?.status).toBe('rolled_back');
    expect(rolledSummary?.canUndoRollback).toBe(true);
    expect(rolledSummary?.safetyCheckpointId).toBe(rb.safetyCheckpointId);

    // One-click undoRollback restores pre-rollback working tree cleanly
    const undo = await adapter.undoRollback(anchor!.checkpointId, repoDir);
    expect(undo.ok).toBe(true);
    expect(readFileSync(path.join(repoDir, 'src/main.ts'), 'utf8')).toBe(
      'export const main = "corrupted";\n',
    );
    expect(readFileSync(path.join(repoDir, 'src/untracked-new.ts'), 'utf8')).toBe(
      'export const extra = 1;\n',
    );
    expect(readFileSync(path.join(repoDir, 'src/tracked-new.ts'), 'utf8')).toBe(
      'export const tracked = 2;\n',
    );
    expect(() => statSync(path.join(repoDir, 'src/deleted-later.ts'))).toThrow();
    expect(readFileSync(path.join(repoDir, '.env.local'), 'utf8')).toBe('TOKEN=keep-secret\n');
  }, 15_000);

  it('6. retains up to 40 regular anchors by default while protecting newest wave_start and referenced safety snapshots', async () => {
    const repoDir = makeTempDir('vigil-m7-retain40-');
    const metaDir = makeTempDir('vigil-m7-meta-');
    initRepoWithFiles(repoDir, {
      'counter.txt': '0\n',
    });

    let nowMs = 1_740_000_000_000;
    const adapter = new GitWaveCheckpointAdapter({
      metadataDir: metaDir,
      now: () => nowMs,
    });

    const waveStart = await adapter.capture(repoDir, 'wave-main', {
      anchorKind: 'wave_start',
      label: '波次开始',
    });
    expect(waveStart).not.toBeNull();

    // Capture 44 subsequent pre_compact anchors (45 regular anchors total > default 40)
    let latestCompactId = '';
    for (let i = 1; i <= 44; i += 1) {
      nowMs += 1_000;
      writeFileSync(path.join(repoDir, 'counter.txt'), `${i}\n`, 'utf8');
      const compact = await adapter.capture(repoDir, 'wave-main', {
        anchorKind: 'pre_compact',
        label: `压缩前 #${i}`,
      });
      expect(compact).not.toBeNull();
      latestCompactId = compact!.checkpointId;
    }

    // Trigger a rollback on the latest pre_compact anchor so it references a safety snapshot
    nowMs += 1_000;
    writeFileSync(path.join(repoDir, 'counter.txt'), '999\n', 'utf8');
    const rb = await adapter.rollbackToAnchor(repoDir, latestCompactId);
    expect(rb.ok).toBe(true);
    expect(rb.safetyCheckpointId).toBeDefined();

    const retained = await adapter.listForRepo(repoDir);
    expect(retained).toHaveLength(40);
    // Newest wave_start MUST still be retained even though 44 newer pre_compact anchors followed it
    expect(retained.some((item) => item.checkpointId === waveStart!.checkpointId)).toBe(true);
    // Safety snapshot referenced by retained anchor MUST still have its Git ref intact
    const refs = listVigilRefs(repoDir);
    expect(refs.some((r) => r.endsWith(`/${rb.safetyCheckpointId}`))).toBe(true);
  }, 30_000);
});
