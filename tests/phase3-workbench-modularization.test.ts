import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import {
  SqliteAssetWorkbenchAdapter,
  compilePolicyDraftForCandidate,
  ensureAssetsReviewColumns,
  isLegacyMigratedSignal,
  overlapsL0EfficiencyPlaybook,
} from '../src/adapters/smartflow/asset-workbench.js';
import {
  ASSETS_TABLE_DDL,
  ensureAssetsReviewColumns as ensureFromTypes,
} from '../src/adapters/smartflow/workbench/workbench-types.js';
import {
  buildPolicyPreviewDiff,
  compilePolicyDraftForCandidate as compileFromModule,
  parseAndValidateL3Rule,
} from '../src/adapters/smartflow/workbench/policy-compiler.js';
import {
  reconcileDiskTruth,
  resolveL3PolicyPaths,
} from '../src/adapters/smartflow/workbench/disk-reconciler.js';
import {
  buildDistilledObservabilitySnapshot,
  getActiveObservabilitySnapshot,
} from '../src/adapters/smartflow/workbench/observability-aggregator.js';
import {
  applyPromote,
  disableActiveAsset,
  promoteActiveAssetToGlobal,
} from '../src/adapters/smartflow/workbench/asset-deployment.js';
import {
  rankAndCapCandidates,
} from '../src/adapters/smartflow/workbench/candidate-helpers.js';
import {
  buildProjectTargetOptions,
  loadProjectMap,
} from '../src/adapters/smartflow/workbench/corpus-and-targets.js';
import {
  buildSignalCandidates,
} from '../src/adapters/smartflow/workbench/signal-candidates.js';
import { FsHandbookStore } from '../src/adapters/managed-artifacts/fs-handbook-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 3 Workbench Modularization', () => {
  it('1. 子模块可独立导入且无循环依赖（静态 import 图校验）', () => {
    expect(typeof ensureFromTypes).toBe('function');
    expect(ensureFromTypes).toBe(ensureAssetsReviewColumns);
    expect(compileFromModule).toBe(compilePolicyDraftForCandidate);
    expect(typeof buildPolicyPreviewDiff).toBe('function');
    expect(typeof parseAndValidateL3Rule).toBe('function');
    expect(typeof reconcileDiskTruth).toBe('function');
    expect(typeof resolveL3PolicyPaths).toBe('function');
    expect(typeof buildDistilledObservabilitySnapshot).toBe('function');
    expect(typeof getActiveObservabilitySnapshot).toBe('function');
    expect(typeof applyPromote).toBe('function');
    expect(typeof disableActiveAsset).toBe('function');
    expect(typeof promoteActiveAssetToGlobal).toBe('function');
    expect(typeof rankAndCapCandidates).toBe('function');
    expect(typeof loadProjectMap).toBe('function');
    expect(typeof buildProjectTargetOptions).toBe('function');
    expect(typeof buildSignalCandidates).toBe('function');
    expect(typeof overlapsL0EfficiencyPlaybook).toBe('function');
    expect(typeof isLegacyMigratedSignal).toBe('function');

    // 验证 workbench/ 下各子模块存在且相互之间无双向 import（无循环依赖）
    const workbenchDir = join(process.cwd(), 'src/adapters/smartflow/workbench');
    const files = readdirSync(workbenchDir).filter((f) => f.endsWith('.ts')).sort();
    expect(files.length).toBeGreaterThanOrEqual(5);

    const edges = new Map<string, string[]>();
    for (const file of files) {
      const content = readFileSync(join(workbenchDir, file), 'utf8');
      const deps: string[] = [];
      for (const match of content.matchAll(/from\s+['"]\.\/([^'"]+?)\.js['"]/gu)) {
        const dep = `${match[1]}.ts`;
        if (dep !== file) {
          deps.push(dep);
        }
      }
      // 严禁子模块反向引用门面 asset-workbench.ts
      expect(content).not.toMatch(/from\s+['"]\.\.\/asset-workbench\.js['"]/u);
      edges.set(file, deps);
    }

    // DFS 环检测
    const state = new Map<string, 'visiting' | 'visited'>();
    const visit = (node: string): void => {
      const cur = state.get(node);
      if (cur === 'visited') return;
      expect(cur).not.toBe('visiting');
      state.set(node, 'visiting');
      for (const dep of edges.get(node) ?? []) {
        visit(dep);
      }
      state.set(node, 'visited');
    };
    for (const file of files) {
      visit(file);
    }
  });

  it('2. SqliteAssetWorkbenchAdapter 门面完整覆盖对账、观测、升全局、停用与候选快照', () => {
    const homeDir = makeTempDir('vigil-p3-home-');
    const repoDir = makeTempDir('vigil-p3-repo-');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(join(homeDir, '.smartflow'), { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = Date.now();

    const db = new DatabaseSync(dbPath);
    db.exec(ASSETS_TABLE_DDL);
    ensureAssetsReviewColumns(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT,
        project_key TEXT,
        cwd TEXT,
        started_at INTEGER,
        last_active_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS policy_hits (
        hit_id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        agent TEXT,
        project_key TEXT,
        rule_id TEXT,
        rule_kind TEXT,
        decision TEXT NOT NULL,
        tool_name TEXT,
        target TEXT,
        asset_id TEXT
      );
      CREATE TABLE IF NOT EXISTS signals (
        signal_id TEXT PRIMARY KEY,
        signal_type TEXT NOT NULL,
        project_key TEXT,
        fingerprint TEXT NOT NULL,
        session_id TEXT NOT NULL,
        detected_at INTEGER NOT NULL,
        confidence REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'raw',
        payload_json TEXT NOT NULL,
        llm_verdict_json TEXT
      );
    `);

    for (let i = 1; i <= 10; i += 1) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`sess-${i}`, 'pi', repoDir, repoDir, now - 10_000, now - 1_000);
    }

    const handbookStore = new FsHandbookStore({ homeDir });
    const storedRule = handbookStore.upsertRuleSync({
      id: 'sf_p3_rule_1',
      title: '禁止直接修改生成产物',
      body: '严禁手改 dist 目录下的编译产物',
      scope: 'project',
      topic: 'boundary',
      origin: '沉淀工坊',
      projectName: 'repo',
      projectCwd: repoDir,
      createdAt: now - 5_000,
    });

    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint,
         target_paths_json, content_hash, status, evidence_signal_ids,
         violation_count, last_hit_at, created_at, adopted_at, final_content
       ) VALUES (?, 'L1_RULE', 'project', ?, ?, ?, ?, ?, 'hash1', 'active', '[]', 0, ?, ?, ?, ?)`,
    ).run(
      'sf_p3_rule_1',
      repoDir,
      '禁止直接修改生成产物',
      'fp:p3:rule1',
      'fp:p3:rule1',
      JSON.stringify([storedRule.filePath]),
      now - 4_000,
      now - 5_000,
      now - 5_000,
      '严禁手改 dist 目录下的编译产物',
    );

    // 再写入一条缺失磁盘载体的 L3 规则以测试 reconcileDiskTruth
    const missingPolicyPath = join(repoDir, '.agentpulse', 'rules.json');
    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint,
         target_paths_json, content_hash, status, evidence_signal_ids,
         violation_count, last_hit_at, created_at, adopted_at, final_content
       ) VALUES (?, 'L3_HOOK', 'project', ?, ?, ?, ?, 'hash2', 'active', '[]', 0, ?, ?, ?, ?)`,
    ).run(
      'sf_p3_missing_l3',
      repoDir,
      '缺失载体的 L3 规则',
      'fp:p3:missing',
      JSON.stringify([missingPolicyPath]),
      now - 3_000,
      now - 4_000,
      now - 4_000,
      JSON.stringify({
        kind: 'commandGuard',
        rule: {
          id: 'sf-guard-missing',
          pattern: '\\bgit\\s+reset\\s+--hard\\b',
          action: 'deny',
          reason: '禁止 git reset --hard',
          assetId: 'sf_p3_missing_l3',
        },
      }),
    );

    db.close();

    const adapter = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir,
      hasLlmConfigured: false,
    });

    // 1) Disk-Truth 对账应归档缺失载体的 sf_p3_missing_l3，保留 sf_p3_rule_1
    const reconciled = adapter.reconcileDiskTruth();
    expect(reconciled.archivedAssetIds).toEqual(['sf_p3_missing_l3']);

    // 2) 观测快照与候选快照正常输出
    const obs = adapter.getActiveObservabilitySnapshot(now);
    expect(obs.summary.totalActive).toBe(1);
    expect(obs.activeRules[0]?.assetId).toBe('sf_p3_rule_1');

    const snapshot = adapter.getWorkbenchSnapshot({ nowMs: now });
    expect(snapshot.observability.summary.totalActive).toBe(1);

    // 3) 升全局
    const promoted = adapter.promoteActiveAssetToGlobal('sf_p3_rule_1');
    expect(promoted.ok).toBe(true);
    const obsAfterPromote = adapter.getActiveObservabilitySnapshot(now);
    expect(obsAfterPromote.activeRules[0]?.scope).toBe('global');

    // 4) 停用已启用规则
    const disabled = adapter.disableActiveAsset('sf_p3_rule_1');
    expect(disabled.ok).toBe(true);
    const obsAfterDisable = adapter.getActiveObservabilitySnapshot(now);
    expect(obsAfterDisable.summary.totalActive).toBe(0);

    // 确认载体文件已清理或不存在
    if (existsSync(storedRule.filePath)) {
      const content = readFileSync(storedRule.filePath, 'utf8');
      expect(content).not.toContain('sf_p3_rule_1');
    }

    // 5) 清理临时规则文件后再次对账不应报错
    const verifyMissingFile = join(repoDir, '.tmp-check');
    writeFileSync(verifyMissingFile, 'ok', 'utf8');
    unlinkSync(verifyMissingFile);
    expect(adapter.reconcileDiskTruth().archivedAssetIds).toEqual([]);
  });
});
