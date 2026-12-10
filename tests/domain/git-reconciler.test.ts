import { describe, expect, it } from 'vitest';

import {
  buildWorkspaceGitSummary,
  diffGitGroundTruth,
  reconcileWaveWithGitTruth,
} from '../../src/domain/index.js';
import type {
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
      },
      {
        path: 'packages/sub/src/unique.ts',
        addedLines: 14,
        removedLines: 3,
        symbols: [],
        editCount: 1,
        fromGit: true,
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
});
