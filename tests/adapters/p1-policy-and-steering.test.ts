import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import {
  MAX_POLICY_REGEX_LENGTH,
  compilePolicyRegex,
  isSafeRegexPattern,
  matchGlob,
  normalizePolicyPath,
  parsePolicyJson,
  type AgentPulsePolicy,
} from '@agentpulse/policy';
import { GitWaveCheckpointAdapter } from '../../src/adapters/git-ground-truth/wave-checkpoint.js';
import {
  consumeHeadlessSteeringSync,
  enqueueHeadlessSteeringSync,
  peekHeadlessSteeringSync,
} from '../../src/adapters/headless-steering/fs-steering-store.js';
import { privateProjectPolicyPath } from '../../src/adapters/policy/fs-policy-loader.js';
import {
  deleteCommandGuardRuleSync,
  listPersistedPolicyRulesSync,
  persistDenyCommandRuleSync,
  upsertCommandGuardRuleSync,
} from '../../src/adapters/policy/fs-policy-writer.js';
import { handleCodexHook } from '../../src/app/codex-hook.js';
import type { BeaconEvent } from '../../src/domain/types.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDirSync(prefix = 'vigil-p1-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeTempDir(prefix = 'vigil-p1-'): Promise<string> {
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

async function initGitRepo(repoDir: string): Promise<void> {
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFile(path.join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf8');
  await writeFile(path.join(repoDir, 'b.ts'), 'export const b = 2;\n', 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

// ============================================================================
// P1-13A: FsPolicyWriter preserves 'allow' rules & never overwrites corrupted files
// ============================================================================

describe('P1-13A: FsPolicyWriter preserves allow rules, extra fields, and corrupted files', () => {
  it('preserves existing allow/confirm/deny rules and unrelated fields across persist/upsert/delete', () => {
    const baseDir = makeTempDirSync();
    const homeDir = path.join(baseDir, 'home');
    const vigilRoot = path.join(baseDir, 'vigil');
    const projectDir = path.join(baseDir, 'repo');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(vigilRoot, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const policyPath = privateProjectPolicyPath(projectDir, { homeDir, vigilRoot });
    mkdirSync(path.dirname(policyPath), { recursive: true });

    const initialDoc = {
      version: 1,
      customMetadata: { owner: 'qa-team', note: 'preserve-me' },
      rules: [{ legacyKey: 'keep-unrelated-rules-array' }],
      commandGuards: [
        {
          id: 'allow-vitest',
          pattern: '^npx\\s+vitest\\s+run$',
          action: 'allow',
          reason: 'Safe unit tests allowed',
          customTag: 'ci-safe',
        },
        {
          id: 'confirm-deploy',
          pattern: '\\bdeploy\\b',
          action: 'confirm',
          reason: 'Deploy requires confirmation',
        },
      ],
      codeRules: [
        {
          id: 'no-eval',
          files: ['src/**'],
          forbidPattern: '\\beval\\(',
          severity: 'red',
          reason: 'No eval',
        },
      ],
      deliveryContracts: [],
    };
    writeFileSync(policyPath, JSON.stringify(initialDoc, null, 2), 'utf8');

    // 1) persistDenyCommandRuleSync must preserve allow rule & unrelated fields
    const persistRes = persistDenyCommandRuleSync({
      cwd: projectDir,
      pattern: 'rm\\s+-rf\\s+/',
      reason: 'Block root delete',
      homeDir,
      vigilRoot,
    });
    expect(persistRes.ok).toBe(true);

    const afterPersist = JSON.parse(readFileSync(policyPath, 'utf8')) as {
      customMetadata?: { owner: string; note: string };
      rules?: Array<{ legacyKey: string }>;
      commandGuards: Array<Record<string, unknown>>;
      codeRules: unknown[];
    };
    expect(afterPersist.customMetadata).toEqual({ owner: 'qa-team', note: 'preserve-me' });
    expect(afterPersist.rules).toEqual([{ legacyKey: 'keep-unrelated-rules-array' }]);
    expect(afterPersist.codeRules).toHaveLength(1);
    expect(afterPersist.commandGuards).toHaveLength(3);
    expect(afterPersist.commandGuards[0]).toMatchObject({
      id: 'allow-vitest',
      action: 'allow',
      customTag: 'ci-safe',
    });
    expect(afterPersist.commandGuards[1]).toMatchObject({
      id: 'confirm-deploy',
      action: 'confirm',
    });

    // 2) upsertCommandGuardRuleSync updates confirm rule while keeping allow rule & customTag
    const upsertRes = upsertCommandGuardRuleSync({
      scope: 'private_project',
      cwd: projectDir,
      ruleId: 'confirm-deploy',
      pattern: '\\bdeploy\\s+--prod\\b',
      action: 'deny',
      reason: 'Prod deploy blocked',
      homeDir,
      vigilRoot,
    });
    expect(upsertRes.ok).toBe(true);

    const listed = listPersistedPolicyRulesSync([{ cwd: projectDir }], { homeDir, vigilRoot });
    expect(listed.rules.find((r) => r.id === 'allow-vitest')?.action).toBe('allow');
    expect(listed.rules.find((r) => r.id === 'confirm-deploy')?.action).toBe('deny');

    // 3) deleteCommandGuardRuleSync removes target rule while keeping allow rule & unrelated fields
    const delRes = deleteCommandGuardRuleSync({
      filePath: policyPath,
      ruleId: persistRes.ruleId,
      homeDir,
      vigilRoot,
    });
    expect(delRes.ok).toBe(true);

    const afterDelete = JSON.parse(readFileSync(policyPath, 'utf8')) as {
      customMetadata?: { owner: string };
      commandGuards: Array<Record<string, unknown>>;
    };
    expect(afterDelete.customMetadata?.owner).toBe('qa-team');
    expect(afterDelete.commandGuards.find((r) => r['id'] === 'allow-vitest')).toMatchObject({
      action: 'allow',
      customTag: 'ci-safe',
    });
  });

  it('refuses to overwrite corrupted, non-object, or oversized rules.json files', () => {
    const baseDir = makeTempDirSync();
    const homeDir = path.join(baseDir, 'home');
    const vigilRoot = path.join(baseDir, 'vigil');
    const projectDir = path.join(baseDir, 'repo');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(vigilRoot, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const policyPath = privateProjectPolicyPath(projectDir, { homeDir, vigilRoot });
    mkdirSync(path.dirname(policyPath), { recursive: true });

    const corruptedRaw = '{ "commandGuards": [ { "id": "precious-rule"  INVALID JSON ';
    writeFileSync(policyPath, corruptedRaw, 'utf8');

    const persistErr = persistDenyCommandRuleSync({
      cwd: projectDir,
      pattern: 'git\\s+push',
      reason: 'No push',
      homeDir,
      vigilRoot,
    });
    expect(persistErr.ok).toBe(false);
    expect(persistErr.error).toBeTruthy();
    expect(readFileSync(policyPath, 'utf8')).toBe(corruptedRaw);

    const upsertErr = upsertCommandGuardRuleSync({
      scope: 'private_project',
      cwd: projectDir,
      pattern: 'git\\s+push',
      action: 'deny',
      reason: 'No push',
      homeDir,
      vigilRoot,
    });
    expect(upsertErr.ok).toBe(false);
    expect(upsertErr.error).toBeTruthy();
    expect(readFileSync(policyPath, 'utf8')).toBe(corruptedRaw);

    const deleteErr = deleteCommandGuardRuleSync({
      filePath: policyPath,
      ruleId: 'precious-rule',
      homeDir,
      vigilRoot,
    });
    expect(deleteErr.ok).toBe(false);
    expect(readFileSync(policyPath, 'utf8')).toBe(corruptedRaw);

    // Oversized file (> 256 KB) must also not be overwritten
    const oversizedRaw = JSON.stringify({
      commandGuards: [{ id: 'huge', pattern: 'x'.repeat(270 * 1024), action: 'allow', reason: 'r' }],
    });
    writeFileSync(policyPath, oversizedRaw, 'utf8');
    const oversizedErr = persistDenyCommandRuleSync({
      cwd: projectDir,
      pattern: 'sudo',
      reason: 'No sudo',
      homeDir,
      vigilRoot,
    });
    expect(oversizedErr.ok).toBe(false);
    expect(readFileSync(policyPath, 'utf8')).toBe(oversizedRaw);
  });
});

// ============================================================================
// P1-13B: GitWaveCheckpointAdapter locking & orphan ref cleanup
// ============================================================================

describe('P1-13B: GitWaveCheckpointAdapter locks full critical section & cleans up orphan refs', () => {
  it('cleans up orphan safety ref when rollback fails mid-way (TREE_INSPECT_FAILED)', async () => {
    const repoDir = await makeTempDir('vigil-p1-ckpt-');
    const metaDir = await makeTempDir('vigil-p1-meta-');
    await initGitRepo(repoDir);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const captured = await adapter.capture(repoDir, 'wave-1');
    expect(captured).not.toBeNull();

    // Corrupt stored treeSha in metadata and instantiate fresh adapter to trigger TREE_INSPECT_FAILED
    const metaFiles = (await execFileAsync('ls', [metaDir])).stdout.trim().split('\n');
    expect(metaFiles).toHaveLength(1);
    const metaPath = path.join(metaDir, metaFiles[0]!);
    const metaObj = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      records: Array<{ treeSha: string }>;
    };
    metaObj.records[0]!.treeSha = '0'.repeat(40);
    await writeFile(metaPath, JSON.stringify(metaObj, null, 2), 'utf8');

    const freshAdapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const rb = await freshAdapter.rollback({
      checkpointId: captured!.checkpointId,
      cwd: repoDir,
      filePaths: ['a.ts'],
    });
    expect(rb.ok).toBe(false);
    expect(rb.error).toBe('TREE_INSPECT_FAILED');

    // Only the original baseline ref should remain; no safety-* orphan ref may leak
    const refsOut = (await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])).trim();
    expect(refsOut).toMatch(new RegExp(`^refs/vigil/checkpoints/[0-9a-f]{16}/${captured!.checkpointId}$`));
  });

  it('cleans up orphan checkpoint ref if capture fails during metadata persistence', async () => {
    const repoDir = await makeTempDir('vigil-p1-ckpt-cap-');
    const blockerParent = await makeTempDir('vigil-p1-blocker-');
    await initGitRepo(repoDir);

    // Make metadataDir path point to a regular file so mkdir(metadataDir) throws
    const invalidMetaDir = path.join(blockerParent, 'not-a-dir');
    await writeFile(invalidMetaDir, 'blocking file', 'utf8');

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: invalidMetaDir });
    await expect(adapter.capture(repoDir, 'wave-fail')).rejects.toThrow();

    const refsOut = (await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/vigil/checkpoints'])).trim();
    expect(refsOut).toBe('');
  });

  it('serializes concurrent capture and rollback operations cleanly without index or metadata corruption', async () => {
    const repoDir = await makeTempDir('vigil-p1-ckpt-conc-');
    const metaDir = await makeTempDir('vigil-p1-meta-conc-');
    await initGitRepo(repoDir);

    const adapter = new GitWaveCheckpointAdapter({ metadataDir: metaDir });
    const baseline = await adapter.capture(repoDir, 'wave-base');
    expect(baseline).not.toBeNull();

    await writeFile(path.join(repoDir, 'a.ts'), 'export const a = 2;\n', 'utf8');

    // Run concurrent captures and a rollback on the same repo
    const [cap1, rb, cap2] = await Promise.all([
      adapter.capture(repoDir, 'wave-c1'),
      adapter.rollback({
        checkpointId: baseline!.checkpointId,
        cwd: repoDir,
        filePaths: ['a.ts'],
      }),
      adapter.capture(repoDir, 'wave-c2'),
    ]);

    expect(cap1).not.toBeNull();
    expect(rb.ok).toBe(true);
    expect(cap2).not.toBeNull();
    expect(readFileSync(path.join(repoDir, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
  });
});

// ============================================================================
// P1-14: fs-steering-store atomic claim, unknown session guard, hard_brake priority
// ============================================================================

describe('P1-14: fs-steering-store atomic claim, unknown rejection, and hard_brake priority', () => {
  const cwd = '/Users/dev/multica_workspaces/ws-1/task-1/workdir';

  it('rejects empty or "unknown" sessionId from consuming targeted or wildcard steering', () => {
    const dir = makeTempDirSync('vigil-p1-steer-');

    // Targeted directive
    const targeted = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-real-123',
      mode: 'hard_brake',
      message: 'Stop immediately',
      nowMs: 1_000,
      steeringDir: dir,
    });

    expect(
      consumeHeadlessSteeringSync(cwd, { sessionId: 'unknown', nowMs: 1_100, steeringDir: dir }),
    ).toBeUndefined();
    expect(
      consumeHeadlessSteeringSync(cwd, { sessionId: '', nowMs: 1_100, steeringDir: dir }),
    ).toBeUndefined();
    expect(
      consumeHeadlessSteeringSync(cwd, { sessionId: '   ', nowMs: 1_100, steeringDir: dir }),
    ).toBeUndefined();
    // Missing sessionId must also NOT consume targeted directive
    expect(
      consumeHeadlessSteeringSync(cwd, { nowMs: 1_100, steeringDir: dir }),
    ).toBeUndefined();

    // Real session can still consume it
    const consumed = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-real-123',
      nowMs: 1_200,
      steeringDir: dir,
    });
    expect(consumed?.id).toBe(targeted.id);

    // Wildcard directive: explicit 'unknown' or '' must STILL be rejected
    const wildcard = enqueueHeadlessSteeringSync({
      cwd,
      mode: 'soft_inject',
      message: 'Check unit tests',
      nowMs: 2_000,
      steeringDir: dir,
    });
    expect(
      consumeHeadlessSteeringSync(cwd, { sessionId: 'unknown', nowMs: 2_100, steeringDir: dir }),
    ).toBeUndefined();
    expect(
      consumeHeadlessSteeringSync(cwd, { sessionId: '', nowMs: 2_100, steeringDir: dir }),
    ).toBeUndefined();

    // Still intact for real session
    expect(peekHeadlessSteeringSync(cwd, { nowMs: 2_200, steeringDir: dir })?.id).toBe(wildcard.id);
    const consumedWildcard = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-any-real',
      nowMs: 2_200,
      steeringDir: dir,
    });
    expect(consumedWildcard?.id).toBe(wildcard.id);
  });

  it('never drops hard_brake when soft_inject arrives concurrently (both orderings)', () => {
    const dir = makeTempDirSync('vigil-p1-brake-');

    // Case 1: hard_brake enqueued first, soft_inject arrives afterwards
    const brake1 = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-1',
      mode: 'hard_brake',
      message: 'HALT NOW',
      nowMs: 1_000,
      steeringDir: dir,
    });
    const soft1 = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-1',
      mode: 'soft_inject',
      message: 'Also clean up imports',
      nowMs: 1_001,
      steeringDir: dir,
    });

    expect(peekHeadlessSteeringSync(cwd, { sessionId: 'sess-1', nowMs: 1_002, steeringDir: dir })?.id).toBe(brake1.id);

    const firstOut = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-1',
      nowMs: 1_003,
      steeringDir: dir,
    });
    expect(firstOut?.id).toBe(brake1.id);
    expect(firstOut?.mode).toBe('hard_brake');

    const secondOut = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-1',
      nowMs: 1_004,
      steeringDir: dir,
    });
    expect(secondOut?.id).toBe(soft1.id);
    expect(secondOut?.mode).toBe('soft_inject');

    // Case 2: soft_inject enqueued first, hard_brake arrives afterwards
    const soft2 = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-1',
      mode: 'soft_inject',
      message: 'Prefer pure helpers',
      nowMs: 2_000,
      steeringDir: dir,
    });
    const brake2 = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-1',
      mode: 'hard_brake',
      message: 'ABORT DEPLOY',
      nowMs: 2_001,
      steeringDir: dir,
    });

    const outA = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-1',
      nowMs: 2_002,
      steeringDir: dir,
    });
    expect(outA?.id).toBe(brake2.id);
    expect(outA?.mode).toBe('hard_brake');

    const outB = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-1',
      nowMs: 2_003,
      steeringDir: dir,
    });
    expect(outB?.id).toBe(soft2.id);
    expect(outB?.mode).toBe('soft_inject');
  });

  it('atomic consumption allows only a single winner across multiple attempts', () => {
    const dir = makeTempDirSync('vigil-p1-atomic-');
    const item = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-atomic',
      mode: 'soft_inject',
      message: 'Single consumption only',
      nowMs: 5_000,
      steeringDir: dir,
    });

    const results = [
      consumeHeadlessSteeringSync(cwd, { sessionId: 'sess-atomic', nowMs: 5_001, steeringDir: dir }),
      consumeHeadlessSteeringSync(cwd, { sessionId: 'sess-atomic', nowMs: 5_001, steeringDir: dir }),
      consumeHeadlessSteeringSync(cwd, { sessionId: 'sess-atomic', nowMs: 5_001, steeringDir: dir }),
    ].filter((r) => r !== undefined);

    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe(item.id);
  });

  it('persists and consumes steering attachments, caps at 8, defaults empty message, and appends path hints', () => {
    const dir = makeTempDirSync('vigil-p1-att-');
    const rawAttachments = [
      '  /tmp/img-1.png  ',
      '/tmp/img-1.png',
      '',
      '   ',
      '/tmp/img-2.jpg',
      '/tmp/img-3.png',
      '/tmp/img-4.png',
      '/tmp/img-5.png',
      '/tmp/img-6.png',
      '/tmp/img-7.png',
      '/tmp/img-8.png',
      '/tmp/img-9.png',
    ];

    const enqueued = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-img-only',
      mode: 'soft_inject',
      message: '   ',
      attachments: rawAttachments,
      nowMs: 6_000,
      steeringDir: dir,
    });

    expect(enqueued.message).toBe('（见附图）');
    expect(peekHeadlessSteeringSync(cwd, { sessionId: 'sess-img-only', nowMs: 6_050, steeringDir: dir })?.message).toBe(
      '（见附图）',
    );

    const consumed = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-img-only',
      nowMs: 6_100,
      steeringDir: dir,
    });
    expect(consumed).toBeDefined();
    expect(consumed?.message).toBe('（见附图）');
    expect(consumed?.attachments).toEqual([
      '/tmp/img-1.png',
      '/tmp/img-2.jpg',
      '/tmp/img-3.png',
      '/tmp/img-4.png',
      '/tmp/img-5.png',
      '/tmp/img-6.png',
      '/tmp/img-7.png',
      '/tmp/img-8.png',
    ]);
    expect(consumed?.formattedHookMessage).toContain('（见附图）');
    expect(consumed?.formattedHookMessage).toContain('[用户附图路径（可用读图工具查看）：');
    expect(consumed?.formattedHookMessage).toContain('- /tmp/img-1.png');
    expect(consumed?.formattedHookMessage).toContain('- /tmp/img-8.png');
    expect(consumed?.formattedHookMessage).not.toContain('/tmp/img-9.png');
  });

  it('uses generic attachment wording for non-image and mixed steering attachments', () => {
    const dir = makeTempDirSync('vigil-p1-att-nonimg-');

    const nonImgEnqueued = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-file-only',
      mode: 'soft_inject',
      message: '   ',
      attachments: ['/tmp/trace.log', '/tmp/spec.ts'],
      nowMs: 7_000,
      steeringDir: dir,
    });
    expect(nonImgEnqueued.message).toBe('（见附件）');
    expect(
      peekHeadlessSteeringSync(cwd, { sessionId: 'sess-file-only', nowMs: 7_050, steeringDir: dir })
        ?.message,
    ).toBe('（见附件）');

    const nonImgConsumed = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-file-only',
      nowMs: 7_100,
      steeringDir: dir,
    });
    expect(nonImgConsumed?.message).toBe('（见附件）');
    expect(nonImgConsumed?.formattedHookMessage).toContain('（见附件）');
    expect(nonImgConsumed?.formattedHookMessage).toContain('[用户附件路径（请直接读取/查看）：');
    expect(nonImgConsumed?.formattedHookMessage).not.toContain('[用户附图路径');
    expect(nonImgConsumed?.formattedHookMessage).toContain('- /tmp/trace.log');
    expect(nonImgConsumed?.formattedHookMessage).toContain('- /tmp/spec.ts');

    const mixedEnqueued = enqueueHeadlessSteeringSync({
      cwd,
      sessionId: 'sess-mixed',
      mode: 'hard_brake',
      message: '',
      attachments: ['/tmp/shot.PNG', '/tmp/error.log'],
      nowMs: 7_200,
      steeringDir: dir,
    });
    expect(mixedEnqueued.message).toBe('（见附件）');
    const mixedConsumed = consumeHeadlessSteeringSync(cwd, {
      sessionId: 'sess-mixed',
      nowMs: 7_250,
      steeringDir: dir,
    });
    expect(mixedConsumed?.message).toBe('（见附件）');
    expect(mixedConsumed?.formattedHookMessage).toContain('（见附件）');
    expect(mixedConsumed?.formattedHookMessage).toContain('[用户附件路径（请直接读取/查看）：');
    expect(mixedConsumed?.formattedHookMessage).not.toContain('[用户附图路径');
    expect(mixedConsumed?.formattedHookMessage).toContain('- /tmp/shot.PNG');
    expect(mixedConsumed?.formattedHookMessage).toContain('- /tmp/error.log');
  });
});

// ============================================================================
// P1-17: Policy ReDoS guard, compile cache & brace-expansion cap
// ============================================================================

describe('P1-17: Policy parser ReDoS guard, cache & glob brace expansion cap', () => {
  it('rejects catastrophic ReDoS and oversized patterns while allowing legitimate rules', () => {
    const dangerousPatterns = [
      '(a+)+',
      '(a*)*',
      '(a+)*',
      '(a|aa)+',
      '([^x]+)+',
      '((a+)b)+',
      '(a?)+',
      '(\\w|\\d)+',
      '(a{2,})+',
      'a'.repeat(MAX_POLICY_REGEX_LENGTH + 1),
    ];

    for (const pat of dangerousPatterns) {
      expect(isSafeRegexPattern(pat)).toBe(false);
      expect(compilePolicyRegex(pat)).toBeUndefined();
    }

    const safePatterns = [
      '\\bgit\\s+push\\s+--force\\b',
      '\\bstatic\\s+(?:class|enum)\\b',
      "from ['\"]node:fs['\"]",
      '(?:foo|bar)+',
    ];
    for (const pat of safePatterns) {
      expect(isSafeRegexPattern(pat)).toBe(true);
      expect(compilePolicyRegex(pat)).toBeInstanceOf(RegExp);
    }

    const parsed = parsePolicyJson(
      JSON.stringify({
        commandGuards: [
          { id: 'redos', pattern: '(a+)+', action: 'deny', reason: 'bad' },
          { id: 'safe', pattern: '\\brm\\s+-rf\\b', action: 'deny', reason: 'good' },
        ],
      }),
    );
    expect(parsed.commandGuards.map((r) => r.id)).toEqual(['safe']);
  });

  it('caches compiled RegExp instances in a bounded 512-entry cache', () => {
    const p1 = 'p1-cache-unique-token-0001';
    const r1 = compilePolicyRegex(p1);
    const r2 = compilePolicyRegex(p1);
    expect(r1).toBeDefined();
    expect(r1).toBe(r2);

    // Insert 520 distinct patterns to force eviction of oldest entries
    for (let i = 0; i < 520; i += 1) {
      compilePolicyRegex(`p1-evict-test-${i}`);
    }
    const r3 = compilePolicyRegex(p1);
    expect(r3).toBeDefined();
    expect(r3).not.toBe(r1);
  });

  it('caps glob brace expansion combinatorial bombs and preserves P0-6 normalizePolicyPath', () => {
    expect(normalizePolicyPath('./src/../packages/policy//src/glob.ts')).toBe(
      'packages/policy/src/glob.ts',
    );
    expect(matchGlob('src/domain/a.tsx', 'src/{app,domain}/**/*.{ts,tsx}')).toBe(true);
    expect(matchGlob('src/other/a.tsx', 'src/{app,domain}/**/*.{ts,tsx}')).toBe(false);

    // Pathological combinatorial bomb: 2^12 = 4096 > 64 -> safely rejected in < 50ms
    const bomb = '{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}{s,t}{u,v}{w,x}';
    const started = performance.now();
    expect(matchGlob('acegikmoqsuw', bomb)).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);

    // Single brace > 64 branches -> safely rejected
    const wideBrace = `{${Array.from({ length: 65 }, (_, i) => `k${i}`).join(',')}}`;
    expect(matchGlob('k0', wideBrace)).toBe(false);

    // Warm glob cache across > 512 patterns without error
    for (let i = 0; i < 520; i += 1) {
      expect(matchGlob(`src/f${i}.ts`, `src/f${i}.{ts,js}`)).toBe(true);
    }
  });
});

// ============================================================================
// P1-15: Codex Hook JSON-stringified tool_input & guaranteed ui_prompt_end
// ============================================================================

describe('P1-15: handleCodexHook parses stringified tool_input and always emits ui_prompt_end', () => {
  it('parses JSON-stringified tool_input for command guards and file mutation guards', async () => {
    const dir = makeTempDirSync('vigil-p1-codex-');
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'deny-force-push',
          pattern: '\\bgit\\s+push\\s+--force\\b',
          action: 'deny',
          reason: 'Force push blocked',
        },
      ],
      codeRules: [
        {
          id: 'no-fs-in-domain',
          files: ['src/domain/**'],
          forbidPattern: 'node:fs',
          severity: 'red',
          reason: 'Domain must be pure',
        },
      ],
      deliveryContracts: [],
    };

    const beacons: BeaconEvent[] = [];
    const cmdRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-str-1',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: JSON.stringify({ command: ['zsh', '-lc', 'git push --force origin main'] }),
      },
      {
        homeDir: dir,
        codexRoot: path.join(dir, '.codex'),
        policy,
        sendBeacon: async (ev) => {
          beacons.push(ev);
          return true;
        },
      },
    );

    expect(cmdRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '【仓库安全拦截】Force push blocked',
      },
    });
    // P1-16: locally denied PreToolUse must not emit a ghost tool_start beacon
    expect(beacons).toHaveLength(0);

    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-str-allowed',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: JSON.stringify({ command: ['zsh', '-lc', 'git status'] }),
      },
      {
        homeDir: dir,
        codexRoot: path.join(dir, '.codex'),
        policy,
        sendBeacon: async (ev) => {
          beacons.push(ev);
          return true;
        },
      },
    );
    expect(beacons[0]?.commandSnippet).toContain('git status');

    const fileRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-str-2',
        cwd: dir,
        tool_name: 'write_file',
        tool_input: JSON.stringify({
          file_path: 'src/domain/pure.ts',
          content: "import { readFileSync } from 'node:fs';\n",
        }),
      },
      {
        homeDir: dir,
        codexRoot: path.join(dir, '.codex'),
        policy,
        sendBeacon: async () => true,
      },
    );
    expect(fileRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
      },
    });
  });

  it('always emits ui_prompt_end on PermissionRequest fallback_native and IPC rejection', async () => {
    const dir = makeTempDirSync('vigil-p1-codex-ui-');
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };

    // 1) fallback_native response on PermissionRequest
    const fallbackBeacons: BeaconEvent[] = [];
    const fbRes = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'codex-ui-1',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: 'npm publish' },
      },
      {
        homeDir: dir,
        codexRoot: path.join(dir, '.codex'),
        policy: emptyPolicy,
        sendBeacon: async (ev) => {
          fallbackBeacons.push(ev);
          return true;
        },
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'fallback_native',
        }),
      },
    );
    expect(fbRes).toEqual({});
    expect(fallbackBeacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'ui_prompt_end']);

    // 2) IPC rejection/error during PermissionRequest
    const errBeacons: BeaconEvent[] = [];
    const errRes = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'codex-ui-2',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: 'npm publish' },
      },
      {
        homeDir: dir,
        codexRoot: path.join(dir, '.codex'),
        policy: emptyPolicy,
        sendBeacon: async (ev) => {
          errBeacons.push(ev);
          return true;
        },
        requestInteraction: async () => {
          throw new Error('IPC socket disconnected');
        },
      },
    );
    expect(errRes).toEqual({});
    expect(errBeacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'ui_prompt_end']);

    // 3) request_user_input question flow rejecting/falling back
    const qBeacons: BeaconEvent[] = [];
    const qRes = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'codex-ui-3',
        cwd: dir,
        tool_name: 'request_user_input',
        tool_input: {
          questions: [
            {
              id: 'q1',
              question: 'Proceed?',
              options: [{ label: 'Yes' }, { label: 'No' }],
            },
          ],
        },
      },
      {
        homeDir: dir,
        codexRoot: path.join(dir, '.codex'),
        policy: emptyPolicy,
        sendBeacon: async (ev) => {
          qBeacons.push(ev);
          return true;
        },
        requestInteraction: async () => {
          throw new Error('Timeout');
        },
      },
    );
    expect(qRes).toEqual({});
    expect(qBeacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'ui_prompt_end']);
  });
});
