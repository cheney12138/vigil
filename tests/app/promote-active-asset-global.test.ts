import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import {
  readProjectFileHintsSync,
  upsertProjectFileHintSync,
} from '../../src/adapters/managed-artifacts/fs-file-hint-store.js';
import { FsHandbookStore } from '../../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  vigilHandbookRulesDir,
  vigilProjectHandbookPath,
  vigilProjectPolicyPath,
} from '../../src/adapters/managed-artifacts/paths.js';
import {
  defaultGlobalPolicyPath,
  loadMergedPolicySync,
} from '../../src/adapters/policy/fs-policy-loader.js';
import { SqliteAssetWorkbenchAdapter } from '../../src/adapters/smartflow/asset-workbench.js';
import { DistillPolicyStore } from '../../src/adapters/smartflow/distill-policy-store.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-promote-global-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

class NoopIngestion implements LiveIngestionPort {
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    void onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episodeId}`,
      targetEpisodeId: request.episodeId,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

function createMinimalWorkbenchDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      cwd TEXT,
      project_key TEXT,
      started_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL
    );
    CREATE TABLE signals (
      signal_id TEXT PRIMARY KEY,
      signal_type TEXT NOT NULL,
      project_key TEXT,
      fingerprint TEXT NOT NULL,
      session_id TEXT,
      detected_at INTEGER NOT NULL,
      confidence REAL NOT NULL,
      evidence_ids_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      llm_verdict_json TEXT,
      status TEXT NOT NULL DEFAULT 'raw'
    );
    CREATE TABLE assets (
      asset_id TEXT PRIMARY KEY,
      level TEXT NOT NULL,
      scope TEXT NOT NULL,
      project_key TEXT,
      title TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      signal_fingerprint TEXT,
      target_paths_json TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      evidence_signal_ids TEXT NOT NULL DEFAULT '[]',
      violation_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at INTEGER,
      created_at INTEGER NOT NULL,
      adopted_at INTEGER,
      ai_review_json TEXT,
      ai_reviewed_at INTEGER,
      source_digest TEXT,
      final_content TEXT,
      dismiss_reason TEXT
    );
    CREATE TABLE policy_hits (
      hit_id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      agent TEXT NOT NULL,
      project_key TEXT,
      rule_id TEXT NOT NULL,
      rule_kind TEXT NOT NULL,
      decision TEXT NOT NULL,
      tool_name TEXT,
      target TEXT,
      asset_id TEXT
    );
  `);
  return db;
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('promoteActiveAssetToGlobal', () => {
  it('1. L3_HOOK codeRule 升级为全局：从项目 rules.json 移出保留同级规则、写入 ~/.agentpulse/rules.json、跨新项目生效并刷新观测快照', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoA = path.join(home, 'work', 'repo-a');
    const otherRepo = path.join(home, 'work', 'brand-new-repo');
    await mkdir(path.join(repoA, '.git'), { recursive: true });
    await mkdir(path.join(otherRepo, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const projectRulesPath = vigilProjectPolicyPath(repoA, { homeDir: home, vigilRoot });
    await mkdir(path.dirname(projectRulesPath), { recursive: true });

    const targetRule = {
      id: 'sf-code-no-swallow',
      files: ['**/*.ts'],
      forbidPattern: 'catch\\s*\\([^)]*\\)\\s*\\{\\s*log\\.warn',
      severity: 'red',
      reason: '禁止 catch 后只 log.warn 静默吞异常',
      assetId: 'asset-l3-promote',
      source: 'smartflow',
    };
    const siblingRule = {
      id: 'sf-code-sibling',
      files: ['**/*.ts'],
      forbidPattern: 'console\\.log\\(',
      severity: 'amber',
      reason: '同项目保留规则',
      assetId: 'asset-l3-sibling',
      source: 'smartflow',
    };

    await writeFile(
      projectRulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [],
          codeRules: [targetRule, siblingRule],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L3_HOOK', 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      'asset-l3-promote',
      repoA,
      '禁止 catch 静默吞异常',
      'fp:l3-promote',
      JSON.stringify([projectRulesPath]),
      now - 5000,
      now - 5000,
      JSON.stringify({ kind: 'codeRule', rule: targetRule }),
    );
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const res = workbench.promoteActiveAssetToGlobal('asset-l3-promote');
    expect(res).toEqual({
      ok: true,
      message: '已升级为全局硬拦截（对本机所有项目生效）',
    });

    // 1) 原项目 rules.json 移除已迁移规则，保留同级规则
    const updatedProjectPolicy = JSON.parse(await readFile(projectRulesPath, 'utf8')) as {
      codeRules: Array<{ id: string }>;
    };
    expect(updatedProjectPolicy.codeRules.map((r) => r.id)).toEqual(['sf-code-sibling']);

    // 2) 全局 ~/.agentpulse/rules.json 写入迁移后的 codeRule
    const globalPolicyPath = defaultGlobalPolicyPath(home);
    expect(existsSync(globalPolicyPath)).toBe(true);
    const globalPolicyDoc = JSON.parse(await readFile(globalPolicyPath, 'utf8')) as {
      codeRules: Array<{ id: string; assetId?: string }>;
    };
    expect(globalPolicyDoc.codeRules).toHaveLength(1);
    expect(globalPolicyDoc.codeRules[0]?.id).toBe('sf-code-no-swallow');
    expect(globalPolicyDoc.codeRules[0]?.assetId).toBe('asset-l3-promote');

    // 3) SQLite assets 表 scope 变为 global 且 target_paths_json 指向全局 rules.json
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const row = verifyDb
      .prepare('SELECT scope, project_key, target_paths_json FROM assets WHERE asset_id = ?')
      .get('asset-l3-promote') as {
      scope: string;
      project_key: string | null;
      target_paths_json: string;
    };
    verifyDb.close();
    expect(row.scope).toBe('global');
    expect(row.project_key).toBeNull();
    expect(JSON.parse(row.target_paths_json)).toEqual([globalPolicyPath]);

    // 4) Observability 快照中显示全局 scope 与全局路径
    const snap = workbench.getWorkbenchSnapshot();
    const obsItem = snap.observability?.activeRules.find(
      (r) => r.assetId === 'asset-l3-promote',
    );
    expect(obsItem).toBeDefined();
    expect(obsItem?.scope).toBe('global');
    expect(obsItem?.targetPaths).toEqual([globalPolicyPath]);

    // 5) 在另一个全新项目目录调用 loadMergedPolicySync 也能加载并生效这条 codeRule
    const mergedForOtherRepo = loadMergedPolicySync(otherRepo, undefined, {
      homeDir: home,
      vigilRoot,
    });
    expect(mergedForOtherRepo.codeRules.some((r) => r.id === 'sf-code-no-swallow')).toBe(true);
  });

  it('2. L1_RULE 升级为全局：迁移至全局手册并从项目手册移除，同时保留同文件其他项目规矩', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'l1-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const handbookStore = new FsHandbookStore({ homeDir: home, vigilRoot });
    const targetStored = handbookStore.upsertRuleSync({
      id: 'asset-l1-promote',
      title: '严禁跳过类型检查直接提交',
      body: '修改 TypeScript 代码后必须运行 typecheck，不得使用 @ts-ignore 绕过编译错误。',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectName: 'l1-repo',
      projectCwd: repoDir,
      createdAt: Date.now() - 10_000,
    });
    const siblingStored = handbookStore.upsertRuleSync({
      id: 'asset-l1-sibling',
      title: '本项目本地端口约定',
      body: '本地测试端口固定为 4399，不要占用 3000。',
      scope: 'project',
      topic: 'context',
      origin: '沉淀工坊',
      projectName: 'l1-repo',
      projectCwd: repoDir,
      createdAt: Date.now() - 8_000,
    });

    const projectHandbookPath = vigilProjectHandbookPath(repoDir, { homeDir: home, vigilRoot });
    expect(targetStored.filePath).toBe(projectHandbookPath);
    expect(siblingStored.filePath).toBe(projectHandbookPath);

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      'asset-l1-promote',
      repoDir,
      '严禁跳过类型检查直接提交',
      'fp:l1-promote',
      JSON.stringify([projectHandbookPath]),
      now - 5000,
      now - 5000,
      '修改 TypeScript 代码后必须运行 typecheck，不得使用 @ts-ignore 绕过编译错误。',
    );
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const res = workbench.promoteActiveAssetToGlobal('asset-l1-promote');
    expect(res).toEqual({
      ok: true,
      message: '已升级为全局规矩（已同步至全部 AI 工具全局生效）',
    });

    const globalHandbookPath = path.join(
      vigilHandbookRulesDir({ homeDir: home, vigilRoot }),
      'boundary.md',
    );
    expect(existsSync(globalHandbookPath)).toBe(true);
    const globalMd = await readFile(globalHandbookPath, 'utf8');
    expect(globalMd).toContain('id=asset-l1-promote');
    expect(globalMd).toContain('严禁跳过类型检查直接提交');

    // 原项目手册文件保留其余规矩、仅移除已升级的规矩
    expect(existsSync(projectHandbookPath)).toBe(true);
    const projectMd = await readFile(projectHandbookPath, 'utf8');
    expect(projectMd).not.toContain('asset-l1-promote');
    expect(projectMd).toContain('id=asset-l1-sibling');
    expect(projectMd).toContain('本项目本地端口约定');

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const row = verifyDb
      .prepare('SELECT scope, project_key, target_paths_json FROM assets WHERE asset_id = ?')
      .get('asset-l1-promote') as {
      scope: string;
      project_key: string | null;
      target_paths_json: string;
    };
    verifyDb.close();
    expect(row.scope).toBe('global');
    expect(row.project_key).toBeNull();
    expect(JSON.parse(row.target_paths_json)).toEqual([globalHandbookPath]);
  });

  it('3. 拒绝已是 global 的规则与 L2_SKILL，并返回清晰中文提示', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    const insertStmt = db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', 'active', ?, ?)`,
    );
    insertStmt.run('asset-already-global', 'L1_RULE', 'global', null, '全局规矩', 'fp:g1', now, now);
    insertStmt.run(
      'asset-l2-skill',
      'L2_SKILL',
      'project',
      path.join(home, 'work', 'repo-b'),
      '项目专属脚本',
      'fp:s1',
      now,
      now,
    );
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    expect(workbench.promoteActiveAssetToGlobal('asset-already-global')).toEqual({
      ok: false,
      message: '该规则已经是全局生效',
    });
    expect(workbench.promoteActiveAssetToGlobal('asset-l2-skill')).toEqual({
      ok: false,
      message: '专属技能绑定具体项目命令与路径，暂不支持升级为全局规则',
    });
    expect(workbench.promoteActiveAssetToGlobal('asset-non-existent')).toEqual({
      ok: false,
      message: '未找到对应的已启用规则',
    });
  });

  it('4. 通过 UnixSocketServer / LiveDaemon 发送 distill_promote_asset_global IPC 消息走通闭环并返回 ack(ok: true)', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'ipc-promote-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const projectRulesPath = vigilProjectPolicyPath(repoDir, { homeDir: home, vigilRoot });
    await mkdir(path.dirname(projectRulesPath), { recursive: true });
    const guardRule = {
      id: 'sf-guard-ipc',
      pattern: '\\brm\\s+-rf\\s+/etc\\b',
      action: 'deny',
      reason: '禁止删除系统目录',
      enabled: true,
      assetId: 'asset-ipc-promote',
      source: 'smartflow',
    };
    await writeFile(
      projectRulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [guardRule],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L3_HOOK', 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      'asset-ipc-promote',
      repoDir,
      '禁止删除系统目录',
      'fp:ipc-promote',
      JSON.stringify([projectRulesPath]),
      now - 4000,
      now - 4000,
      JSON.stringify({ kind: 'commandGuard', rule: guardRule }),
    );
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const socketPath = path.join(home, 'pulse-promote.sock');
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: workbench,
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const msgs: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => msgs.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    client.send({
      type: 'distill_promote_asset_global',
      assetId: 'asset-ipc-promote',
    });

    const ackMsg = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'distill_promote_asset_global',
        ),
      'distill_promote_asset_global ack',
    );
    expect(ackMsg.ok).toBe(true);
    expect(ackMsg.detail).toBe('已升级为全局硬拦截（对本机所有项目生效）');
    expect(ackMsg.message).toBe('已升级为全局硬拦截（对本机所有项目生效）');

    const updateMsg = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.distilledObservability?.activeRules.some(
              (r) => r.assetId === 'asset-ipc-promote' && r.scope === 'global',
            ) === true,
        ),
      'asset_candidates_update with global observability',
    );
    const updatedItem = updateMsg.distilledObservability?.activeRules.find(
      (r) => r.assetId === 'asset-ipc-promote',
    );
    expect(updatedItem?.scope).toBe('global');
    expect(updatedItem?.targetPaths).toEqual([defaultGlobalPolicyPath(home)]);
  });
});

describe('demoteActiveAssetToProject', () => {
  it('1. 对称往返 L3_HOOK：项目规则 → 升级全局（观测可见 originProjectKey）→ 退回原项目 rules.json 且全局已清除', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoA = path.join(home, 'work', 'roundtrip-repo');
    await mkdir(path.join(repoA, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const projectRulesPath = vigilProjectPolicyPath(repoA, { homeDir: home, vigilRoot });
    await mkdir(path.dirname(projectRulesPath), { recursive: true });
    const guardRule = {
      id: 'sf-guard-roundtrip',
      pattern: '\\bgit\\s+push\\s+--force\\b',
      action: 'deny',
      reason: '禁止强制 push',
      enabled: true,
      assetId: 'asset-l3-roundtrip',
      source: 'smartflow',
    };
    await writeFile(
      projectRulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [guardRule],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L3_HOOK', 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      'asset-l3-roundtrip',
      repoA,
      '禁止强制 push',
      'fp:l3-roundtrip',
      JSON.stringify([projectRulesPath]),
      now - 5000,
      now - 5000,
      JSON.stringify({ kind: 'commandGuard', rule: guardRule }),
    );
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    // 1) 升级全局
    expect(workbench.promoteActiveAssetToGlobal('asset-l3-roundtrip').ok).toBe(true);
    const snapGlobal = workbench.getWorkbenchSnapshot();
    const globalObsItem = snapGlobal.observability?.activeRules.find(
      (r) => r.assetId === 'asset-l3-roundtrip',
    );
    expect(globalObsItem?.scope).toBe('global');
    expect(globalObsItem?.originProjectKey).toBe(repoA);

    // 2) 退回原项目
    const demoteRes = workbench.demoteActiveAssetToProject('asset-l3-roundtrip');
    expect(demoteRes.ok).toBe(true);
    expect(demoteRes.message).toContain(`已退回至项目「${repoA}」生效`);

    // 3) 全局 rules.json 已清除，原项目 rules.json 已恢复
    const globalPolicyDoc = JSON.parse(
      await readFile(defaultGlobalPolicyPath(home), 'utf8'),
    ) as { commandGuards: Array<{ id: string }> };
    expect(globalPolicyDoc.commandGuards).toEqual([]);

    const projectPolicyDoc = JSON.parse(await readFile(projectRulesPath, 'utf8')) as {
      commandGuards: Array<{ id: string; assetId?: string }>;
    };
    expect(projectPolicyDoc.commandGuards).toHaveLength(1);
    expect(projectPolicyDoc.commandGuards[0]?.id).toBe('sf-guard-roundtrip');
    expect(projectPolicyDoc.commandGuards[0]?.assetId).toBe('asset-l3-roundtrip');

    // 4) SQLite 与观测快照已恢复 project scope
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const row = verifyDb
      .prepare('SELECT scope, project_key, target_paths_json FROM assets WHERE asset_id = ?')
      .get('asset-l3-roundtrip') as {
      scope: string;
      project_key: string | null;
      target_paths_json: string;
    };
    verifyDb.close();
    expect(row.scope).toBe('project');
    expect(row.project_key).toBe(repoA);
    expect(JSON.parse(row.target_paths_json)).toEqual([projectRulesPath]);

    const snapProject = workbench.getWorkbenchSnapshot();
    const projectObsItem = snapProject.observability?.activeRules.find(
      (r) => r.assetId === 'asset-l3-roundtrip',
    );
    expect(projectObsItem?.scope).toBe('project');
    expect(projectObsItem?.originProjectKey).toBeUndefined();
  });

  it('2. 对称往返 L1_RULE（含 file-hints）：升级全局后再退回原项目，恢复私域手册与 file-hints.json', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'l1-roundtrip');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const handbookStore = new FsHandbookStore({ homeDir: home, vigilRoot });
    handbookStore.upsertRuleSync({
      id: 'asset-l1-roundtrip',
      title: '严禁修改公共协议字段后漏跑检查',
      body: '修改 src/ports/** 后必须执行 npm run check:purity 与 npm run typecheck。',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectName: 'l1-roundtrip',
      projectCwd: repoDir,
      createdAt: Date.now() - 5000,
    });
    upsertProjectFileHintSync(
      repoDir,
      {
        id: 'asset-l1-roundtrip',
        assetId: 'asset-l1-roundtrip',
        title: '严禁修改公共协议字段后漏跑检查',
        category: 'engineering_redline',
        files: ['src/ports/live.ts'],
        reminder: '修改端口契约后运行 check:purity',
        enabled: true,
        createdAt: Date.now() - 5000,
        updatedAt: Date.now() - 5000,
      },
      { homeDir: home, vigilRoot },
    );

    const projectHandbookPath = vigilProjectHandbookPath(repoDir, { homeDir: home, vigilRoot });
    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      'asset-l1-roundtrip',
      repoDir,
      '严禁修改公共协议字段后漏跑检查',
      'fp:l1-roundtrip',
      JSON.stringify([projectHandbookPath]),
      now - 5000,
      now - 5000,
      '修改 src/ports/** 后必须执行 npm run check:purity 与 npm run typecheck。',
    );
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    expect(workbench.promoteActiveAssetToGlobal('asset-l1-roundtrip').ok).toBe(true);
    expect(readProjectFileHintsSync(repoDir, { homeDir: home, vigilRoot })).toEqual([]);
    const globalHandbookPath = path.join(
      vigilHandbookRulesDir({ homeDir: home, vigilRoot }),
      'boundary.md',
    );
    expect(existsSync(globalHandbookPath)).toBe(true);

    const demoteRes = workbench.demoteActiveAssetToProject('asset-l1-roundtrip');
    expect(demoteRes.ok).toBe(true);

    expect(existsSync(globalHandbookPath)).toBe(false);
    expect(existsSync(projectHandbookPath)).toBe(true);
    const projectMd = await readFile(projectHandbookPath, 'utf8');
    expect(projectMd).toContain('id=asset-l1-roundtrip');

    const restoredHints = readProjectFileHintsSync(repoDir, { homeDir: home, vigilRoot });
    expect(restoredHints).toHaveLength(1);
    expect(restoredHints[0]?.files).toEqual(['src/ports/live.ts']);
  });

  it('3. 兼容无 meta_json 的旧版全局规则（retro_honour_4_b22fc805）：通过复盘报告与 sessions 兜底解析并成功退回原项目', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const honourRepo = path.join(home, 'work', 'honour');
    const retroDir = path.join(vigilRoot, 'retrospectives');
    await mkdir(path.join(honourRepo, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(retroDir, { recursive: true });

    const globalPolicyPath = defaultGlobalPolicyPath(home);
    await mkdir(path.dirname(globalPolicyPath), { recursive: true });
    const legacyRule = {
      id: 'retro-honour-guard',
      pattern: '\\bmvn\\s+deploy\\b',
      action: 'confirm',
      reason: '发布前需确认',
      assetId: 'retro_honour_4_b22fc805',
      source: 'smartflow',
    };
    await writeFile(
      globalPolicyPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [legacyRule],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    // 写入无 meta_json 的全局资产（模拟 Phase 2 之前升级）
    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L3_HOOK', 'global', NULL, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      'retro_honour_4_b22fc805',
      '发布前确认',
      'retro:retro_honour_4_b22fc805',
      JSON.stringify([globalPolicyPath]),
      now - 10_000,
      now - 10_000,
      JSON.stringify({ kind: 'commandGuard', rule: legacyRule }),
    );
    // 也插入一个仅靠 asset_id 前缀 + sessions 兜底解析的规则
    const legacyRule2 = {
      id: 'retro-honour-guard-2',
      pattern: '\\bmvn\\s+clean\\s+install\\b',
      action: 'confirm',
      reason: '构建确认',
      assetId: 'retro_honour_9_deadbeef',
      source: 'smartflow',
    };
    const globalDoc = JSON.parse(await readFile(globalPolicyPath, 'utf8')) as {
      commandGuards: unknown[];
    };
    globalDoc.commandGuards.push(legacyRule2);
    await writeFile(globalPolicyPath, JSON.stringify(globalDoc, null, 2), 'utf8');
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L3_HOOK', 'global', NULL, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      'retro_honour_9_deadbeef',
      '构建确认',
      'retro:retro_honour_9_deadbeef',
      JSON.stringify([globalPolicyPath]),
      now - 9_000,
      now - 9_000,
      JSON.stringify({ kind: 'commandGuard', rule: legacyRule2 }),
    );
    db.prepare(
      `INSERT INTO sessions (session_id, agent, cwd, project_key, started_at, last_active_at)
       VALUES ('s-honour', 'claude', ?, 'honour', ?, ?)`,
    ).run(honourRepo, now - 20_000, now - 1_000);
    db.close();

    // 复盘报告记录 retro_honour_4_b22fc805
    await writeFile(
      path.join(retroDir, 'honour-12345678.json'),
      JSON.stringify({
        reportId: 'rep-honour',
        projectKey: 'honour',
        projectName: 'honour',
        projectCwd: honourRepo,
        generatedAt: now - 15_000,
        items: [
          {
            itemId: 'retro_honour_4_b22fc805',
            adoptedAssetId: 'retro_honour_4_b22fc805',
            title: '发布前确认',
            status: 'adopted',
          },
        ],
      }),
      'utf8',
    );

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    // 1) 观测快照自动识别 originProjectKey === 'honour'
    const snap = workbench.getWorkbenchSnapshot();
    const obs1 = snap.observability?.activeRules.find(
      (r) => r.assetId === 'retro_honour_4_b22fc805',
    );
    const obs2 = snap.observability?.activeRules.find(
      (r) => r.assetId === 'retro_honour_9_deadbeef',
    );
    expect(obs1?.originProjectKey).toBe('honour');
    expect(obs2?.originProjectKey).toBe('honour');

    // 2) 两条无 meta_json 历史规则均能退回原项目
    const res1 = workbench.demoteActiveAssetToProject('retro_honour_4_b22fc805');
    expect(res1.ok).toBe(true);
    expect(res1.message).toContain('已退回至项目「honour」生效');

    const res2 = workbench.demoteActiveAssetToProject('retro_honour_9_deadbeef');
    expect(res2.ok).toBe(true);
    expect(res2.message).toContain('已退回至项目「honour」生效');

    const honourRulesPath = vigilProjectPolicyPath(honourRepo, { homeDir: home, vigilRoot });
    const honourPolicy = JSON.parse(await readFile(honourRulesPath, 'utf8')) as {
      commandGuards: Array<{ id: string }>;
    };
    expect(honourPolicy.commandGuards.map((g) => g.id).sort()).toEqual([
      'retro-honour-guard',
      'retro-honour-guard-2',
    ]);

    const updatedGlobal = JSON.parse(await readFile(globalPolicyPath, 'utf8')) as {
      commandGuards: unknown[];
    };
    expect(updatedGlobal.commandGuards).toEqual([]);
  });

  it('4. 边界校验：缺原项目目录、非全局规则、L2_SKILL 均返回清晰中文错误，IPC distill_demote_asset_project 闭环生效', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'ipc-demote-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const globalPolicyPath = defaultGlobalPolicyPath(home);
    await mkdir(path.dirname(globalPolicyPath), { recursive: true });
    const guardRule = {
      id: 'sf-guard-ipc-demote',
      pattern: '\\brm\\s+-rf\\s+/var\\b',
      action: 'deny',
      reason: '禁止删除 /var',
      enabled: true,
      assetId: 'asset-ipc-demote',
      source: 'smartflow',
    };
    await writeFile(
      globalPolicyPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [guardRule],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createMinimalWorkbenchDb(dbPath);
    db.exec('ALTER TABLE assets ADD COLUMN meta_json TEXT;');
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content, meta_json)
       VALUES (?, 'L3_HOOK', 'global', NULL, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    ).run(
      'asset-ipc-demote',
      '禁止删除 /var',
      'fp:ipc-demote',
      JSON.stringify([globalPolicyPath]),
      now - 4000,
      now - 4000,
      JSON.stringify({ kind: 'commandGuard', rule: guardRule }),
      JSON.stringify({ originProjectKey: 'ipc-demote-repo', originProjectCwd: repoDir }),
    );
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at)
       VALUES ('asset-no-origin', 'L1_RULE', 'global', NULL, '纯全局无来源', 'fp:no-origin', '[]', 'active', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at)
       VALUES ('asset-proj-only', 'L1_RULE', 'project', ?, '项目规则', 'fp:proj-only', '[]', 'active', ?, ?)`,
    ).run(repoDir, now, now);
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    expect(workbench.demoteActiveAssetToProject('asset-no-origin')).toEqual({
      ok: false,
      message: '未找到该全局规则的原项目目录，无法退回',
    });
    expect(workbench.demoteActiveAssetToProject('asset-proj-only')).toEqual({
      ok: false,
      message: '该规则当前已是项目级生效，无需退回',
    });

    const socketPath = path.join(home, 'pulse-demote.sock');
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: workbench,
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const msgs: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => msgs.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    client.send({
      type: 'distill_demote_asset_project',
      assetId: 'asset-ipc-demote',
    });

    const ackMsg = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'distill_demote_asset_project',
        ),
      'distill_demote_asset_project ack',
    );
    expect(ackMsg.ok).toBe(true);
    expect(ackMsg.detail).toContain('已退回至项目「ipc-demote-repo」生效');

    const projectRulesPath = vigilProjectPolicyPath(repoDir, { homeDir: home, vigilRoot });
    const updateMsg = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.distilledObservability?.activeRules.some(
              (r) => r.assetId === 'asset-ipc-demote' && r.scope === 'project',
            ) === true,
        ),
      'asset_candidates_update with project observability',
    );
    const demotedItem = updateMsg.distilledObservability?.activeRules.find(
      (r) => r.assetId === 'asset-ipc-demote',
    );
    expect(demotedItem?.scope).toBe('project');
    expect(demotedItem?.targetPaths).toEqual([projectRulesPath]);
  });
});
