import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { SqliteAssetWorkbenchAdapter } from '../../src/adapters/smartflow/asset-workbench.js';
import { SqliteCommandBaselinesAdapter } from '../../src/adapters/smartflow/command-baselines.js';
import { DistillPolicyStore } from '../../src/adapters/smartflow/distill-policy-store.js';
import { buildDistilledObservabilitySnapshot } from '../../src/adapters/smartflow/workbench/observability-aggregator.js';
import { FsHandbookStore } from '../../src/adapters/managed-artifacts/fs-handbook-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-slimdown-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTraceSchema(db: DatabaseSync): void {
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
    CREATE TABLE turns (
      turn_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      text_content TEXT
    );
    CREATE TABLE tool_invocations (
      invocation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      raw_tool_name TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      raw_command TEXT,
      cmd_skeleton TEXT,
      primary_target TEXT,
      args_json TEXT,
      is_error INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER,
      error_fingerprint TEXT,
      error_snippet TEXT,
      duration_ms INTEGER,
      result_bytes INTEGER
    );
    CREATE TABLE signals (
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
      dismiss_reason TEXT,
      meta_json TEXT
    );
    CREATE TABLE policy_hits (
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
    CREATE TABLE interaction_verdicts (
      episode_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_key TEXT,
      user_turn_id TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      model_id TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'repo_rule',
      feature_key TEXT,
      category TEXT NOT NULL,
      scope TEXT NOT NULL,
      canonical_topic TEXT NOT NULL,
      human_summary TEXT NOT NULL,
      export_target TEXT NOT NULL,
      draft_content TEXT NOT NULL,
      confidence REAL NOT NULL,
      evidence_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

function setupPinnedRepo(home: string, repoName: string): {
  readonly repoDir: string;
  readonly dbPath: string;
  readonly vigilRoot: string;
} {
  const smartflowDir = join(home, '.smartflow');
  const vigilRoot = join(home, '.vigil');
  const repoDir = join(home, 'work', repoName);
  mkdirSync(smartflowDir, { recursive: true });
  mkdirSync(vigilRoot, { recursive: true });
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  writeFileSync(
    join(smartflowDir, 'config.json'),
    JSON.stringify({ workspaces: { pin: [repoDir] } }),
    'utf8',
  );
  return { repoDir, dbPath: join(smartflowDir, 'trace.db'), vigilRoot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Workbench & CommandBaselines Memory Slim-Down', () => {
  it('1. loadSessionMutatedPaths scopes to workflow sessions and falls back to truncated args_json when primary_target is NULL', () => {
    const home = makeTempDir();
    const { repoDir, dbPath, vigilRoot } = setupPinnedRepo(home, 'slim-wf-repo');
    const now = Date.now();

    const db = new DatabaseSync(dbPath);
    try {
      createTraceSchema(db);
      const insertSess = db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insertSess.run('s-wf-1', 'claude-code', 'slim-wf-repo', repoDir, now - 60_000, now - 1_000);
      insertSess.run('s-wf-2', 'claude-code', 'slim-wf-repo', repoDir, now - 60_000, now - 1_000);
      insertSess.run('s-unrelated', 'claude-code', 'slim-wf-repo', repoDir, now - 60_000, now - 1_000);

      // Workflow-referenced sessions: one has NULL primary_target and bulky args_json (> 512 bytes)
      const insertMut = db.prepare(
        `INSERT INTO tool_invocations
         (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target, args_json)
         VALUES (?, ?, 't1', 1, ?, 'edit_file', 'Edit', 'file_mutate', ?, ?)`,
      );
      const oversizedArgs = JSON.stringify({
        file_path: join(repoDir, 'src/domain/slim-check.ts'),
        content: 'x'.repeat(2000),
      });
      insertMut.run('mut-wf-1', 's-wf-1', now - 20_000, null, oversizedArgs);
      insertMut.run(
        'mut-wf-2',
        's-wf-2',
        now - 18_000,
        join(repoDir, 'src/domain/other-check.ts'),
        JSON.stringify({ file_path: join(repoDir, 'src/domain/other-check.ts'), content: 'y'.repeat(1000) }),
      );

      // Unrelated session's file_mutate in `docs/**` must NOT bleed into workflow candidate fileScopes
      insertMut.run(
        'mut-unrelated',
        's-unrelated',
        now - 15_000,
        join(repoDir, 'docs-only/should-not-appear.md'),
        null,
      );

      const wfPayload = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
          { step: 2, skeleton: 'npm run test', samples: ['npm run test'] },
        ],
      });
      const insertSig = db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'workflow', 'slim-wf-repo', 'wf-slim-chain', ?, ?, 0.95, '[]', ?, 'raw')`,
      );
      insertSig.run('sig-wf-1', 's-wf-1', now - 10_000, wfPayload);
      insertSig.run('sig-wf-2', 's-wf-2', now - 9_000, wfPayload);
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.updatePolicy({ enabledDetectors: { workflow_skill: true } });
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const wfCandidate = snap.candidates.find((c) => c.exportKind === 'l2_skill');
    expect(wfCandidate).toBeDefined();
    expect(wfCandidate?.draftContent).toContain('src/**');
    expect(wfCandidate?.draftContent).not.toContain('docs-only/**');
  });

  it('2. buildDistilledObservabilitySnapshot detects L1_RULE handbook reads and L2_SKILL hits despite bulky args_json/raw_command truncation', () => {
    const home = makeTempDir();
    const { repoDir, dbPath, vigilRoot } = setupPinnedRepo(home, 'obs-slim-repo');
    const now = Date.now();
    const dayMs = 86_400_000;

    const handbookDir = join(vigilRoot, 'handbook', 'projects', 'obs-slim-repo');
    mkdirSync(handbookDir, { recursive: true });
    const handbookPath = join(handbookDir, 'rules.md');
    writeFileSync(handbookPath, '# Rules\n- Always run typecheck.\n', 'utf8');

    const skillDir = join(vigilRoot, 'skills', 'fast-verify', 'scripts');
    mkdirSync(skillDir, { recursive: true });
    const skillMdPath = join(vigilRoot, 'skills', 'fast-verify', 'SKILL.md');
    const runShPath = join(skillDir, 'run.sh');
    writeFileSync(skillMdPath, '<!-- vigil-executable-skill slug=fast-verify -->\n# Fast Verify\n', 'utf8');
    writeFileSync(runShPath, '#!/usr/bin/env bash\nnpm run typecheck\n', 'utf8');

    const db = new DatabaseSync(dbPath);
    try {
      createTraceSchema(db);
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-obs', 'claude-code', 'obs-slim-repo', repoDir, now - 5 * dayMs, now - 1_000);

      const insertAsset = db.prepare(
        `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
         VALUES (?, ?, 'project', ?, ?, ?, ?, 'active', ?, ?, ?)`,
      );
      insertAsset.run(
        'asset-l1-handbook',
        'L1_RULE',
        repoDir,
        '跑完改动先查规则手册',
        'fp:l1-handbook',
        JSON.stringify([handbookPath]),
        now - 4 * dayMs,
        now - 4 * dayMs,
        'Always run typecheck.',
      );
      insertAsset.run(
        'asset-l2-skill',
        'L2_SKILL',
        repoDir,
        '快速校验技能',
        'fp:l2-skill',
        JSON.stringify([skillMdPath, runShPath]),
        now - 4 * dayMs,
        now - 4 * dayMs,
        '<!-- vigil-executable-skill slug=fast-verify -->',
      );

      // L1 read with NULL primary_target & NULL raw_command -> relies on SUBSTR(args_json, 1, 512)
      db.prepare(
        `INSERT INTO tool_invocations
         (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target, raw_command, args_json)
         VALUES ('inv-l1-args', 's-obs', 't1', 1, ?, 'read_file', 'Read', 'inspect', NULL, NULL, ?)`,
      ).run(
        now - dayMs,
        JSON.stringify({ path: handbookPath, padding: 'z'.repeat(2000) }),
      );

      // L2 skill invocation with bulky raw_command (> 1024 chars, token within first 512 chars)
      db.prepare(
        `INSERT INTO tool_invocations
         (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, args_json)
         VALUES ('inv-l2-run', 's-obs', 't2', 1, ?, 'bash', 'Bash', 'command_exec', ?, ?)`,
      ).run(
        now - dayMs + 1000,
        `bash ~/.vigil/skills/fast-verify/scripts/run.sh && echo ${'a'.repeat(1500)}`,
        JSON.stringify({ command: 'ignored-because-raw_command-present', big: 'b'.repeat(2000) }),
      );

      const obs = buildDistilledObservabilitySnapshot(
        {
          homeDir: home,
          pathOpts: { homeDir: home, vigilRoot },
        },
        db,
        new Map(),
        now,
      );

      const l1 = obs.activeRules.find((r) => r.assetId === 'asset-l1-handbook');
      const l2 = obs.activeRules.find((r) => r.assetId === 'asset-l2-skill');
      expect(l1).toBeDefined();
      expect(l1?.handbookReadCount).toBe(1);
      expect(l1?.status).toBe('effective');
      expect(l2).toBeDefined();
      expect(l2?.totalHits).toBe(1);
      expect(l2?.status).toBe('effective');
    } finally {
      db.close();
    }

    // Touch FsHandbookStore import only to verify path compatibility
    expect(typeof FsHandbookStore).toBe('function');
  });

  it('3. SqliteCommandBaselinesAdapter.loadBaselines() respects ORDER BY timestamp DESC LIMIT 25000 and computes percentiles accurately', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const now = Date.now();

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE tool_invocations (
          tool_name TEXT,
          cmd_skeleton TEXT,
          raw_command TEXT,
          duration_ms INTEGER,
          timestamp INTEGER
        );
      `);
      const insert = db.prepare(
        'INSERT INTO tool_invocations (tool_name, cmd_skeleton, raw_command, duration_ms, timestamp) VALUES (?, ?, ?, ?, ?)',
      );
      db.exec('BEGIN');
      // Insert 25,005 older rows for `npm run legacy` so the 25,000 LIMIT on newest rows drops older ones
      for (let i = 0; i < 25_005; i += 1) {
        insert.run('bash', 'npm run legacy', 'npm run legacy', 100 + (i % 50), now - 10_000_000 + i);
      }
      // Insert 5 newer rows for `npm run typecheck`
      for (const dur of [1000, 1200, 1400, 1600, 2000]) {
        insert.run('bash', 'npm run typecheck', 'npm run typecheck', dur, now - 100);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    const adapter = new SqliteCommandBaselinesAdapter({
      dbPath,
      lookbackDays: 60,
      maxRows: 25_000,
    });
    const baselines = adapter.loadBaselines();

    // SQL LIMIT 25000 keeps 24,995 `npm run legacy` + 5 `npm run typecheck` rows
    // (familyKey bucket emission is dropped, so only exact primary keys are stored).
    const legacyStats = baselines.get('npm run legacy');
    const typecheckStats = baselines.get('npm run typecheck');
    expect(legacyStats?.sampleCount).toBe(24_995);
    expect(typecheckStats).toEqual({
      sampleCount: 5,
      p50Ms: 1400,
      p95Ms: 1920,
      maxMs: 2000,
      dispersionRatio: 1920 / 1400,
      isReliableForDisplay: false,
    });
    expect((legacyStats?.sampleCount ?? 0) + (typecheckStats?.sampleCount ?? 0)).toBe(25_000);
    expect(baselines.has('npm')).toBe(false);
  });

  it('4. SqliteAssetWorkbenchAdapter.getWorkbenchSnapshot() shares 30-day replay samples and applies 90-day delivery contract bounds', () => {
    const home = makeTempDir();
    const { repoDir, dbPath, vigilRoot } = setupPinnedRepo(home, 'shared-snap-repo');
    const now = Date.now();
    const dayMs = 86_400_000;

    const db = new DatabaseSync(dbPath);
    try {
      createTraceSchema(db);
      const insertSess = db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertInv = db.prepare(
        `INSERT INTO tool_invocations
         (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, is_error, exit_code)
         VALUES (?, ?, 't1', 1, ?, 'bash', 'Bash', 'command_exec', ?, ?, ?, ?)`,
      );

      // Active legacy L3 asset to force loadHistoricalCommandSamples path as well
      db.prepare(
        `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
         VALUES ('legacy-guard-1', 'L3_HOOK', 'project', ?, '禁止危险推库', 'fp:legacy-guard', '[]', 'active', ?, ?, ?)`,
      ).run(
        repoDir,
        now - 10 * dayMs,
        now - 10 * dayMs,
        JSON.stringify({ kind: 'commandGuard', rule: { pattern: 'rm -rf /', action: 'deny' } }),
      );

      // 4 recent sessions running `npm run typecheck` (within 90d & 30d window) -> should produce contract
      for (let i = 1; i <= 4; i += 1) {
        const sid = `s-recent-${i}`;
        insertSess.run(sid, 'claude-code', 'shared-snap-repo', repoDir, now - 2 * dayMs, now - dayMs);
        insertInv.run(`inv-rec-${i}`, sid, now - dayMs - i * 1000, 'npm run typecheck', 'npm run typecheck', 0, 0);
      }

      // 4 non-exec (`inspect`) rows containing `vitest` text -> MUST be excluded by action_kind pre-filter
      const insertNonExec = db.prepare(
        `INSERT INTO tool_invocations
         (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, is_error, exit_code)
         VALUES (?, ?, 't1', 2, ?, 'read_file', 'Read', 'inspect', ?, ?, 0, 0)`,
      );
      for (let i = 1; i <= 4; i += 1) {
        insertNonExec.run(`inv-nonexec-${i}`, `s-recent-${i}`, now - dayMs - i * 1000, 'npx vitest run fake-inspect', 'npx vitest run fake-inspect');
      }

      // Violated L1_RULE asset + 2 failed invocations for `npx prisma migrate reset` -> verifies shared shadow replay matching
      db.prepare(
        `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, violation_count, last_hit_at, created_at, final_content)
         VALUES ('violated-l1-reset', 'L1_RULE', 'project', ?, '禁止执行 \`npx prisma migrate reset\` 清空库', 'fp:violated-reset', '[]', 'violated', 2, ?, ?, ?)`,
      ).run(
        'shared-snap-repo',
        now - dayMs,
        now - 5 * dayMs,
        '严禁直接执行 `npx prisma migrate reset` 重置数据库',
      );
      for (let i = 1; i <= 2; i += 1) {
        const sid = `s-recent-${i}`;
        insertInv.run(
          `inv-trap-err-${i}`,
          sid,
          now - dayMs - i * 500,
          'npx prisma migrate reset --force',
          'npx prisma migrate reset',
          1,
          1,
        );
      }

      // 4 stale sessions > 90 days ago running `npm run ancient:test` -> excluded by 90-day window
      for (let i = 1; i <= 4; i += 1) {
        const sid = `s-old-${i}`;
        insertSess.run(sid, 'claude-code', 'shared-snap-repo', repoDir, now - 120 * dayMs, now - 110 * dayMs);
        insertInv.run(`inv-old-${i}`, sid, now - 110 * dayMs - i * 1000, 'npm run ancient:test', 'npm run ancient:test', 0, 0);
      }
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.updatePolicy({ autoDeliveryContractsEnabled: true });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 1 });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const recentContract = snap.candidates.find(
      (c) => c.title.includes('自动交付契约') && c.draftContent.includes('npm run typecheck'),
    );
    const staleContract = snap.candidates.find(
      (c) => c.draftContent.includes('npm run ancient:test'),
    );
    const nonExecContract = snap.candidates.find(
      (c) => c.draftContent.includes('fake-inspect'),
    );

    const guardUpgradeCandidate = snap.candidates.find(
      (c) => c.title.includes('npx prisma migrate reset'),
    );

    expect(recentContract).toBeDefined();
    expect(recentContract?.shadowReplay).toBeDefined();
    expect(recentContract?.shadowReplay?.scannedInvocations).toBeGreaterThanOrEqual(4);
    expect(guardUpgradeCandidate).toBeDefined();
    expect(guardUpgradeCandidate?.shadowReplay?.matchedFailureCount).toBe(2);
    expect(staleContract).toBeUndefined();
    expect(nonExecContract).toBeUndefined();
    expect(snap.observability?.summary.totalActive).toBe(1);
  });

  it('5. DistillPolicyStore and ProjectRetrospectiveService SQLite pragmas bound cache_size to -2000', async () => {
    const { readFileSync } = await import('node:fs');
    const distillSrc = readFileSync(
      join(process.cwd(), 'src/adapters/smartflow/distill-policy-store.ts'),
      'utf8',
    );
    const retroSrc = readFileSync(
      join(process.cwd(), 'src/adapters/smartflow/project-retrospective-service.ts'),
      'utf8',
    );
    expect(distillSrc).toContain(
      'PRAGMA busy_timeout = 1500; PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;',
    );
    const retroMatches = retroSrc.match(
      /PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;/gu,
    );
    expect(retroMatches?.length).toBe(2);
  });
});
