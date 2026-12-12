import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { FsArtifactRegistry } from '../src/adapters/managed-artifacts/fs-artifact-registry.js';
import { writeExecutableSkillSync } from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import {
  readProjectFileHintsSync,
  upsertProjectFileHintSync,
} from '../src/adapters/managed-artifacts/fs-file-hint-store.js';
import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';
import {
  vigilProjectHandbookPath,
  vigilProjectPolicyPath,
} from '../src/adapters/managed-artifacts/paths.js';
import { defaultGlobalPolicyPath } from '../src/adapters/policy/fs-policy-loader.js';
import { SqliteAssetWorkbenchAdapter } from '../src/adapters/smartflow/asset-workbench.js';
import { DistillPolicyStore } from '../src/adapters/smartflow/distill-policy-store.js';
import { ProjectRetrospectiveService } from '../src/adapters/smartflow/project-retrospective-service.js';
import { FsRetrospectiveReportStore } from '../src/adapters/smartflow/retrospective-report-store.js';
import type { ProjectRetrospectiveReport } from '../src/domain/distillation/retrospective-types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-phase2-w2a-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

function createTraceDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      project_key TEXT,
      cwd TEXT,
      started_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS turns (
      turn_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_seq INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      user_prompt TEXT
    );
    CREATE TABLE IF NOT EXISTS tool_invocations (
      invocation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      raw_tool_name TEXT,
      action_kind TEXT,
      raw_command TEXT,
      cmd_skeleton TEXT,
      primary_target TEXT,
      args_json TEXT,
      is_error INTEGER DEFAULT 0,
      exit_code INTEGER,
      error_snippet TEXT
    );
    CREATE TABLE IF NOT EXISTS signals (
      signal_id TEXT PRIMARY KEY,
      signal_type TEXT NOT NULL,
      project_key TEXT,
      fingerprint TEXT NOT NULL,
      session_id TEXT NOT NULL,
      detected_at INTEGER NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      evidence_ids_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      llm_verdict_json TEXT,
      status TEXT NOT NULL DEFAULT 'raw'
    );
    CREATE TABLE IF NOT EXISTS policy_hits (
      hit_id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      agent TEXT NOT NULL,
      project_key TEXT,
      rule_id TEXT,
      rule_kind TEXT,
      decision TEXT NOT NULL,
      tool_name TEXT,
      target TEXT,
      asset_id TEXT
    );
    CREATE TABLE IF NOT EXISTS assets (
      asset_id TEXT PRIMARY KEY,
      level TEXT NOT NULL,
      scope TEXT NOT NULL,
      project_key TEXT,
      title TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      signal_fingerprint TEXT,
      target_paths_json TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT 'h0',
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
      dismiss_reason TEXT,
      meta_json TEXT
    );
  `);
  return db;
}

describe('Phase 2 W2-A: Disk-Truth 单一事实源、生命周期收敛与清理边界', () => {
  it('1. reconcileDiskTruth 与 syncExternalPolicyRuleDeleted/Upserted：磁盘删改后自动归档并拒绝从 final_content 假展示', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'truth-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const rulesPath = vigilProjectPolicyPath(repoDir, { homeDir: home, vigilRoot });
    await mkdir(path.dirname(rulesPath), { recursive: true });
    await writeFile(
      rulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'guard-disk-del',
              pattern: '\\brm\\s+-rf\\s+/var/data\\b',
              action: 'confirm',
              reason: '确认删除数据目录',
              enabled: true,
              assetId: 'asset-l3-disk-del',
            },
            {
              id: 'guard-ext-del',
              pattern: '\\bgit\\s+reset\\s+--hard\\b',
              action: 'deny',
              reason: '禁止硬重置',
              enabled: true,
              assetId: 'asset-l3-ext-del',
            },
            {
              id: 'guard-upsert',
              pattern: '\\bnpm\\s+publish\\b',
              action: 'confirm',
              reason: '发包确认',
              enabled: true,
              assetId: 'asset-l3-upsert',
            },
          ],
          codeRules: [
            {
              id: 'code-red-1',
              files: ['**/*.ts'],
              forbidPattern: 'eval\\(',
              severity: 'red',
              reason: '禁止 eval',
              assetId: 'asset-l3-code',
            },
          ],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    // L2_SKILL on disk
    const skillRes = writeExecutableSkillSync(
      {
        slug: 'truth-check',
        assetId: 'asset-l2-truth',
        title: '检查工作流',
        description: '测试技能',
        projectName: 'truth-repo',
        projectCwd: repoDir,
        steps: [{ command: 'npm run typecheck' }],
      },
      { homeDir: home, vigilRoot },
    );

    // L1_RULE with carrier vs empty target_paths_json
    const handbookStore = new FsHandbookStore({ homeDir: home, vigilRoot });
    const l1Stored = handbookStore.upsertRuleSync({
      id: 'asset-l1-disk',
      title: '禁止忽略编译错误',
      body: '必须先跑 typecheck。',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectCwd: repoDir,
      projectName: 'truth-repo',
    });

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    const insertAsset = db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, ?, 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
    );
    insertAsset.run(
      'asset-l3-disk-del',
      'L3_HOOK',
      repoDir,
      '确认删除数据目录',
      'fp:l3-disk-del',
      JSON.stringify([rulesPath]),
      now - 5000,
      now - 5000,
      JSON.stringify({
        kind: 'commandGuard',
        rule: { id: 'guard-disk-del', pattern: '\\brm\\s+-rf\\s+/var/data\\b', action: 'confirm' },
      }),
    );
    insertAsset.run(
      'asset-l3-ext-del',
      'L3_HOOK',
      repoDir,
      '禁止硬重置',
      'fp:l3-ext-del',
      JSON.stringify([rulesPath]),
      now - 5000,
      now - 5000,
      JSON.stringify({
        kind: 'commandGuard',
        rule: { id: 'guard-ext-del', pattern: '\\bgit\\s+reset\\s+--hard\\b', action: 'deny' },
      }),
    );
    insertAsset.run(
      'asset-l3-upsert',
      'L3_HOOK',
      repoDir,
      '发包确认',
      'fp:l3-upsert',
      JSON.stringify([rulesPath]),
      now - 5000,
      now - 5000,
      JSON.stringify({
        kind: 'commandGuard',
        rule: { id: 'guard-upsert', pattern: '\\bnpm\\s+publish\\b', action: 'confirm' },
      }),
    );
    insertAsset.run(
      'asset-l3-code',
      'L3_HOOK',
      repoDir,
      '禁止 eval',
      'fp:l3-code',
      JSON.stringify([rulesPath]),
      now - 5000,
      now - 5000,
      JSON.stringify({
        kind: 'codeRule',
        rule: { id: 'code-red-1', files: ['**/*.ts'], forbidPattern: 'eval\\(', severity: 'red' },
      }),
    );
    insertAsset.run(
      'asset-l2-truth',
      'L2_SKILL',
      repoDir,
      '检查工作流',
      'fp:l2-truth',
      JSON.stringify([skillRes.skillMdPath]),
      now - 5000,
      now - 5000,
      '<!-- vigil-executable-skill slug=truth-check -->',
    );
    insertAsset.run(
      'asset-l1-disk',
      'L1_RULE',
      repoDir,
      '禁止忽略编译错误',
      'fp:l1-disk',
      JSON.stringify([l1Stored.filePath]),
      now - 5000,
      now - 5000,
      '必须先跑 typecheck。',
    );
    insertAsset.run(
      'asset-l1-empty-targets',
      'L1_RULE',
      repoDir,
      '空载体路径保守不误归档',
      'fp:l1-empty',
      '[]',
      now - 5000,
      now - 5000,
      '保守保留',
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

    // Verify initial guardAction resolved from disk (confirm for commandGuard, deny for codeRule severity=red)
    const initialObs = workbench.getActiveObservabilitySnapshot(now);
    const byIdInit = new Map(initialObs.activeRules.map((r) => [r.assetId, r]));
    expect(byIdInit.get('asset-l3-disk-del')?.guardAction).toBe('confirm');
    expect(byIdInit.get('asset-l3-code')?.guardAction).toBe('deny');
    expect(byIdInit.has('asset-l1-empty-targets')).toBe(true);

    // 1a) Delete `guard-disk-del` directly from rules.json, delete L2 SKILL.md, delete L1 handbook file
    const doc = JSON.parse(await readFile(rulesPath, 'utf8')) as {
      version: number;
      commandGuards: Array<{ id: string; pattern: string; action: string }>;
      codeRules: unknown[];
      deliveryContracts: unknown[];
    };
    doc.commandGuards = doc.commandGuards.filter((g) => g.id !== 'guard-disk-del');
    await writeFile(rulesPath, JSON.stringify(doc, null, 2), 'utf8');
    await unlink(skillRes.skillMdPath);
    await unlink(l1Stored.filePath);

    // Calling getActiveObservabilitySnapshot auto-reconciles disk truth
    const reconciledObs = workbench.getActiveObservabilitySnapshot(now + 1000);
    const activeIdsAfterReconcile = new Set(reconciledObs.activeRules.map((r) => r.assetId));
    expect(activeIdsAfterReconcile.has('asset-l3-disk-del')).toBe(false);
    expect(activeIdsAfterReconcile.has('asset-l2-truth')).toBe(false);
    expect(activeIdsAfterReconcile.has('asset-l1-disk')).toBe(false);
    // Conservative check: L1_RULE with empty target_paths_json is preserved
    expect(activeIdsAfterReconcile.has('asset-l1-empty-targets')).toBe(true);

    // 1b) External delete notification via syncExternalPolicyRuleDeleted
    const extDelRes = workbench.syncExternalPolicyRuleDeleted('guard-ext-del');
    expect(extDelRes).toEqual({
      affectedAssetIds: ['asset-l3-ext-del'],
      snapshotChanged: true,
    });
    expect(
      workbench.getActiveObservabilitySnapshot(now + 2000).activeRules.some(
        (r) => r.assetId === 'asset-l3-ext-del',
      ),
    ).toBe(false);

    // 1c) External upsert notification: update pattern + action, then enabled=false archives
    doc.commandGuards = doc.commandGuards.map((g) =>
      g.id === 'guard-upsert'
        ? { ...g, pattern: '\\bnpm\\s+publish\\s+--tag\\s+latest\\b', action: 'deny' }
        : g,
    );
    await writeFile(rulesPath, JSON.stringify(doc, null, 2), 'utf8');
    const upsertRes = workbench.syncExternalPolicyRuleUpserted('guard-upsert', {
      pattern: '\\bnpm\\s+publish\\s+--tag\\s+latest\\b',
      action: 'deny',
    });
    expect(upsertRes).toEqual({
      affectedAssetIds: ['asset-l3-upsert'],
      snapshotChanged: true,
    });

    const obsAfterUpsert = workbench.getActiveObservabilitySnapshot(now + 3000);
    const upsertedRule = obsAfterUpsert.activeRules.find((r) => r.assetId === 'asset-l3-upsert');
    expect(upsertedRule?.pattern).toBe('\\bnpm\\s+publish\\s+--tag\\s+latest\\b');
    expect(upsertedRule?.guardAction).toBe('deny');

    const disableViaUpsert = workbench.syncExternalPolicyRuleUpserted('guard-upsert', {
      enabled: false,
    });
    expect(disableViaUpsert).toEqual({
      affectedAssetIds: ['asset-l3-upsert'],
      snapshotChanged: true,
    });
    expect(
      workbench.getActiveObservabilitySnapshot(now + 4000).activeRules.some(
        (r) => r.assetId === 'asset-l3-upsert',
      ),
    ).toBe(false);
  });

  it('2. L1 -> L3 升维彻底清理磁盘 handbook 与 file-hints.json 并标为 archived(upgraded_to_l3)，且彻底移除 downgrade_l1_rule', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'l1-upgrade-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const handbookStore = new FsHandbookStore({ homeDir: home, vigilRoot });
    const l1Rule = handbookStore.upsertRuleSync({
      id: 'asset-l1-violated',
      title: '禁止在生产库直接执行 `rm -rf /tmp/prod-cache`',
      body: '严禁直接运行 `rm -rf /tmp/prod-cache` 删除生产缓存目录',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectCwd: repoDir,
      projectName: 'l1-upgrade-repo',
    });

    upsertProjectFileHintSync(
      repoDir,
      {
        id: 'asset-l1-violated',
        assetId: 'asset-l1-violated',
        title: '禁止在生产库直接执行 rm -rf /tmp/prod-cache',
        category: 'engineering_redline',
        files: ['scripts/deploy.sh'],
        reminder: '严禁直接删生产缓存',
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { homeDir: home, vigilRoot },
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-upg-1', 'claude-code', 'l1-upgrade-repo', repoDir, now - 10_000, now);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint, target_paths_json, status, violation_count, last_hit_at, created_at, adopted_at, final_content)
       VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, ?, 'violated', 3, ?, ?, ?, ?)`,
    ).run(
      'asset-l1-violated',
      repoDir,
      '禁止直接执行 `rm -rf /tmp/prod-cache`',
      'fp:l1-violated',
      'corr:l1-violated',
      JSON.stringify([l1Rule.filePath]),
      now - 1000,
      now - 10_000,
      now - 9_000,
      '严禁直接运行 `rm -rf /tmp/prod-cache`',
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

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const upgradeCand = snap.candidates.find((c) => c.violatedAssetId === 'asset-l1-violated');
    expect(upgradeCand).toBeDefined();

    const promoteRes = workbench.applyDecision({
      candidateId: upgradeCand!.id,
      action: 'promote',
      targetOptionId: 'vigil:policy:project',
    });
    expect(promoteRes.ok).toBe(true);

    // Handbook file & file-hints.json entry must be cleaned from disk
    expect(handbookStore.listRulesSync().some((r) => r.id === 'asset-l1-violated')).toBe(false);
    expect(existsSync(l1Rule.filePath)).toBe(false);
    expect(readProjectFileHintsSync(repoDir, { homeDir: home, vigilRoot })).toEqual([]);

    // SQLite row archived with upgraded_to_l3, never silent 'upgraded' ghost
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const row = verifyDb
      .prepare('SELECT status, dismiss_reason, meta_json FROM assets WHERE asset_id = ?')
      .get('asset-l1-violated') as {
      status: string;
      dismiss_reason: string | null;
      meta_json: string | null;
    };
    verifyDb.close();
    expect(row.status).toBe('archived');
    expect(row.dismiss_reason).toBe('upgraded_to_l3');
    expect(row.meta_json).toContain('upgraded_to_l3');

    // Runtime defensive check: downgrade_l1_rule is rejected
    const skillRes = writeExecutableSkillSync(
      {
        slug: 'no-downgrade-skill',
        assetId: 'asset-l2-nodown',
        title: '测试不可降级技能',
        description: '验证移除 downgrade_l1_rule',
        projectName: 'l1-upgrade-repo',
        projectCwd: repoDir,
        steps: [{ command: 'npm run typecheck' }],
      },
      { homeDir: home, vigilRoot },
    );
    const db2 = new DatabaseSync(dbPath);
    db2
      .prepare(
        `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at)
         VALUES ('asset-l2-nodown', 'L2_SKILL', 'project', ?, '测试不可降级技能', 'fp:nodown', ?, 'active', ?)`,
      )
      .run(repoDir, JSON.stringify([skillRes.skillMdPath]), now);
    db2.close();

    const invalidEvolve = (
      workbench as unknown as {
        evolveSkillAsset: (id: string, action: string) => { ok: boolean; message: string };
      }
    ).evolveSkillAsset('asset-l2-nodown', 'downgrade_l1_rule');
    expect(invalidEvolve.ok).toBe(false);
    expect(existsSync(skillRes.skillMdPath)).toBe(true);
  });

  it('3. promoteActiveAssetToGlobal 清理 L1 原项目 file-hints.json、剥离 L3 deliveryContracts 并保留 originProjectKey', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'global-promote-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const handbookStore = new FsHandbookStore({ homeDir: home, vigilRoot });
    const l1Stored = handbookStore.upsertRuleSync({
      id: 'asset-l1-to-global',
      title: '严禁绕过单测直接交付',
      body: '每次修改逻辑后必须执行 vitest 验证。',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectCwd: repoDir,
      projectName: 'global-promote-repo',
    });
    upsertProjectFileHintSync(
      repoDir,
      {
        id: 'asset-l1-to-global',
        assetId: 'asset-l1-to-global',
        title: '严禁绕过单测直接交付',
        category: 'engineering_redline',
        files: ['src/index.ts'],
        reminder: '修改后先跑 vitest',
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { homeDir: home, vigilRoot },
    );

    const projectRulesPath = vigilProjectPolicyPath(repoDir, { homeDir: home, vigilRoot });
    await mkdir(path.dirname(projectRulesPath), { recursive: true });
    await writeFile(
      projectRulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'guard-promote-mix',
              pattern: '\\bcurl\\s+.*\\|\\s*sh\\b',
              action: 'deny',
              reason: '禁止 curl | sh',
              assetId: 'asset-l3-to-global',
            },
          ],
          codeRules: [],
          deliveryContracts: [
            {
              id: 'orphan-contract',
              whenModified: ['src/**'],
              requireVerify: ['npm test'],
              label: '孤儿交付契约',
              verifyHint: 'npm test',
              assetId: 'asset-l3-to-global',
            },
            {
              id: 'contract-only-rule',
              whenModified: ['src/**'],
              requireVerify: ['npm run build'],
              label: '纯交付契约',
              verifyHint: 'npm run build',
              assetId: 'asset-l3-contract-only',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, ?, 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
    );
    insert.run(
      'asset-l1-to-global',
      'L1_RULE',
      repoDir,
      '严禁绕过单测直接交付',
      'fp:l1-g',
      JSON.stringify([l1Stored.filePath]),
      now,
      now,
      '每次修改逻辑后必须执行 vitest 验证。',
    );
    insert.run(
      'asset-l3-to-global',
      'L3_HOOK',
      repoDir,
      '禁止 curl | sh',
      'fp:l3-g',
      JSON.stringify([projectRulesPath]),
      now,
      now,
      JSON.stringify({
        kind: 'commandGuard',
        rule: { id: 'guard-promote-mix', pattern: '\\bcurl\\s+.*\\|\\s*sh\\b', action: 'deny' },
      }),
    );
    insert.run(
      'asset-l3-contract-only',
      'L3_HOOK',
      repoDir,
      '纯交付契约',
      'fp:l3-c-only',
      JSON.stringify([projectRulesPath]),
      now,
      now,
      JSON.stringify({
        kind: 'deliveryContract',
        rule: {
          id: 'contract-only-rule',
          whenModified: ['src/**'],
          requireVerify: ['npm run build'],
          label: '纯交付契约',
          verifyHint: 'npm run build',
        },
      }),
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

    // L1 promote cleans original project's file-hints.json and records originProjectKey
    const l1Res = workbench.promoteActiveAssetToGlobal('asset-l1-to-global');
    expect(l1Res.ok).toBe(true);
    expect(readProjectFileHintsSync(repoDir, { homeDir: home, vigilRoot })).toEqual([]);

    // L3 promote strips deliveryContracts and rejects contract-only assets
    const l3Res = workbench.promoteActiveAssetToGlobal('asset-l3-to-global');
    expect(l3Res.ok).toBe(true);
    const contractOnlyRes = workbench.promoteActiveAssetToGlobal('asset-l3-contract-only');
    expect(contractOnlyRes.ok).toBe(false);

    const globalPolicyDoc = JSON.parse(
      await readFile(defaultGlobalPolicyPath(home), 'utf8'),
    ) as {
      commandGuards: Array<{ id: string }>;
      deliveryContracts: Array<{ id: string }>;
    };
    expect(globalPolicyDoc.commandGuards.map((g) => g.id)).toEqual(['guard-promote-mix']);
    expect(globalPolicyDoc.deliveryContracts).toEqual([]);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const l1Meta = verifyDb
      .prepare('SELECT scope, project_key, meta_json FROM assets WHERE asset_id = ?')
      .get('asset-l1-to-global') as {
      scope: string;
      project_key: string | null;
      meta_json: string | null;
    };
    const l3Meta = verifyDb
      .prepare('SELECT scope, project_key, meta_json FROM assets WHERE asset_id = ?')
      .get('asset-l3-to-global') as {
      scope: string;
      project_key: string | null;
      meta_json: string | null;
    };
    verifyDb.close();
    expect(l1Meta.scope).toBe('global');
    expect(l1Meta.project_key).toBeNull();
    expect(JSON.parse(l1Meta.meta_json ?? '{}')).toMatchObject({ originProjectKey: repoDir });
    expect(l3Meta.scope).toBe('global');
    expect(l3Meta.project_key).toBeNull();
    expect(JSON.parse(l3Meta.meta_json ?? '{}')).toMatchObject({ originProjectKey: repoDir });
  });

  it('4. skillTokens 排除 rules.json 等通用文件名，不因读到 rules.json 产生假 scriptRunCount', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'skill-token-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });

    const skillRes = writeExecutableSkillSync(
      {
        slug: 'purity-verify',
        assetId: 'asset-l2-purity',
        title: '纯度验证技能',
        description: '验证脚本',
        projectName: 'skill-token-repo',
        projectCwd: repoDir,
        deliveryGateEnabled: true,
        steps: [{ command: 'npm run check:purity' }],
      },
      { homeDir: home, vigilRoot },
    );

    const projectRulesPath = vigilProjectPolicyPath(repoDir, { homeDir: home, vigilRoot });
    await mkdir(path.dirname(projectRulesPath), { recursive: true });
    await writeFile(
      projectRulesPath,
      JSON.stringify({ version: 1, commandGuards: [], codeRules: [], deliveryContracts: [] }),
      'utf8',
    );

    const now = Date.now();
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-sk-1', 'claude-code', 'skill-token-repo', repoDir, now - 10_000, now);
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L2_SKILL', 'project', ?, '纯度验证技能', 'fp:sk-purity', ?, 'active', ?, ?, ?)`,
    ).run(
      'asset-l2-purity',
      repoDir,
      JSON.stringify([skillRes.skillMdPath, projectRulesPath]),
      now - 5000,
      now - 5000,
      '<!-- vigil-executable-skill slug=purity-verify -->',
    );
    // Tool invocation reading unrelated rules.json — MUST NOT count as running purity-verify skill!
    db.prepare(
      `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target, args_json)
       VALUES ('inv-noise-rules', 's-sk-1', 't1', 1, ?, 'read_file', 'Read', 'inspect', ?, ?)`,
    ).run(now - 1000, '/some/other/repo/.agentpulse/rules.json', JSON.stringify({ path: 'rules.json' }));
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

    const obs = workbench.getActiveObservabilitySnapshot(now);
    const skillRule = obs.activeRules.find((r) => r.assetId === 'asset-l2-purity');
    expect(skillRule).toBeDefined();
    expect(skillRule?.totalHits).toBe(0);
    expect(obs.auditRecords.some((a) => a.id === 'skill:inv-noise-rules')).toBe(false);
  });

  it('5. recordRetrospectiveDismissalNegativeSample 写入负样本生效，且 markAssetsDisabledInReports 批量清理失效关联', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'retro-neg-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createTraceDb(dbPath);
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-neg-1', 'claude-code', 'retro-neg-repo', repoDir, now - 10_000, now);
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-neg-1', 'correction', 'retro-neg-repo', 'cmd:rm -rf /tmp/retro-ignored', 's-neg-1', ?, 0.95, '[]', ?, 'raw')`,
    ).run(
      now - 2000,
      JSON.stringify({
        command: 'rm -rf /tmp/retro-ignored',
        reason: '严禁执行 rm -rf /tmp/retro-ignored',
      }),
    );
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    expect(policyStore.getPolicy().idleSemanticBudgetPerDay).toBe(0);

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    workbench.recordRetrospectiveDismissalNegativeSample({
      projectKey: repoDir,
      title: '禁止删除临时复盘缓存',
      category: 'hard_guard',
      pattern: 'rm -rf /tmp/retro-ignored',
    });

    const memories = policyStore.getDismissedMemories();
    expect(memories.some((m) => m.fingerprint === 'rm -rf /tmp/retro-ignored')).toBe(true);
    expect(memories.some((m) => m.summary === '禁止删除临时复盘缓存')).toBe(true);

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    expect(
      snap.candidates.some((c) => c.draftContent.includes('rm -rf /tmp/retro-ignored')),
    ).toBe(false);

    // Batch markAssetsDisabledInReports resets multiple adopted items cleanly
    const reportStore = new FsRetrospectiveReportStore({
      baseDir: path.join(home, '.agentpulse', 'retrospectives'),
    });
    const report: ProjectRetrospectiveReport = {
      reportId: 'retro_batch_1',
      projectKey: repoDir,
      projectName: 'retro-neg-repo',
      projectCwd: repoDir,
      generatedAt: now,
      modelId: 'mock',
      dossierStats: {
        sessionCount: 1,
        turnCount: 2,
        debugEpisodeCount: 0,
        correctionEpisodeCount: 1,
        hotspotFileCount: 0,
      },
      executiveSummary: 'batch test',
      recurringThemes: [],
      items: [
        {
          itemId: 'item-a',
          category: 'hard_guard',
          exportKind: 'l3_hook',
          title: 'Rule A',
          problemStatement: 'p',
          rootCause: 'r',
          solutionBody: 's',
          affectedFiles: [],
          impactSummary: 'i',
          confidence: 0.9,
          status: 'adopted',
          adoptedAssetId: 'asset-batch-a',
          adoptedTargetPath: '/tmp/rules.json',
          decidedAt: now - 1000,
        },
        {
          itemId: 'item-b',
          category: 'troubleshooting_playbook',
          exportKind: 'l1_rule',
          title: 'Rule B',
          problemStatement: 'p',
          rootCause: 'r',
          solutionBody: 's',
          affectedFiles: [],
          impactSummary: 'i',
          confidence: 0.9,
          status: 'adopted',
          adoptedAssetId: 'asset-batch-b',
          adoptedTargetPath: '/tmp/handbook.md',
          decidedAt: now - 1000,
        },
      ],
      violatedExistingRules: [],
      filteredHallucinationCount: 0,
    };
    reportStore.save(report);
    const retroSvc = new ProjectRetrospectiveService({
      homeDir: home,
      dbPath,
      reportStore,
      now: () => now,
    });
    expect(retroSvc.markAssetsDisabledInReports(['asset-batch-a', 'asset-batch-b'])).toBe(2);
    const updatedReport = reportStore.load(repoDir);
    expect(updatedReport?.items.every((i) => i.status === 'pending')).toBe(true);
    expect(updatedReport?.items.every((i) => i.adoptedAssetId === undefined)).toBe(true);
  });

  it('6. purgeLocalDataSafely 彻底清理 retrospectives/、distill-policy.json、guard-state/ 与 usage-ledger.jsonl', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const agentPulseDir = path.join(home, '.agentpulse');
    await mkdir(path.join(agentPulseDir, 'retrospectives'), { recursive: true });
    await mkdir(path.join(agentPulseDir, 'guard-state'), { recursive: true });
    await mkdir(path.join(vigilRoot, 'retrospectives'), { recursive: true });
    await mkdir(path.join(vigilRoot, 'guard-state'), { recursive: true });

    const targets = [
      path.join(agentPulseDir, 'retrospectives', 'demo.json'),
      path.join(agentPulseDir, 'distill-policy.json'),
      path.join(agentPulseDir, 'guard-state', 'state.json'),
      path.join(agentPulseDir, 'usage-ledger.jsonl'),
      path.join(vigilRoot, 'retrospectives', 'demo.json'),
      path.join(vigilRoot, 'distill-policy.json'),
      path.join(vigilRoot, 'guard-state', 'state.json'),
    ];
    for (const file of targets) {
      await writeFile(file, '{"ok":true}\n', 'utf8');
      expect(existsSync(file)).toBe(true);
    }

    const handbookStore = new FsHandbookStore({ homeDir: home, vigilRoot });
    const registry = new FsArtifactRegistry({
      homeDir: home,
      vigilRoot,
      handbookStore,
    });

    const res = await registry.uninstallAll('purge_local_data');
    expect(res.ok).toBe(true);

    for (const file of targets) {
      expect(existsSync(file)).toBe(false);
    }
    expect(existsSync(path.join(agentPulseDir, 'retrospectives'))).toBe(false);
    expect(existsSync(path.join(agentPulseDir, 'guard-state'))).toBe(false);
    expect(existsSync(path.join(vigilRoot, 'retrospectives'))).toBe(false);
    expect(existsSync(path.join(vigilRoot, 'guard-state'))).toBe(false);
  });
});
