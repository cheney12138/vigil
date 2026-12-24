import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  GitGroundTruthAdapter,
  isVigilManagedWorktreePath,
} from '../../src/adapters/git-ground-truth/index.js';
import {
  detectFileConflicts,
  detectSiblingWorktreeOverlaps,
} from '../../src/domain/conflict-and-handoff.js';
import type {
  SessionProjection,
  SessionSummary,
  TurnProjection,
  WorkspaceGitInput,
} from '../../src/domain/types.js';
import {
  buildWorkspaceSummaries,
  type WorkWaveSessionInput,
} from '../../src/domain/work-wave.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix = 'agentpulse-wt-'): Promise<string> {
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

async function initRepoWithCommit(): Promise<{
  readonly parentDir: string;
  readonly mainRepoRaw: string;
  readonly mainRepo: string;
}> {
  const parentDir = await makeTempDir();
  const mainRepoRaw = path.join(parentDir, 'main-repo');
  await mkdir(mainRepoRaw, { recursive: true });
  git(mainRepoRaw, 'init', '-q', '.');
  git(mainRepoRaw, 'config', 'user.email', 'worktree-test@example.com');
  git(mainRepoRaw, 'config', 'user.name', 'Worktree Test');
  git(mainRepoRaw, 'config', 'commit.gpgsign', 'false');

  await mkdir(path.join(mainRepoRaw, 'src'), { recursive: true });
  await writeFile(path.join(mainRepoRaw, 'src/shared.ts'), 'export const value = 1;\n', 'utf8');
  git(mainRepoRaw, 'add', '.');
  git(mainRepoRaw, 'commit', '-q', '-m', 'initial commit');

  const mainRepo = await realpath(mainRepoRaw);
  return { parentDir, mainRepoRaw, mainRepo };
}

const TS = 1_760_000_000_000;

const EMPTY_SESSION_SUMMARY: SessionSummary = {
  totalTurns: 1,
  totalFacts: 2,
  totalActions: 1,
  totalMutations: 1,
  totalVerifies: 0,
  verifyPassCount: 0,
  verifyFailCount: 0,
  probeCount: 0,
  errorCount: 0,
  compactionCount: 0,
  uniqueTouchedFiles: [],
  durationMs: 1000,
  unverifiedMutationsRemaining: 1,
};

function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: '修改代码',
    startedAt: TS,
    isRunning: true,
    dominantPhase: 'mutating',
    evidenceLevel: 'unverified_mutation',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 1,
    mutationCount: 1,
    verifyPassCount: 0,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: {},
    touchedFiles: [],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-1',
    ...overrides,
  };
}

function makeProjection(
  sessionId: string,
  cwd: string,
  touchedFiles: readonly string[],
  isRunning = true,
): SessionProjection {
  return {
    sessionId,
    agentType: 'pi',
    cwd,
    lifecycleState: isRunning ? 'executing_tool' : 'idle',
    health: 'healthy',
    currentTurnPrompt: '实现功能',
    episodes: [],
    turns: [
      makeTurn({
        id: `${sessionId}-turn-1`,
        touchedFiles,
        isRunning,
        ...(isRunning ? {} : { endedAt: TS + 10_000 }),
      }),
    ],
    alerts: [],
    annotations: [],
    summary: {
      ...EMPTY_SESSION_SUMMARY,
      uniqueTouchedFiles: touchedFiles,
    },
    pendingL2Triggers: [],
  };
}

function makeSessionInput(
  sessionId: string,
  cwd: string,
  projectName: string,
  touchedFiles: readonly string[],
  isRunning = true,
): WorkWaveSessionInput {
  return {
    sessionId,
    agentType: 'pi',
    cwd,
    projectName,
    liveState: isRunning ? 'executing_tool' : 'idle',
    lastActivityAt: TS + 5_000,
    headline: '修改共享模块',
    projection: makeProjection(sessionId, cwd, touchedFiles, isRunning),
  };
}

describe('GitGroundTruthAdapter · Worktree 只读探测', () => {
  const adapter = new GitGroundTruthAdapter();

  it('主仓返回 isWorktree: false 与规范化 mainRepoRoot，派生 worktree 返回 isWorktree: true 且 mainRepoRoot 与主仓完全相等', async () => {
    const { parentDir, mainRepoRaw, mainRepo } = await initRepoWithCommit();
    const worktreeRaw = path.join(parentDir, 'wt-feature');
    git(mainRepoRaw, 'worktree', 'add', '-q', '-b', 'feat/worktree-a', worktreeRaw);

    // 传入可能带 macOS /var -> /private/var 软链的原始路径，验证两边都能归一化到一致的 mainRepoRoot
    const [mainTruth, wtTruth] = await Promise.all([
      adapter.inspect(mainRepoRaw),
      adapter.inspect(worktreeRaw),
    ]);

    expect(mainTruth.isGitRepo).toBe(true);
    expect(mainTruth.isWorktree).toBe(false);
    expect(mainTruth.mainRepoRoot).toBe(mainRepo);
    expect(mainTruth.gitCommonDir).toBe(path.join(mainRepo, '.git'));

    expect(wtTruth.isGitRepo).toBe(true);
    expect(wtTruth.isWorktree).toBe(true);
    expect(wtTruth.branch).toBe('feat/worktree-a');
    expect(wtTruth.mainRepoRoot).toBe(mainRepo);
    expect(wtTruth.mainRepoRoot).toBe(mainTruth.mainRepoRoot);
    expect(wtTruth.gitCommonDir).toBe(mainTruth.gitCommonDir);
  });

  it('派生 worktree 的子目录也正确回溯主仓 mainRepoRoot 与 isWorktree: true', async () => {
    const { parentDir, mainRepoRaw, mainRepo } = await initRepoWithCommit();
    const worktreeRaw = path.join(parentDir, 'wt-sub');
    git(mainRepoRaw, 'worktree', 'add', '-q', '-b', 'feat/sub', worktreeRaw);

    const subTruth = await adapter.inspect(path.join(worktreeRaw, 'src'));
    expect(subTruth.isGitRepo).toBe(true);
    expect(subTruth.isWorktree).toBe(true);
    expect(subTruth.mainRepoRoot).toBe(mainRepo);
  });

  it('.vigil-worktrees 下的隔离 worktree 报告 isVigilManagedWorktree: true 与主仓真实分支', async () => {
    const { parentDir, mainRepoRaw } = await initRepoWithCommit();
    git(mainRepoRaw, 'checkout', '-q', '-B', 'master');
    const vigilParent = path.join(parentDir, '.vigil-worktrees');
    await mkdir(vigilParent, { recursive: true });
    const vigilWtRaw = path.join(vigilParent, 'main-repo-fix-123');
    git(mainRepoRaw, 'worktree', 'add', '-q', '-b', 'vigil/fix-123', vigilWtRaw);

    const truth = await adapter.inspect(vigilWtRaw);
    expect(truth.isGitRepo).toBe(true);
    expect(truth.isWorktree).toBe(true);
    expect(truth.isVigilManagedWorktree).toBe(true);
    expect(truth.mainBranch).toBe('master');
    expect(truth.branch).toBe('vigil/fix-123');
  });

  it('普通 sibling worktree (feature/foo) 报告 isVigilManagedWorktree: false 与主仓真实分支', async () => {
    const { parentDir, mainRepoRaw } = await initRepoWithCommit();
    const expectedMainBranch = git(mainRepoRaw, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    const userWtRaw = path.join(parentDir, 'wt-user-feature');
    git(mainRepoRaw, 'worktree', 'add', '-q', '-b', 'feature/foo', userWtRaw);

    const truth = await adapter.inspect(userWtRaw);
    expect(truth.isGitRepo).toBe(true);
    expect(truth.isWorktree).toBe(true);
    expect(truth.isVigilManagedWorktree).toBe(false);
    expect(truth.mainBranch).toBe(expectedMainBranch);
    expect(truth.branch).toBe('feature/foo');
  });

  it('主仓处于 detached HEAD 时省略 mainBranch，但保留 isVigilManagedWorktree 判断', async () => {
    const { parentDir, mainRepoRaw } = await initRepoWithCommit();
    const headSha = git(mainRepoRaw, 'rev-parse', 'HEAD').trim();
    git(mainRepoRaw, 'checkout', '-q', '--detach', headSha);
    const vigilBranchWtRaw = path.join(parentDir, 'wt-vigil-branch');
    git(mainRepoRaw, 'worktree', 'add', '-q', '-b', 'vigil/conflict-1', vigilBranchWtRaw);

    const truth = await adapter.inspect(vigilBranchWtRaw);
    expect(truth.isGitRepo).toBe(true);
    expect(truth.isWorktree).toBe(true);
    expect(truth.isVigilManagedWorktree).toBe(true);
    expect(truth.mainBranch).toBeUndefined();
  });

  it('isVigilManagedWorktreePath 正确识别路径段与 refs/heads/vigil/ 前缀', () => {
    expect(isVigilManagedWorktreePath('/repo/.vigil-worktrees/wt-1', 'feature/a')).toBe(true);
    expect(isVigilManagedWorktreePath('/repo/sibling', 'vigil/task-1')).toBe(true);
    expect(isVigilManagedWorktreePath('/repo/sibling', 'refs/heads/vigil/task-2')).toBe(true);
    expect(isVigilManagedWorktreePath('/repo/not-vigil-worktrees/wt-1', 'feature/foo')).toBe(
      false,
    );
    expect(isVigilManagedWorktreePath('C:\\repo\\.vigil-worktrees\\wt-1', 'feature/foo')).toBe(
      true,
    );
  });
});

describe('detectSiblingWorktreeOverlaps · 跨 Worktree 温和重叠提示', () => {
  it('同 mainRepoRoot 不同 worktree 修改同文件返回温和提示且不触发红色 detectFileConflicts', () => {
    const mainRepoRoot = '/private/tmp/repo-main';
    const wtA = '/private/tmp/repo-main';
    const wtB = '/private/tmp/repo-wt-b';

    const overlaps = detectSiblingWorktreeOverlaps([
      {
        workspaceId: wtA,
        workspaceName: 'repo-main',
        cwd: wtA,
        mainRepoRoot,
        branch: 'main',
        mutatedFiles: ['./src/shared.ts', `${wtA}/src/only-a.ts`, 'README.md'],
      },
      {
        workspaceId: wtB,
        workspaceName: 'repo-wt-b',
        cwd: wtB,
        mainRepoRoot,
        branch: 'feat/wt-b',
        mutatedFiles: ['src/shared.ts', 'src/only-b.ts'],
      },
    ]);

    expect(overlaps.get(wtA)).toEqual([
      {
        filePath: 'src/shared.ts',
        fileName: 'shared.ts',
        siblingWorkspaceId: wtB,
        siblingWorkspaceName: 'repo-wt-b',
        siblingBranch: 'feat/wt-b',
      },
    ]);
    expect(overlaps.get(wtB)).toEqual([
      {
        filePath: 'src/shared.ts',
        fileName: 'shared.ts',
        siblingWorkspaceId: wtA,
        siblingWorkspaceName: 'repo-main',
        siblingBranch: 'main',
      },
    ]);

    // 确认跨 worktree 不会触发同物理目录红色撞车判定
    const conflictsInA = detectFileConflicts(
      [
        {
          sessionId: 'sess-a',
          label: '主仓任务',
          isRunning: true,
          mutatedFiles: ['src/shared.ts', 'src/only-a.ts'],
        },
      ],
      wtA,
    );
    expect(conflictsInA).toEqual([]);
  });

  it('去重、按 fileName 排序、每工作区最多返回 6 条', () => {
    const files = [
      'src/z.ts',
      './src/z.ts',
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'src/d.ts',
      'src/e.ts',
      'src/f.ts',
    ];
    const overlaps = detectSiblingWorktreeOverlaps([
      {
        workspaceId: '/tmp/wt-1',
        workspaceName: 'wt-1',
        cwd: '/tmp/wt-1',
        mainRepoRoot: '/tmp/repo',
        mutatedFiles: files,
      },
      {
        workspaceId: '/tmp/wt-2',
        workspaceName: 'wt-2',
        cwd: '/tmp/wt-2',
        mainRepoRoot: '/tmp/repo',
        mutatedFiles: files,
      },
    ]);

    const list1 = overlaps.get('/tmp/wt-1');
    expect(list1).toBeDefined();
    expect(list1).toHaveLength(6);
    expect(list1!.map((item) => item.fileName)).toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
      'd.ts',
      'e.ts',
      'f.ts',
    ]);
  });

  it('同物理 cwd 或不同 mainRepoRoot 不会产生 siblingWorktreeOverlaps', () => {
    const overlaps = detectSiblingWorktreeOverlaps([
      {
        workspaceId: 'ws-1',
        workspaceName: 'repo-1',
        cwd: '/tmp/repo-a',
        mainRepoRoot: '/tmp/repo-a',
        mutatedFiles: ['src/shared.ts'],
      },
      {
        workspaceId: 'ws-2',
        workspaceName: 'repo-2',
        cwd: '/tmp/repo-b',
        mainRepoRoot: '/tmp/repo-b',
        mutatedFiles: ['src/shared.ts'],
      },
    ]);
    expect(overlaps.size).toBe(0);
  });
});

describe('buildWorkspaceSummaries · Worktree 关联与重叠透传', () => {
  it('正确互填 siblingWorkspaceIds、siblingWorktreeOverlaps 与 WorkWave.worktreeMeta，且不触发红色 fileConflicts', async () => {
    const { parentDir, mainRepoRaw, mainRepo } = await initRepoWithCommit();
    const wtRaw = path.join(parentDir, 'wt-worker');
    git(mainRepoRaw, 'worktree', 'add', '-q', '-b', 'feat/worker', wtRaw);

    await writeFile(path.join(mainRepoRaw, 'src/shared.ts'), 'export const value = 2;\n', 'utf8');
    await writeFile(path.join(wtRaw, 'src/untracked-shared.ts'), 'export const u = 1;\n', 'utf8');

    const adapter = new GitGroundTruthAdapter();
    const [mainTruth, wtTruth] = await Promise.all([
      adapter.inspect(mainRepoRaw),
      adapter.inspect(wtRaw),
    ]);

    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [mainRepoRaw, { latest: mainTruth }],
      [wtRaw, { latest: wtTruth }],
    ]);

    const sessions: WorkWaveSessionInput[] = [
      makeSessionInput('sess-main', mainRepoRaw, 'main-repo', ['src/shared.ts'], true),
      makeSessionInput(
        'sess-wt',
        wtRaw,
        'wt-worker',
        ['src/shared.ts', 'src/untracked-shared.ts'],
        true,
      ),
    ];

    const summaries = buildWorkspaceSummaries(sessions, { gitTruthByCwd });
    expect(summaries).toHaveLength(2);

    const mainSummary = summaries.find((ws) => ws.cwd === mainRepoRaw)!;
    const wtSummary = summaries.find((ws) => ws.cwd === wtRaw)!;

    expect(mainSummary.worktreeMeta).toEqual({
      isWorktree: false,
      mainRepoRoot: mainRepo,
      branch: mainTruth.branch,
      siblingWorkspaceIds: [wtSummary.id],
    });
    expect(wtSummary.worktreeMeta).toEqual({
      isWorktree: true,
      mainRepoRoot: mainRepo,
      branch: 'feat/worker',
      ...(mainTruth.branch === undefined ? {} : { mainBranch: mainTruth.branch }),
      isVigilManaged: false,
      siblingWorkspaceIds: [mainSummary.id],
    });

    expect(mainSummary.fileConflicts).toBeUndefined();
    expect(wtSummary.fileConflicts).toBeUndefined();
    expect(mainSummary.waves[0]?.fileConflicts).toBeUndefined();
    expect(wtSummary.waves[0]?.fileConflicts).toBeUndefined();

    expect(mainSummary.siblingWorktreeOverlaps).toEqual([
      {
        filePath: 'src/shared.ts',
        fileName: 'shared.ts',
        siblingWorkspaceId: wtSummary.id,
        siblingWorkspaceName: 'wt-worker',
        siblingBranch: 'feat/worker',
      },
    ]);
    expect(wtSummary.siblingWorktreeOverlaps).toEqual([
      {
        filePath: 'src/shared.ts',
        fileName: 'shared.ts',
        siblingWorkspaceId: mainSummary.id,
        siblingWorkspaceName: 'main-repo',
        ...(mainTruth.branch === undefined ? {} : { siblingBranch: mainTruth.branch }),
      },
    ]);

    expect(mainSummary.waves[0]?.worktreeMeta).toEqual(mainSummary.worktreeMeta);
    expect(wtSummary.waves[0]?.worktreeMeta).toEqual(wtSummary.worktreeMeta);
    expect(mainSummary.waves[0]?.siblingWorktreeOverlaps).toEqual(
      mainSummary.siblingWorktreeOverlaps,
    );
    expect(wtSummary.waves[0]?.siblingWorktreeOverlaps).toEqual(wtSummary.siblingWorktreeOverlaps);
  });

  it('无 sibling 的非 worktree 普通仓库不会在 WorkWave 上挂载 worktreeMeta', async () => {
    const { mainRepoRaw } = await initRepoWithCommit();
    const adapter = new GitGroundTruthAdapter();
    const mainTruth = await adapter.inspect(mainRepoRaw);

    const summaries = buildWorkspaceSummaries(
      [makeSessionInput('sess-solo', mainRepoRaw, 'main-repo', ['src/shared.ts'], true)],
      {
        gitTruthByCwd: new Map([[mainRepoRaw, { latest: mainTruth }]]),
      },
    );

    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.worktreeMeta?.isWorktree).toBe(false);
    expect(summaries[0]?.worktreeMeta?.siblingWorkspaceIds).toEqual([]);
    expect(summaries[0]?.siblingWorktreeOverlaps).toBeUndefined();
    expect(summaries[0]?.waves[0]?.worktreeMeta).toBeUndefined();
    expect(summaries[0]?.waves[0]?.siblingWorktreeOverlaps).toBeUndefined();
  });

  it('work-wave 将 mainBranch 与 isVigilManaged 透传至 workspace.worktreeMeta 与 wave.worktreeMeta', async () => {
    const { parentDir, mainRepoRaw, mainRepo } = await initRepoWithCommit();
    git(mainRepoRaw, 'checkout', '-q', '-B', 'main');
    const vigilParent = path.join(parentDir, '.vigil-worktrees');
    await mkdir(vigilParent, { recursive: true });
    const wtRaw = path.join(vigilParent, 'repo-task-1');
    git(mainRepoRaw, 'worktree', 'add', '-q', '-b', 'vigil/task-1', wtRaw);

    const adapter = new GitGroundTruthAdapter();
    const wtTruth = await adapter.inspect(wtRaw);

    const summaries = buildWorkspaceSummaries(
      [makeSessionInput('sess-vigil', wtRaw, 'repo-task-1', ['src/shared.ts'], true)],
      {
        gitTruthByCwd: new Map([[wtRaw, { latest: wtTruth }]]),
      },
    );

    expect(summaries).toHaveLength(1);
    const expectedMeta = {
      isWorktree: true,
      mainRepoRoot: mainRepo,
      branch: 'vigil/task-1',
      mainBranch: 'main',
      isVigilManaged: true,
      siblingWorkspaceIds: [],
    };
    expect(summaries[0]?.worktreeMeta).toEqual(expectedMeta);
    expect(summaries[0]?.waves[0]?.worktreeMeta).toEqual(expectedMeta);
  });
});
