import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import {
  matchGlob,
  normalizePolicyPath,
  type AgentPulsePolicy,
} from '@agentpulse/policy';
import { GitWaveCheckpointAdapter } from '../../src/adapters/git-ground-truth/wave-checkpoint.js';
import { FsPolicyEvaluator } from '../../src/adapters/policy/fs-policy-loader.js';
import { evaluateForegroundDeferral } from '../../src/app/daemon/foreground-deferral.js';
import {
  evaluateFileMutationPreToolGuard,
  extractMutatedFilesFromToolInput,
} from '../../src/app/policy-pretool-guard.js';
import type { WorkWave } from '../../src/domain/types.js';
import type { ClientFocusState, InteractionRequest } from '../../src/ports/index.js';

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

  it('never defers when origin is vigil_policy_hook even without Chinese prefix', async () => {
    const req = makeInteractionRequest({
      origin: 'vigil_policy_hook',
      presentationMode: 'host_permission',
      reason: 'English policy guard: git push blocked',
    });

    const decision = await evaluateForegroundDeferral(req, agyFocus, []);
    expect(decision).toEqual({ defer: false, reason: 'explicit_policy_guard' });
  });

  it('never defers when presentationMode is policy_gate even without Chinese prefix', async () => {
    const req = makeInteractionRequest({
      origin: 'host_native_prompt',
      presentationMode: 'policy_gate',
      reason: 'Gate check without prefix',
    });

    const decision = await evaluateForegroundDeferral(req, agyFocus, []);
    expect(decision).toEqual({ defer: false, reason: 'explicit_policy_guard' });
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
