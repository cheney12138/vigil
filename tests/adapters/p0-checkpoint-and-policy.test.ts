import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  matchGlob,
  normalizePolicyPath,
  type AgentPulsePolicy,
} from '@agentpulse/policy';
import { GitWaveCheckpointAdapter } from '../../src/adapters/git-ground-truth/wave-checkpoint.js';
import { FsPolicyEvaluator } from '../../src/adapters/policy/fs-policy-loader.js';
import { WaveCheckpointTracker } from '../../src/app/daemon/checkpoint-tracker.js';
import { evaluateForegroundDeferral } from '../../src/app/daemon/foreground-deferral.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import {
  evaluateFileMutationPreToolGuard,
  extractMutatedFilesFromToolInput,
} from '../../src/app/policy-pretool-guard.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type {
  SessionProjection,
  SessionSummary,
  TurnProjection,
  WorkWave,
  WorkWaveSessionInput,
} from '../../src/domain/types.js';
import { buildWorkspaceSummaries, reconcileWaveWithCheckpoint } from '../../src/domain/work-wave.js';
import type {
  ClientFocusState,
  InteractionRequest,
  IpcServerHandlers,
  IpcServerPort,
  LiveIngestionPort,
  SemanticDiagnoserPort,
  WaveCheckpointCaptureResult,
  WaveCheckpointPersistedSummary,
  WaveCheckpointPort,
} from '../../src/ports/index.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const NOW = 1_735_000_000_000;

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

function makeInteractionRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-p0-2',
    kind: 'permission',
    agentType: 'antigravity',
    sessionId: 'conv-1',
    cwd: '/tmp/normal-workspace',
    projectName: 'normal-workspace',
    toolName: 'bash',
    command: 'git push origin main',
    reason: 'Policy check triggered',
    createdAt: NOW,
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-p0-6',
    mode: 'single_turn',
    title: 'P0-6 test wave',
    summary: 'test',
    userPrompt: 'test',
    agentTypes: ['pi'],
    startedAt: NOW,
    isRunning: false,
    endedAt: NOW + 1000,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    actionCount: 1,
    mutationCount: 1,
    verifyPassCount: 0,
    verifyFailCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    primarySessionId: 'sess-1',
    dominantPhase: 'editing',
    microSteps: [],
    workers: [],
    codeChanges: [],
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

describe('P0-1: GitWaveCheckpointAdapter rollback never deletes directories or submodules', () => {
  it('skips submodule commit entries (160000) and directory paths without deleting their contents', async () => {
    const repoDir = await makeTempDir('vigil-p0-1-repo-');
    const metaDir = await makeTempDir('vigil-p0-1-meta-');

    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Test User']);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await writeFile(path.join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');

    // Create a genuine submodule gitlink (mode 160000, type commit) inside vendor/submod
    const submodDir = path.join(repoDir, 'vendor', 'submod');
    await mkdir(submodDir, { recursive: true });
    await git(submodDir, ['init', '-b', 'main']);
    await git(submodDir, ['config', 'user.name', 'Test User']);
    await git(submodDir, ['config', 'user.email', 'test@example.com']);
    await writeFile(path.join(submodDir, 'lib.ts'), 'export const sub = true;\n', 'utf8');
    await git(submodDir, ['add', 'lib.ts']);
    await git(submodDir, ['commit', '-m', 'submod init']);
    const submodSha = (await git(submodDir, ['rev-parse', 'HEAD'])).trim();

    await git(repoDir, ['add', 'app.ts']);
    await git(repoDir, [
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${submodSha},vendor/submod`,
    ]);
    await git(repoDir, ['commit', '-m', 'initial with submodule']);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-submod');
    expect(captured).not.toBeNull();

    // Mutate app.ts, create a new directory (not in treeEntries) and a new file
    await writeFile(path.join(repoDir, 'app.ts'), 'export const v = 2;\n', 'utf8');
    await writeFile(path.join(repoDir, 'new-file.ts'), 'export const tmp = 1;\n', 'utf8');
    const newDir = path.join(repoDir, 'new-dir');
    await mkdir(newDir, { recursive: true });
    await writeFile(path.join(newDir, 'keep.txt'), 'must survive\n', 'utf8');

    const result = await adapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['app.ts', 'vendor/submod', 'new-dir', 'new-file.ts'],
    });

    expect(result.ok).toBe(true);
    expect(result.restoredFiles).toEqual(['app.ts']);
    expect(result.removedNewFiles).toEqual(['new-file.ts']);

    // Submodule directory and contents MUST remain intact
    const submodStat = await stat(path.join(submodDir, 'lib.ts'));
    expect(submodStat.isFile()).toBe(true);

    // Newly created directory and its contents MUST NOT be rm -rf'd
    const newDirStat = await stat(path.join(newDir, 'keep.txt'));
    expect(newDirStat.isFile()).toBe(true);
  });
});

describe('P0-2: evaluateForegroundDeferral refuses deferral on structured policy & headless fields', () => {
  const agyFocus: ClientFocusState = {
    frontmostBundleId: 'com.google.antigravity',
    frontmostAppName: 'Antigravity',
    mountedAntigravitySessionIds: ['conv-1'],
  };

  const piFocus: ClientFocusState = {
    frontmostBundleId: 'com.mitchellh.ghostty',
    frontmostAppName: 'Ghostty',
  };

  it('never defers non-AGY host when origin is vigil_policy_hook even without Chinese prefix', async () => {
    const req = makeInteractionRequest({
      agentType: 'pi',
      sessionId: 'pi-1',
      terminal: { termBundleId: 'com.mitchellh.ghostty' },
      origin: 'vigil_policy_hook',
      presentationMode: 'host_permission',
      reason: 'English policy guard: git push blocked',
    });

    const decision = await evaluateForegroundDeferral(req, piFocus, []);
    expect(decision).toEqual({ defer: false, reason: 'explicit_policy_guard' });
  });

  it('never defers non-AGY host when presentationMode is policy_gate even without Chinese prefix', async () => {
    const req = makeInteractionRequest({
      agentType: 'pi',
      sessionId: 'pi-1',
      terminal: { termBundleId: 'com.mitchellh.ghostty' },
      origin: 'host_native_prompt',
      presentationMode: 'policy_gate',
      reason: 'Gate check without prefix',
    });

    const decision = await evaluateForegroundDeferral(req, piFocus, []);
    expect(decision).toEqual({ defer: false, reason: 'explicit_policy_guard' });
  });

  it('defers AGY policy guard when AGY is frontmost and mounted (host returns ask)', async () => {
    const req = makeInteractionRequest({
      agentType: 'antigravity',
      sessionId: 'conv-1',
      origin: 'vigil_policy_hook',
      presentationMode: 'policy_gate',
      reason: 'English policy guard: git push blocked',
    });

    const decision = await evaluateForegroundDeferral(req, agyFocus, []);
    expect(decision).toEqual({ defer: true, reason: 'antigravity_mounted_panel' });
  });

  it('never defers when cwd is a headless orchestrated workdir (multica_workspaces/...)', async () => {
    const req = makeInteractionRequest({
      cwd: '/Users/dev/multica_workspaces/019d57d5-a8b9-7e10-810e-a76f9eb2953c/a1b2c3d4/workdir',
      reason: 'Headless runtime git push check',
    });

    const decision = await evaluateForegroundDeferral(req, agyFocus, []);
    expect(decision).toEqual({ defer: false, reason: 'headless_orchestrated_workdir' });
  });
});

describe('P0-6: relative path normalization & outside-repo read guard', () => {
  const POLICY: AgentPulsePolicy = {
    version: 1,
    commandGuards: [],
    deliveryContracts: [],
    codeRules: [
      {
        id: 'no-node-fs-in-domain',
        files: ['src/domain/**'],
        forbidPattern: "['\"]node:fs['\"]",
        severity: 'red',
        reason: 'Domain layer must not import node:fs',
      },
      {
        id: 'protect-secrets',
        files: ['config/secrets/**'],
        protectPath: true,
        severity: 'red',
        reason: 'Secrets directory is protected',
      },
    ],
  };

  it('normalizePolicyPath collapses /./ and internal a/../ while preserving leading ../', () => {
    expect(normalizePolicyPath('src/app/../domain/bad.ts')).toBe('src/domain/bad.ts');
    expect(normalizePolicyPath('config/./secrets/key.json')).toBe('config/secrets/key.json');
    expect(normalizePolicyPath('config\\.\\secrets\\key.json')).toBe('config/secrets/key.json');
    expect(normalizePolicyPath('./src/a/b/../../domain/./ok.ts/')).toBe('src/domain/ok.ts');
    expect(normalizePolicyPath('../../etc/passwd')).toBe('../../etc/passwd');
    expect(normalizePolicyPath('src/../../etc/passwd')).toBe('../etc/passwd');

    expect(matchGlob('src/app/../domain/bad.ts', 'src/domain/**')).toBe(true);
    expect(matchGlob('config/./secrets/key.json', 'config/secrets/**')).toBe(true);
    expect(matchGlob('../../etc/passwd', 'etc/**')).toBe(false);
  });

  it('evaluateFileMutationPreToolGuard catches src/app/../domain/bad.ts and config/./secrets/key.json', () => {
    const domainBypassAttempt = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Write',
      toolInput: {
        file_path: 'src/app/../domain/bad.ts',
        content: "import { readFileSync } from 'node:fs';",
      },
      policy: POLICY,
    });
    expect(domainBypassAttempt.decision).toBe('deny');
    expect(domainBypassAttempt.violations[0]?.ruleId).toBe('no-node-fs-in-domain');
    expect(domainBypassAttempt.violations[0]?.filePath).toBe('src/domain/bad.ts');

    const secretBypassAttempt = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Write',
      toolInput: {
        file_path: 'config/./secrets/key.json',
        content: '{"key":"123"}',
      },
      policy: POLICY,
    });
    expect(secretBypassAttempt.decision).toBe('deny');
    expect(secretBypassAttempt.violations[0]?.ruleId).toBe('protect-secrets');
    expect(secretBypassAttempt.violations[0]?.filePath).toBe('config/secrets/key.json');

    const backslashAttempt = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Edit',
      toolInput: {
        file_path: 'src\\app\\..\\domain\\bad.ts',
        new_string: "import 'node:fs';",
      },
      policy: POLICY,
    });
    expect(backslashAttempt.decision).toBe('deny');

    // Escaping traversal does not falsely match in-repo rules
    const traversal = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Write',
      toolInput: {
        file_path: '../../etc/passwd',
        content: "import 'node:fs';",
      },
      policy: POLICY,
    });
    expect(traversal.decision).toBe('allow');

    // Filename starting with '..' inside repo is not misclassified as escaping
    const dotdotFilename = extractMutatedFilesFromToolInput(
      'Write',
      { file_path: 'config/secrets/..key.json', content: '{}' },
      '/repo',
    );
    expect(dotdotFilename).toEqual([{ path: 'config/secrets/..key.json', content: '{}' }]);
  });

  it('FsPolicyEvaluator normalizes relative paths and rejects outside-workspace traversal & symlink escapes', async () => {
    const root = await makeTempDir('vigil-p0-6-');
    const fakeHome = path.join(root, 'home');
    const outsideDir = path.join(root, 'outside');
    const repoDir = path.join(root, 'repo');

    await mkdir(fakeHome, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, 'src', 'domain'), { recursive: true });
    await mkdir(path.join(repoDir, 'config', 'secrets'), { recursive: true });

    // Outside file containing a forbidden token that would trigger `forbid-secret-token` if read
    const outsideSecretFile = path.join(outsideDir, 'passwd');
    await writeFile(outsideSecretFile, 'FORBIDDEN_OUTSIDE_TOKEN\n', 'utf8');

    // Symlink inside repo pointing to outside file
    const escapeSymlink = path.join(repoDir, 'src', 'domain', 'escape-link.ts');
    await symlink(outsideSecretFile, escapeSymlink);

    // Valid in-repo files
    await writeFile(
      path.join(repoDir, 'src', 'domain', 'bad.ts'),
      "import { readFileSync } from 'node:fs';\n",
      'utf8',
    );
    await writeFile(path.join(repoDir, 'config', 'secrets', 'key.json'), '{"k":1}\n', 'utf8');

    const repoPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      deliveryContracts: [],
      codeRules: [
        ...POLICY.codeRules,
        {
          id: 'forbid-outside-token',
          files: ['**/*'],
          forbidPattern: 'FORBIDDEN_OUTSIDE_TOKEN',
          severity: 'red',
          reason: 'Should never read outside workspace files',
        },
      ],
    };
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify(repoPolicy, null, 2),
      'utf8',
    );

    const evaluator = new FsPolicyEvaluator({
      homeDir: fakeHome,
      globalPolicyPath: path.join(fakeHome, '.agentpulse', 'rules.json'),
    });

    const evaluation = await evaluator.evaluateWave(
      repoDir,
      makeWave({
        touchedFiles: [
          '../outside/passwd',
          '../../etc/passwd',
          outsideSecretFile,
          'src/domain/escape-link.ts',
          'src/app/../domain/bad.ts',
          'config/./secrets/key.json',
        ],
      }),
    );

    expect(evaluation).toBeDefined();
    const ruleIds = evaluation!.codeViolations.map((v) => v.ruleId);
    expect(ruleIds).toContain('no-node-fs-in-domain');
    expect(ruleIds).toContain('protect-secrets');
    expect(ruleIds).not.toContain('forbid-outside-token');
  });
});

function makeTurnProjection(overrides: Partial<TurnProjection> = {}): TurnProjection {
  return {
    id: 'turn-1',
    turnIndex: 0,
    userPrompt: 'implement feature',
    startedAt: NOW,
    endedAt: NOW + 1_000,
    isRunning: false,
    dominantPhase: 'mutating',
    evidenceLevel: 'verified_pass',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 1,
    mutationCount: 0,
    verifyPassCount: 1,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: { edit: 1 },
    touchedFiles: [],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-turn',
    ...overrides,
  };
}

function makeWaveSessionInput(
  sessionId: string,
  cwd: string,
  turns: readonly TurnProjection[],
  overrides: Partial<WorkWaveSessionInput> = {},
): WorkWaveSessionInput {
  const summary: SessionSummary = {
    totalTurns: turns.length,
    totalFacts: turns.length * 2,
    totalActions: turns.reduce((sum, t) => sum + t.actionCount, 0),
    totalMutations: turns.reduce((sum, t) => sum + t.mutationCount, 0),
    totalVerifies: turns.reduce((sum, t) => sum + t.verifyPassCount + t.verifyFailCount, 0),
    verifyPassCount: turns.reduce((sum, t) => sum + t.verifyPassCount, 0),
    verifyFailCount: turns.reduce((sum, t) => sum + t.verifyFailCount, 0),
    probeCount: 0,
    errorCount: 0,
    compactionCount: 0,
    uniqueTouchedFiles: [],
    durationMs: 1_000,
    unverifiedMutationsRemaining: 0,
  };
  const projection: SessionProjection = {
    sessionId,
    agentType: 'pi',
    cwd,
    lifecycleState: 'idle',
    health: 'healthy',
    currentTurnPrompt: turns[turns.length - 1]?.userPrompt ?? '',
    episodes: [],
    turns,
    alerts: [],
    annotations: [],
    summary,
    pendingL2Triggers: [],
  };
  return {
    sessionId,
    agentType: 'pi',
    cwd,
    projectName: path.basename(cwd) || 'repo',
    liveState: 'idle',
    lastActivityAt: NOW + 2_000,
    headline: 'done',
    projection,
    ...overrides,
  };
}

describe('Wave Checkpoint Batch 2: inheritance, baselineQuality, hydration, multi-wave, wait & daemon', () => {
  it('1. inherits :latest -> :turn-1 without duplicate capture even while :latest is still capturing', async () => {
    const cwd = '/tmp/vigil-batch2-latest-inherit';
    let resolveCapture!: (value: WaveCheckpointCaptureResult | null) => void;
    const captureFn = vi.fn(
      () =>
        new Promise<WaveCheckpointCaptureResult | null>((resolve) => {
          resolveCapture = resolve;
        }),
    );
    const port: WaveCheckpointPort = {
      capture: captureFn,
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: req.filePaths,
        removedNewFiles: [],
        summary: 'rolled back',
      })),
      undoRollback: vi.fn(async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: 'undone',
      })),
    };
    const updated: string[] = [];
    const tracker = new WaveCheckpointTracker({
      checkpointPort: port,
      onUpdated: (cwdKey) => updated.push(cwdKey),
      now: () => NOW,
    });

    // Pre-capture via ensureCheckpoint while capture is still inFlight
    tracker.ensureCheckpoint(cwd, 'wave:single:sess-A:latest');
    expect(captureFn).toHaveBeenCalledTimes(1);
    expect(tracker.hasActiveCheckpoint(cwd)).toBe(false);

    // Real turn arrives while :latest is still capturing -> promotes :latest without 2nd capture
    tracker.observeWorkspaceWave(
      cwd,
      makeWave({
        id: 'wave:single:sess-A:turn-1',
        primarySessionId: 'sess-A',
        mutationCount: 0,
        touchedFiles: ['src/app.ts'],
      }),
    );
    expect(captureFn).toHaveBeenCalledTimes(1);

    // Resolve the in-flight capture -> result syncs onto :turn-1
    resolveCapture({
      checkpointId: 'ckpt-latest-1',
      waveId: 'wave:single:sess-A:latest',
      cwd,
      repoRoot: cwd,
      treeSha: '1111111111111111111111111111111111111111',
      capturedAt: NOW,
    });
    await vi.waitFor(() => {
      expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    });

    const ckpt = tracker.getCheckpointInputMap().get(cwd);
    expect(ckpt?.waveId).toBe('wave:single:sess-A:turn-1');
    expect(ckpt?.checkpoint.checkpointId).toBe('ckpt-latest-1');
    expect(ckpt?.checkpoint.rollbackFiles).toEqual(['src/app.ts']);
    // Old :latest placeholder key must have been removed so Turn 2 can pre-capture cleanly
    expect(tracker.getCheckpointInputByWaveIdMap().has('wave:single:sess-A:latest')).toBe(false);
    expect(tracker.getCheckpointInputByWaveIdMap().has('wave:single:sess-A:turn-1')).toBe(true);
    expect(updated).toContain(cwd);

    tracker.stop();
  });

  it('2. inherits wave:single:A:turn-1 -> wave:parallel:A+B without re-capturing dirty baseline', async () => {
    const cwd = '/tmp/vigil-batch2-parallel-inherit';
    let captureIdx = 0;
    const port: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => {
        captureIdx += 1;
        return {
          checkpointId: `ckpt-${captureIdx}`,
          waveId,
          cwd: targetCwd,
          repoRoot: targetCwd,
          treeSha: '2222222222222222222222222222222222222222',
          capturedAt: NOW + captureIdx * 100,
        };
      }),
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: req.filePaths,
        removedNewFiles: [],
        summary: 'ok',
      })),
      undoRollback: vi.fn(async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: 'ok',
      })),
    };
    const tracker = new WaveCheckpointTracker({
      checkpointPort: port,
      onUpdated: () => undefined,
      now: () => NOW,
    });

    tracker.observeWorkspaceWave(
      cwd,
      makeWave({
        id: 'wave:single:A:turn-1',
        primarySessionId: 'A',
        mutationCount: 0,
        touchedFiles: ['src/a.ts'],
      }),
    );
    await vi.waitFor(() => {
      expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    });
    expect(port.capture).toHaveBeenCalledTimes(1);

    // Expanded parallel wave A+B arrives after mutations already occurred
    tracker.observeWorkspaceWave(
      cwd,
      makeWave({
        id: 'wave:parallel:A+B',
        mode: 'parallel_wave',
        primarySessionId: 'A',
        mutationCount: 3,
        codeChanges: [{ path: 'src/a.ts', addedLines: 2, removedLines: 0, symbols: [] }],
        touchedFiles: ['src/b.ts'],
      }),
    );

    expect(port.capture).toHaveBeenCalledTimes(1);
    expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    const active = tracker.getCheckpointInputMap().get(cwd);
    expect(active?.waveId).toBe('wave:parallel:A+B');
    expect(active?.checkpoint.checkpointId).toBe('ckpt-1');
    expect(active?.checkpoint.baselineQuality).toBeUndefined();
    expect(active?.checkpoint.rollbackFiles).toEqual(['src/a.ts', 'src/b.ts']);
    // Original single wave entry is preserved
    expect(tracker.getCheckpointInputByWaveIdMap().has('wave:single:A:turn-1')).toBe(true);

    tracker.stop();
  });

  it('3. marks first-observed mutated wave as baselineQuality=post_mutation and hasActiveCheckpoint=false', async () => {
    const cwd = '/tmp/vigil-batch2-dirty-baseline';
    const port: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => ({
        checkpointId: 'ckpt-dirty',
        waveId,
        cwd: targetCwd,
        repoRoot: targetCwd,
        treeSha: '3333333333333333333333333333333333333333',
        capturedAt: NOW,
      })),
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: req.filePaths,
        removedNewFiles: [],
        summary: 'ok',
      })),
      undoRollback: vi.fn(async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: 'ok',
      })),
    };
    const tracker = new WaveCheckpointTracker({
      checkpointPort: port,
      onUpdated: () => undefined,
    });

    tracker.observeWorkspaceWave(
      cwd,
      makeWave({
        id: 'wave:single:sess-dirty:turn-1',
        primarySessionId: 'sess-dirty',
        mutationCount: 2,
        touchedFiles: ['src/dirty.ts'],
      }),
    );

    await vi.waitFor(() => {
      expect(tracker.getCheckpointInputMap().get(cwd)).toBeDefined();
    });

    const input = tracker.getCheckpointInputMap().get(cwd);
    expect(input?.checkpoint.status).toBe('ready');
    expect(input?.checkpoint.baselineQuality).toBe('post_mutation');
    expect(tracker.hasActiveCheckpoint(cwd)).toBe(false);

    tracker.stop();
  });

  it('4. merges codeChanges and touchedFiles preserving order and deduplicating across tracker and domain', async () => {
    const cwd = '/tmp/vigil-batch2-merge-files';
    const wave = makeWave({
      id: 'wave:single:sess-merge:turn-1',
      primarySessionId: 'sess-merge',
      mutationCount: 0,
      codeChanges: [
        { path: 'src/a.ts', addedLines: 4, removedLines: 1, symbols: [] },
        { path: `${cwd}/src/b.ts`, addedLines: 2, removedLines: 0, symbols: [] },
      ],
      touchedFiles: [
        `${cwd}/src/b.ts`,
        './src/bash-created.sh',
        'src/a.ts',
        'docs/notes.md',
      ],
    });

    const reconciled = reconcileWaveWithCheckpoint(
      wave,
      {
        waveId: wave.id,
        checkpoint: {
          checkpointId: 'ckpt-merge',
          waveId: wave.id,
          status: 'ready',
          capturedAt: NOW,
          rollbackFileCount: 0,
          rollbackFiles: [],
          canUndoRollback: false,
        },
      },
      cwd,
    );
    expect(reconciled.checkpoint?.rollbackFiles).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/bash-created.sh',
      'docs/notes.md',
    ]);
    expect(reconciled.checkpoint?.rollbackFileCount).toBe(4);

    const rollbackCalls: Array<readonly string[]> = [];
    const port: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => ({
        checkpointId: 'ckpt-merge',
        waveId,
        cwd: targetCwd,
        repoRoot: targetCwd,
        treeSha: '4444444444444444444444444444444444444444',
        capturedAt: NOW,
      })),
      rollback: vi.fn(async (req) => {
        rollbackCalls.push(req.filePaths);
        return {
          ok: true,
          checkpointId: req.checkpointId,
          restoredFiles: req.filePaths,
          removedNewFiles: [],
          summary: 'ok',
        };
      }),
      undoRollback: vi.fn(async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: 'ok',
      })),
    };
    const tracker = new WaveCheckpointTracker({
      checkpointPort: port,
      onUpdated: () => undefined,
    });
    tracker.ensureCheckpoint(cwd, 'wave:single:sess-merge:latest');
    tracker.observeWorkspaceWave(cwd, wave);
    await vi.waitFor(() => {
      expect(tracker.hasActiveCheckpoint(cwd)).toBe(true);
    });
    await tracker.rollbackWave({ cwd, waveId: wave.id });
    expect(rollbackCalls[0]).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/bash-created.sh',
      'docs/notes.md',
    ]);

    tracker.stop();
  });

  it('5. hydrates historical checkpoints via listForRepo on cold start without overwriting active waves', async () => {
    const cwd = '/tmp/vigil-batch2-hydrate';
    const persisted: readonly WaveCheckpointPersistedSummary[] = [
      {
        checkpointId: 'ckpt-old-ready',
        waveId: 'wave:single:sess-h:turn-1',
        cwd,
        capturedAt: NOW - 10_000,
        status: 'ready',
        rollbackFiles: ['src/old.ts'],
        canUndoRollback: false,
      },
      {
        checkpointId: 'ckpt-old-rolled',
        waveId: 'wave:single:sess-h:turn-2',
        cwd,
        capturedAt: NOW - 5_000,
        status: 'rolled_back',
        rollbackFiles: ['src/rb.ts'],
        canUndoRollback: true,
        lastActionAt: NOW - 2_000,
      },
      {
        // Same waveId as active in-memory wave -> must NOT overwrite active entry
        checkpointId: 'ckpt-stale-disk',
        waveId: 'wave:single:sess-h:turn-3',
        cwd,
        capturedAt: NOW - 1_000,
        status: 'rolled_back',
        rollbackFiles: ['src/stale.ts'],
        canUndoRollback: true,
      },
    ];

    const port: WaveCheckpointPort = {
      capture: vi.fn(async (targetCwd: string, waveId: string) => ({
        checkpointId: 'ckpt-live-active',
        waveId,
        cwd: targetCwd,
        repoRoot: targetCwd,
        treeSha: '5555555555555555555555555555555555555555',
        capturedAt: NOW,
      })),
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: req.filePaths,
        removedNewFiles: [],
        summary: 'rolled back via cold id',
      })),
      undoRollback: vi.fn(async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: ['src/rb.ts'],
        removedNewFiles: [],
        summary: 'undone via cold id',
      })),
      listForRepo: vi.fn(async () => persisted),
    };

    const updatedCwds: string[] = [];
    const tracker = new WaveCheckpointTracker({
      checkpointPort: port,
      onUpdated: (cwdKey) => updatedCwds.push(cwdKey),
      now: () => NOW + 1_000,
    });

    tracker.observeWorkspaceWave(
      cwd,
      makeWave({
        id: 'wave:single:sess-h:turn-3',
        primarySessionId: 'sess-h',
        mutationCount: 0,
        touchedFiles: ['src/live.ts'],
      }),
    );

    await vi.waitFor(() => {
      const byWave = tracker.getCheckpointInputByWaveIdMap();
      expect(byWave.has('wave:single:sess-h:turn-1')).toBe(true);
      expect(byWave.has('wave:single:sess-h:turn-2')).toBe(true);
      expect(byWave.has('wave:single:sess-h:turn-3')).toBe(true);
    });

    const byWave = tracker.getCheckpointInputByWaveIdMap();
    expect(byWave.get('wave:single:sess-h:turn-1')?.checkpoint.status).toBe('ready');
    expect(byWave.get('wave:single:sess-h:turn-2')?.checkpoint.status).toBe('rolled_back');
    expect(byWave.get('wave:single:sess-h:turn-2')?.checkpoint.canUndoRollback).toBe(true);
    // Active in-memory wave must not be overwritten by stale disk summary
    expect(byWave.get('wave:single:sess-h:turn-3')?.checkpoint.checkpointId).toBe('ckpt-live-active');
    expect(byWave.get('wave:single:sess-h:turn-3')?.checkpoint.status).toBe('ready');
    expect(port.listForRepo).toHaveBeenCalledTimes(1);
    expect(updatedCwds).toContain(cwd);

    // Direct undo on a fresh tracker without prior observeWorkspaceWave populates entry
    const coldTracker = new WaveCheckpointTracker({
      checkpointPort: port,
      onUpdated: (cwdKey) => updatedCwds.push(cwdKey),
      now: () => NOW + 2_000,
    });
    const undoRes = await coldTracker.undoWaveRollback({
      cwd,
      waveId: 'wave:single:sess-h:turn-2',
      checkpointId: 'ckpt-old-rolled',
    });
    expect(undoRes.ok).toBe(true);
    const coldEntry = coldTracker.getCheckpointInputByWaveIdMap().get('wave:single:sess-h:turn-2');
    expect(coldEntry?.checkpoint.status).toBe('undone');
    expect(coldEntry?.checkpoint.canUndoRollback).toBe(false);
    expect(coldEntry?.checkpoint.rollbackFiles).toEqual(['src/rb.ts']);

    tracker.stop();
    coldTracker.stop();
  });

  it('6. attaches checkpoints to multiple waves via checkpointInputByWaveId in buildWorkspaceSummaries', () => {
    const cwd = '/tmp/vigil-batch2-multiwave';
    const turn1 = makeTurnProjection({
      id: 'turn-1',
      turnIndex: 0,
      startedAt: NOW,
      endedAt: NOW + 1_000,
      touchedFiles: ['src/first.ts'],
    });
    const turn2 = makeTurnProjection({
      id: 'turn-2',
      turnIndex: 1,
      startedAt: NOW + 2_000,
      endedAt: NOW + 3_000,
      touchedFiles: ['src/second.ts'],
    });
    const session = makeWaveSessionInput('sess-multi', cwd, [turn1, turn2]);
    const waveId1 = 'wave:single:sess-multi:turn-1';
    const waveId2 = 'wave:single:sess-multi:turn-2';

    const checkpointInputByWaveId = new Map([
      [
        waveId1,
        {
          waveId: waveId1,
          checkpoint: {
            checkpointId: 'ckpt-turn-1',
            waveId: waveId1,
            status: 'ready' as const,
            capturedAt: NOW,
            rollbackFileCount: 0,
            rollbackFiles: [] as readonly string[],
            canUndoRollback: false,
          },
        },
      ],
      [
        waveId2,
        {
          waveId: waveId2,
          checkpoint: {
            checkpointId: 'ckpt-turn-2',
            waveId: waveId2,
            status: 'ready' as const,
            capturedAt: NOW + 2_000,
            rollbackFileCount: 0,
            rollbackFiles: [] as readonly string[],
            canUndoRollback: false,
          },
        },
      ],
    ]);

    const workspaces = buildWorkspaceSummaries([session], { checkpointInputByWaveId });
    expect(workspaces).toHaveLength(1);
    const waves = workspaces[0]!.waves;
    expect(waves).toHaveLength(2);
    // Latest wave first (turn-2), then turn-1
    expect(waves[0]?.id).toBe(waveId2);
    expect(waves[0]?.checkpoint?.checkpointId).toBe('ckpt-turn-2');
    expect(waves[0]?.checkpoint?.rollbackFiles).toEqual(['src/second.ts']);

    expect(waves[1]?.id).toBe(waveId1);
    expect(waves[1]?.checkpoint?.checkpointId).toBe('ckpt-turn-1');
    expect(waves[1]?.checkpoint?.rollbackFiles).toEqual(['src/first.ts']);
  });

  it('7. waitForActiveCheckpoint resolves true when capture finishes, false on timeout, and multi-turn user_prompt_submit preserves turn-1', async () => {
    // 7a: waitForActiveCheckpoint returns true on completion and false on timeout
    const cwdWait = '/tmp/vigil-batch2-wait';
    let resolveSlow!: (value: WaveCheckpointCaptureResult | null) => void;
    const slowPort: WaveCheckpointPort = {
      capture: vi.fn(
        () =>
          new Promise<WaveCheckpointCaptureResult | null>((resolve) => {
            resolveSlow = resolve;
          }),
      ),
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: 'ok',
      })),
      undoRollback: vi.fn(async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: 'ok',
      })),
    };
    const waitTracker = new WaveCheckpointTracker({
      checkpointPort: slowPort,
      onUpdated: () => undefined,
    });
    waitTracker.ensureCheckpoint(cwdWait, 'wave:single:sess-wait:latest');

    const timedOut = await waitTracker.waitForActiveCheckpoint(cwdWait, 20);
    expect(timedOut).toBe(false);

    const waitPromise = waitTracker.waitForActiveCheckpoint(cwdWait, 1500);
    resolveSlow({
      checkpointId: 'ckpt-wait-1',
      waveId: 'wave:single:sess-wait:latest',
      cwd: cwdWait,
      repoRoot: cwdWait,
      treeSha: '6666666666666666666666666666666666666666',
      capturedAt: NOW,
    });
    expect(await waitPromise).toBe(true);
    waitTracker.stop();

    // 7b: LiveDaemon handleBeacon pre-captures turn-2 on user_prompt_submit without breaking turn-1
    //     and handleInteractionRequest waits for in-flight pre-capture before evaluating reversibility.
    const root = await makeTempDir('vigil-batch2-daemon-');
    const repoCwd = '/tmp/vigil-batch2-multiturn';
    let resolveTurn2Capture!: (value: WaveCheckpointCaptureResult | null) => void;
    let captureSeq = 0;
    const daemonPort: WaveCheckpointPort = {
      capture: vi.fn((targetCwd: string, waveId: string) => {
        captureSeq += 1;
        const seq = captureSeq;
        if (seq === 1) {
          return Promise.resolve({
            checkpointId: 'ckpt-daemon-1',
            waveId,
            cwd: targetCwd,
            repoRoot: targetCwd,
            treeSha: '7777777777777777777777777777777777777777',
            capturedAt: NOW,
          });
        }
        return new Promise<WaveCheckpointCaptureResult | null>((resolve) => {
          resolveTurn2Capture = resolve;
        });
      }),
      rollback: vi.fn(async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: req.filePaths,
        removedNewFiles: [],
        summary: 'ok',
      })),
      undoRollback: vi.fn(async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: 'ok',
      })),
    };

    const ingestion: LiveIngestionPort = {
      async start() {},
      async stop() {},
    };
    const ipc: IpcServerPort = {
      socketPath: path.join(root, 'vigil.sock'),
      async start(_handlers: IpcServerHandlers) {},
      broadcast() {},
      async stop() {},
    };
    const diagnoser: SemanticDiagnoserPort = {
      name: 'noop',
      async diagnose() {
        throw new Error('not expected');
      },
    };

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser,
      createEngine: () => new SessionEngine(),
      codexAppServerBridge: null,
      runtimeStateStore: null,
      waveCheckpoint: daemonPort,
      now: () => NOW,
    });

    try {
      // Turn 1: session_start pre-captures :latest, then turn-1 batch promotes it
      daemon.handleBeacon({
        kind: 'session_start',
        agentType: 'pi',
        sessionId: 'sess-mt',
        cwd: repoCwd,
        sessionPath: path.join(root, 'sess-mt.jsonl'),
        ts: NOW,
      });
      await vi.waitFor(() => {
        expect(daemonPort.capture).toHaveBeenCalledTimes(1);
      });

      daemon.handleBatch({
        agentType: 'pi',
        sessionId: 'sess-mt',
        cwd: repoCwd,
        sourcePath: path.join(root, 'sess-mt.jsonl'),
        events: [
          {
            kind: 'user_prompt',
            id: 'p1',
            parentId: null,
            ts: NOW + 100,
            text: 'turn 1 prompt',
          },
          {
            kind: 'action_started',
            id: 'a1',
            parentId: 'p1',
            ts: NOW + 200,
            callId: 'c1',
            tool: 'Edit',
            category: 'mutate',
            targetPath: path.join(repoCwd, 'src/a.ts'),
          },
          {
            kind: 'action_finished',
            id: 'a1-end',
            parentId: 'p1',
            ts: NOW + 300,
            callId: 'c1',
            tool: 'Edit',
            isError: false,
          },
        ],
      });
      daemon.handleBeacon({
        kind: 'agent_settled',
        agentType: 'pi',
        sessionId: 'sess-mt',
        cwd: repoCwd,
        ts: NOW + 400,
      });

      const wsAfterTurn1 = daemon.getWorkspaces().find((w) => w.cwd === repoCwd);
      expect(wsAfterTurn1?.waves[0]?.id).toBe('wave:single:sess-mt:turn-1');
      expect(wsAfterTurn1?.waves[0]?.checkpoint?.checkpointId).toBe('ckpt-daemon-1');
      expect(daemonPort.capture).toHaveBeenCalledTimes(1);

      // Turn 2: user_prompt_submit pre-captures :latest for turn 2 WITHOUT breaking turn-1
      daemon.handleBeacon({
        kind: 'user_prompt_submit',
        agentType: 'pi',
        sessionId: 'sess-mt',
        cwd: repoCwd,
        ts: NOW + 1_000,
      });
      expect(daemonPort.capture).toHaveBeenCalledTimes(2);
      const wsBeforeTurn2Batch = daemon.getWorkspaces().find((w) => w.cwd === repoCwd);
      expect(wsBeforeTurn2Batch?.waves[0]?.id).toBe('wave:single:sess-mt:turn-1');
      expect(wsBeforeTurn2Batch?.waves[0]?.checkpoint?.checkpointId).toBe('ckpt-daemon-1');

      // Turn 2 fact batch arrives -> wave:single:sess-mt:turn-2 inherits in-flight :latest
      daemon.handleBatch({
        agentType: 'pi',
        sessionId: 'sess-mt',
        cwd: repoCwd,
        sourcePath: path.join(root, 'sess-mt.jsonl'),
        events: [
          {
            kind: 'user_prompt',
            id: 'p2',
            parentId: null,
            ts: NOW + 1_100,
            text: 'turn 2 prompt',
          },
          {
            kind: 'action_started',
            id: 'a2',
            parentId: 'p2',
            ts: NOW + 1_200,
            callId: 'c2',
            tool: 'Edit',
            category: 'mutate',
            targetPath: path.join(repoCwd, 'src/b.ts'),
          },
        ],
      });
      expect(daemonPort.capture).toHaveBeenCalledTimes(2);

      // InteractionRequest arrives while turn-2 capture is still inFlight -> waits for capture
      const interactionPromise = daemon.handleInteractionRequest(
        makeInteractionRequest({
          requestId: 'req-turn2-edit',
          agentType: 'pi',
          sessionId: 'sess-mt',
          cwd: repoCwd,
          toolName: 'Edit',
          command: `${repoCwd}/src/b.ts`,
        }),
        { hasSubscribers: true },
      );

      // Should NOT have enqueued before capture resolves
      expect(daemon.getPendingInteractions()).toHaveLength(0);

      resolveTurn2Capture({
        checkpointId: 'ckpt-daemon-2',
        waveId: 'wave:single:sess-mt:latest',
        cwd: repoCwd,
        repoRoot: repoCwd,
        treeSha: '8888888888888888888888888888888888888888',
        capturedAt: NOW + 1_000,
      });

      await vi.waitFor(() => {
        expect(daemon.getPendingInteractions()).toHaveLength(1);
      });
      expect(daemon.getPendingInteractions()[0]?.brief?.reversibility).toBe(
        'reversible_snapshot',
      );
      daemon.handleInteractionResponse({ requestId: 'req-turn2-edit', action: 'allow' });
      await interactionPromise;

      const wsAfterTurn2 = daemon.getWorkspaces().find((w) => w.cwd === repoCwd);
      expect(wsAfterTurn2?.waves[0]?.id).toBe('wave:single:sess-mt:turn-2');
      expect(wsAfterTurn2?.waves[0]?.checkpoint?.checkpointId).toBe('ckpt-daemon-2');
      expect(wsAfterTurn2?.waves[1]?.id).toBe('wave:single:sess-mt:turn-1');
      expect(wsAfterTurn2?.waves[1]?.checkpoint?.checkpointId).toBe('ckpt-daemon-1');
    } finally {
      await daemon.stop();
    }
  });
});
