import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GitGroundTruthAdapter } from '../src/adapters/git-ground-truth/index.js';

// ============================================================================
// 临时工作区工具：每个用例自建自清，绝不依赖仓库自身状态
// ============================================================================

const tempRoots: string[] = [];

async function makeTempDir(prefix = 'agentpulse-git-'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root === undefined) continue;
    await rm(root, { recursive: true, force: true });
  }
});

/** 直接调真实 git 造 fixture；测试自己的准备工作允许用同步调用。 */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function initRepoWithCommit(): Promise<string> {
  const repo = await makeTempDir();
  git(repo, 'init', '-q', '.');
  git(repo, 'config', 'user.email', 'ground-truth@example.com');
  git(repo, 'config', 'user.name', 'Ground Truth');
  git(repo, 'config', 'commit.gpgsign', 'false');

  await writeFile(path.join(repo, 'tracked.txt'), 'line one\n', 'utf8');
  git(repo, 'add', 'tracked.txt');
  git(repo, 'commit', '-q', '-m', 'initial commit');
  return repo;
}

const adapter = new GitGroundTruthAdapter();

// ============================================================================

describe('GitGroundTruthAdapter · 优雅降级', () => {
  it('非 git 目录返回 isGitRepo: false 且不抛异常', async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, 'plain.txt'), 'not a repo\n', 'utf8');

    const truth = await adapter.inspect(dir);

    expect(truth.isGitRepo).toBe(false);
    expect(truth.cwd).toBe(dir);
    expect(truth.modifiedFiles).toEqual([]);
    expect(truth.untrackedFiles).toEqual([]);
    expect(truth.branch).toBeUndefined();
    expect(truth.diffStatSummary).toBeUndefined();
    expect(typeof truth.capturedAt).toBe('number');
    expect(truth.capturedAt).toBeGreaterThan(0);
  });

  it('不存在的目录返回空真值且不抛异常', async () => {
    const root = await makeTempDir();
    const missing = path.join(root, 'definitely-not-here', 'nested');

    const truth = await adapter.inspect(missing);

    expect(truth.isGitRepo).toBe(false);
    expect(truth.cwd).toBe(missing);
    expect(truth.modifiedFiles).toEqual([]);
    expect(truth.untrackedFiles).toEqual([]);
  });

  it('空字符串 cwd 返回空真值且不抛异常', async () => {
    const truth = await adapter.inspect('');

    expect(truth.isGitRepo).toBe(false);
    expect(truth.cwd).toBe('');
    expect(truth.modifiedFiles).toEqual([]);
    expect(truth.untrackedFiles).toEqual([]);
  });

  it('自定义超时不会导致异常（极短超时也只是降级/空结果）', async () => {
    const repo = await initRepoWithCommit();
    const impatient = new GitGroundTruthAdapter({ timeoutMs: 1 });

    const truth = await impatient.inspect(repo);

    // 超时可能让所有 git 探测失败 → 非仓库；也可能刚好跑完 → 仓库。
    // 唯一硬要求：不抛异常、结构完整。
    expect(truth.cwd).toBe(repo);
    expect(Array.isArray(truth.modifiedFiles)).toBe(true);
    expect(Array.isArray(truth.untrackedFiles)).toBe(true);
    expect(typeof truth.capturedAt).toBe('number');
  });
});

describe('GitGroundTruthAdapter · 真实临时 git 仓库', () => {
  it('采集分支、已跟踪修改与未跟踪新文件', async () => {
    const repo = await initRepoWithCommit();
    const branch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim();

    await writeFile(path.join(repo, 'tracked.txt'), 'line one\nline two changed\n', 'utf8');
    await writeFile(path.join(repo, 'untracked.txt'), 'brand new\n', 'utf8');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.cwd).toBe(repo);
    expect(truth.branch).toBe(branch);
    expect(truth.modifiedFiles).toEqual(['tracked.txt']);
    expect(truth.untrackedFiles).toEqual(['untracked.txt']);
    expect(truth.diffStatSummary).toBeDefined();
    expect(truth.diffStatSummary).toContain('1 file changed');
    expect(truth.diffStatSummary).toContain('insertion');
  });

  it('干净仓库返回空变更列表与 undefined 汇总', async () => {
    const repo = await initRepoWithCommit();

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.modifiedFiles).toEqual([]);
    expect(truth.untrackedFiles).toEqual([]);
    expect(truth.diffStatSummary).toBeUndefined();
  });

  it('识别已跟踪文件删除与未跟踪新增', async () => {
    const repo = await initRepoWithCommit();
    await writeFile(path.join(repo, 'b.txt'), 'b\n', 'utf8');
    await writeFile(path.join(repo, 'a.txt'), 'a\n', 'utf8');
    git(repo, 'add', 'a.txt', 'b.txt');
    git(repo, 'commit', '-q', '-m', 'add a and b');

    await unlink(path.join(repo, 'a.txt'));
    await writeFile(path.join(repo, 'nested-b.txt'), 'nested\n', 'utf8');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.modifiedFiles).toEqual(['a.txt']);
    expect(truth.untrackedFiles).toEqual(['nested-b.txt']);
    // 去重 + 升序：数组本身必须严格有序。
    expect([...truth.modifiedFiles]).toEqual([...truth.modifiedFiles].sort());
    expect([...truth.untrackedFiles]).toEqual([...truth.untrackedFiles].sort());
  });

  it('重命名文件只记录当前路径，不会把旧路径当成额外变更', async () => {
    const repo = await initRepoWithCommit();
    git(repo, 'mv', 'tracked.txt', 'renamed.txt');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.modifiedFiles).toEqual(['renamed.txt']);
    expect(truth.untrackedFiles).toEqual([]);
  });

  it('多文件改动汇总行反映真实规模', async () => {
    const repo = await initRepoWithCommit();
    await writeFile(path.join(repo, 'tracked.txt'), 'line one\nchanged\nmore\n', 'utf8');
    await writeFile(path.join(repo, 'second.txt'), 'second\n', 'utf8');
    git(repo, 'add', 'second.txt');
    git(repo, 'commit', '-q', '-m', 'add second');
    await writeFile(path.join(repo, 'second.txt'), 'second\nchanged\n', 'utf8');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.modifiedFiles).toEqual(['second.txt', 'tracked.txt']);
    expect(truth.diffStatSummary).toContain('2 files changed');
  });

  it('路径含空格与中文时按原文记录，不做引号转义', async () => {
    const repo = await initRepoWithCommit();
    await writeFile(path.join(repo, '我的 笔记.md'), 'content\n', 'utf8');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.untrackedFiles).toEqual(['我的 笔记.md']);
  });

  it('从子目录探测同样识别父仓库真值', async () => {
    const repo = await initRepoWithCommit();
    const nested = path.join(repo, 'packages', 'app');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(repo, 'tracked.txt'), 'changed from nested test\n', 'utf8');

    const truth = await adapter.inspect(nested);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.cwd).toBe(nested);
    expect(truth.branch).toBe(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim());
    // 路径以仓库根为基准（与 git status 人类输出一致）。
    expect(truth.modifiedFiles).toEqual(['tracked.txt']);
  });
});

describe('GitGroundTruthAdapter · headCommit 与 fileDeltas', () => {
  it('返回 headCommit 与 modified/added/deleted/renamed/untracked 的精准 fileDeltas', async () => {
    const repo = await initRepoWithCommit();
    await mkdir(path.join(repo, 'src', 'old'), { recursive: true });
    await mkdir(path.join(repo, 'src', 'new'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'old', 'move.ts'), 'export const x = 1;\n', 'utf8');
    await writeFile(path.join(repo, 'to-delete.txt'), 'bye 1\nbye 2\n', 'utf8');
    git(repo, 'add', 'src/old/move.ts', 'to-delete.txt');
    git(repo, 'commit', '-q', '-m', 'seed files');

    const expectedHead = git(repo, 'rev-parse', '--short', 'HEAD').trim();

    // 1. modified
    await writeFile(path.join(repo, 'tracked.txt'), 'line one\nadded line\n', 'utf8');
    // 2. staged added
    await writeFile(path.join(repo, 'staged-new.ts'), 'a\nb\nc\n', 'utf8');
    git(repo, 'add', 'staged-new.ts');
    // 3. deleted
    await unlink(path.join(repo, 'to-delete.txt'));
    // 4. brace-renamed across directories
    git(repo, 'mv', 'src/old/move.ts', 'src/new/move.ts');
    // 5. untracked text (without trailing newline -> 2 lines)
    await writeFile(path.join(repo, 'brand-new.ts'), 'const a = 1;\nconst b = 2;', 'utf8');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.headCommit).toBe(expectedHead);
    expect(truth.fileDeltas).toEqual([
      { path: 'brand-new.ts', status: 'untracked', addedLines: 2, removedLines: 0 },
      { path: 'src/new/move.ts', status: 'renamed', addedLines: 0, removedLines: 0 },
      { path: 'staged-new.ts', status: 'added', addedLines: 3, removedLines: 0 },
      { path: 'to-delete.txt', status: 'deleted', addedLines: 0, removedLines: 2 },
      { path: 'tracked.txt', status: 'modified', addedLines: 1, removedLines: 0 },
    ]);
  });

  it('二进制文件（已跟踪修改与未跟踪）行数统计为 0 不报错', async () => {
    const repo = await initRepoWithCommit();
    await writeFile(path.join(repo, 'tracked.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    git(repo, 'add', 'tracked.bin');
    git(repo, 'commit', '-q', '-m', 'add bin');

    await writeFile(path.join(repo, 'tracked.bin'), Buffer.from([0x00, 0x04, 0x05, 0x06, 0x07]));
    await writeFile(
      path.join(repo, 'untracked.bin'),
      Buffer.from([0x41, 0x0a, 0x00, 0x42, 0x0a]),
    );

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.fileDeltas).toEqual([
      { path: 'tracked.bin', status: 'modified', addedLines: 0, removedLines: 0 },
      { path: 'untracked.bin', status: 'untracked', addedLines: 0, removedLines: 0 },
    ]);
  });

  it('unborn HEAD（刚 git init 无提交）回退到 cached + unstaged numstat 且省略 headCommit', async () => {
    const repo = await makeTempDir();
    git(repo, 'init', '-q', '.');

    await writeFile(path.join(repo, 'staged.ts'), 'line1\nline2\n', 'utf8');
    git(repo, 'add', 'staged.ts');
    await writeFile(path.join(repo, 'staged.ts'), 'line1\nline2\nline3\n', 'utf8');
    await writeFile(path.join(repo, 'untracked.ts'), 'u1\nu2\n', 'utf8');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.headCommit).toBeUndefined();
    expect(truth.modifiedFiles).toEqual(['staged.ts']);
    expect(truth.untrackedFiles).toEqual(['untracked.ts']);
    expect(truth.fileDeltas).toEqual([
      { path: 'staged.ts', status: 'added', addedLines: 3, removedLines: 0 },
      { path: 'untracked.ts', status: 'untracked', addedLines: 2, removedLines: 0 },
    ]);
  });

  it('超过 24 个未跟踪文件时截断行数统计，但仍保留全部 fileDeltas 条目', async () => {
    const repo = await initRepoWithCommit();
    for (let i = 0; i < 26; i += 1) {
      const name = `u-${String(i).padStart(2, '0')}.txt`;
      await writeFile(path.join(repo, name), 'one\ntwo\n', 'utf8');
    }

    const truth = await adapter.inspect(repo);

    expect(truth.untrackedFiles).toHaveLength(26);
    expect(truth.fileDeltas).toHaveLength(26);
    expect(truth.fileDeltas![0]).toEqual({
      path: 'u-00.txt',
      status: 'untracked',
      addedLines: 2,
      removedLines: 0,
    });
    expect(truth.fileDeltas![24]).toEqual({
      path: 'u-24.txt',
      status: 'untracked',
      addedLines: 0,
      removedLines: 0,
    });
    expect(truth.fileDeltas![25]).toEqual({
      path: 'u-25.txt',
      status: 'untracked',
      addedLines: 0,
      removedLines: 0,
    });
  });

  it('detached HEAD 返回 branch: undefined 与正确的 headCommit（--abbrev-ref 与 --short 未被合并）', async () => {
    const repo = await initRepoWithCommit();
    const expectedHead = git(repo, 'rev-parse', '--short', 'HEAD').trim();
    git(repo, 'checkout', '-q', '--detach', 'HEAD');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.branch).toBeUndefined();
    expect(truth.headCommit).toBe(expectedHead);
    expect(truth.modifiedFiles).toEqual([]);
  });

  it('干净仓库（含未跟踪文件但无已跟踪改动）跳过 diff --stat / diff --numstat', async () => {
    const repo = await initRepoWithCommit();
    await writeFile(path.join(repo, 'notes.md'), 'hello\nworld\n', 'utf8');

    const shimDir = await makeTempDir('agentpulse-git-shim-');
    const logPath = path.join(shimDir, 'invocations.jsonl');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const shimPath = path.join(shimDir, 'git');
    await writeFile(
      shimPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const res = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(res.status ?? 1);
`,
      { mode: 0o755 },
    );

    const prevPath = process.env['PATH'];
    process.env['PATH'] = `${shimDir}${path.delimiter}${prevPath ?? ''}`;
    try {
      const truth = await new GitGroundTruthAdapter().inspect(repo);
      expect(truth.isGitRepo).toBe(true);
      expect(truth.modifiedFiles).toEqual([]);
      expect(truth.untrackedFiles).toEqual(['notes.md']);
      expect(truth.diffStatSummary).toBeUndefined();
      expect(truth.fileDeltas).toEqual([
        { path: 'notes.md', status: 'untracked', addedLines: 2, removedLines: 0 },
      ]);
    } finally {
      if (prevPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = prevPath;
    }

    const { readFile } = await import('node:fs/promises');
    const calls = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);

    expect(calls).toHaveLength(4);
    expect(calls[0]).toEqual([
      'rev-parse',
      '--is-inside-work-tree',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
    ]);
    expect(calls.some((args) => args.includes('--abbrev-ref') && args.includes('HEAD'))).toBe(true);
    expect(calls.some((args) => args.includes('--short') && args.includes('HEAD'))).toBe(true);
    expect(calls.some((args) => args.includes('diff'))).toBe(false);
  });

  it('unborn HEAD 且无任何已跟踪/暂存改动时仍识别为 isGitRepo: true 并跳过 diff', async () => {
    const repo = await makeTempDir();
    git(repo, 'init', '-q', '.');

    const truth = await adapter.inspect(repo);

    expect(truth.isGitRepo).toBe(true);
    expect(truth.headCommit).toBeUndefined();
    expect(truth.modifiedFiles).toEqual([]);
    expect(truth.untrackedFiles).toEqual([]);
    expect(truth.diffStatSummary).toBeUndefined();
  });

  it('maxConcurrentInspects 信号量严格限制并发 git inspect 数量', async () => {
    const repos = await Promise.all([
      initRepoWithCommit(),
      initRepoWithCommit(),
      initRepoWithCommit(),
      initRepoWithCommit(),
      initRepoWithCommit(),
    ]);

    const shimDir = await makeTempDir('agentpulse-git-sem-');
    const activeDir = path.join(shimDir, 'active');
    const peakFile = path.join(shimDir, 'peak.txt');
    await mkdir(activeDir, { recursive: true });
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const shimPath = path.join(shimDir, 'git');
    await writeFile(
      shimPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const isPhase1 = args[0] === 'rev-parse' && args.includes('--is-inside-work-tree');
const marker = path.join(${JSON.stringify(activeDir)}, process.cwd().split(path.sep).pop() + '-' + process.pid);
if (isPhase1) {
  fs.writeFileSync(marker, '1');
  const count = fs.readdirSync(${JSON.stringify(activeDir)}).length;
  const prev = fs.existsSync(${JSON.stringify(peakFile)}) ? Number(fs.readFileSync(${JSON.stringify(peakFile)}, 'utf8')) : 0;
  if (count > prev) fs.writeFileSync(${JSON.stringify(peakFile)}, String(count));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
}
try {
  const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
  process.exitCode = res.status ?? 1;
} finally {
  if (isPhase1) {
    try { fs.unlinkSync(marker); } catch {}
  }
}
`,
      { mode: 0o755 },
    );

    const prevPath = process.env['PATH'];
    process.env['PATH'] = `${shimDir}${path.delimiter}${prevPath ?? ''}`;
    try {
      const limited = new GitGroundTruthAdapter({ maxConcurrentInspects: 2 });
      const results = await Promise.all(repos.map((r) => limited.inspect(r)));
      expect(results.every((r) => r.isGitRepo)).toBe(true);
    } finally {
      if (prevPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = prevPath;
    }

    const { readFile } = await import('node:fs/promises');
    const peak = Number((await readFile(peakFile, 'utf8')).trim());
    expect(peak).toBeGreaterThanOrEqual(1);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
