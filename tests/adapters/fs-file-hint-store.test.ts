import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
  findFileHintRuleByAssetIdAcrossProjectsSync,
  readProjectFileHintsSync,
  removeFileHintByAssetIdAcrossProjectsSync,
  removeProjectFileHintSync,
  upsertProjectFileHintSync,
} from '../../src/adapters/managed-artifacts/fs-file-hint-store.js';
import {
  vigilProjectFileHintsPath,
  vigilProjectsDir,
} from '../../src/adapters/managed-artifacts/paths.js';
import { SqliteAssetWorkbenchAdapter } from '../../src/adapters/smartflow/asset-workbench.js';
import { ProjectRetrospectiveService } from '../../src/adapters/smartflow/project-retrospective-service.js';
import { FsRetrospectiveReportStore } from '../../src/adapters/smartflow/retrospective-report-store.js';
import type { ProjectRetrospectiveReport } from '../../src/domain/distillation/retrospective-types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-file-hint-'): string {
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

function createTraceDbWithPolicyHits(dbPath: string): void {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        file_path TEXT NOT NULL DEFAULT '',
        cwd TEXT,
        project_key TEXT,
        started_at INTEGER,
        last_active_at INTEGER NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        text_content TEXT
      );
      CREATE TABLE IF NOT EXISTS tool_invocations (
        invocation_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        raw_tool_name TEXT,
        action_kind TEXT NOT NULL,
        raw_command TEXT,
        cmd_skeleton TEXT,
        primary_target TEXT,
        args_json TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        exit_code INTEGER,
        error_fingerprint TEXT,
        error_snippet TEXT,
        duration_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS interaction_verdicts (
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
      CREATE TABLE IF NOT EXISTS assets (
        asset_id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        scope TEXT NOT NULL,
        project_key TEXT,
        title TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        signal_fingerprint TEXT,
        target_paths_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        evidence_signal_ids TEXT NOT NULL,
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
      CREATE TABLE IF NOT EXISTS policy_hits (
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
  } finally {
    db.close();
  }
}

describe('fs-file-hint-store & file-hint observability integration', () => {
  it('supports upsert/read/dedup/normalize and fails open on missing or malformed JSON', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'repo-a');
    mkdirSync(repoDir, { recursive: true });
    const opts = { homeDir };

    // Empty cwd or missing file -> []
    expect(readProjectFileHintsSync(undefined, opts)).toEqual([]);
    expect(readProjectFileHintsSync('   ', opts)).toEqual([]);
    expect(readProjectFileHintsSync(repoDir, opts)).toEqual([]);

    // Upsert with duplicate/unnormalized paths
    const filePath = upsertProjectFileHintSync(
      repoDir,
      {
        id: 'rule-1',
        assetId: 'asset-1',
        title: 'Avoid raw fs in domain',
        category: 'engineering_redline',
        files: ['./src/domain/types.ts', 'src\\domain\\types.ts', '../escape.ts', ''],
        reminder: 'Keep domain pure and declare ports in src/ports.',
        antiPattern: "import fs from 'node:fs'",
        enabled: true,
        createdAt: 1000,
        updatedAt: 1000,
      },
      opts,
    );
    expect(filePath).toBe(vigilProjectFileHintsPath(repoDir, opts));
    expect(existsSync(filePath)).toBe(true);

    let rules = readProjectFileHintsSync(repoDir, opts);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.files).toEqual(['src/domain/types.ts']);

    // Upsert update by assetId deduplicates and updates in place
    upsertProjectFileHintSync(
      repoDir,
      {
        id: 'rule-1-renamed',
        assetId: 'asset-1',
        title: 'Updated title',
        category: 'troubleshooting_playbook',
        files: ['src/domain/types.ts', 'src/ports/index.ts'],
        reminder: 'Updated reminder.',
        enabled: true,
        createdAt: 1000,
        updatedAt: 2000,
      },
      opts,
    );
    rules = readProjectFileHintsSync(repoDir, opts);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.id).toBe('rule-1-renamed');
    expect(rules[0]?.title).toBe('Updated title');
    expect(rules[0]?.files).toEqual(['src/domain/types.ts', 'src/ports/index.ts']);

    // Empty normalized files skips writing empty rule
    upsertProjectFileHintSync(
      repoDir,
      {
        id: 'rule-empty',
        assetId: 'asset-empty',
        title: 'Should be skipped',
        category: 'handbook_rule',
        files: ['../bad', '  '],
        reminder: 'Ignored',
        enabled: true,
        createdAt: 3000,
        updatedAt: 3000,
      },
      opts,
    );
    expect(readProjectFileHintsSync(repoDir, opts)).toHaveLength(1);

    // Corrupted JSON -> fail-open returns []
    writeFileSync(filePath, '{ broken json', 'utf8');
    expect(readProjectFileHintsSync(repoDir, opts)).toEqual([]);

    // Filters out invalid entries while keeping valid ones
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        rules: [
          { id: '', assetId: 'bad', title: 'Bad', reminder: 'Bad', files: ['a.ts'] },
          { id: 'ok', assetId: 'ok-asset', title: 'Valid', reminder: 'Keep', files: ['src/ok.ts'] },
        ],
      }),
      'utf8',
    );
    rules = readProjectFileHintsSync(repoDir, opts);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.assetId).toBe('ok-asset');
  });

  it('removes hints by cwd and across all projects fail-open', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    const opts = { homeDir };

    // Non-existent projects dir -> false/undefined
    expect(removeFileHintByAssetIdAcrossProjectsSync('missing', opts)).toBe(false);
    expect(findFileHintRuleByAssetIdAcrossProjectsSync('missing', opts)).toBeUndefined();

    upsertProjectFileHintSync(
      repoA,
      {
        id: 'a-1',
        assetId: 'shared-asset',
        title: 'Rule A',
        category: 'troubleshooting_playbook',
        files: ['src/a.ts'],
        reminder: 'Check A',
        enabled: true,
        createdAt: 1000,
        updatedAt: 1000,
      },
      opts,
    );
    upsertProjectFileHintSync(
      repoA,
      {
        id: 'a-2',
        assetId: 'keep-asset',
        title: 'Keep Rule',
        category: 'handbook_rule',
        files: ['src/keep.ts'],
        reminder: 'Keep',
        enabled: true,
        createdAt: 1000,
        updatedAt: 1000,
      },
      opts,
    );
    upsertProjectFileHintSync(
      repoB,
      {
        id: 'b-1',
        assetId: 'cross-asset',
        title: 'Cross Rule',
        category: 'engineering_redline',
        files: ['src/b.ts'],
        reminder: 'Check B',
        enabled: true,
        createdAt: 1000,
        updatedAt: 1000,
      },
      opts,
    );

    // Plant malformed file in another project subdir to test fail-open scanning
    const brokenProjectDir = join(vigilProjectsDir(opts), 'broken-00000000');
    mkdirSync(brokenProjectDir, { recursive: true });
    writeFileSync(join(brokenProjectDir, 'file-hints.json'), 'not-json', 'utf8');

    expect(findFileHintRuleByAssetIdAcrossProjectsSync('cross-asset', opts)?.files).toEqual([
      'src/b.ts',
    ]);

    expect(removeProjectFileHintSync(repoA, 'shared-asset', opts)).toBe(true);
    expect(removeProjectFileHintSync(repoA, 'shared-asset', opts)).toBe(false);
    expect(readProjectFileHintsSync(repoA, opts).map((r) => r.assetId)).toEqual(['keep-asset']);

    expect(removeFileHintByAssetIdAcrossProjectsSync('cross-asset', opts)).toBe(true);
    expect(removeFileHintByAssetIdAcrossProjectsSync('cross-asset', opts)).toBe(false);
    expect(readProjectFileHintsSync(repoB, opts)).toEqual([]);
    expect(findFileHintRuleByAssetIdAcrossProjectsSync('cross-asset', opts)).toBeUndefined();
  });

  it('binds file hints on retrospective adoption, surfaces file_hint observability & audits, and cleans up on disable', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'demo-app');
    mkdirSync(repoDir, { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = Date.now();
    createTraceDbWithPolicyHits(dbPath);

    const reportStore = new FsRetrospectiveReportStore({
      baseDir: join(homeDir, '.agentpulse', 'retrospectives'),
    });
    const report: ProjectRetrospectiveReport = {
      reportId: 'retro_hint_1',
      projectKey: repoDir,
      projectName: 'demo-app',
      projectCwd: repoDir,
      generatedAt: now - 10_000,
      modelId: 'mock-model',
      dossierStats: {
        sessionCount: 2,
        turnCount: 8,
        debugEpisodeCount: 1,
        correctionEpisodeCount: 0,
        hotspotFileCount: 2,
      },
      executiveSummary: '测试文件触达实时提醒闭环',
      recurringThemes: ['沙箱测试'],
      items: [
        {
          itemId: 'retro_playbook_hint_1',
          category: 'troubleshooting_playbook',
          exportKind: 'l1_rule',
          title: '修改 Swift 协议时同步运行 --disable-sandbox 测试',
          problemStatement: '直接运行 swift test 会触发沙箱缓存权限报错。',
          rootCause: '沙箱禁止写入默认 SwiftPM 缓存路径。',
          solutionBody: '先执行 swift test --disable-sandbox 验证测试通过，再检查 ProtocolModels 字段一致性。',
          antiPattern: '连续无参重试 swift test',
          affectedFiles: [
            './macos/Sources/ProtocolModels.swift',
            'macos/Package.swift',
            'macos\\Package.swift',
          ],
          impactSummary: '避免触达相关文件后反复踩坑',
          confidence: 0.94,
          evidenceRefs: [
            { episodeId: 'DBG-1', date: '2026-12-11', summary: '加上 --disable-sandbox 后通过' },
          ],
          status: 'pending',
        },
        {
          itemId: 'retro_playbook_no_files_2',
          category: 'troubleshooting_playbook',
          exportKind: 'l1_rule',
          title: '未绑定具体文件的通用规则',
          problemStatement: '缺少复现步骤说明。',
          rootCause: '未明确先做本地排查。',
          solutionBody: '先查看日志再修改配置。',
          affectedFiles: [],
          impactSummary: '减少盲目修改',
          confidence: 0.8,
          evidenceRefs: [
            { episodeId: 'DBG-2', date: '2026-12-11', summary: '先看日志' },
          ],
          status: 'pending',
        },
      ],
      violatedExistingRules: [],
      filteredHallucinationCount: 0,
    };
    reportStore.save(report);

    const service = new ProjectRetrospectiveService({
      homeDir,
      dbPath,
      reportStore,
      now: () => now,
    });

    const adoptWithFiles = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_playbook_hint_1',
      action: 'adopt',
    });
    expect(adoptWithFiles.ok).toBe(true);
    expect(adoptWithFiles.message).toBe(
      '已启用并绑定 2 个关联文件（AI 触达时自动递纸条提醒）：修改 Swift 协议时同步运行 --disable-sandbox 测试',
    );

    const storedHints = readProjectFileHintsSync(repoDir, { homeDir });
    expect(storedHints).toHaveLength(1);
    expect(storedHints[0]).toMatchObject({
      id: 'retro_playbook_hint_1',
      assetId: 'retro_playbook_hint_1',
      category: 'troubleshooting_playbook',
      files: ['macos/Sources/ProtocolModels.swift', 'macos/Package.swift'],
      antiPattern: '连续无参重试 swift test',
      enabled: true,
    });
    expect(storedHints[0]?.reminder).toContain('swift test --disable-sandbox');

    const adoptWithoutFiles = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_playbook_no_files_2',
      action: 'adopt',
    });
    expect(adoptWithoutFiles.ok).toBe(true);
    expect(adoptWithoutFiles.message).toBe(
      '已启用并同步至「规则管理 → 生效中规则」：未绑定具体文件的通用规则',
    );

    // Insert policy_hits with rule_kind = 'file_hint'
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `INSERT INTO policy_hits (
          hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'fh-hit-1',
        now + 1000,
        'claude',
        repoDir,
        'file-hint:retro_playbook_hint_1',
        'file_hint',
        'warn',
        'Read',
        'macos/Sources/ProtocolModels.swift',
        'retro_playbook_hint_1',
      );
      db.prepare(
        `INSERT INTO policy_hits (
          hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'fh-hit-2',
        now - 1000, // Within 5000ms tolerance before adoptedAt
        'codex',
        repoDir,
        'file-hint:retro_playbook_hint_1',
        'file_hint',
        'warn',
        'Edit',
        'macos/Package.swift',
        null,
      );
    } finally {
      db.close();
    }

    const workbench = new SqliteAssetWorkbenchAdapter({
      homeDir,
      dbPath,
    });

    const obs = workbench.getWorkbenchSnapshot().observability;
    const activeHintRule = obs.activeRules.find((r) => r.assetId === 'retro_playbook_hint_1');
    expect(activeHintRule).toBeDefined();
    expect(activeHintRule?.fileHintCount).toBe(2);
    expect(activeHintRule?.totalHits).toBe(2);
    expect(activeHintRule?.warnCount).toBe(0);
    expect(activeHintRule?.status).toBe('effective');
    expect(activeHintRule?.verdictReason).toContain('触达关联文件时已自动提醒 2 次');
    expect(activeHintRule?.fileScopes).toEqual([
      'macos/Sources/ProtocolModels.swift',
      'macos/Package.swift',
    ]);

    const fileHintAudits = obs.auditRecords.filter(
      (a) => a.assetId === 'retro_playbook_hint_1' && a.id.startsWith('file-hint:'),
    );
    expect(fileHintAudits).toHaveLength(2);
    expect(fileHintAudits[0]).toMatchObject({
      outcome: 'rule_read',
      ruleKind: 'soft_rule',
      detail: '触达关联文件时自动递送避坑提醒',
    });
    // Ensure file_hint policy_hits were NOT double-counted as generic hit:/warned audits
    expect(obs.auditRecords.some((a) => a.id.startsWith('hit:fh-hit-'))).toBe(false);

    // Disabling the L1 rule cleans up file-hints.json across projects
    const disableRes = workbench.disableActiveAsset('retro_playbook_hint_1');
    expect(disableRes.ok).toBe(true);
    expect(readProjectFileHintsSync(repoDir, { homeDir })).toEqual([]);
    const rawFile = JSON.parse(
      readFileSync(vigilProjectFileHintsPath(repoDir, { homeDir }), 'utf8'),
    ) as { version: number; rules: unknown[] };
    expect(rawFile).toEqual({ version: 1, rules: [] });
  });
});
