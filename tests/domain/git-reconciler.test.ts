import { describe, expect, it } from 'vitest';

import {
  buildTurnProjections,
  buildWorkspaceGitSummary,
  buildWorkspaceSummaries,
  diffGitGroundTruth,
  extractCommandMentionedBasenames,
  extractCommandReferencedRepos,
  reconcileWaveWithGitTruth,
} from '../../src/domain/index.js';
import type {
  Episode,
  FactEvent,
  SessionProjection,
  WorkWave,
  WorkspaceGitInput,
  WorkspaceGroundTruth,
} from '../../src/domain/types.js';

const CWD = '/Users/dev/agentBuild';
const TS = 1_735_000_000_000;

function makeGroundTruth(
  overrides: Partial<WorkspaceGroundTruth> = {},
): WorkspaceGroundTruth {
  return {
    cwd: CWD,
    isGitRepo: true,
    branch: 'main',
    headCommit: 'abc123',
    modifiedFiles: [],
    untrackedFiles: [],
    fileDeltas: [],
    capturedAt: TS + 5_000,
    ...overrides,
  };
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave:single:sess-1:turn-2',
    mode: 'single_turn',
    title: '实现 Git 对账',
    summary: '改动 work-wave.ts',
    userPrompt: '实现 Git 对账',
    agentTypes: ['pi'],
    startedAt: TS,
    endedAt: TS + 30_000,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    actionCount: 5,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/domain/work-wave.ts'],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    primaryTurnId: 'turn-2',
    turnNumber: 2,
    dominantPhase: 'mutating',
    microSteps: [],
    workers: [],
    ...overrides,
  };
}

describe('diffGitGroundTruth', () => {
  it('只返回相对 baseline 新增或行数增加的改动，且 headCommit 变化时返回全量 latest', () => {
    const baseline = makeGroundTruth({
      headCommit: 'c1',
      fileDeltas: [
        { path: 'src/unchanged.ts', status: 'modified', addedLines: 5, removedLines: 2 },
        { path: 'src/grown.ts', status: 'modified', addedLines: 10, removedLines: 3 },
        { path: 'src/shrunk.ts', status: 'modified', addedLines: 8, removedLines: 4 },
      ],
    });
    const latest = makeGroundTruth({
      headCommit: 'c1',
      fileDeltas: [
        { path: 'src/unchanged.ts', status: 'modified', addedLines: 5, removedLines: 2 },
        { path: 'src/grown.ts', status: 'modified', addedLines: 17, removedLines: 5 },
        { path: 'src/shrunk.ts', status: 'modified', addedLines: 4, removedLines: 2 },
        { path: 'src/added.ts', status: 'untracked', addedLines: 24, removedLines: 0 },
      ],
    });

    const diff = diffGitGroundTruth(baseline, latest);
    expect(diff).toEqual([
      { path: 'src/grown.ts', status: 'modified', addedLines: 7, removedLines: 2 },
      { path: 'src/shrunk.ts', status: 'modified', addedLines: 4, removedLines: 2 },
      { path: 'src/added.ts', status: 'untracked', addedLines: 24, removedLines: 0 },
    ]);

    const committed = makeGroundTruth({
      headCommit: 'c2',
      fileDeltas: [
        { path: 'src/unchanged.ts', status: 'modified', addedLines: 5, removedLines: 2 },
      ],
    });
    expect(diffGitGroundTruth(baseline, committed)).toEqual([
      { path: 'src/unchanged.ts', status: 'modified', addedLines: 5, removedLines: 2 },
    ]);
  });

  it('fileDeltas 缺省时回退到 modifiedFiles / untrackedFiles', () => {
    const baseline = makeGroundTruth({
      fileDeltas: undefined,
      modifiedFiles: ['src/a.ts'],
      untrackedFiles: [],
    });
    const latest = makeGroundTruth({
      fileDeltas: undefined,
      modifiedFiles: ['src/a.ts', 'src/b.ts'],
      untrackedFiles: ['src/c.ts'],
    });

    expect(diffGitGroundTruth(baseline, latest)).toEqual([
      { path: 'src/b.ts', status: 'modified', addedLines: 0, removedLines: 0 },
      { path: 'src/c.ts', status: 'untracked', addedLines: 0, removedLines: 0 },
    ]);
  });

  it('headCommit 变化时排除 baseline 已存在且未变的 untracked 文件，保留 tracked、新增及增长的 untracked', () => {
    const baseline = makeGroundTruth({
      headCommit: 'c1',
      fileDeltas: [
        { path: '0', status: 'untracked', addedLines: 0, removedLines: 0 },
        { path: 'scratch.ts', status: 'untracked', addedLines: 10, removedLines: 0 },
        { path: 'grown.ts', status: 'untracked', addedLines: 5, removedLines: 0 },
        { path: 'shrunk.ts', status: 'untracked', addedLines: 8, removedLines: 0 },
        { path: 'src/tracked.ts', status: 'modified', addedLines: 2, removedLines: 1 },
      ],
    });
    const latest = makeGroundTruth({
      headCommit: 'c2',
      fileDeltas: [
        { path: '0', status: 'untracked', addedLines: 0, removedLines: 0 },
        { path: 'scratch.ts', status: 'untracked', addedLines: 10, removedLines: 0 },
        { path: 'grown.ts', status: 'untracked', addedLines: 12, removedLines: 0 },
        { path: 'shrunk.ts', status: 'untracked', addedLines: 3, removedLines: 0 },
        { path: 'new-file.ts', status: 'untracked', addedLines: 4, removedLines: 0 },
        { path: 'src/tracked.ts', status: 'modified', addedLines: 2, removedLines: 1 },
      ],
    });

    expect(diffGitGroundTruth(baseline, latest)).toEqual([
      { path: 'grown.ts', status: 'untracked', addedLines: 7, removedLines: 0 },
      { path: 'shrunk.ts', status: 'untracked', addedLines: 3, removedLines: 0 },
      { path: 'new-file.ts', status: 'untracked', addedLines: 4, removedLines: 0 },
      { path: 'src/tracked.ts', status: 'modified', addedLines: 2, removedLines: 1 },
    ]);
  });
});

describe('buildWorkspaceGitSummary', () => {
  it('非 Git 仓库或 undefined 返回 undefined', () => {
    expect(buildWorkspaceGitSummary(undefined)).toBeUndefined();
    expect(buildWorkspaceGitSummary(makeGroundTruth({ isGitRepo: false }))).toBeUndefined();
  });

  it('聚合脏文件数、未跟踪数、增删行数并过滤噪音文件', () => {
    const latest = makeGroundTruth({
      branch: 'feat/v1.3',
      modifiedFiles: ['src/a.ts', 'artifacts/shot.png'],
      untrackedFiles: ['src/b.ts', '/tmp/debug.log'],
      fileDeltas: [
        { path: 'src/a.ts', status: 'modified', addedLines: 20, removedLines: 5 },
        { path: 'src/b.ts', status: 'untracked', addedLines: 42, removedLines: 0 },
        { path: 'artifacts/shot.png', status: 'untracked', addedLines: 0, removedLines: 0 },
      ],
    });

    expect(buildWorkspaceGitSummary(latest)).toEqual({
      branch: 'feat/v1.3',
      dirtyFileCount: 2,
      untrackedCount: 1,
      totalAddedLines: 62,
      totalRemovedLines: 5,
      capturedAt: TS + 5_000,
    });
  });
});

describe('reconcileWaveWithGitTruth', () => {
  it('非 Git 仓库时原样返回 wave 不做修改', () => {
    const wave = makeWave({
      codeChanges: [
        { path: 'src/domain/work-wave.ts', addedLines: 0, removedLines: 0, symbols: [], editCount: 1 },
      ],
    });
    const gitInput: WorkspaceGitInput = {
      latest: makeGroundTruth({ isGitRepo: false }),
    };

    expect(reconcileWaveWithGitTruth(wave, gitInput, CWD)).toBe(wave);
  });

  it('无 baseline 也能回填被截断的 0/0 行数并标记 fromGit 与 gitReconciled', () => {
    const wave = makeWave({
      codeChanges: [
        {
          path: `${CWD}/src/domain/work-wave.ts`,
          addedLines: 0,
          removedLines: 0,
          symbols: ['buildWorkspaceSummaries'],
          editCount: 2,
        },
        {
          path: 'packages/sub/src/unique.ts',
          addedLines: 0,
          removedLines: 0,
          symbols: [],
          editCount: 1,
        },
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 2 文件 · vitest 通过',
        mutatedSourceFiles: 2,
        verifiedStacks: ['ts'],
      },
    });
    const gitInput: WorkspaceGitInput = {
      latest: makeGroundTruth({
        fileDeltas: [
          { path: 'src/domain/work-wave.ts', status: 'modified', addedLines: 38, removedLines: 12 },
          { path: 'apps/web/src/unique.ts', status: 'modified', addedLines: 14, removedLines: 3 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled.codeChanges).toEqual([
      {
        path: `${CWD}/src/domain/work-wave.ts`,
        addedLines: 38,
        removedLines: 12,
        symbols: ['buildWorkspaceSummaries'],
        editCount: 2,
        fromGit: true,
        fileCategory: 'source',
      },
      {
        path: 'packages/sub/src/unique.ts',
        addedLines: 14,
        removedLines: 3,
        symbols: [],
        editCount: 1,
        fromGit: true,
        fileCategory: 'source',
      },
    ]);
    expect(reconciled.deliveryReceipt?.gitReconciled).toBe(true);
    expect(reconciled.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(reconciled.handoffSummary).toContain('+52/-15');
  });

  it('匹配 baselineWaveKey 时发现 Bash 旁路未记录源码改动：升级 read_only 为 unverified_mutation（豁免文档与噪音）', () => {
    const wave = makeWave({
      evidenceLevel: 'static_only',
      health: 'healthy',
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      codeChanges: [],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '',
        mutatedSourceFiles: 0,
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: 'turn-2',
      baseline: makeGroundTruth({
        fileDeltas: [
          { path: 'src/existing.ts', status: 'modified', addedLines: 3, removedLines: 1 },
        ],
      }),
      latest: makeGroundTruth({
        fileDeltas: [
          { path: 'src/existing.ts', status: 'modified', addedLines: 3, removedLines: 1 },
          { path: 'src/bash-generated.ts', status: 'untracked', addedLines: 25, removedLines: 0 },
          { path: 'README.md', status: 'modified', addedLines: 10, removedLines: 0 },
          { path: 'artifacts/shot.png', status: 'untracked', addedLines: 0, removedLines: 0 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled.codeChanges).toEqual([
      {
        path: 'src/bash-generated.ts',
        addedLines: 25,
        removedLines: 0,
        symbols: [],
        editCount: 1,
        fromGit: true,
        fileCategory: 'source',
      },
    ]);
    expect(reconciled.touchedFiles).toEqual(['src/bash-generated.ts']);
    expect(reconciled.evidenceLevel).toBe('unverified_mutation');
    expect(reconciled.health).toBe('watch');
    expect(reconciled.deliveryReceipt).toMatchObject({
      verdict: 'unverified_mutation',
      mutatedSourceFiles: 1,
      summary: '改 1 文件 · Git 检测到源码改动但未跑编译/测试',
      gitReconciled: true,
    });
    expect(reconciled.deliveryReceipt?.followUpPrompt).toContain('bash-generated.ts');
    expect(reconciled.handoffSummary).toContain('⚠️ 改动后未跑测试');
  });

  it('baselineWaveKey 不匹配时忽略未记录文件发现，只保留回填逻辑', () => {
    const wave = makeWave({
      id: 'wave:single:sess-1:turn-1',
      primaryTurnId: 'turn-1',
      touchedFiles: [],
      codeChanges: [],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '',
        mutatedSourceFiles: 0,
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: 'turn-2',
      baseline: makeGroundTruth({ fileDeltas: [] }),
      latest: makeGroundTruth({
        fileDeltas: [
          { path: 'src/other-turn.ts', status: 'untracked', addedLines: 30, removedLines: 0 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled).toBe(wave);
    expect(reconciled.deliveryReceipt?.verdict).toBe('read_only');
  });

  it('Git 发现未记录的 Swift 文件且原波次仅通过 TS 校验时，降级为跨栈 unverified_mutation', () => {
    const wave = makeWave({
      codeChanges: [
        { path: 'src/domain/work-wave.ts', addedLines: 12, removedLines: 4, symbols: [], editCount: 1 },
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 1 文件 · vitest 通过',
        mutatedSourceFiles: 1,
        verifiedStacks: ['ts'],
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: wave.id,
      baseline: makeGroundTruth({
        fileDeltas: [
          { path: 'src/domain/work-wave.ts', status: 'modified', addedLines: 12, removedLines: 4 },
        ],
      }),
      latest: makeGroundTruth({
        fileDeltas: [
          { path: 'src/domain/work-wave.ts', status: 'modified', addedLines: 12, removedLines: 4 },
          { path: 'macos/Sources/NewPanel.swift', status: 'untracked', addedLines: 40, removedLines: 0 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled.health).toBe('watch');
    expect(reconciled.evidenceLevel).toBe('unverified_mutation');
    expect(reconciled.deliveryReceipt).toMatchObject({
      verdict: 'unverified_mutation',
      mutatedSourceFiles: 2,
      uncoveredStacks: ['swift'],
      summary: '改 2 文件 · 改动含 Swift，但未跑 Swift/Xcode 校验',
      gitReconciled: true,
    });
    expect(reconciled.deliveryReceipt?.followUpPrompt).toContain('NewPanel.swift');
    expect(reconciled.deliveryReceipt?.followUpPrompt).toContain('swift test / xcodebuild');
    expect(reconciled.handoffSummary).toContain('⚠️ 改动后未跑测试');
  });

  it('原波次运行了全栈校验（verifiedStacks: ["all"]）时，Git 发现新文件仍保持 verified_pass 并更新文件数', () => {
    const wave = makeWave({
      codeChanges: [
        { path: 'src/domain/work-wave.ts', addedLines: 12, removedLines: 4, symbols: [], editCount: 1 },
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 1 文件 · cap.js 通过',
        mutatedSourceFiles: 1,
        verifiedStacks: ['all'],
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: 'turn-2',
      baseline: makeGroundTruth({ fileDeltas: [] }),
      latest: makeGroundTruth({
        fileDeltas: [
          { path: 'macos/Sources/NewPanel.swift', status: 'untracked', addedLines: 40, removedLines: 0 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled.deliveryReceipt?.verdict).toBe('verified_pass');
    expect(reconciled.deliveryReceipt?.mutatedSourceFiles).toBe(2);
    expect(reconciled.deliveryReceipt?.summary).toBe('改 2 文件 · cap.js 通过');
    expect(reconciled.deliveryReceipt?.gitReconciled).toBe(true);
  });

  it('Git 旁路仅发现 flow_save_input.json：保持 read_only，补齐可见 Diff 与 📄 交接状态', () => {
    const wave = makeWave({
      evidenceLevel: 'static_only',
      health: 'healthy',
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      codeChanges: [],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '',
        mutatedSourceFiles: 0,
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: 'turn-2',
      baseline: makeGroundTruth({ fileDeltas: [] }),
      latest: makeGroundTruth({
        fileDeltas: [
          { path: 'flow_save_input.json', status: 'untracked', addedLines: 18, removedLines: 0 },
          { path: 'README.md', status: 'modified', addedLines: 5, removedLines: 0 },
          { path: 'package-lock.json', status: 'modified', addedLines: 20, removedLines: 0 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled.codeChanges).toEqual([
      {
        path: 'flow_save_input.json',
        addedLines: 18,
        removedLines: 0,
        symbols: [],
        editCount: 1,
        fromGit: true,
        fileCategory: 'data_or_doc',
      },
    ]);
    expect(reconciled.health).toBe('healthy');
    expect(reconciled.evidenceLevel).toBe('static_only');
    expect(reconciled.deliveryReceipt).toEqual({
      verdict: 'read_only',
      summary: '改 1 数据/文档 · 无需编译验证',
      mutatedSourceFiles: 0,
      mutatedNonCodeFiles: 1,
      verificationScope: 'none',
      gitReconciled: true,
    });
    expect(reconciled.handoffSummary).toContain('📄 仅数据/文档改动（无需编译验证）');
    expect(reconciled.handoffSummary).not.toContain('⚠️ 改动后未跑测试');
  });

  it('Git 旁路发现 package.json 且原波次仅通过 Swift 校验时，利用 inferredConfigStack 检出跨栈 TS 缺口', () => {
    const wave = makeWave({
      codeChanges: [
        { path: 'macos/Sources/App.swift', addedLines: 10, removedLines: 2, symbols: [], editCount: 1 },
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '改 1 文件 · swift test 通过',
        mutatedSourceFiles: 1,
        verifiedStacks: ['swift'],
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: wave.id,
      baseline: makeGroundTruth({
        fileDeltas: [
          { path: 'macos/Sources/App.swift', status: 'modified', addedLines: 10, removedLines: 2 },
        ],
      }),
      latest: makeGroundTruth({
        fileDeltas: [
          { path: 'macos/Sources/App.swift', status: 'modified', addedLines: 10, removedLines: 2 },
          { path: 'package.json', status: 'modified', addedLines: 3, removedLines: 1 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled.deliveryReceipt?.verdict).toBe('unverified_mutation');
    expect(reconciled.deliveryReceipt?.uncoveredStacks).toEqual(['ts']);
    expect(reconciled.deliveryReceipt?.mutatedSourceFiles).toBe(2);
    expect(reconciled.deliveryReceipt?.gitReconciled).toBe(true);
  });

  it('headCommit 因 commit/checkout 变化时不将 baseline 已存在的未跟踪文件 "0" 归因进本轮改动', () => {
    const wave = makeWave({
      evidenceLevel: 'static_only',
      health: 'healthy',
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      codeChanges: [],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '',
        mutatedSourceFiles: 0,
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: 'turn-2',
      baseline: makeGroundTruth({
        headCommit: 'commit-before',
        untrackedFiles: ['0'],
        fileDeltas: [{ path: '0', status: 'untracked', addedLines: 0, removedLines: 0 }],
      }),
      latest: makeGroundTruth({
        headCommit: 'commit-after',
        untrackedFiles: ['0'],
        fileDeltas: [{ path: '0', status: 'untracked', addedLines: 0, removedLines: 0 }],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, CWD);
    expect(reconciled.codeChanges ?? []).toEqual([]);
    expect(reconciled.touchedFiles).toEqual([]);
    expect(reconciled.deliveryReceipt?.verdict).toBe('read_only');
  });
});

describe('extractCommandReferencedRepos & extractCommandMentionedBasenames', () => {
  it('解析 cd / git -C 外部仓库路径、识别写命令并过滤系统与内部噪音目录', () => {
    const repos = extractCommandReferencedRepos([
      `cd /Users/foo/repo1 && python3 - <<'EOF'\npath = "src/DacheEntranceService.java"\nEOF && mvn compile`,
      'git -C /Users/foo/repo2 status',
      'cd "/Users/foo/repo 3/" && ls -la',
      'cd /Users/foo/repo2 && git -C /Users/foo/repo2 commit -m "update"',
      'cd /tmp/scratch && python3 test.py',
      'cd /var/folders/xx && echo hi > a.txt',
      'cd /Users/foo/.codex/sessions && python3 x.py',
      'cd /Users/foo/.claude/hooks && echo hi > x',
      'cd /Users/foo/.agentpulse && echo hi > x',
      'cd / && ls',
      'cd /Users/foo/readonly && grep foo bar.ts > /dev/null',
      'cd /Users/foo/quoted && echo "a > b python3"',
    ]);

    expect(repos).toEqual([
      { repoDir: '/Users/foo/repo1', hasWriteCommand: true },
      { repoDir: '/Users/foo/repo2', hasWriteCommand: true },
      { repoDir: '/Users/foo/repo 3', hasWriteCommand: false },
      { repoDir: '/Users/foo/readonly', hasWriteCommand: false },
      { repoDir: '/Users/foo/quoted', hasWriteCommand: false },
    ]);
  });

  it('在多段 shell 命令中按 cd 作用域正确归属写操作，并最多保留 8 个仓库', () => {
    const scoped = extractCommandReferencedRepos([
      'cd /Users/foo/readOnlyRepo && ls; cd /Users/foo/writeRepo && sed -i "" "s/a/b/" src/App.tsx',
    ]);
    expect(scoped).toEqual([
      { repoDir: '/Users/foo/readOnlyRepo', hasWriteCommand: false },
      { repoDir: '/Users/foo/writeRepo', hasWriteCommand: true },
    ]);

    const many = extractCommandReferencedRepos(
      Array.from({ length: 12 }, (_, idx) => `cd /Users/foo/r${idx} && ls`),
    );
    expect(many).toHaveLength(8);
    expect(many[0]?.repoDir).toBe('/Users/foo/r0');
    expect(many[7]?.repoDir).toBe('/Users/foo/r7');
  });

  it('从 heredoc 与命令行提取源码/资源文件名，并忽略纯点号噪声', () => {
    const names = extractCommandMentionedBasenames([
      `cd /Users/qianyuchen/work/project/train-active-taxi && python3 - <<'EOF'
f1 = "src/main/java/DacheEntranceService.java"
f2 = "../components/TrainInfoComp.tsx"
f3 = "assets/taxi_icon.svg"
bad = "..ts"
EOF`,
    ]);
    expect(names.has('DacheEntranceService.java')).toBe(true);
    expect(names.has('TrainInfoComp.tsx')).toBe(true);
    expect(names.has('taxi_icon.svg')).toBe(true);
    expect(names.has('..ts')).toBe(false);
  });
});

describe('reconcileWaveWithGitTruth (externalRepoRoot)', () => {
  const WORKDIR = '/Users/qianyuchen/multica_workspaces/9695c12b/workdir';
  const TAXI_REPO = '/Users/qianyuchen/work/project/train-active-taxi';
  const ORDER_REPO = '/Users/qianyuchen/work/project/train_mrn_app_orderdetail';

  it('外部仓库在 baseline 匹配时产出绝对路径并去重（不重复叠加）', () => {
    const wave = makeWave({
      evidenceLevel: 'static_only',
      health: 'healthy',
      mutationCount: 0,
      verifyPassCount: 1,
      touchedFiles: [],
      codeChanges: [],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '',
        mutatedSourceFiles: 0,
        verifiedStacks: ['java'],
        passedVerifyCommands: [`cd ${TAXI_REPO} && mvn compile`],
        lastVerifyPassSummary: 'mvn compile 通过',
      },
    });
    const gitInput: WorkspaceGitInput = {
      baselineWaveKey: 'turn-2',
      baseline: makeGroundTruth({ cwd: TAXI_REPO, fileDeltas: [] }),
      latest: makeGroundTruth({
        cwd: TAXI_REPO,
        fileDeltas: [
          { path: 'src/main/java/DacheEntranceService.java', status: 'modified', addedLines: 14, removedLines: 3 },
          { path: 'src/main/resources/taxi_icon.svg', status: 'modified', addedLines: 0, removedLines: 12 },
        ],
      }),
    };

    const once = reconcileWaveWithGitTruth(wave, gitInput, WORKDIR, {
      externalRepoRoot: TAXI_REPO,
      hasWriteCommandInRepo: true,
    });
    expect(once.codeChanges).toEqual([
      {
        path: `${TAXI_REPO}/src/main/java/DacheEntranceService.java`,
        addedLines: 14,
        removedLines: 3,
        symbols: [],
        editCount: 1,
        fromGit: true,
        fileCategory: 'source',
      },
      {
        path: `${TAXI_REPO}/src/main/resources/taxi_icon.svg`,
        addedLines: 0,
        removedLines: 12,
        symbols: [],
        editCount: 1,
        fromGit: true,
        fileCategory: 'data_or_doc',
      },
    ]);
    expect(once.touchedFiles).toEqual([
      `${TAXI_REPO}/src/main/java/DacheEntranceService.java`,
      `${TAXI_REPO}/src/main/resources/taxi_icon.svg`,
    ]);
    expect(once.deliveryReceipt).toMatchObject({
      verdict: 'verified_pass',
      mutatedSourceFiles: 1,
      mutatedNonCodeFiles: 1,
      verifiedStacks: ['java'],
      summary: '改 1 文件 · mvn compile 通过',
      gitReconciled: true,
    });
    expect(once.evidenceLevel).toBe('verified_pass');
    expect(once.health).toBe('healthy');

    const twice = reconcileWaveWithGitTruth(once, gitInput, WORKDIR, {
      externalRepoRoot: TAXI_REPO,
      hasWriteCommandInRepo: true,
    });
    expect(twice.codeChanges).toHaveLength(2);
    expect(twice.touchedFiles).toHaveLength(2);
  });

  it('daemon 重启后 baseline 为 undefined 且 hasWriteCommandInRepo=true 时发现全部脏文件（<=20）', () => {
    const wave = makeWave({
      evidenceLevel: 'static_only',
      health: 'healthy',
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      codeChanges: [],
      deliveryReceipt: {
        verdict: 'read_only',
        summary: '',
        mutatedSourceFiles: 0,
      },
    });
    const gitInput: WorkspaceGitInput = {
      latest: makeGroundTruth({
        cwd: ORDER_REPO,
        fileDeltas: [
          { path: 'src/TrainInfoComp.tsx', status: 'modified', addedLines: 20, removedLines: 5 },
          { path: 'assets/taxi_icon.svg', status: 'deleted', addedLines: 0, removedLines: 18 },
        ],
      }),
    };

    const reconciled = reconcileWaveWithGitTruth(wave, gitInput, WORKDIR, {
      externalRepoRoot: ORDER_REPO,
      hasWriteCommandInRepo: true,
      commandMentionedBasenames: new Set(['TrainInfoComp.tsx']),
    });
    expect(reconciled.codeChanges).toHaveLength(2);
    expect(reconciled.codeChanges?.map((item) => item.path)).toEqual([
      `${ORDER_REPO}/src/TrainInfoComp.tsx`,
      `${ORDER_REPO}/assets/taxi_icon.svg`,
    ]);
    expect(reconciled.deliveryReceipt).toMatchObject({
      verdict: 'unverified_mutation',
      mutatedSourceFiles: 1,
      mutatedNonCodeFiles: 1,
      gitReconciled: true,
    });
    expect(reconciled.evidenceLevel).toBe('unverified_mutation');
    expect(reconciled.health).toBe('watch');
  });

  it('daemon 重启后脏文件 >20 时优先只收敛命令中提及的文件名', () => {
    const manyDeltas = Array.from({ length: 24 }, (_, idx) => ({
      path: `src/unrelated_${idx}.ts`,
      status: 'modified' as const,
      addedLines: 1,
      removedLines: 0,
    }));
    manyDeltas.push({
      path: 'src/TrainInfoComp.tsx',
      status: 'modified',
      addedLines: 9,
      removedLines: 2,
    });
    const wave = makeWave({
      evidenceLevel: 'static_only',
      health: 'healthy',
      mutationCount: 0,
      verifyPassCount: 0,
      touchedFiles: [],
      codeChanges: [],
      deliveryReceipt: { verdict: 'read_only', summary: '', mutatedSourceFiles: 0 },
    });

    const reconciled = reconcileWaveWithGitTruth(
      wave,
      { latest: makeGroundTruth({ cwd: ORDER_REPO, fileDeltas: manyDeltas }) },
      WORKDIR,
      {
        externalRepoRoot: ORDER_REPO,
        hasWriteCommandInRepo: true,
        commandMentionedBasenames: new Set(['TrainInfoComp.tsx']),
      },
    );
    expect(reconciled.codeChanges).toHaveLength(1);
    expect(reconciled.codeChanges?.[0]).toMatchObject({
      path: `${ORDER_REPO}/src/TrainInfoComp.tsx`,
      addedLines: 9,
      removedLines: 2,
      fromGit: true,
    });
  });

  it('Multica 非 Git workdir 上多外部仓库端到端聚合（turn-projector -> work-wave）产出 5 个去重文件且准确反映跨栈校验状态', () => {
    const facts: FactEvent[] = [
      { kind: 'user_prompt', id: 'f1', parentId: null, ts: TS, text: '修复打车入口与订单详情' },
      {
        kind: 'action_started',
        id: 'f2',
        parentId: 'f1',
        ts: TS + 1_000,
        callId: 'c1',
        tool: 'bash',
        category: 'verify',
        command: `cd ${TAXI_REPO} && python3 - <<'EOF'\n# DacheEntranceService.java\nEOF && mvn compile`,
      },
      {
        kind: 'action_finished',
        id: 'f3',
        parentId: 'f2',
        ts: TS + 5_000,
        callId: 'c1',
        tool: 'bash',
        isError: false,
        outputSummary: 'BUILD SUCCESS',
      },
      {
        kind: 'action_started',
        id: 'f4',
        parentId: 'f3',
        ts: TS + 6_000,
        callId: 'c2',
        tool: 'bash',
        category: 'other',
        command: `cd ${ORDER_REPO} && python3 - <<'EOF'\n# TrainInfoComp.tsx\nEOF`,
      },
      {
        kind: 'action_finished',
        id: 'f5',
        parentId: 'f4',
        ts: TS + 8_000,
        callId: 'c2',
        tool: 'bash',
        isError: false,
      },
    ];
    const episode: Episode = {
      id: 'ep-1',
      turnIndex: 0,
      phase: 'verifying',
      startedAt: TS,
      endedAt: TS + 9_000,
      factIds: ['f2', 'f3', 'f4', 'f5'],
      actionCount: 2,
      toolsUsed: { bash: 2 },
      evidenceLevel: 'verified_pass',
      touchedFiles: [],
      inspectedFiles: [],
      probeCount: 0,
      verifyPassCount: 1,
      verifyFailCount: 0,
      mutationCount: 0,
      ruleAlerts: [],
    };
    const turns = buildTurnProjections(
      [episode],
      new Map([[0, '修复打车入口与订单详情']]),
      [],
      'idle',
      { facts, cwd: WORKDIR },
    );
    expect(turns[0]?.referencedRepos).toEqual([
      { repoDir: TAXI_REPO, hasWriteCommand: true },
      { repoDir: ORDER_REPO, hasWriteCommand: true },
    ]);
    expect(turns[0]?.commandMentionedBasenames).toEqual(
      expect.arrayContaining(['DacheEntranceService.java', 'TrainInfoComp.tsx']),
    );

    const projection: SessionProjection = {
      sessionId: 'sess-multica',
      agentType: 'pi',
      cwd: WORKDIR,
      lifecycleState: 'idle',
      episodes: [episode],
      turns,
      activeAlerts: [],
      resolvedAlerts: [],
      annotations: [],
      summary: {
        totalTurns: 1,
        totalFacts: facts.length,
        totalActions: 2,
        totalMutations: 0,
        totalVerifies: 1,
        verifyPassCount: 1,
        verifyFailCount: 0,
        probeCount: 0,
        errorCount: 0,
        compactionCount: 0,
        uniqueTouchedFiles: [],
        durationMs: 9_000,
        unverifiedMutationsRemaining: 0,
      },
      health: 'healthy',
    };

    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [WORKDIR, { latest: makeGroundTruth({ cwd: WORKDIR, isGitRepo: false }) }],
      [
        TAXI_REPO,
        {
          latest: makeGroundTruth({
            cwd: TAXI_REPO,
            fileDeltas: [
              { path: 'src/DacheEntranceService.java', status: 'modified', addedLines: 12, removedLines: 3 },
              { path: 'src/DacheConfig.java', status: 'modified', addedLines: 4, removedLines: 1 },
              { path: 'src/main/resources/taxi_icon.svg', status: 'modified', addedLines: 0, removedLines: 10 },
            ],
          }),
        },
      ],
      [
        ORDER_REPO,
        {
          latest: makeGroundTruth({
            cwd: ORDER_REPO,
            fileDeltas: [
              { path: 'src/TrainInfoComp.tsx', status: 'modified', addedLines: 18, removedLines: 6 },
              { path: 'src/OrderStyles.ts', status: 'modified', addedLines: 7, removedLines: 2 },
            ],
          }),
        },
      ],
    ]);

    const summaries = buildWorkspaceSummaries(
      [
        {
          sessionId: 'sess-multica',
          agentType: 'pi',
          cwd: WORKDIR,
          projectName: '9695c12b',
          liveState: 'idle',
          lastActivityAt: TS + 9_000,
          headline: '修复打车入口与订单详情',
          projection,
        },
      ],
      { gitTruthByCwd },
    );

    const headWave = summaries[0]?.waves[0];
    expect(headWave?.codeChanges).toHaveLength(5);
    expect(headWave?.codeChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: `${TAXI_REPO}/src/DacheEntranceService.java`,
          addedLines: 12,
          removedLines: 3,
          fromGit: true,
        }),
        expect.objectContaining({
          path: `${TAXI_REPO}/src/DacheConfig.java`,
          addedLines: 4,
          removedLines: 1,
          fromGit: true,
        }),
        expect.objectContaining({
          path: `${TAXI_REPO}/src/main/resources/taxi_icon.svg`,
          addedLines: 0,
          removedLines: 10,
          fromGit: true,
        }),
        expect.objectContaining({
          path: `${ORDER_REPO}/src/TrainInfoComp.tsx`,
          addedLines: 18,
          removedLines: 6,
          fromGit: true,
        }),
        expect.objectContaining({
          path: `${ORDER_REPO}/src/OrderStyles.ts`,
          addedLines: 7,
          removedLines: 2,
          fromGit: true,
        }),
      ]),
    );
    expect(headWave?.deliveryReceipt).toMatchObject({
      verdict: 'unverified_mutation',
      mutatedSourceFiles: 4,
      mutatedNonCodeFiles: 1,
      uncoveredStacks: ['ts'],
      verifiedStacks: ['java'],
      gitReconciled: true,
    });
  });

  it('externalTask 分组中同 workdir 的两个波次分别引用不同外部仓库时互不跳过', () => {
    const makeExternalSession = (
      sessionId: string,
      ts: number,
      repoDir: string,
      fileName: string,
      addedLines: number,
    ) => {
      const facts: FactEvent[] = [
        { kind: 'user_prompt', id: `${sessionId}-f1`, parentId: null, ts, text: `修改 ${fileName}` },
        {
          kind: 'action_started',
          id: `${sessionId}-f2`,
          parentId: `${sessionId}-f1`,
          ts: ts + 100,
          callId: `${sessionId}-c1`,
          tool: 'bash',
          category: 'other',
          command: `cd ${repoDir} && python3 - <<'EOF'\n# ${fileName}\nEOF`,
        },
        {
          kind: 'action_finished',
          id: `${sessionId}-f3`,
          parentId: `${sessionId}-f2`,
          ts: ts + 500,
          callId: `${sessionId}-c1`,
          tool: 'bash',
          isError: false,
        },
      ];
      const ep: Episode = {
        id: `${sessionId}-ep`,
        turnIndex: 0,
        phase: 'exploring',
        startedAt: ts,
        endedAt: ts + 600,
        factIds: [`${sessionId}-f2`, `${sessionId}-f3`],
        actionCount: 1,
        toolsUsed: { bash: 1 },
        evidenceLevel: 'static_only',
        touchedFiles: [],
        inspectedFiles: [],
        probeCount: 0,
        verifyPassCount: 0,
        verifyFailCount: 0,
        mutationCount: 0,
        ruleAlerts: [],
      };
      const turns = buildTurnProjections(
        [ep],
        new Map([[0, `修改 ${fileName}`]]),
        [],
        'idle',
        { facts, cwd: WORKDIR },
      );
      return {
        sessionId,
        agentType: 'pi',
        cwd: WORKDIR,
        projectName: '9695c12b',
        liveState: 'idle' as const,
        lastActivityAt: ts + 600,
        headline: `修改 ${fileName}`,
        externalTask: {
          provider: 'multica' as const,
          workspaceKey: '9695c12b',
          issueId: 'issue-1',
          identifier: 'TRN-1',
        },
        projection: {
          sessionId,
          agentType: 'pi',
          cwd: WORKDIR,
          lifecycleState: 'idle' as const,
          episodes: [ep],
          turns,
          activeAlerts: [],
          resolvedAlerts: [],
          annotations: [],
          summary: {
            totalTurns: 1,
            totalFacts: facts.length,
            totalActions: 1,
            totalMutations: 0,
            totalVerifies: 0,
            verifyPassCount: 0,
            verifyFailCount: 0,
            probeCount: 0,
            errorCount: 0,
            compactionCount: 0,
            uniqueTouchedFiles: [],
            durationMs: 600,
            unverifiedMutationsRemaining: 0,
          },
          health: 'healthy' as const,
        },
      };
    };

    const s1 = makeExternalSession('sess-older', TS, TAXI_REPO, 'DacheEntranceService.java', 10);
    const s2 = makeExternalSession('sess-newer', TS + 60 * 60_000, ORDER_REPO, 'TrainInfoComp.tsx', 15);
    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [
        TAXI_REPO,
        {
          latest: makeGroundTruth({
            cwd: TAXI_REPO,
            fileDeltas: [{ path: 'src/DacheEntranceService.java', status: 'modified', addedLines: 10, removedLines: 0 }],
          }),
        },
      ],
      [
        ORDER_REPO,
        {
          latest: makeGroundTruth({
            cwd: ORDER_REPO,
            fileDeltas: [{ path: 'src/TrainInfoComp.tsx', status: 'modified', addedLines: 15, removedLines: 0 }],
          }),
        },
      ],
    ]);

    const summaries = buildWorkspaceSummaries([s1, s2], { gitTruthByCwd });
    const waves = summaries[0]?.waves ?? [];
    expect(waves.length).toBe(2);
    const allPaths = waves.flatMap((w) => (w.codeChanges ?? []).map((c) => c.path));
    expect(allPaths).toEqual(
      expect.arrayContaining([
        `${TAXI_REPO}/src/DacheEntranceService.java`,
        `${ORDER_REPO}/src/TrainInfoComp.tsx`,
      ]),
    );
  });
});
