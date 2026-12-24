import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { loadMergedPolicySync } from '../../src/adapters/policy/fs-policy-loader.js';
import {
  listPersistedPolicyRulesSync,
  upsertCodeRuleSync,
  upsertCommandGuardRuleSync,
  upsertDeliveryContractRuleSync,
} from '../../src/adapters/policy/fs-policy-writer.js';
import { createPolicyIpcHandlers } from '../../src/app/daemon/policy-ipc-handlers.js';
import type { IpcServerMessage } from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-policy-exclude-ipc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createGitRepo(repoDir: string): string {
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  return realpathSync(repoDir);
}

function createGitWorktree(mainRepoDir: string, worktreeDir: string): string {
  const wtAdminDir = join(mainRepoDir, '.git', 'worktrees', 'wt-a');
  mkdirSync(wtAdminDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  writeFileSync(join(wtAdminDir, 'commondir'), '../..\n', 'utf8');
  writeFileSync(join(worktreeDir, '.git'), `gitdir: ${wtAdminDir}\n`, 'utf8');
  return realpathSync(worktreeDir);
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

async function waitFor<T>(
  check: () => T | undefined,
  label: string,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('fs-policy-writer excludeProjects persistence', () => {
  it('supports create, preserve on undefined, clear on [], and strip on private_project for all 3 rule types', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const vigilRoot = join(homeDir, '.vigil');
    mkdirSync(homeDir, { recursive: true });

    const repoA = createGitRepo(join(root, 'repo-a'));
    const repoB = createGitRepo(join(root, 'repo-b'));
    const rootOpts = { homeDir, vigilRoot };

    // ---------- 1. Command Guard ----------
    const cmdCreate = upsertCommandGuardRuleSync({
      scope: 'global',
      pattern: 'git\\s+push',
      action: 'confirm',
      reason: 'push 需要确认',
      excludeProjects: [`  ${repoA}/  `, repoA, '', `${repoB}/`],
      ...rootOpts,
    });
    expect(cmdCreate.ok).toBe(true);

    let rawDoc = readJson(cmdCreate.filePath);
    let rawCmd = (rawDoc['commandGuards'] as Array<Record<string, unknown>>)[0]!;
    expect(rawCmd['excludeProjects']).toEqual([repoA, repoB]);

    let listed = listPersistedPolicyRulesSync([{ cwd: repoA }, { cwd: repoB }], rootOpts);
    expect(listed.rules[0]?.excludeProjects).toEqual([repoA, repoB]);

    // Toggle enabled=false with excludeProjects omitted -> MUST preserve
    const cmdToggle = upsertCommandGuardRuleSync({
      scope: 'global',
      ruleId: cmdCreate.ruleId,
      pattern: 'git\\s+push',
      action: 'confirm',
      reason: 'push 需要确认',
      enabled: false,
      ...rootOpts,
    });
    expect(cmdToggle.ok).toBe(true);
    rawDoc = readJson(cmdCreate.filePath);
    rawCmd = (rawDoc['commandGuards'] as Array<Record<string, unknown>>)[0]!;
    expect(rawCmd['enabled']).toBe(false);
    expect(rawCmd['excludeProjects']).toEqual([repoA, repoB]);

    // Same-match update (no ruleId) with excludeProjects omitted -> MUST preserve
    const cmdSameMatch = upsertCommandGuardRuleSync({
      scope: 'global',
      pattern: 'git\\s+push',
      action: 'confirm',
      reason: 'push 需要确认（更新）',
      enabled: true,
      ...rootOpts,
    });
    expect(cmdSameMatch.ok).toBe(true);
    expect(cmdSameMatch.ruleId).toBe(cmdCreate.ruleId);
    rawDoc = readJson(cmdCreate.filePath);
    rawCmd = (rawDoc['commandGuards'] as Array<Record<string, unknown>>)[0]!;
    expect(rawCmd['excludeProjects']).toEqual([repoA, repoB]);

    // Explicit empty array -> MUST clear & omit key
    const cmdClear = upsertCommandGuardRuleSync({
      scope: 'global',
      ruleId: cmdCreate.ruleId,
      pattern: 'git\\s+push',
      action: 'confirm',
      reason: 'push 需要确认',
      excludeProjects: [],
      ...rootOpts,
    });
    expect(cmdClear.ok).toBe(true);
    rawDoc = readJson(cmdCreate.filePath);
    rawCmd = (rawDoc['commandGuards'] as Array<Record<string, unknown>>)[0]!;
    expect('excludeProjects' in rawCmd).toBe(false);
    listed = listPersistedPolicyRulesSync([{ cwd: repoA }], rootOpts);
    expect(listed.rules[0]?.excludeProjects).toBeUndefined();

    // private_project MUST strip excludeProjects
    const cmdPrivate = upsertCommandGuardRuleSync({
      scope: 'private_project',
      cwd: repoA,
      pattern: 'rm\\s+-rf',
      action: 'deny',
      reason: '禁止删库',
      excludeProjects: [repoB],
      ...rootOpts,
    });
    expect(cmdPrivate.ok).toBe(true);
    const privDoc = readJson(cmdPrivate.filePath);
    const privCmd = (privDoc['commandGuards'] as Array<Record<string, unknown>>)[0]!;
    expect('excludeProjects' in privCmd).toBe(false);

    // ---------- 2. Code Rule ----------
    const codeCreate = upsertCodeRuleSync({
      scope: 'global',
      files: ['src/**/*.ts'],
      forbidPattern: 'console\\.log',
      severity: 'amber',
      reason: '禁止 console.log',
      excludeProjects: [`${repoA}/`, repoA],
      ...rootOpts,
    });
    expect(codeCreate.ok).toBe(true);

    rawDoc = readJson(codeCreate.filePath);
    let rawCode = (rawDoc['codeRules'] as Array<Record<string, unknown>>)[0]!;
    expect(rawCode['excludeProjects']).toEqual([repoA]);
    listed = listPersistedPolicyRulesSync([{ cwd: repoA }], rootOpts);
    expect(listed.codeRules[0]?.excludeProjects).toEqual([repoA]);

    // Toggle enabled with excludeProjects omitted -> MUST preserve
    expect(
      upsertCodeRuleSync({
        scope: 'global',
        ruleId: codeCreate.ruleId,
        files: ['src/**/*.ts'],
        forbidPattern: 'console\\.log',
        severity: 'amber',
        reason: '禁止 console.log',
        enabled: false,
        ...rootOpts,
      }).ok,
    ).toBe(true);
    rawDoc = readJson(codeCreate.filePath);
    rawCode = (rawDoc['codeRules'] as Array<Record<string, unknown>>)[0]!;
    expect(rawCode['enabled']).toBe(false);
    expect(rawCode['excludeProjects']).toEqual([repoA]);

    // Explicit empty array -> MUST clear & omit key
    expect(
      upsertCodeRuleSync({
        scope: 'global',
        ruleId: codeCreate.ruleId,
        files: ['src/**/*.ts'],
        forbidPattern: 'console\\.log',
        severity: 'amber',
        reason: '禁止 console.log',
        excludeProjects: [],
        ...rootOpts,
      }).ok,
    ).toBe(true);
    rawDoc = readJson(codeCreate.filePath);
    rawCode = (rawDoc['codeRules'] as Array<Record<string, unknown>>)[0]!;
    expect('excludeProjects' in rawCode).toBe(false);
    listed = listPersistedPolicyRulesSync([{ cwd: repoA }], rootOpts);
    expect(listed.codeRules[0]?.excludeProjects).toBeUndefined();

    // private_project MUST strip excludeProjects
    const codePrivate = upsertCodeRuleSync({
      scope: 'private_project',
      cwd: repoA,
      files: ['src/**/*.ts'],
      protectPath: true,
      severity: 'red',
      reason: '保护目录',
      excludeProjects: [repoB],
      ...rootOpts,
    });
    expect(codePrivate.ok).toBe(true);
    const privCode = (
      readJson(codePrivate.filePath)['codeRules'] as Array<Record<string, unknown>>
    )[0]!;
    expect('excludeProjects' in privCode).toBe(false);

    // ---------- 3. Delivery Contract ----------
    const contractCreate = upsertDeliveryContractRuleSync({
      scope: 'global',
      whenModified: ['src/**/*.ts'],
      requireVerify: ['vitest'],
      label: '单测校验',
      verifyHint: '请先运行 vitest',
      excludeProjects: [`${repoB}/`],
      ...rootOpts,
    });
    expect(contractCreate.ok).toBe(true);

    rawDoc = readJson(contractCreate.filePath);
    let rawContract = (rawDoc['deliveryContracts'] as Array<Record<string, unknown>>)[0]!;
    expect(rawContract['excludeProjects']).toEqual([repoB]);
    listed = listPersistedPolicyRulesSync([{ cwd: repoB }], rootOpts);
    expect(listed.deliveryContracts[0]?.excludeProjects).toEqual([repoB]);

    // Toggle enabled with excludeProjects omitted -> MUST preserve
    expect(
      upsertDeliveryContractRuleSync({
        scope: 'global',
        ruleId: contractCreate.ruleId,
        whenModified: ['src/**/*.ts'],
        requireVerify: ['vitest'],
        label: '单测校验',
        verifyHint: '请先运行 vitest',
        enabled: false,
        ...rootOpts,
      }).ok,
    ).toBe(true);
    rawDoc = readJson(contractCreate.filePath);
    rawContract = (rawDoc['deliveryContracts'] as Array<Record<string, unknown>>)[0]!;
    expect(rawContract['enabled']).toBe(false);
    expect(rawContract['excludeProjects']).toEqual([repoB]);

    // Explicit empty array -> MUST clear & omit key
    expect(
      upsertDeliveryContractRuleSync({
        scope: 'global',
        ruleId: contractCreate.ruleId,
        whenModified: ['src/**/*.ts'],
        requireVerify: ['vitest'],
        label: '单测校验',
        verifyHint: '请先运行 vitest',
        excludeProjects: [],
        ...rootOpts,
      }).ok,
    ).toBe(true);
    rawDoc = readJson(contractCreate.filePath);
    rawContract = (rawDoc['deliveryContracts'] as Array<Record<string, unknown>>)[0]!;
    expect('excludeProjects' in rawContract).toBe(false);
    listed = listPersistedPolicyRulesSync([{ cwd: repoB }], rootOpts);
    expect(listed.deliveryContracts[0]?.excludeProjects).toBeUndefined();

    // private_project MUST strip excludeProjects
    const contractPrivate = upsertDeliveryContractRuleSync({
      scope: 'private_project',
      cwd: repoA,
      whenModified: ['src/**/*.ts'],
      requireVerify: ['tsc'],
      label: '类型校验',
      verifyHint: '请先运行 tsc',
      excludeProjects: [repoB],
      ...rootOpts,
    });
    expect(contractPrivate.ok).toBe(true);
    const privContract = (
      readJson(contractPrivate.filePath)['deliveryContracts'] as Array<Record<string, unknown>>
    )[0]!;
    expect('excludeProjects' in privContract).toBe(false);
  });

  it('end-to-end: global commit & push guard written via upsertCommandGuardRuleSync excludes repoA and its worktree while enforcing repoB', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const vigilRoot = join(homeDir, '.vigil');
    mkdirSync(homeDir, { recursive: true });

    const repoA = createGitRepo(join(root, 'repo-a'));
    const worktreeA = createGitWorktree(repoA, join(root, 'repo-a-wt'));
    const repoB = createGitRepo(join(root, 'repo-b'));

    const res = upsertCommandGuardRuleSync({
      scope: 'global',
      ruleId: 'global-commit-push-guard',
      pattern: 'git\\s+(commit|push)\\b',
      action: 'confirm',
      reason: '提交推送前需确认',
      excludeProjects: [repoA],
      homeDir,
      vigilRoot,
    });
    expect(res.ok).toBe(true);

    const policyOpts = { homeDir, vigilRoot };
    expect(loadMergedPolicySync(repoA, res.filePath, policyOpts).commandGuards).toEqual([]);
    expect(loadMergedPolicySync(worktreeA, res.filePath, policyOpts).commandGuards).toEqual([]);

    const repoBPolicy = loadMergedPolicySync(repoB, res.filePath, policyOpts);
    expect(repoBPolicy.commandGuards.map((r) => r.id)).toEqual(['global-commit-push-guard']);
  });
});

describe('UnixSocketServer policy upsert excludeProjects tri-state', () => {
  it('preserves undefined vs [] vs [path] across policy_rule_upsert, policy_code_rule_upsert, and policy_delivery_contract_upsert', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const vigilRoot = join(homeDir, '.vigil');
    mkdirSync(homeDir, { recursive: true });
    const repoA = createGitRepo(join(root, 'repo-a'));
    const socketPath = join(root, 'daemon.sock');

    const captured = {
      cmd: [] as Array<readonly string[] | undefined>,
      code: [] as Array<readonly string[] | undefined>,
      contract: [] as Array<readonly string[] | undefined>,
    };

    const buildAudit = () => {
      const persisted = listPersistedPolicyRulesSync([{ cwd: repoA }], { homeDir, vigilRoot });
      return {
        records: [],
        activeRules: [],
        persistedRules: persisted.rules,
        persistedCodeRules: persisted.codeRules,
        persistedDeliveryContracts: persisted.deliveryContracts,
        globalPolicyPath: persisted.globalPolicyPath,
        ts: Date.now(),
      };
    };

    const policyHandlers = createPolicyIpcHandlers({
      homeDir,
      vigilRoot,
      resolveSmartFlowTraceDbPath: () => undefined,
      log: () => undefined,
      observePolicyForCwd: () => undefined,
      getAssetWorkbenchWithSync: () => undefined,
      getProjectRetrospective: () => undefined,
      refreshAssetWorkbenchSnapshotIncremental: () => undefined,
      broadcastAssetCandidatesUpdate: () => undefined,
      broadcastProjectRetrospectiveSnapshot: () => undefined,
      recomputeAllWorkspacePolicies: () => undefined,
      buildApprovalAuditSnapshot: buildAudit,
      scheduleAsyncAssetCandidatesRefresh: () => undefined,
      scheduleDebouncedLiveSemanticJudge: () => undefined,
      setRuntimeGuardrailHintsEnabled: () => undefined,
      setHeadlessGitGuardEnabled: () => undefined,
      setEfficiencyGuardConfig: () => undefined,
      setDangerousCommandGuardEnabled: () => undefined,
    });

    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onPolicyRuleUpsert: (payload) => {
        captured.cmd.push('excludeProjects' in payload ? payload.excludeProjects : undefined);
        return policyHandlers.onPolicyRuleUpsert(payload);
      },
      onPolicyCodeRuleUpsert: (payload) => {
        captured.code.push('excludeProjects' in payload ? payload.excludeProjects : undefined);
        return policyHandlers.onPolicyCodeRuleUpsert(payload);
      },
      onPolicyDeliveryContractUpsert: (payload) => {
        captured.contract.push(
          'excludeProjects' in payload ? payload.excludeProjects : undefined,
        );
        return policyHandlers.onPolicyDeliveryContractUpsert(payload);
      },
    });
    cleanupFns.push(() => server.stop());

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => messages.push(msg));
    await client.connect();
    cleanupFns.push(() => client.close());

    await waitFor(() => messages.find((m) => m.type === 'snapshot'), 'initial snapshot');

    const sendAndWaitAck = async (
      requestType:
        | 'policy_rule_upsert'
        | 'policy_code_rule_upsert'
        | 'policy_delivery_contract_upsert',
      msg: Parameters<UnixSocketClient['send']>[0],
    ) => {
      const offset = messages.length;
      expect(client.send(msg)).toBe(true);
      const ack = await waitFor(
        () =>
          messages
            .slice(offset)
            .find(
              (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
                m.type === 'ack' && m.requestType === requestType,
            ),
        `ack for ${requestType}`,
      );
      const auditUpdate = messages
        .slice(offset)
        .find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update',
        );
      return { ack, auditUpdate };
    };

    // --- Command guard: [path] -> omitted (preserve) -> [] (clear) ---
    let res = await sendAndWaitAck('policy_rule_upsert', {
      type: 'policy_rule_upsert',
      scope: 'global',
      pattern: 'git\\s+push',
      action: 'confirm',
      reason: '确认 push',
      excludeProjects: [`  ${repoA}  `, ''],
    });
    expect(res.ack.ok).toBe(true);
    const cmdId = res.auditUpdate?.audit.persistedRules?.[0]?.id;
    expect(cmdId).toBeTruthy();
    expect(res.auditUpdate?.audit.persistedRules?.[0]?.excludeProjects).toEqual([repoA]);

    res = await sendAndWaitAck('policy_rule_upsert', {
      type: 'policy_rule_upsert',
      scope: 'global',
      ruleId: cmdId,
      pattern: 'git\\s+push',
      action: 'confirm',
      reason: '确认 push',
      enabled: false,
    });
    expect(res.ack.ok).toBe(true);
    expect(res.auditUpdate?.audit.persistedRules?.[0]?.enabled).toBe(false);
    expect(res.auditUpdate?.audit.persistedRules?.[0]?.excludeProjects).toEqual([repoA]);

    res = await sendAndWaitAck('policy_rule_upsert', {
      type: 'policy_rule_upsert',
      scope: 'global',
      ruleId: cmdId,
      pattern: 'git\\s+push',
      action: 'confirm',
      reason: '确认 push',
      excludeProjects: [],
    });
    expect(res.ack.ok).toBe(true);
    expect(res.auditUpdate?.audit.persistedRules?.[0]?.excludeProjects).toBeUndefined();
    expect(captured.cmd).toEqual([[repoA], undefined, []]);

    // --- Code rule: [path] -> omitted (preserve) -> [] (clear) ---
    res = await sendAndWaitAck('policy_code_rule_upsert', {
      type: 'policy_code_rule_upsert',
      scope: 'global',
      files: ['src/**/*.ts'],
      forbidPattern: 'eval\\(',
      severity: 'red',
      reason: '禁止 eval',
      excludeProjects: [`  ${repoA}  `],
    });
    expect(res.ack.ok).toBe(true);
    const codeId = res.auditUpdate?.audit.persistedCodeRules?.[0]?.id;
    expect(codeId).toBeTruthy();
    expect(res.auditUpdate?.audit.persistedCodeRules?.[0]?.excludeProjects).toEqual([repoA]);

    res = await sendAndWaitAck('policy_code_rule_upsert', {
      type: 'policy_code_rule_upsert',
      scope: 'global',
      ruleId: codeId,
      files: ['src/**/*.ts'],
      forbidPattern: 'eval\\(',
      severity: 'red',
      reason: '禁止 eval',
      enabled: false,
    });
    expect(res.ack.ok).toBe(true);
    expect(res.auditUpdate?.audit.persistedCodeRules?.[0]?.enabled).toBe(false);
    expect(res.auditUpdate?.audit.persistedCodeRules?.[0]?.excludeProjects).toEqual([repoA]);

    res = await sendAndWaitAck('policy_code_rule_upsert', {
      type: 'policy_code_rule_upsert',
      scope: 'global',
      ruleId: codeId,
      files: ['src/**/*.ts'],
      forbidPattern: 'eval\\(',
      severity: 'red',
      reason: '禁止 eval',
      excludeProjects: [],
    });
    expect(res.ack.ok).toBe(true);
    expect(res.auditUpdate?.audit.persistedCodeRules?.[0]?.excludeProjects).toBeUndefined();
    expect(captured.code).toEqual([[repoA], undefined, []]);

    // --- Delivery contract: [path] -> omitted (preserve) -> [] (clear) ---
    res = await sendAndWaitAck('policy_delivery_contract_upsert', {
      type: 'policy_delivery_contract_upsert',
      scope: 'global',
      whenModified: ['src/**/*.ts'],
      requireVerify: ['vitest'],
      label: '单测',
      verifyHint: '运行 vitest',
      excludeProjects: [`  ${repoA}  `, '   '],
    });
    expect(res.ack.ok).toBe(true);
    const contractId = res.auditUpdate?.audit.persistedDeliveryContracts?.[0]?.id;
    expect(contractId).toBeTruthy();
    expect(res.auditUpdate?.audit.persistedDeliveryContracts?.[0]?.excludeProjects).toEqual([
      repoA,
    ]);

    res = await sendAndWaitAck('policy_delivery_contract_upsert', {
      type: 'policy_delivery_contract_upsert',
      scope: 'global',
      ruleId: contractId,
      whenModified: ['src/**/*.ts'],
      requireVerify: ['vitest'],
      label: '单测',
      verifyHint: '运行 vitest',
      enabled: false,
    });
    expect(res.ack.ok).toBe(true);
    expect(res.auditUpdate?.audit.persistedDeliveryContracts?.[0]?.enabled).toBe(false);
    expect(res.auditUpdate?.audit.persistedDeliveryContracts?.[0]?.excludeProjects).toEqual([
      repoA,
    ]);

    res = await sendAndWaitAck('policy_delivery_contract_upsert', {
      type: 'policy_delivery_contract_upsert',
      scope: 'global',
      ruleId: contractId,
      whenModified: ['src/**/*.ts'],
      requireVerify: ['vitest'],
      label: '单测',
      verifyHint: '运行 vitest',
      excludeProjects: [],
    });
    expect(res.ack.ok).toBe(true);
    expect(
      res.auditUpdate?.audit.persistedDeliveryContracts?.[0]?.excludeProjects,
    ).toBeUndefined();
    expect(captured.contract).toEqual([[repoA], undefined, []]);

    // --- Reject non-array excludeProjects ---
    res = await sendAndWaitAck('policy_rule_upsert', {
      type: 'policy_rule_upsert',
      scope: 'global',
      pattern: 'git\\s+status',
      action: 'allow',
      reason: 'bad payload',
      excludeProjects: repoA as unknown as readonly string[],
    });
    expect(res.ack.ok).toBe(false);
  });
});
