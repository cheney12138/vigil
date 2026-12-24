import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GitWaveDiffFetcher } from '../../src/adapters/git-ground-truth/wave-diff-fetcher.js';
import { SilentRiskTracker } from '../../src/app/daemon/silent-risk-tracker.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type { FileChangeSummary, WorkWave } from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
  WaveDiffFetchInput,
  WaveDiffFetcherPort,
} from '../../src/ports/index.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix = 'agentpulse-wave-diff-'): Promise<string> {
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function initGitRepo(): Promise<string> {
  const repo = await makeTempDir();
  git(repo, 'init', '-q', '.');
  git(repo, 'config', 'user.email', 'wave-diff@example.com');
  git(repo, 'config', 'user.name', 'Wave Diff');
  git(repo, 'config', 'commit.gpgsign', 'false');
  return repo;
}

async function initRepoWithFiles(files: Record<string, string>): Promise<string> {
  const repo = await initGitRepo();
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(repo, relPath);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'initial commit');
  return repo;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

function makeWave(overrides: Partial<WorkWave> & { readonly codeChanges?: readonly FileChangeSummary[] }): WorkWave {
  return {
    id: overrides.id ?? 'wave-1',
    mode: 'single_turn',
    title: 'Test wave',
    summary: 'Test wave summary',
    userPrompt: 'update files',
    agentTypes: ['claude-code'],
    startedAt: 1000,
    isRunning: true,
    runningWorkerCount: 1,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'L1',
    actionCount: 1,
    mutationCount: 1,
    verifyPassCount: 0,
    verifyFailCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    dominantPhase: 'mutating',
    microSteps: [],
    workers: [],
    ...overrides,
  };
}

// ============================================================================
// 1. GitWaveDiffFetcher
// ============================================================================

describe('GitWaveDiffFetcher', () => {
  const fetcher = new GitWaveDiffFetcher();

  it('只返回请求波次文件的 diff，忽略仓库内无关脏文件与干净文件', async () => {
    const repo = await initRepoWithFiles({
      'src/target.ts': 'export const a = 1;\nexport const b = 2;\n',
      'src/unrelated.ts': 'export const unrelated = true;\n',
      'src/clean.ts': 'export const clean = true;\n',
    });

    await writeFile(
      path.join(repo, 'src/target.ts'),
      'export const a = 1;\nexport const b = 42;\nexport const c = 3;\n',
      'utf8',
    );
    await writeFile(
      path.join(repo, 'src/unrelated.ts'),
      'export const unrelated = false;\n// dirty elsewhere\n',
      'utf8',
    );

    const diffs = await fetcher.fetchWaveDiffs({
      cwd: repo,
      filePaths: [
        './src/target.ts',
        'src\\target.ts', // duplicate after normalization
        path.join(repo, 'src/clean.ts'), // absolute path inside cwd, clean -> omitted
      ],
    });

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.filePath).toBe('src/target.ts');
    expect(diffs[0]?.unifiedDiff).toContain('+export const b = 42;');
    expect(diffs[0]?.unifiedDiff).toContain('+export const c = 3;');
    expect(diffs[0]?.unifiedDiff).not.toContain('unrelated');
  });

  it('支持在仓库子目录 cwd 下按项目相对路径抓 diff', async () => {
    const repo = await initRepoWithFiles({
      'packages/app/src/index.ts': 'const v = 1;\n',
      'packages/other/src/index.ts': 'const other = 1;\n',
    });

    await writeFile(path.join(repo, 'packages/app/src/index.ts'), 'const v = 2;\n', 'utf8');
    await writeFile(path.join(repo, 'packages/other/src/index.ts'), 'const other = 2;\n', 'utf8');

    const diffs = await fetcher.fetchWaveDiffs({
      cwd: path.join(repo, 'packages/app'),
      filePaths: ['src/index.ts'],
    });

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.filePath).toBe('src/index.ts');
    expect(diffs[0]?.unifiedDiff).toContain('+const v = 2;');
    expect(diffs[0]?.unifiedDiff).not.toContain('other');
  });

  it('为未跟踪新文件合成最小 unified diff，并跳过二进制文件、符号链接与超大文件', async () => {
    const repo = await initRepoWithFiles({
      'README.md': '# demo\n',
    });
    const outsideDir = await makeTempDir('outside-');
    const secretFile = path.join(outsideDir, 'secret.txt');
    await writeFile(secretFile, 'top secret\n', 'utf8');

    await writeFile(path.join(repo, 'src-new.ts'), 'line one\nline two\n', 'utf8');
    await mkdir(path.join(repo, 'dir-only'), { recursive: true });
    await writeFile(
      path.join(repo, 'binary.bin'),
      Buffer.from([0x48, 0x69, 0x00, 0x21]),
    );
    await writeFile(path.join(repo, 'huge.txt'), 'x'.repeat(300), 'utf8');
    await symlink(secretFile, path.join(repo, 'sym-leak.txt'));

    const smallFetcher = new GitWaveDiffFetcher({
      defaultMaxBytesPerFile: 100, // huge.txt (300B > 100*2) will be skipped
    });

    const diffs = await smallFetcher.fetchWaveDiffs({
      cwd: repo,
      filePaths: [
        'src-new.ts',
        'dir-only',
        'binary.bin',
        'huge.txt',
        'sym-leak.txt',
        'missing.ts',
      ],
    });

    expect(diffs).toEqual([
      {
        filePath: 'src-new.ts',
        unifiedDiff: '@@ -0,0 +1,2 @@\n+line one\n+line two',
      },
    ]);
  });

  it('支持 unborn HEAD 回退（合并 staged 与 unstaged 及未跟踪文件）', async () => {
    const repo = await initGitRepo();
    await writeFile(path.join(repo, 'staged.ts'), 'export const x = 1;\n', 'utf8');
    git(repo, 'add', 'staged.ts');
    // Edit staged file further in working tree
    await writeFile(path.join(repo, 'staged.ts'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
    // Plus an untracked file
    await writeFile(path.join(repo, 'fresh.ts'), 'export const z = 3;\n', 'utf8');

    const diffs = await fetcher.fetchWaveDiffs({
      cwd: repo,
      filePaths: ['staged.ts', 'fresh.ts'],
    });

    expect(diffs).toHaveLength(2);
    expect(diffs[0]?.filePath).toBe('staged.ts');
    expect(diffs[0]?.unifiedDiff).toContain('+export const x = 1;');
    expect(diffs[0]?.unifiedDiff).toContain('+export const y = 2;');
    expect(diffs[1]).toEqual({
      filePath: 'fresh.ts',
      unifiedDiff: '@@ -0,0 +1,1 @@\n+export const z = 3;',
    });
  });

  it('安全拦截路径穿越（..）、工作区外绝对路径和 .git/ 目录', async () => {
    const repo = await initRepoWithFiles({
      'allowed.ts': 'const ok = 1;\n',
    });
    const outsideDir = await makeTempDir('outside-abs-');
    const outsideFile = path.join(outsideDir, 'outside.ts');
    await writeFile(outsideFile, 'const bad = 1;\n', 'utf8');
    await writeFile(path.join(repo, 'allowed.ts'), 'const ok = 2;\n', 'utf8');

    const diffs = await fetcher.fetchWaveDiffs({
      cwd: repo,
      filePaths: [
        '../secret',
        'src/../../secret.ts',
        outsideFile,
        '.git/config',
        './.git/HEAD',
        'allowed.ts',
      ],
    });

    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.filePath).toBe('allowed.ts');

    // When all paths are rejected, returns [] without error
    const rejectedOnly = await fetcher.fetchWaveDiffs({
      cwd: repo,
      filePaths: ['../secret', '.git/config', outsideFile],
    });
    expect(rejectedOnly).toEqual([]);
  });

  it('严格执行 maxBytesPerFile、maxTotalBytes 与 maxFiles 截断且不劈开 UTF-8 字符', async () => {
    const repo = await initRepoWithFiles({
      'a.ts': 'const a = 0;\n',
      'b.ts': 'const b = 0;\n',
      'c.ts': 'const c = 0;\n',
    });

    // Multi-byte UTF-8 characters inside diff
    await writeFile(path.join(repo, 'a.ts'), `const a = "${'中文'.repeat(30)}";\n`, 'utf8');
    await writeFile(path.join(repo, 'b.ts'), `const b = "${'B'.repeat(80)}";\n`, 'utf8');
    await writeFile(path.join(repo, 'c.ts'), `const c = "${'C'.repeat(80)}";\n`, 'utf8');

    const cappedFetcher = new GitWaveDiffFetcher({ maxFiles: 2 });
    const diffs = await cappedFetcher.fetchWaveDiffs({
      cwd: repo,
      filePaths: ['a.ts', 'b.ts', 'c.ts'],
      maxBytesPerFile: 95,
      maxTotalBytes: 140,
    });

    expect(diffs.length).toBeLessThanOrEqual(2);
    expect(diffs.find((d) => d.filePath === 'c.ts')).toBeUndefined();

    let totalBytes = 0;
    for (const item of diffs) {
      const byteLen = Buffer.byteLength(item.unifiedDiff, 'utf8');
      expect(byteLen).toBeLessThanOrEqual(95);
      expect(item.unifiedDiff.includes('\uFFFD')).toBe(false);
      totalBytes += byteLen;
    }
    expect(totalBytes).toBeLessThanOrEqual(140);
  });

  it('为需要语法检查的配置文件附带 128KB 以内的 afterContent，跳过普通源码与超大文件', async () => {
    const repo = await initRepoWithFiles({
      'flow_save_input.json': '{"ok": true}\n',
      'config/application.yml': 'server:\n  port: 8080\n',
      'src/app.ts': 'export const app = 1;\n',
    });

    await writeFile(path.join(repo, 'flow_save_input.json'), '{"ok":\n', 'utf8');
    await writeFile(path.join(repo, 'config/application.yml'), 'server:\n\tport: 8080\n', 'utf8');
    await writeFile(path.join(repo, 'src/app.ts'), 'export const app = 2;\n', 'utf8');
    await writeFile(path.join(repo, 'huge.json'), `{"d":"${'x'.repeat(140 * 1024)}"}\n`, 'utf8');

    const diffs = await fetcher.fetchWaveDiffs({
      cwd: repo,
      filePaths: ['flow_save_input.json', 'config/application.yml', 'src/app.ts', 'huge.json'],
    });

    const byPath = new Map(diffs.map((d) => [d.filePath, d]));
    expect(byPath.get('flow_save_input.json')?.afterContent).toBe('{"ok":\n');
    expect(byPath.get('config/application.yml')?.afterContent).toBe('server:\n\tport: 8080\n');
    expect(byPath.get('src/app.ts')?.afterContent).toBeUndefined();
    expect(byPath.get('huge.json')?.afterContent).toBeUndefined();
  });

  it('非 git 目录、不存在目录与空 cwd 均安全降级返回空数组', async () => {
    const nonRepo = await makeTempDir('non-repo-');
    await writeFile(path.join(nonRepo, 'file.ts'), 'export const a = 1;\n', 'utf8');

    expect(await fetcher.fetchWaveDiffs({ cwd: nonRepo, filePaths: ['file.ts'] })).toEqual([]);
    expect(
      await fetcher.fetchWaveDiffs({ cwd: path.join(nonRepo, 'missing'), filePaths: ['file.ts'] }),
    ).toEqual([]);
    expect(await fetcher.fetchWaveDiffs({ cwd: '', filePaths: ['file.ts'] })).toEqual([]);
    expect(await fetcher.fetchWaveDiffs({ cwd: nonRepo, filePaths: [] })).toEqual([]);
  });
});

// ============================================================================
// 2. SilentRiskTracker
// ============================================================================

describe('SilentRiskTracker', () => {
  it('支持节流、签名变化绕过节流、forceRefresh 与指纹变化去重', async () => {
    let nowMs = 10_000;
    const fetchCalls: WaveDiffFetchInput[] = [];
    const updatedCwds: string[] = [];
    let currentDiffText = '+console.log("hi");';

    const fetcher: WaveDiffFetcherPort = {
      async fetchWaveDiffs(input) {
        fetchCalls.push(input);
        return input.filePaths.map((filePath) => ({
          filePath,
          unifiedDiff: currentDiffText,
        }));
      },
    };

    const tracker = new SilentRiskTracker({
      fetcher,
      onUpdated: (cwdKey) => updatedCwds.push(cwdKey),
      now: () => nowMs,
      minRefreshMs: 3_000,
    });

    // Empty codeChanges or undefined wave -> ignored
    tracker.observeWorkspaceWave('/repo', undefined);
    tracker.observeWorkspaceWave('/repo', makeWave({ id: 'w0', codeChanges: [] }));
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(0);

    const wave1 = makeWave({
      id: 'w1',
      codeChanges: [{ path: 'src/a.ts', addedLines: 1, removedLines: 0, symbols: [], editCount: 1 }],
    });
    tracker.observeWorkspaceWave('/repo', wave1);
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.filePaths).toEqual(['src/a.ts']);
    expect(updatedCwds).toEqual(['/repo']);
    expect(tracker.getSilentRiskInputMap().get('/repo')).toEqual({
      waveId: 'w1',
      fileDiffs: [{ filePath: 'src/a.ts', unifiedDiff: '+console.log("hi");' }],
    });

    // Within minRefreshMs with identical wave & signature -> throttled
    nowMs += 1_000;
    tracker.observeWorkspaceWave('/repo', wave1);
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(1);

    // Same signature after minRefreshMs, identical diff -> fetches, but fingerprint unchanged => no onUpdated
    nowMs += 3_500;
    tracker.observeWorkspaceWave('/repo', wave1);
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(2);
    expect(updatedCwds).toHaveLength(1);

    // Within minRefreshMs, but codeChanges signature changed -> bypasses throttle!
    nowMs += 200;
    currentDiffText = '+console.log("changed");';
    const wave1Edited = makeWave({
      id: 'w1',
      codeChanges: [{ path: 'src/a.ts', addedLines: 2, removedLines: 0, symbols: [], editCount: 2 }],
    });
    tracker.observeWorkspaceWave('/repo', wave1Edited);
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(3);
    expect(updatedCwds).toHaveLength(2);

    // forceRefresh within minRefreshMs with changed diff -> triggers fetch & onUpdated
    nowMs += 100;
    currentDiffText = '+console.log("settled");';
    tracker.observeWorkspaceWave('/repo', wave1Edited, true);
    await flushMicrotasks();
    expect(fetchCalls).toHaveLength(4);
    expect(updatedCwds).toHaveLength(3);

    // Reverting to empty diffs clears riskInput and notifies once
    currentDiffText = '';
    const emptyFetcher: WaveDiffFetcherPort = {
      async fetchWaveDiffs() {
        return [];
      },
    };
    const clearTracker = new SilentRiskTracker({
      fetcher: emptyFetcher,
      onUpdated: (cwdKey) => updatedCwds.push(cwdKey),
      now: () => nowMs,
    });
    clearTracker.observeWorkspaceWave('/repo2', wave1);
    await flushMicrotasks();
    // First-time empty does not emit spurious update
    expect(updatedCwds).toHaveLength(3);
  });

  it('支持单飞去重（single-in-flight）与 stop() 停止后续触发', async () => {
    let resolveFirst!: (val: readonly { filePath: string; unifiedDiff: string }[]) => void;
    let callCount = 0;
    const updated: string[] = [];

    const fetcher: WaveDiffFetcherPort = {
      fetchWaveDiffs(input) {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(
          input.filePaths.map((filePath) => ({ filePath, unifiedDiff: '+const v = 2;' })),
        );
      },
    };

    const tracker = new SilentRiskTracker({
      fetcher,
      onUpdated: (cwdKey) => updated.push(cwdKey),
      minRefreshMs: 3_000,
    });

    const waveA = makeWave({
      id: 'w1',
      codeChanges: [{ path: 'a.ts', addedLines: 1, removedLines: 0, symbols: [], editCount: 1 }],
    });
    const waveB = makeWave({
      id: 'w1',
      codeChanges: [
        { path: 'a.ts', addedLines: 1, removedLines: 0, symbols: [], editCount: 1 },
        { path: 'b.ts', addedLines: 1, removedLines: 0, symbols: [], editCount: 1 },
      ],
    });

    // Call 1 starts in-flight
    tracker.observeWorkspaceWave('/repo', waveA);
    // Duplicate call while in-flight -> deduped (does not launch second concurrent call)
    tracker.observeWorkspaceWave('/repo', waveA);
    expect(callCount).toBe(1);

    // Signature change while in-flight -> sets refreshAgain without launching concurrent call
    tracker.observeWorkspaceWave('/repo', waveB);
    expect(callCount).toBe(1);

    // Resolve first flight -> automatically runs one follow-up flight for waveB
    resolveFirst([{ filePath: 'a.ts', unifiedDiff: '+const v = 1;' }]);
    await flushMicrotasks();
    expect(callCount).toBe(2);
    expect(updated).toEqual(['/repo', '/repo']);
    expect(tracker.getSilentRiskInputMap().get('/repo')?.fileDiffs.map((d) => d.filePath)).toEqual([
      'a.ts',
      'b.ts',
    ]);

    // stop() prevents any future fetches
    tracker.stop();
    tracker.observeWorkspaceWave('/repo', waveB, true);
    await flushMicrotasks();
    expect(callCount).toBe(2);
  });
});

// ============================================================================
// 3. LiveDaemon SilentRiskTracker Wiring
// ============================================================================

describe('LiveDaemon SilentRiskTracker wiring', () => {
  it('在 fact batch 与 session settle 时按波次触发 waveDiffFetcher 并透传至 buildWorkspaceSummaries', async () => {
    const root = await makeTempDir('daemon-silent-risk-');
    const cwd = '/Users/dev/silent-risk-demo';
    const messages: IpcServerMessage[] = [];
    const fetchCalls: WaveDiffFetchInput[] = [];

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
    const waveDiffFetcher: WaveDiffFetcherPort = {
      async fetchWaveDiffs(input) {
        fetchCalls.push(input);
        return input.filePaths.map((filePath) => ({
          filePath,
          unifiedDiff: '+// TODO: handle error\n+catch (e) {}',
        }));
      },
    };

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser,
      createEngine: () => new SessionEngine(),
      codexAppServerBridge: null,
      runtimeStateStore: null,
      waveDiffFetcher,
      now: () => 2000,
    });

    const batch1: LiveFactsBatch = {
      agentType: 'claude-code',
      sessionId: 'sess-risk-1',
      cwd,
      sourcePath: path.join(root, 'sess-risk-1.jsonl'),
      events: [
        {
          kind: 'user_prompt',
          id: 'p1',
          parentId: null,
          ts: 1000,
          text: 'edit app.ts',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'p1',
          ts: 1100,
          callId: 'c1',
          tool: 'Edit',
          category: 'mutate',
          targetPath: path.join(cwd, 'src/app.ts'),
        },
        {
          kind: 'action_finished',
          id: 'a1-end',
          parentId: 'p1',
          ts: 1200,
          callId: 'c1',
          tool: 'Edit',
          isError: false,
        },
      ],
    };

    daemon.handleBatch(batch1);
    await flushMicrotasks();

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.filePaths).toEqual([path.join(cwd, 'src/app.ts')]);
    expect(messages.some((msg) => msg.type === 'session_update')).toBe(true);

    // Settle triggers forceRefresh=true even within 3s throttle window
    daemon.handleBatch({
      agentType: 'claude-code',
      sessionId: 'sess-risk-1',
      cwd,
      events: [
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

    expect(fetchCalls).toHaveLength(2);
    await daemon.stop();
  });

  it('传入 waveDiffFetcher: false 时禁用 SilentRiskTracker', async () => {
    const root = await makeTempDir('daemon-silent-risk-off-');
    const daemon = new LiveDaemon({
      ingestion: { async start() {}, async stop() {} },
      ipc: {
        socketPath: path.join(root, 'vigil.sock'),
        async start() {},
        broadcast() {},
        async stop() {},
      },
      diagnoser: {
        name: 'noop',
        async diagnose() {
          throw new Error('not expected');
        },
      },
      createEngine: () => new SessionEngine(),
      codexAppServerBridge: null,
      runtimeStateStore: null,
      waveDiffFetcher: false,
    });

    daemon.handleBatch({
      agentType: 'claude-code',
      sessionId: 'sess-off',
      cwd: root,
      events: [
        { kind: 'user_prompt', id: 'p1', parentId: null, ts: 1000, text: 'edit' },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'p1',
          ts: 1100,
          callId: 'c1',
          tool: 'Edit',
          category: 'mutate',
          targetPath: path.join(root, 'a.ts'),
        },
      ],
    });
    await flushMicrotasks();

    expect(daemon.getWorkspaces()).toBeDefined();
    await daemon.stop();
  });
});
