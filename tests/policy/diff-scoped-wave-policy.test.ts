import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FsPolicyEvaluator,
  parseUnifiedDiffAddedLinesByFile,
} from '../../src/adapters/policy/fs-policy-loader.js';
import type { WorkWave } from '../../src/domain/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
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

function makeWave(touchedFiles: string[], startedAt: number): WorkWave {
  return {
    id: 'w-diff-scope',
    mode: 'single_turn',
    title: 'diff scope test',
    summary: 'diff scope test',
    userPrompt: 'test',
    agentTypes: ['pi'],
    startedAt,
    endedAt: startedAt + 5_000,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    actionCount: 1,
    mutationCount: 1,
    verifyPassCount: 0,
    verifyFailCount: 0,
    touchedFiles,
    inspectedFiles: [],
    primarySessionId: 's-1',
    dominantPhase: 'editing',
    microSteps: [],
    workers: [],
    codeChanges: touchedFiles.map((filePath) => ({
      path: filePath,
      addedLines: 1,
      removedLines: 0,
      symbols: [],
      editCount: 1,
    })),
  };
}

async function writeWarnCatchPolicy(homeDir: string): Promise<void> {
  const dir = path.join(homeDir, '.agentpulse');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'rules.json'),
    JSON.stringify({
      version: 1,
      codeRules: [
        {
          id: 'no-swallow-warn',
          files: ['**/*.java'],
          forbidPattern: 'logger\\.warn\\(',
          severity: 'red',
          reason: '禁止 catch 中仅打 warn 吞异常',
        },
      ],
    }),
    'utf8',
  );
}

const LEGACY_JAVA_CONTENT = [
  'package com.example.galaxy;',
  'public class WaitHoldSeatStateImpl {',
  '  public void handle() {',
  '    int a = 1;',
  '    try {',
  '      doWork();',
  '    } catch (Exception e) {',
  '      logger.warn("legacy");',
  '    }',
  '    int b = 2;',
  '  }',
  '  private void doWork() {}',
  '}',
  '',
].join('\n');

async function setupNestedGalaxyWorkspace(): Promise<{
  homeDir: string;
  vigilRoot: string;
  workdir: string;
  galaxyDir: string;
  javaRelFromWorkdir: string;
  javaAbsPath: string;
}> {
  const homeDir = await makeTempDir('vigil-diff-home-');
  const vigilRoot = await makeTempDir('vigil-diff-root-');
  const workdir = await makeTempDir('vigil-diff-workdir-');
  const galaxyDir = path.join(workdir, 'galaxy');
  const javaDir = path.join(galaxyDir, 'src', 'main', 'java', 'com', 'example', 'galaxy');
  const javaAbsPath = path.join(javaDir, 'WaitHoldSeatStateImpl.java');
  const javaRelFromWorkdir = path.relative(workdir, javaAbsPath).replace(/\\/gu, '/');

  await writeWarnCatchPolicy(homeDir);
  await mkdir(javaDir, { recursive: true });
  await writeFile(javaAbsPath, LEGACY_JAVA_CONTENT, 'utf8');

  git(galaxyDir, 'init', '-b', 'main');
  git(galaxyDir, 'add', '.');
  git(galaxyDir, 'commit', '--date=2026-01-01T00:00:00Z', '-m', 'legacy baseline');

  return { homeDir, vigilRoot, workdir, galaxyDir, javaRelFromWorkdir, javaAbsPath };
}

describe('parseUnifiedDiffAddedLinesByFile', () => {
  it('parses multi-file added lines, single-line hunks, and pure deletions', () => {
    const diff = [
      'diff --git a/src/A.java b/src/A.java',
      'index 1111111..2222222 100644',
      '--- a/src/A.java',
      '+++ b/src/A.java',
      '@@ -10,0 +11,3 @@',
      '+line 11',
      '+line 12',
      '+line 13',
      '@@ -25 +28 @@',
      '-old',
      '+new',
      'diff --git a/src/DeletedOnly.java b/src/DeletedOnly.java',
      'index 3333333..4444444 100644',
      '--- a/src/DeletedOnly.java',
      '+++ b/src/DeletedOnly.java',
      '@@ -5,2 +4,0 @@',
      '-gone 1',
      '-gone 2',
      'diff --git a/src/Removed.java b/src/Removed.java',
      'deleted file mode 100644',
      '--- a/src/Removed.java',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-x',
      '-y',
      'diff --git a/src/PlusPlusBody.java b/src/PlusPlusBody.java',
      '--- a/src/PlusPlusBody.java',
      '+++ b/src/PlusPlusBody.java',
      '@@ -2,0 +3,1 @@',
      '++++ b/not-a-file.java',
    ].join('\n');

    const map = parseUnifiedDiffAddedLinesByFile(diff);
    expect([...(map.get('src/A.java') ?? [])]).toEqual([11, 12, 13, 28]);
    expect(map.has('src/DeletedOnly.java')).toBe(true);
    expect([...(map.get('src/DeletedOnly.java') ?? [])]).toEqual([]);
    expect(map.has('src/Removed.java')).toBe(false);
    expect([...(map.get('src/PlusPlusBody.java') ?? [])]).toEqual([3]);
    expect(map.has('not-a-file.java')).toBe(false);
  });
});

describe('FsPolicyEvaluator git diff added-line scoping', () => {
  it('nested sub-repo (workdir/galaxy): ignores untouched legacy logger.warn for uncommitted and committed edits', async () => {
    const { homeDir, vigilRoot, workdir, galaxyDir, javaRelFromWorkdir, javaAbsPath } =
      await setupNestedGalaxyWorkspace();
    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });
    const waveStartedAt = Date.now();

    const updated = LEGACY_JAVA_CONTENT.replace('int a = 1;', 'int a = 42;').replace(
      'int b = 2;',
      'int b = 99;',
    );
    await writeFile(javaAbsPath, updated, 'utf8');

    const uncommittedEval = await evaluator.evaluateWave(
      workdir,
      makeWave([javaRelFromWorkdir], waveStartedAt),
    );
    expect(uncommittedEval?.codeViolations).toEqual([]);

    git(galaxyDir, 'add', '.');
    git(galaxyDir, 'commit', '-m', 'refactor unrelated ints');

    const committedEval = await evaluator.evaluateWave(
      workdir,
      makeWave([javaRelFromWorkdir], waveStartedAt),
    );
    expect(committedEval?.codeViolations).toEqual([]);
  });

  it('nested sub-repo (workdir/galaxy): catches newly added uncommitted logger.warn with exact line', async () => {
    const { homeDir, vigilRoot, workdir, javaRelFromWorkdir, javaAbsPath } =
      await setupNestedGalaxyWorkspace();
    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });

    const updated = LEGACY_JAVA_CONTENT.replace(
      '    int b = 2;',
      [
        '    try {',
        '      doWork();',
        '    } catch (Exception e2) {',
        '      logger.warn("new");',
        '    }',
        '    int b = 2;',
      ].join('\n'),
    );
    await writeFile(javaAbsPath, updated, 'utf8');

    const evaluation = await evaluator.evaluateWave(
      workdir,
      makeWave([javaRelFromWorkdir], Date.now()),
    );
    expect(evaluation?.codeViolations).toHaveLength(1);
    expect(evaluation?.codeViolations[0]?.ruleId).toBe('no-swallow-warn');
    expect(evaluation?.codeViolations[0]?.line).toBe(13);
    expect(evaluation?.codeViolations[0]?.snippet).toContain('logger.warn("new")');
  });

  it('nested sub-repo (workdir/galaxy): catches newly added logger.warn committed during the wave', async () => {
    const { homeDir, vigilRoot, workdir, galaxyDir, javaRelFromWorkdir, javaAbsPath } =
      await setupNestedGalaxyWorkspace();
    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });
    const waveStartedAt = Date.now();

    const updated = LEGACY_JAVA_CONTENT.replace(
      '    int b = 2;',
      [
        '    try {',
        '      doWork();',
        '    } catch (Exception e2) {',
        '      logger.warn("committed-new");',
        '    }',
        '    int b = 2;',
      ].join('\n'),
    );
    await writeFile(javaAbsPath, updated, 'utf8');
    git(galaxyDir, 'add', '.');
    git(galaxyDir, 'commit', '-m', 'add bad warn');

    const evaluation = await evaluator.evaluateWave(
      workdir,
      makeWave([javaRelFromWorkdir], waveStartedAt),
    );
    expect(evaluation?.codeViolations).toHaveLength(1);
    expect(evaluation?.codeViolations[0]?.ruleId).toBe('no-swallow-warn');
    expect(evaluation?.codeViolations[0]?.line).toBe(13);
    expect(evaluation?.codeViolations[0]?.snippet).toContain('logger.warn("committed-new")');
  });

  it('nested sub-repo (workdir/galaxy): scans brand-new untracked files in full', async () => {
    const { homeDir, vigilRoot, workdir, galaxyDir } = await setupNestedGalaxyWorkspace();
    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });

    const newAbsPath = path.join(galaxyDir, 'src', 'main', 'java', 'NewService.java');
    const newRelPath = path.relative(workdir, newAbsPath).replace(/\\/gu, '/');
    await mkdir(path.dirname(newAbsPath), { recursive: true });
    await writeFile(
      newAbsPath,
      [
        'public class NewService {',
        '  void run() {',
        '    try { foo(); } catch (Exception e) {',
        '      logger.warn("x");',
        '    }',
        '  }',
        '  void foo() {}',
        '}',
      ].join('\n'),
      'utf8',
    );

    const evaluation = await evaluator.evaluateWave(workdir, makeWave([newRelPath], Date.now()));
    expect(evaluation?.codeViolations).toHaveLength(1);
    expect(evaluation?.codeViolations[0]?.ruleId).toBe('no-swallow-warn');
    expect(evaluation?.codeViolations[0]?.line).toBe(4);
  });

  it('non-git plain directory: preserves full-file scan behavior', async () => {
    const homeDir = await makeTempDir('vigil-nongit-home-');
    const vigilRoot = await makeTempDir('vigil-nongit-root-');
    const plainDir = await makeTempDir('vigil-nongit-dir-');
    await writeWarnCatchPolicy(homeDir);
    const javaPath = path.join(plainDir, 'Legacy.java');
    await writeFile(javaPath, LEGACY_JAVA_CONTENT, 'utf8');

    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });
    const evaluation = await evaluator.evaluateWave(plainDir, makeWave(['Legacy.java'], Date.now()));
    expect(evaluation?.codeViolations).toHaveLength(1);
    expect(evaluation?.codeViolations[0]?.ruleId).toBe('no-swallow-warn');
    expect(evaluation?.codeViolations[0]?.line).toBe(8);
  });

  it('nested sub-repo: does not blame unrelated pre-wave commit even when ahead of upstream', async () => {
    const { homeDir, vigilRoot, workdir, galaxyDir, javaRelFromWorkdir, javaAbsPath } =
      await setupNestedGalaxyWorkspace();
    const bareRemote = await makeTempDir('vigil-diff-remote-');
    git(bareRemote, 'init', '--bare');
    git(galaxyDir, 'remote', 'add', 'origin', bareRemote);
    git(galaxyDir, 'push', '-u', 'origin', 'main');

    // Create an older unpushed commit before the wave starts containing legacy logger.warn
    const oldCommitContent = LEGACY_JAVA_CONTENT.replace(
      '    int b = 2;',
      '    logger.warn("old-unpushed-before-wave");\n    int b = 2;',
    );
    await writeFile(javaAbsPath, oldCommitContent, 'utf8');
    git(galaxyDir, 'add', '.');
    execFileSync('git', ['-C', galaxyDir, 'commit', '--date=2026-01-02T00:00:00Z', '-m', 'old unpushed commit'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test User',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test User',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_AUTHOR_DATE: '2026-01-02T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-02T00:00:00Z',
      },
    });

    // Wave starts much later and touches a different line without adding logger.warn
    const waveStartedAt = Date.now();
    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });
    const evaluation = await evaluator.evaluateWave(
      workdir,
      makeWave([javaRelFromWorkdir], waveStartedAt),
    );
    expect(evaluation?.codeViolations).toEqual([]);
  });
});
