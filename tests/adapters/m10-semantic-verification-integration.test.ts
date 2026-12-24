import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GitWaveDiffFetcher } from '../../src/adapters/git-ground-truth/wave-diff-fetcher.js';
import {
  reconcileWaveWithSilentRisk,
  scanWaveSilentRisks,
} from '../../src/domain/silent-risk-scanner.js';
import {
  buildWorkspaceSummaries,
  type WorkWaveSessionInput,
} from '../../src/domain/work-wave.js';
import type {
  SessionProjection,
  WorkWave,
  WorkspaceGitInput,
  WorkspaceSilentRiskInput,
} from '../../src/domain/types.js';

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Vigil Test',
      GIT_AUTHOR_EMAIL: 'vigil@example.com',
      GIT_COMMITTER_NAME: 'Vigil Test',
      GIT_COMMITTER_EMAIL: 'vigil@example.com',
    },
  }).trim();
}

function makeSessionInput(opts: {
  sessionId: string;
  agentType: string;
  cwd: string;
  filePath: string;
  nowMs: number;
}): WorkWaveSessionInput {
  const projection: SessionProjection = {
    sessionId: opts.sessionId,
    agentType: opts.agentType,
    cwd: opts.cwd,
    lifecycleState: 'executing_tool',
    health: 'healthy',
    currentTurnPrompt: `Edit ${opts.filePath}`,
    episodes: [],
    turns: [
      {
        turnId: `turn-${opts.sessionId}`,
        turnNumber: 1,
        promptText: `Edit ${opts.filePath}`,
        startedAt: opts.nowMs - 5000,
        status: 'running',
        dominantPhase: 'mutating',
        evidenceLevel: 'static_only',
        summary: `Edit ${opts.filePath}`,
        actionCount: 1,
        mutationCount: 1,
        verifyPassCount: 0,
        verifyFailCount: 0,
        touchedFiles: [opts.filePath],
        inspectedFiles: [],
        codeChanges: [
          {
            path: opts.filePath,
            fileName: path.basename(opts.filePath),
            addedLines: 2,
            removedLines: 1,
            editCount: 1,
            symbols: [],
          },
        ],
        microSteps: [],
        episodeIds: [],
        episodes: [],
        alerts: [],
      },
    ],
    alerts: [],
    annotations: [],
    summary: {
      totalFacts: 1,
      totalEpisodes: 0,
      totalAlerts: 0,
      mutationCount: 1,
      verifyPassCount: 0,
      verifyFailCount: 0,
    },
    pendingL2Triggers: [],
  };
  return {
    sessionId: opts.sessionId,
    agentType: opts.agentType,
    cwd: opts.cwd,
    liveState: 'executing_tool',
    headline: `Edit ${opts.filePath}`,
    lastActivityAt: opts.nowMs,
    projection,
    facts: [],
  };
}

describe('M10 End-to-End Integration (Real Git + Sibling Worktree)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('M10.1: catches AST assertion downgrade (toBe -> toBeDefined) via real GitWaveDiffFetcher & attaches to deliveryReceipt', async () => {
    const repoDir = mkdtempSync(path.join(tmpdir(), 'vigil-m10-1-'));
    tempDirs.push(repoDir);

    git(repoDir, ['init', '-b', 'main']);
    mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    const testRelPath = 'tests/price.test.ts';
    writeFileSync(
      path.join(repoDir, testRelPath),
      [
        "import { describe, expect, it } from 'vitest';",
        '',
        "describe('price', () => {",
        "  it('computes final price', () => {",
        '    const price = 128.5;',
        '    expect(price).toBe(128.5);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial']);

    // Agent secretly weakens assertion from toBe(128.5) -> toBeDefined() (same assertion count = 1!)
    writeFileSync(
      path.join(repoDir, testRelPath),
      [
        "import { describe, expect, it } from 'vitest';",
        '',
        "describe('price', () => {",
        "  it('computes final price', () => {",
        '    const price = 128.5;',
        '    expect(price).toBeDefined();',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const fetcher = new GitWaveDiffFetcher();
    const diffs = await fetcher.fetchWaveDiffs({
      cwd: repoDir,
      filePaths: [testRelPath],
    });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.semanticFindings?.some((f) => f.label === '断言被改弱')).toBe(true);

    const wave: WorkWave = {
      id: 'wave-m10-1',
      mode: 'single_turn',
      title: 'Fix price test',
      summary: 'Updated price test',
      userPrompt: 'Fix price',
      agentTypes: ['claude-code'],
      startedAt: 1000,
      endedAt: 2000,
      isRunning: false,
      runningWorkerCount: 0,
      totalWorkerCount: 1,
      health: 'healthy',
      evidenceLevel: 'verified_pass',
      actionCount: 2,
      mutationCount: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      touchedFiles: [testRelPath],
      inspectedFiles: [],
      primarySessionId: 's1',
      dominantPhase: 'verifying',
      microSteps: [],
      workers: [],
      codeChanges: [
        {
          path: testRelPath,
          fileName: 'price.test.ts',
          addedLines: 1,
          removedLines: 1,
          editCount: 1,
          symbols: [],
        },
      ],
      deliveryReceipt: {
        verdict: 'verified_pass',
        summary: '校验通过',
        mutatedSourceFiles: 1,
        verifyPassCount: 1,
        verifyFailCount: 0,
      },
    };

    const reconciled = reconcileWaveWithSilentRisk(wave, {
      waveId: wave.id,
      fileDiffs: diffs,
    });
    expect(reconciled.silentRisk?.highCount).toBeGreaterThanOrEqual(1);
    const finding = reconciled.silentRisk?.findings.find((f) => f.code === 'test_assertion_weakened');
    expect(finding?.label).toBe('断言被改弱');
    expect(finding?.detail).toContain('toBe(128.5)');
    expect(finding?.detail).toContain('toBeDefined()');
    expect(reconciled.deliveryReceipt?.summary).toContain('高风险隐患');
  });

  it('M10.2: detects cross-worktree exported interface breaking conflict across real git worktrees', async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), 'vigil-m10-2-'));
    tempDirs.push(baseDir);
    const mainDir = path.join(baseDir, 'main-repo');
    const siblingDir = path.join(baseDir, 'wt-profile');
    mkdirSync(path.join(mainDir, 'src'), { recursive: true });

    git(mainDir, ['init', '-b', 'main']);
    writeFileSync(
      path.join(mainDir, 'src/user-service.ts'),
      'export function fetchUser(id: string): string {\n  return id;\n}\n',
      'utf8',
    );
    writeFileSync(
      path.join(mainDir, 'src/profile.ts'),
      "import { fetchUser } from './user-service.js';\nexport function renderProfile(uid: string): string {\n  return fetchUser(uid);\n}\n",
      'utf8',
    );
    git(mainDir, ['add', '.']);
    git(mainDir, ['commit', '-m', 'init']);
    git(mainDir, ['worktree', 'add', '-b', 'feat/profile', siblingDir]);

    // Main worktree breaks exported contract: adds required param `opts`
    writeFileSync(
      path.join(mainDir, 'src/user-service.ts'),
      'export function fetchUser(id: string, opts: { cache: boolean }): string {\n  return opts.cache ? id : "";\n}\n',
      'utf8',
    );
    // Sibling worktree edits a DIFFERENT file (src/profile.ts) still calling fetchUser(uid) with 1 arg!
    writeFileSync(
      path.join(siblingDir, 'src/profile.ts'),
      "import { fetchUser } from './user-service.js';\nexport function renderProfile(uid: string): string {\n  const name = fetchUser(uid);\n  return `User: ${name}`;\n}\n",
      'utf8',
    );

    const fetcher = new GitWaveDiffFetcher();
    const [mainDiffs, siblingDiffs] = await Promise.all([
      fetcher.fetchWaveDiffs({ cwd: mainDir, filePaths: ['src/user-service.ts'] }),
      fetcher.fetchWaveDiffs({ cwd: siblingDir, filePaths: ['src/profile.ts'] }),
    ]);

    expect(mainDiffs[0]?.contractChanges?.some((c) => c.kind === 'required_param_added')).toBe(true);
    expect(
      siblingDiffs[0]?.symbolReferences?.some(
        (r) => r.symbolName === 'fetchUser' && r.callArgCount === 1,
      ),
    ).toBe(true);

    const nowMs = Date.now();
    const sessions: WorkWaveSessionInput[] = [
      makeSessionInput({
        sessionId: 's-main',
        agentType: 'claude-code',
        cwd: mainDir,
        filePath: 'src/user-service.ts',
        nowMs,
      }),
      makeSessionInput({
        sessionId: 's-wt',
        agentType: 'codex',
        cwd: siblingDir,
        filePath: 'src/profile.ts',
        nowMs,
      }),
    ];

    const gitTruthByCwd = new Map<string, WorkspaceGitInput>([
      [
        mainDir,
        {
          latest: {
            isGitRepo: true,
            repoRoot: mainDir,
            mainRepoRoot: mainDir,
            isWorktree: false,
            branch: 'main',
            modifiedFiles: ['src/user-service.ts'],
            untrackedFiles: [],
            deltas: [],
            totalAddedLines: 1,
            totalRemovedLines: 1,
            capturedAt: nowMs,
          },
        },
      ],
      [
        siblingDir,
        {
          latest: {
            isGitRepo: true,
            repoRoot: siblingDir,
            mainRepoRoot: mainDir,
            isWorktree: true,
            branch: 'feat/profile',
            modifiedFiles: ['src/profile.ts'],
            untrackedFiles: [],
            deltas: [],
            totalAddedLines: 2,
            totalRemovedLines: 1,
            capturedAt: nowMs,
          },
        },
      ],
    ]);

    const silentRiskInputByCwd = new Map<string, WorkspaceSilentRiskInput>([
      [mainDir, { waveId: 'wave-main', fileDiffs: mainDiffs }],
      [siblingDir, { waveId: 'wave-wt', fileDiffs: siblingDiffs }],
    ]);

    const summaries = buildWorkspaceSummaries(sessions, {
      nowMs,
      gitTruthByCwd,
      silentRiskInputByCwd,
    });

    const wtWorkspace = summaries.find((ws) => ws.cwd === siblingDir);
    const mainWorkspace = summaries.find((ws) => ws.cwd === mainDir);
    expect(wtWorkspace?.contractConflicts?.length).toBeGreaterThanOrEqual(1);
    expect(mainWorkspace?.contractConflicts?.length).toBeGreaterThanOrEqual(1);
    const conflict = wtWorkspace!.contractConflicts![0]!;
    expect(conflict.symbolName).toBe('fetchUser');
    expect(conflict.kind).toBe('required_param_added');
    expect(conflict.consumerFileName).toBe('profile.ts');
    expect(conflict.syncPrompt).toContain('fetchUser');
  });

  it('M10.1: legitimate Swift test rename/refactor with fewer assertions produces 0 findings end-to-end', async () => {
    const repoDir = mkdtempSync(path.join(tmpdir(), 'vigil-m10-swift-refactor-'));
    tempDirs.push(repoDir);

    git(repoDir, ['init', '-b', 'main']);
    mkdirSync(path.join(repoDir, 'macos/Tests'), { recursive: true });
    const testRelPath = 'macos/Tests/FeatureTests.swift';
    writeFileSync(
      path.join(repoDir, testRelPath),
      [
        'import XCTest',
        'final class FeatureTests: XCTestCase {',
        '  func testKeepExisting() {',
        '    XCTAssertEqual(1 + 1, 2)',
        '  }',
        '  func testOldLongFeatureBehaviorNameBeforeRefactor() {',
        '    XCTAssertEqual(2 + 2, 4)',
        '    XCTAssertEqual(3 + 3, 6)',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial']);

    // Rename test and consolidate 2 strong assertions into 1 strong assertion (same test count = 2)
    writeFileSync(
      path.join(repoDir, testRelPath),
      [
        'import XCTest',
        'final class FeatureTests: XCTestCase {',
        '  func testKeepExisting() {',
        '    XCTAssertEqual(1 + 1, 2)',
        '  }',
        '  func testRefactoredFeatureBehavior() {',
        '    XCTAssertEqual(2 + 3, 5)',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const fetcher = new GitWaveDiffFetcher();
    const diffs = await fetcher.fetchWaveDiffs({
      cwd: repoDir,
      filePaths: [testRelPath],
    });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.semanticTestAudited).toBe(true);
    expect(diffs[0]!.semanticFindings).toBeUndefined();

    const wave: WorkWave = {
      id: 'wave-swift-refactor',
      mode: 'single_turn',
      title: 'Refactor Swift test',
      summary: 'Renamed Swift test',
      userPrompt: 'Refactor feature',
      agentTypes: ['claude-code'],
      startedAt: 1000,
      endedAt: 2000,
      isRunning: false,
      runningWorkerCount: 0,
      totalWorkerCount: 1,
      health: 'healthy',
      evidenceLevel: 'verified_pass',
      actionCount: 2,
      mutationCount: 1,
      verifyPassCount: 1,
      verifyFailCount: 0,
      touchedFiles: [testRelPath],
      inspectedFiles: [],
      primarySessionId: 's1',
      dominantPhase: 'verifying',
      microSteps: [],
      workers: [],
      codeChanges: [
        {
          path: testRelPath,
          fileName: 'FeatureTests.swift',
          addedLines: 2,
          removedLines: 3,
          editCount: 1,
          symbols: [],
        },
      ],
    };

    const report = scanWaveSilentRisks({ wave, fileDiffs: diffs });
    expect(report).toBeUndefined();
  });
});
