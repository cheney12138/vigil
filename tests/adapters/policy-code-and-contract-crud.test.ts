import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import {
  defaultGlobalPolicyPath,
  privateProjectPolicyPath,
  repoPolicyPath,
} from '../../src/adapters/policy/fs-policy-loader.js';
import {
  deleteCodeRuleSync,
  deleteDeliveryContractRuleSync,
  listPersistedPolicyRulesSync,
  upsertCodeRuleSync,
  upsertCommandGuardRuleSync,
  upsertDeliveryContractRuleSync,
} from '../../src/adapters/policy/fs-policy-writer.js';
import { createPolicyIpcHandlers } from '../../src/app/daemon/policy-ipc-handlers.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  ApprovalAuditSnapshot,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const TEMP_DIRS: string[] = [];
const CLEANUP: Array<() => Promise<void> | void> = [];

function createSandboxDirs(): {
  readonly root: string;
  readonly homeDir: string;
  readonly vigilRoot: string;
  readonly repoDir: string;
} {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vigil-policy-code-contract-'));
  TEMP_DIRS.push(root);
  const homeDir = path.join(root, 'home');
  const vigilRoot = path.join(homeDir, '.vigil');
  const repoDir = path.join(root, 'workspace', 'demo-repo');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(vigilRoot, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  return { root, homeDir, vigilRoot, repoDir };
}

async function waitFor<T>(
  predicate: () => T | undefined,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val !== undefined) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

class NoopIngestion implements LiveIngestionPort {
  start(_onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    return Promise.resolve();
  }
  stop(): Promise<void> {
    return Promise.resolve();
  }
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  diagnose(_request: L2DiagnosisRequest): Promise<SemanticAnnotation | null> {
    return Promise.resolve(null);
  }
}

afterEach(async () => {
  for (const fn of CLEANUP.splice(0).reverse()) {
    await fn();
  }
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('codeRules & deliveryContracts CRUD and IPC round-trip', () => {
  it('1. upsertCodeRuleSync 支持全局与项目私有新增/编辑/启停，保留既有规则并校验非法输入', () => {
    const { homeDir, vigilRoot, repoDir } = createSandboxDirs();
    const globalPath = defaultGlobalPolicyPath(homeDir);
    mkdirSync(path.dirname(globalPath), { recursive: true });
    writeFileSync(
      globalPath,
      JSON.stringify(
        {
          version: 1,
          customMetadata: { team: 'core' },
          commandGuards: [
            {
              id: 'guard-keep-1',
              pattern: 'rm\\s+-rf',
              action: 'deny',
              reason: '保留命令守卫',
            },
          ],
          codeRules: [
            {
              id: 'code-smartflow-1',
              files: ['src/**/*.ts'],
              forbidPattern: 'console\\.log',
              severity: 'amber',
              reason: '旧原因',
              assetId: 'asset-code-1',
              source: 'smartflow',
            },
          ],
          deliveryContracts: [
            {
              id: 'contract-keep-1',
              whenModified: ['src/**/*.ts'],
              requireVerify: ['npm run typecheck'],
              label: 'TS 类型检查',
              verifyHint: 'npm run typecheck',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    // 1a) 新增 global codeRule
    const addGlobal = upsertCodeRuleSync({
      scope: 'global',
      files: ['src/**/*.ts', 'packages/**/*.ts'],
      exclude: ['**/*.test.ts'],
      forbidPattern: '\\bany\\b',
      ignoreCommentLines: false,
      severity: 'red',
      reason: '禁止显式 any 类型',
      fixHint: '改用 unknown 或明确接口类型',
      homeDir,
      vigilRoot,
    });
    expect(addGlobal.ok).toBe(true);
    expect(addGlobal.filePath).toBe(globalPath);
    expect(addGlobal.ruleId).toMatch(/^code-[0-9a-f]{8}$/);

    // 验证原有 commandGuards / deliveryContracts / customMetadata 完整保留
    const globalDocAfterAdd = JSON.parse(readFileSync(globalPath, 'utf8')) as Record<string, unknown>;
    expect(globalDocAfterAdd['customMetadata']).toEqual({ team: 'core' });
    expect((globalDocAfterAdd['commandGuards'] as unknown[]).length).toBe(1);
    expect((globalDocAfterAdd['deliveryContracts'] as unknown[]).length).toBe(1);
    expect((globalDocAfterAdd['codeRules'] as unknown[]).length).toBe(2);

    // 1b) 编辑既有 smartflow codeRule：保留 assetId/source 并切换到 protectPath + 停用
    const editRes = upsertCodeRuleSync({
      scope: 'global',
      ruleId: 'code-smartflow-1',
      files: ['src/domain/**/*.ts'],
      protectPath: true,
      severity: 'red',
      reason: '领域内核保护路径',
      enabled: false,
      homeDir,
      vigilRoot,
    });
    expect(editRes.ok).toBe(true);
    expect(editRes.ruleId).toBe('code-smartflow-1');

    const globalDocAfterEdit = JSON.parse(readFileSync(globalPath, 'utf8')) as {
      codeRules: Array<Record<string, unknown>>;
    };
    const edited = globalDocAfterEdit.codeRules.find((r) => r['id'] === 'code-smartflow-1')!;
    expect(edited['assetId']).toBe('asset-code-1');
    expect(edited['source']).toBe('smartflow');
    expect(edited['protectPath']).toBe(true);
    expect(edited['forbidPattern']).toBeUndefined();
    expect(edited['severity']).toBe('red');
    expect(edited['enabled']).toBe(false);

    // 1c) 新增 private_project codeRule，绝不污染 repo 目录
    const addProject = upsertCodeRuleSync({
      scope: 'private_project',
      cwd: repoDir,
      files: ['src/adapters/**/*.ts'],
      forbidPattern: 'eval\\(',
      severity: 'red',
      reason: '禁止动态 eval',
      homeDir,
      vigilRoot,
    });
    expect(addProject.ok).toBe(true);
    expect(addProject.filePath).toBe(privateProjectPolicyPath(repoDir, { homeDir, vigilRoot }));
    expect(existsSync(repoPolicyPath(repoDir))).toBe(false);

    // 1d) 校验非法输入拒绝写入
    expect(
      upsertCodeRuleSync({
        scope: 'global',
        files: [],
        forbidPattern: 'foo',
        severity: 'red',
        reason: '空 files',
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);

    expect(
      upsertCodeRuleSync({
        scope: 'global',
        files: ['src/**/*.ts'],
        forbidPattern: '[invalid-regex',
        severity: 'red',
        reason: '非法正则',
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);

    expect(
      upsertCodeRuleSync({
        scope: 'global',
        files: ['src/**/*.ts'],
        protectPath: false,
        severity: 'red',
        reason: '缺 forbidPattern',
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);

    expect(
      upsertCodeRuleSync({
        scope: 'global',
        files: ['src/**/*.ts'],
        forbidPattern: 'foo',
        severity: 'red',
        reason: '   ',
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);

    expect(
      upsertCodeRuleSync({
        scope: 'private_project',
        files: ['src/**/*.ts'],
        forbidPattern: 'foo',
        severity: 'amber',
        reason: '缺 cwd',
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);
  });

  it('2. deleteCodeRuleSync 校验越界路径保护、未知 ruleId 报错并正确删除目标规则', () => {
    const { homeDir, vigilRoot, repoDir } = createSandboxDirs();
    const added = upsertCodeRuleSync({
      scope: 'private_project',
      cwd: repoDir,
      files: ['src/**/*.ts'],
      forbidPattern: 'TODO',
      severity: 'amber',
      reason: '禁止残留 TODO',
      homeDir,
      vigilRoot,
    });
    expect(added.ok).toBe(true);

    // 写入一个 repo 级规则，确认 deleteCodeRuleSync 拒绝删除
    const repoFile = repoPolicyPath(repoDir);
    mkdirSync(path.dirname(repoFile), { recursive: true });
    writeFileSync(
      repoFile,
      JSON.stringify({
        version: 1,
        commandGuards: [],
        codeRules: [
          {
            id: 'repo-code-1',
            files: ['**/*'],
            protectPath: true,
            severity: 'red',
            reason: '仓库受保护规则',
          },
        ],
        deliveryContracts: [],
      }),
      'utf8',
    );

    const denyRepo = deleteCodeRuleSync({
      filePath: repoFile,
      ruleId: 'repo-code-1',
      homeDir,
      vigilRoot,
    });
    expect(denyRepo.ok).toBe(false);

    const unknownId = deleteCodeRuleSync({
      filePath: added.filePath,
      ruleId: 'code-nonexistent',
      homeDir,
      vigilRoot,
    });
    expect(unknownId.ok).toBe(false);

    const deleted = deleteCodeRuleSync({
      filePath: added.filePath,
      ruleId: added.ruleId,
      homeDir,
      vigilRoot,
    });
    expect(deleted.ok).toBe(true);

    const listed = listPersistedPolicyRulesSync([{ cwd: repoDir }], { homeDir, vigilRoot });
    expect(listed.codeRules.some((r) => r.id === added.ruleId)).toBe(false);
    expect(listed.codeRules.some((r) => r.id === 'repo-code-1')).toBe(true);
  });

  it('3. upsertDeliveryContractRuleSync & deleteDeliveryContractRuleSync 完整支持 CRUD 与边界校验', () => {
    const { homeDir, vigilRoot, repoDir } = createSandboxDirs();
    const projectPolicy = privateProjectPolicyPath(repoDir, { homeDir, vigilRoot });
    mkdirSync(path.dirname(projectPolicy), { recursive: true });
    writeFileSync(
      projectPolicy,
      JSON.stringify({
        version: 1,
        commandGuards: [{ id: 'g-1', pattern: 'pwd', action: 'allow', reason: 'keep' }],
        codeRules: [
          {
            id: 'c-1',
            files: ['src/**/*.ts'],
            forbidPattern: 'debugger',
            severity: 'red',
            reason: 'keep',
          },
        ],
        deliveryContracts: [
          {
            id: 'contract-sf-1',
            whenModified: ['src/domain/**/*.ts'],
            requireVerify: ['npm run check:purity'],
            label: '旧契约',
            verifyHint: 'npm run check:purity',
            assetId: 'asset-contract-1',
            source: 'smartflow',
          },
        ],
      }),
      'utf8',
    );

    // 新增 global 交付契约
    const addGlobal = upsertDeliveryContractRuleSync({
      scope: 'global',
      whenModified: ['package.json'],
      exclude: ['package-lock.json'],
      requireVerify: ['npm run typecheck'],
      label: '依赖变更检查',
      verifyHint: '运行 npm run typecheck',
      homeDir,
      vigilRoot,
    });
    expect(addGlobal.ok).toBe(true);
    expect(addGlobal.ruleId).toMatch(/^contract-[0-9a-f]{8}$/);

    // 更新 project 交付契约并保留 assetId / source
    const editProject = upsertDeliveryContractRuleSync({
      scope: 'private_project',
      cwd: repoDir,
      ruleId: 'contract-sf-1',
      whenModified: ['src/domain/**/*.ts', 'src/ports/**/*.ts'],
      requireVerify: ['npm run check:purity', 'npm run typecheck'],
      label: '六边形核心校验',
      verifyHint: 'npm run check:purity && npm run typecheck',
      enabled: false,
      homeDir,
      vigilRoot,
    });
    expect(editProject.ok).toBe(true);

    const doc = JSON.parse(readFileSync(projectPolicy, 'utf8')) as {
      commandGuards: unknown[];
      codeRules: unknown[];
      deliveryContracts: Array<Record<string, unknown>>;
    };
    expect(doc.commandGuards.length).toBe(1);
    expect(doc.codeRules.length).toBe(1);
    const updatedContract = doc.deliveryContracts.find((c) => c['id'] === 'contract-sf-1')!;
    expect(updatedContract['assetId']).toBe('asset-contract-1');
    expect(updatedContract['source']).toBe('smartflow');
    expect(updatedContract['enabled']).toBe(false);
    expect(updatedContract['label']).toBe('六边形核心校验');

    // 非法 requireVerify 正则拒绝
    expect(
      upsertDeliveryContractRuleSync({
        scope: 'global',
        whenModified: ['src/**/*.ts'],
        requireVerify: ['(unclosed'],
        label: '坏正则',
        verifyHint: 'hint',
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);

    // 删除越界路径拒绝
    expect(
      deleteDeliveryContractRuleSync({
        filePath: repoPolicyPath(repoDir),
        ruleId: 'contract-sf-1',
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);

    // 删除成功
    const delRes = deleteDeliveryContractRuleSync({
      filePath: addGlobal.filePath,
      ruleId: addGlobal.ruleId,
      homeDir,
      vigilRoot,
    });
    expect(delRes.ok).toBe(true);
    expect(
      deleteDeliveryContractRuleSync({
        filePath: addGlobal.filePath,
        ruleId: addGlobal.ruleId,
        homeDir,
        vigilRoot,
      }).ok,
    ).toBe(false);
  });

  it('4. listPersistedPolicyRulesSync 聚合三层规则、默认值与 hitCount', () => {
    const { homeDir, vigilRoot, repoDir } = createSandboxDirs();
    const globalPath = defaultGlobalPolicyPath(homeDir);
    mkdirSync(path.dirname(globalPath), { recursive: true });
    writeFileSync(
      globalPath,
      JSON.stringify({
        version: 1,
        commandGuards: [{ id: 'g1', pattern: 'sudo', action: 'confirm', reason: 'global guard' }],
        codeRules: [
          {
            id: 'c-global',
            files: ['**/*.ts'],
            forbidPattern: 'debugger',
            reason: 'global code',
          },
        ],
        deliveryContracts: [
          {
            id: 'd-global',
            whenModified: ['**/*.ts'],
            requireVerify: ['tsc'],
            label: 'global contract',
            verifyHint: 'npx tsc --noEmit',
          },
        ],
      }),
      'utf8',
    );

    const privPath = privateProjectPolicyPath(repoDir, { homeDir, vigilRoot });
    mkdirSync(path.dirname(privPath), { recursive: true });
    writeFileSync(
      privPath,
      JSON.stringify({
        version: 1,
        commandGuards: [],
        codeRules: [
          {
            id: 'c-priv',
            files: ['src/secrets/**'],
            protectPath: true,
            ignoreCommentLines: false,
            severity: 'amber',
            reason: 'private path',
            enabled: false,
          },
        ],
        deliveryContracts: [],
      }),
      'utf8',
    );

    const repPath = repoPolicyPath(repoDir);
    mkdirSync(path.dirname(repPath), { recursive: true });
    writeFileSync(
      repPath,
      JSON.stringify({
        version: 1,
        commandGuards: [],
        codeRules: [
          {
            id: 'c-repo',
            files: ['src/**/*.ts'],
            forbidPattern: 'eval',
            severity: 'red',
            reason: 'repo code',
          },
        ],
        deliveryContracts: [
          {
            id: 'd-repo',
            whenModified: ['src/**/*.ts'],
            requireVerify: ['vitest'],
            label: 'repo test',
            verifyHint: 'npx vitest run',
            enabled: false,
          },
        ],
      }),
      'utf8',
    );

    const hitCountByRuleId = new Map<string, number>([
      ['g1', 3],
      ['c-global', 5],
      ['d-repo', 2],
    ]);

    const res = listPersistedPolicyRulesSync(
      [
        { cwd: repoDir, projectName: 'DemoRepo' },
        { cwd: repoDir, projectName: 'DemoRepo' },
      ],
      { homeDir, vigilRoot, hitCountByRuleId },
    );

    expect(res.rules).toHaveLength(1);
    expect(res.rules[0]!.hitCount).toBe(3);

    expect(res.codeRules).toHaveLength(3);
    const cGlobal = res.codeRules.find((r) => r.id === 'c-global')!;
    expect(cGlobal.scope).toBe('global');
    expect(cGlobal.severity).toBe('red');
    expect(cGlobal.ignoreCommentLines).toBe(true);
    expect(cGlobal.protectPath).toBe(false);
    expect(cGlobal.enabled).toBe(true);
    expect(cGlobal.hitCount).toBe(5);

    const cPriv = res.codeRules.find((r) => r.id === 'c-priv')!;
    expect(cPriv.scope).toBe('private_project');
    expect(cPriv.projectName).toBe('DemoRepo');
    expect(cPriv.protectPath).toBe(true);
    expect(cPriv.ignoreCommentLines).toBe(false);
    expect(cPriv.severity).toBe('amber');
    expect(cPriv.enabled).toBe(false);

    const cRepo = res.codeRules.find((r) => r.id === 'c-repo')!;
    expect(cRepo.scope).toBe('repo');
    expect(cRepo.projectName).toBe('DemoRepo');

    expect(res.deliveryContracts).toHaveLength(2);
    expect(res.deliveryContracts.find((d) => d.id === 'd-global')!.enabled).toBe(true);
    const dRepo = res.deliveryContracts.find((d) => d.id === 'd-repo')!;
    expect(dRepo.scope).toBe('repo');
    expect(dRepo.enabled).toBe(false);
    expect(dRepo.hitCount).toBe(2);
  });

  it('4b. listPersistedPolicyRulesSync 即使 workspaces 为空也能从 ~/.vigil/projects/*/rules.json + meta.json 发现离线项目私有规则', () => {
    const { homeDir, vigilRoot, repoDir } = createSandboxDirs();
    const privateRes = upsertCommandGuardRuleSync({
      scope: 'private_project',
      cwd: repoDir,
      ruleId: 'sf-guard-4e96c9e3fd2d',
      pattern: '\\bgit\\s+(?:checkout\\s+-b|switch\\s+-c)\\b',
      action: 'confirm',
      reason: '提交必须用指定的开发分支，禁止 AI 自行创建新分支',
      homeDir,
      vigilRoot,
    });
    expect(privateRes.ok).toBe(true);
    writeFileSync(
      path.join(path.dirname(privateRes.filePath), 'meta.json'),
      JSON.stringify({ repoRoot: repoDir, projectName: 'honour', slug: path.basename(path.dirname(privateRes.filePath)) }),
      'utf8',
    );

    // workspaces 为空（模拟 honour 当前不在顶栏），仍应完整发现并携带 repoRoot cwd 与项目名，支持直接停用/编辑
    const listed = listPersistedPolicyRulesSync([], { homeDir, vigilRoot });
    const rule = listed.rules.find((r) => r.id === 'sf-guard-4e96c9e3fd2d');
    expect(rule).toBeDefined();
    expect(rule?.scope).toBe('private_project');
    expect(rule?.projectName).toBe('honour');
    expect(rule?.cwd).toBe(repoDir);
    expect(rule?.enabled).toBe(true);

    // 可用发现的 cwd 直接停用规则
    const toggled = upsertCommandGuardRuleSync({
      scope: 'private_project',
      cwd: rule!.cwd!,
      ruleId: rule!.id,
      pattern: rule!.pattern,
      action: rule!.action,
      reason: rule!.reason,
      enabled: false,
      homeDir,
      vigilRoot,
    });
    expect(toggled.ok).toBe(true);
    const listedAfter = listPersistedPolicyRulesSync([], { homeDir, vigilRoot });
    expect(listedAfter.rules.find((r) => r.id === 'sf-guard-4e96c9e3fd2d')?.enabled).toBe(false);
  });

  it('5. createPolicyIpcHandlers + UnixSocketServer 端到端 round-trip（4 条新消息 ack + approval_audit_update 广播）', async () => {
    const { root, homeDir, vigilRoot, repoDir } = createSandboxDirs();
    const socketPath = path.join(root, 'pulse.sock');

    const observePolicyForCwd = vi.fn();
    const recomputeAllWorkspacePolicies = vi.fn();
    const syncExternalPolicyRuleUpserted = vi.fn(() => ({
      affectedAssetIds: ['asset-1'],
      snapshotChanged: true,
    }));
    const syncExternalPolicyRuleDeleted = vi.fn(() => ({
      affectedAssetIds: ['asset-1'],
      snapshotChanged: true,
    }));
    const markAssetDisabledInReports = vi.fn(() => true);
    const refreshAssetWorkbenchSnapshotIncremental = vi.fn();
    const broadcastAssetCandidatesUpdate = vi.fn();
    const broadcastProjectRetrospectiveSnapshot = vi.fn();

    const buildAudit = (): ApprovalAuditSnapshot => {
      const listed = listPersistedPolicyRulesSync([{ cwd: repoDir, projectName: 'demo-repo' }], {
        homeDir,
        vigilRoot,
      });
      return {
        records: [],
        activeRules: [],
        persistedRules: listed.rules,
        persistedCodeRules: listed.codeRules,
        persistedDeliveryContracts: listed.deliveryContracts,
        globalPolicyPath: listed.globalPolicyPath,
        ts: Date.now(),
      };
    };

    const handlers = createPolicyIpcHandlers({
      homeDir,
      vigilRoot,
      resolveSmartFlowTraceDbPath: () => undefined,
      log: vi.fn(),
      observePolicyForCwd,
      getAssetWorkbenchWithSync: () => ({
        listCandidates: () => [],
        applyDecision: () => ({ candidateId: '', action: 'dismiss', ok: true, message: '' }),
        syncExternalPolicyRuleUpserted,
        syncExternalPolicyRuleDeleted,
      }),
      getProjectRetrospective: () => ({ markAssetDisabledInReports }),
      refreshAssetWorkbenchSnapshotIncremental,
      broadcastAssetCandidatesUpdate,
      broadcastProjectRetrospectiveSnapshot,
      recomputeAllWorkspacePolicies,
      buildApprovalAuditSnapshot: buildAudit,
      scheduleAsyncAssetCandidatesRefresh: vi.fn(),
      scheduleDebouncedLiveSemanticJudge: vi.fn(),
      setRuntimeGuardrailHintsEnabled: vi.fn(),
      setHeadlessGitGuardEnabled: vi.fn(),
      setEfficiencyGuardConfig: vi.fn(),
      setDangerousCommandGuardEnabled: vi.fn(),
    });

    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      getWorkspaces: () => [],
      getNotch: () => ({
        mode: 'idle',
        activeCount: 0,
        attentionCount: 0,
        headline: 'idle',
      }),
      getUsageSummary: () => ({
        model: 'test',
        remoteCalls: 0,
        localCacheHits: 0,
        degradedCalls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        promptCacheHitTokens: 0,
        avgLatencyMs: 0,
      }),
      getApprovalAudit: buildAudit,
      ...handlers,
    });
    CLEANUP.push(() => server.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    CLEANUP.push(() => client.close());

    await waitFor(() => messages.find((m) => m.type === 'snapshot'), 'initial snapshot');

    // (a) 非法参数直接返回 ack(ok: false)
    client.send({
      type: 'policy_code_rule_upsert',
      scope: 'global',
      files: [],
      forbidPattern: 'foo',
      severity: 'red',
      reason: 'invalid empty files',
    });
    const invalidAck = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_code_rule_upsert' && !m.ok,
        ),
      'invalid policy_code_rule_upsert ack',
    );
    expect(invalidAck.ok).toBe(false);

    // (b) policy_code_rule_upsert (private_project)
    let cursor = messages.length;
    client.send({
      type: 'policy_code_rule_upsert',
      scope: 'private_project',
      cwd: repoDir,
      files: ['src/**/*.ts'],
      forbidPattern: 'console\\.log',
      severity: 'amber',
      reason: '禁止提交 console.log',
      fixHint: '使用结构化日志',
    });

    const codeUpsertAck = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_code_rule_upsert' && m.ok,
        ),
      'policy_code_rule_upsert ack',
    );
    expect(codeUpsertAck.ok).toBe(true);
    expect(observePolicyForCwd).toHaveBeenCalledWith(repoDir);

    const auditAfterCodeUpsert = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update' &&
            (m.audit.persistedCodeRules?.length ?? 0) === 1,
        ),
      'approval_audit_update after code rule upsert',
    );
    const createdCodeRule = auditAfterCodeUpsert.audit.persistedCodeRules![0]!;
    expect(createdCodeRule.reason).toBe('禁止提交 console.log');
    expect(auditAfterCodeUpsert.lastRuleNotice).toBe('已新增代码红线');

    // (c) policy_delivery_contract_upsert (global) -> 触发 recomputeAllWorkspacePolicies
    cursor = messages.length;
    client.send({
      type: 'policy_delivery_contract_upsert',
      scope: 'global',
      whenModified: ['src/domain/**/*.ts'],
      requireVerify: ['npm run check:purity'],
      label: '领域纯净性校验',
      verifyHint: '运行 npm run check:purity',
    });

    const contractUpsertAck = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_delivery_contract_upsert' && m.ok,
        ),
      'policy_delivery_contract_upsert ack',
    );
    expect(contractUpsertAck.ok).toBe(true);
    expect(recomputeAllWorkspacePolicies).toHaveBeenCalledTimes(1);

    const auditAfterContractUpsert = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update' &&
            (m.audit.persistedDeliveryContracts?.length ?? 0) === 1,
        ),
      'approval_audit_update after contract upsert',
    );
    const createdContract = auditAfterContractUpsert.audit.persistedDeliveryContracts![0]!;
    expect(createdContract.label).toBe('领域纯净性校验');
    expect(auditAfterContractUpsert.lastRuleNotice).toBe('已新增交付契约');

    // (d) policy_code_rule_delete -> 触发 syncExternalPolicyRuleDeleted & markAssetDisabledInReports & recomputeAllWorkspacePolicies
    cursor = messages.length;
    client.send({
      type: 'policy_code_rule_delete',
      filePath: createdCodeRule.filePath,
      ruleId: createdCodeRule.id,
    });
    const codeDeleteAck = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_code_rule_delete' && m.ok,
        ),
      'policy_code_rule_delete ack',
    );
    expect(codeDeleteAck.ok).toBe(true);
    expect(syncExternalPolicyRuleDeleted).toHaveBeenCalledWith(createdCodeRule.id);
    expect(markAssetDisabledInReports).toHaveBeenCalledWith('asset-1');

    const auditAfterCodeDelete = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update' &&
            (m.audit.persistedCodeRules?.length ?? 0) === 0,
        ),
      'approval_audit_update after code rule delete',
    );
    expect(auditAfterCodeDelete.lastRuleNotice).toBe('已删除代码红线');

    // (e) policy_delivery_contract_delete
    cursor = messages.length;
    client.send({
      type: 'policy_delivery_contract_delete',
      filePath: createdContract.filePath,
      ruleId: createdContract.id,
    });
    const contractDeleteAck = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'policy_delivery_contract_delete' && m.ok,
        ),
      'policy_delivery_contract_delete ack',
    );
    expect(contractDeleteAck.ok).toBe(true);
    expect(syncExternalPolicyRuleDeleted).toHaveBeenCalledWith(createdContract.id);

    const auditAfterContractDelete = await waitFor(
      () =>
        messages.slice(cursor).find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update' &&
            (m.audit.persistedDeliveryContracts?.length ?? 0) === 0,
        ),
      'approval_audit_update after contract delete',
    );
    expect(auditAfterContractDelete.lastRuleNotice).toBe('已删除交付契约');
  });

  it('6. LiveDaemon buildApprovalAuditSnapshot 包含 persistedCodeRules / persistedDeliveryContracts 并透传 IPC 联动', async () => {
    const { root, homeDir, vigilRoot } = createSandboxDirs();
    const socketPath = path.join(root, 'daemon.sock');

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    CLEANUP.push(() => client.close());

    const snap = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'daemon initial snapshot',
    );
    expect(snap.approvalAudit?.persistedCodeRules).toEqual([]);
    expect(snap.approvalAudit?.persistedDeliveryContracts).toEqual([]);

    client.send({
      type: 'policy_code_rule_upsert',
      scope: 'global',
      files: ['src/**/*.ts'],
      forbidPattern: 'alert\\(',
      severity: 'red',
      reason: '禁止弹窗 alert',
    });

    const auditUpdate = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'approval_audit_update' }> =>
            m.type === 'approval_audit_update' &&
            (m.audit.persistedCodeRules?.length ?? 0) === 1,
        ),
      'daemon approval_audit_update',
    );
    expect(auditUpdate.audit.persistedCodeRules![0]!.reason).toBe('禁止弹窗 alert');
  });
});
