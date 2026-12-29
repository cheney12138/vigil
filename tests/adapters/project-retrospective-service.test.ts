import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
  computeVigilProjectSlug,
  vigilProjectHandbookPath,
  vigilProjectMetaPath,
  vigilProjectPolicyPath,
} from '../../src/adapters/managed-artifacts/paths.js';
import {
  buildProjectCausalDossier,
  listRetrospectiveProjects,
} from '../../src/adapters/smartflow/project-causal-dossier.js';
import {
  ProjectRetrospectiveService,
  type SnapshotChangeMeta,
} from '../../src/adapters/smartflow/project-retrospective-service.js';
import { FsRetrospectiveReportStore } from '../../src/adapters/smartflow/retrospective-report-store.js';
import type {
  ProjectCausalDossier,
  ProjectRetrospectiveReport,
  ProjectRetrospectiveSnapshot,
  RetrospectiveDeliverableItem,
} from '../../src/domain/distillation/retrospective-types.js';
import type { ProjectRetrospectiveSynthesizerPort } from '../../src/ports/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-retro-svc-'): string {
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

function createTestTraceDb(
  dbPath: string,
  params: {
    readonly projectKey: string;
    readonly projectCwd: string;
    readonly nowMs: number;
  },
): void {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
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
        action_kind TEXT NOT NULL,
        raw_command TEXT,
        cmd_skeleton TEXT,
        primary_target TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        error_fingerprint TEXT,
        error_snippet TEXT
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
    `);

    const s1 = 'sess-1';
    const s2 = 'sess-2';
    db.prepare(
      `INSERT INTO sessions (session_id, agent, cwd, project_key, started_at, last_active_at, turn_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(s1, 'claude', params.projectCwd, params.projectKey, params.nowMs - 60_000, params.nowMs, 6);
    db.prepare(
      `INSERT INTO sessions (session_id, agent, cwd, project_key, started_at, last_active_at, turn_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(s2, 'codex', params.projectCwd, params.projectKey, params.nowMs - 30_000, params.nowMs - 1_000, 4);

    db.prepare(
      `INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('t-1', s1, 1, 'user', params.nowMs - 50_000, '跑一下 swift test，刚才构建报错了');
    db.prepare(
      `INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('t-2', s1, 2, 'assistant', params.nowMs - 40_000, '发现沙箱缓存冲突，改用 --disable-sandbox 运行');

    db.prepare(
      `INSERT INTO tool_invocations (
        invocation_id, session_id, turn_id, seq, timestamp, tool_name, action_kind,
        raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'inv-1',
      s1,
      't-2',
      1,
      params.nowMs - 45_000,
      'bash',
      'exec',
      'swift test',
      'swift test',
      'macos/Package.swift',
      1,
      'swift_sandbox_err',
      'error: sandbox denied module cache',
    );
    db.prepare(
      `INSERT INTO tool_invocations (
        invocation_id, session_id, turn_id, seq, timestamp, tool_name, action_kind,
        raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'inv-2',
      s1,
      't-2',
      2,
      params.nowMs - 35_000,
      'bash',
      'exec',
      'swift test --disable-sandbox',
      'swift test --disable-sandbox',
      'macos/Package.swift',
      0,
      '',
      '',
    );
  } finally {
    db.close();
  }
}

function makeSampleReport(params: {
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectCwd: string;
  readonly generatedAt: number;
}): ProjectRetrospectiveReport {
  const items: RetrospectiveDeliverableItem[] = [
    {
      itemId: 'retro_item_playbook_1',
      category: 'troubleshooting_playbook',
      exportKind: 'l1_rule',
      title: 'Swift 测试遇沙箱缓存报错改用 --disable-sandbox',
      problemStatement: '直接运行 swift test 会触发沙箱缓存权限错误。',
      rootCause: '受限沙箱环境禁止写入默认 SwiftPM module cache。',
      solutionBody: '执行 swift test --disable-sandbox 并在失败时检查 Package.swift 目标路径。',
      antiPattern: '连续无参重试 swift test',
      affectedFiles: ['macos/Package.swift'],
      impactSummary: '避免每次排障多浪费 3 轮试错',
      confidence: 0.92,
      evidenceRefs: [
        {
          episodeId: 'DBG-01',
          date: '2026-12-10',
          summary: 'swift test 失败后加 --disable-sandbox 通过',
        },
      ],
      status: 'pending',
    },
    {
      itemId: 'retro_item_redline_2',
      category: 'engineering_redline',
      exportKind: 'l1_rule',
      title: '禁止在 domain 层直接引入 node:fs',
      problemStatement: 'Agent 在 src/domain 内直接 import node:fs 导致架构纯度门禁失败。',
      rootCause: '未遵守六边形架构依赖向内约束。',
      solutionBody: '在 src/ports 定义端口接口并在 src/adapters 实现磁盘读写。',
      antiPattern: "import { readFileSync } from 'node:fs'",
      affectedFiles: ['src/domain/types.ts', 'src/ports/index.ts'],
      impactSummary: '零 check:purity 返工',
      confidence: 0.95,
      evidenceRefs: [
        {
          episodeId: 'COR-01',
          date: '2026-12-10',
          summary: '用户纠正 domain 层依赖方向违规',
        },
      ],
      status: 'pending',
    },
    {
      itemId: 'retro_item_skill_3',
      category: 'executable_skill',
      exportKind: 'l2_skill',
      title: 'Swift 沙箱安全测试与 TypeScript 双端校验工作流',
      problemStatement: '修改协议或 Swift 模型后只跑单端检查，遗漏另一端编译报错。',
      rootCause: '缺乏固化的跨端验证脚本。',
      solutionBody: '按顺序执行 Swift 沙箱测试、纯度检查与 TS 类型校验。',
      antiPattern: '仅运行单次 swift test',
      affectedFiles: ['macos/Sources/ProtocolModels.swift', 'src/ports/live.ts'],
      impactSummary: '一次跑通双端校验，节省人工返工',
      confidence: 0.9,
      evidenceRefs: [
        {
          episodeId: 'CMD-01',
          date: '2026-12-10',
          summary: '多步验证命令在会话中高频串联出现',
        },
      ],
      skillSteps: ['swift test --disable-sandbox', 'npm run check:purity', 'npm run typecheck'],
      skillTriggerHint: '修改 src/ports/live.ts 或 macos/ProtocolModels.swift 后交付前执行',
      status: 'pending',
    },
    {
      itemId: 'retro_item_guard_cmd_4',
      category: 'hard_guard',
      exportKind: 'l3_hook',
      title: '拦截对 Vigil 进程使用 kill -9 强杀',
      problemStatement: '强杀进程导致数据库与守护状态未正常刷盘。',
      rootCause: 'Agent 调试重启时习惯性使用 pkill -9。',
      solutionBody: '改用 SIGTERM 优雅退出或 mcak dev 重启。',
      affectedFiles: ['macos/scripts/dev.sh'],
      impactSummary: '避免守护进程状态损坏',
      confidence: 0.94,
      evidenceRefs: [
        {
          episodeId: 'DBG-02',
          date: '2026-12-10',
          summary: 'pkill -9 导致端口残留与状态异常',
        },
      ],
      guardKind: 'commandGuard',
      guardAction: 'deny',
      guardPattern: '\\bp?kill\\s+-9\\s+.*Vigil',
      blockedExample: 'pkill -9 Vigil',
      allowedExample: 'pkill -TERM Vigil',
      status: 'pending',
    },
    {
      itemId: 'retro_item_guard_code_5',
      category: 'hard_guard',
      exportKind: 'l3_hook',
      title: '禁止在 SwiftUI 中使用裸 DispatchQueue.main.asyncAfter 硬编码延迟',
      problemStatement: 'UI 状态刷新通过任意延时掩盖竞态，导致偶发闪烁。',
      rootCause: '未使用显式状态订阅而依赖延迟轮询。',
      solutionBody: '改用 ObservableObject / async task 驱动状态更新。',
      affectedFiles: ['macos/Sources/PulseStore.swift'],
      impactSummary: '消除状态刷新竞态',
      confidence: 0.88,
      evidenceRefs: [
        {
          episodeId: 'COR-02',
          date: '2026-12-10',
          summary: '用户多次要求移除 asyncAfter 延时补丁',
        },
      ],
      guardKind: 'codeRule',
      guardAction: 'confirm',
      guardPattern: 'DispatchQueue\\.main\\.asyncAfter',
      guardFiles: ['macos/Sources/**/*.swift'],
      blockedExample: 'DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {}',
      allowedExample: 'Task { await store.refresh() }',
      status: 'pending',
    },
  ];

  return {
    reportId: 'retro_report_test_1',
    projectKey: params.projectKey,
    projectName: params.projectName,
    projectCwd: params.projectCwd,
    generatedAt: params.generatedAt,
    modelId: 'mock-model',
    dossierStats: {
      sessionCount: 1,
      turnCount: 4,
      debugEpisodeCount: 1,
      correctionEpisodeCount: 0,
      hotspotFileCount: 1,
    },
    executiveSummary: '测试环境存在沙箱构建绕过与跨端校验遗漏问题。',
    recurringThemes: ['沙箱构建参数', '双端协议同步'],
    items,
    violatedExistingRules: [],
    filteredHallucinationCount: 1,
  };
}

describe('ProjectRetrospectiveService', () => {
  it('returns clear Chinese error when synthesizer is not configured', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'repo-demo');
    mkdirSync(repoDir, { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = 1_700_000_000_000;
    createTestTraceDb(dbPath, { projectKey: repoDir, projectCwd: repoDir, nowMs: now });

    const service = new ProjectRetrospectiveService({
      homeDir,
      dbPath,
      now: () => now,
    });

    const result = await service.runRetrospective(repoDir);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('未配置可用外部模型');
    expect(result.message).toContain('工具与运行 → 外部模型');
    expect(result.snapshot.projects.length).toBe(1);
  });

  it('runs retrospective, broadcasts running/completed snapshots, and blocks concurrent runs', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'agentBuild');
    mkdirSync(repoDir, { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = 1_700_000_100_000;
    createTestTraceDb(dbPath, { projectKey: repoDir, projectCwd: repoDir, nowMs: now });

    let resolveSynth!: (report: ProjectRetrospectiveReport) => void;
    const synthPromise = new Promise<ProjectRetrospectiveReport>((resolve) => {
      resolveSynth = resolve;
    });

    const mockSynthesizer: ProjectRetrospectiveSynthesizerPort = {
      modelId: 'mock-model',
      async synthesize(dossier: ProjectCausalDossier): Promise<ProjectRetrospectiveReport> {
        expect(dossier.projectKey).toBe(repoDir);
        return synthPromise;
      },
    };

    const snapshots: Array<{ snapshot: ProjectRetrospectiveSnapshot; meta?: SnapshotChangeMeta }> = [];
    const reportStore = new FsRetrospectiveReportStore({
      baseDir: join(homeDir, '.agentpulse', 'retrospectives'),
    });

    const service = new ProjectRetrospectiveService({
      homeDir,
      dbPath,
      reportStore,
      synthesizer: mockSynthesizer,
      now: () => now,
      onSnapshotChange: (snapshot, meta) => {
        snapshots.push(meta === undefined ? { snapshot } : { snapshot, meta });
      },
    });

    const firstRunPromise = service.runRetrospective(repoDir);

    // Wait a microtask so synthesize starts and running snapshot is emitted
    await Promise.resolve();
    expect(snapshots.length).toBe(1);
    expect(snapshots[0]?.snapshot.runningProjectKey).toBe(repoDir);

    // Concurrent run should be rejected immediately
    const concurrentResult = await service.runRetrospective(repoDir);
    expect(concurrentResult.ok).toBe(false);
    expect(concurrentResult.message).toContain('当前正在复盘');

    // Finish synthesis
    const report = makeSampleReport({
      projectKey: repoDir,
      projectName: 'agentBuild',
      projectCwd: repoDir,
      generatedAt: now,
    });
    resolveSynth(report);

    const firstResult = await firstRunPromise;
    expect(firstResult.ok).toBe(true);
    expect(firstResult.message).toContain('提炼出 5 条高价值沉淀');
    expect(firstResult.message).toContain('已自动过滤 1 条无实证噪音');
    expect(firstResult.snapshot.runningProjectKey).toBeUndefined();
    expect(firstResult.snapshot.reportsByProjectKey[repoDir]?.reportId).toBe(report.reportId);

    // Verify persisted on disk
    expect(reportStore.load(repoDir)?.items.length).toBe(5);
    expect(snapshots.length).toBe(2);
    expect(snapshots[1]?.snapshot.runningProjectKey).toBeUndefined();
    expect(snapshots[1]?.meta?.lastActionOk).toBe(true);
  });

  it('adopts all 4 deliverable categories to disk and SQLite assets table, and supports dismiss & disable reset', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'agentBuild');
    mkdirSync(repoDir, { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = 1_700_000_200_000;
    createTestTraceDb(dbPath, { projectKey: repoDir, projectCwd: repoDir, nowMs: now });

    const report = makeSampleReport({
      projectKey: repoDir,
      projectName: 'agentBuild',
      projectCwd: repoDir,
      generatedAt: now,
    });

    const reportStore = new FsRetrospectiveReportStore({
      baseDir: join(homeDir, '.agentpulse', 'retrospectives'),
    });
    reportStore.save(report);

    const service = new ProjectRetrospectiveService({
      homeDir,
      dbPath,
      reportStore,
      now: () => now + 5000,
    });

    // 1. troubleshooting_playbook -> L1_RULE handbook
    const res1 = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_item_playbook_1',
      action: 'adopt',
    });
    expect(res1.ok).toBe(true);
    expect(res1.adoptedAssetId).toBe('retro_item_playbook_1');
    const expectedHandbookPath = vigilProjectHandbookPath(repoDir, { homeDir });
    expect(res1.targetPath).toBe(expectedHandbookPath);
    expect(existsSync(expectedHandbookPath)).toBe(true);
    const handbookText1 = readFileSync(expectedHandbookPath, 'utf8');
    expect(handbookText1).toContain('retro_item_playbook_1');
    expect(handbookText1).toContain('topic=trap');
    expect(handbookText1).toContain('--disable-sandbox');

    // 2. engineering_redline -> L1_RULE handbook (boundary)
    const res2 = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_item_redline_2',
      action: 'adopt',
    });
    expect(res2.ok).toBe(true);
    const handbookText2 = readFileSync(expectedHandbookPath, 'utf8');
    expect(handbookText2).toContain('retro_item_redline_2');
    expect(handbookText2).toContain('topic=boundary');

    // 3. executable_skill -> L2_SKILL (SKILL.md + run.sh + final_content marker)
    const res3 = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_item_skill_3',
      action: 'adopt',
    });
    expect(res3.ok).toBe(true);
    expect(res3.targetPath).toBeDefined();
    expect(existsSync(res3.targetPath!)).toBe(true);
    const skillMd = readFileSync(res3.targetPath!, 'utf8');
    expect(skillMd).toContain('asset_id: retro_item_skill_3');
    expect(skillMd).toContain('swift test --disable-sandbox');
    const runShPath = join(res3.targetPath!, '..', 'scripts', 'run.sh');
    expect(existsSync(runShPath)).toBe(true);
    expect((statSync(runShPath).mode & 0o111) !== 0).toBe(true);
    const runShContent = readFileSync(runShPath, 'utf8');
    expect(runShContent).toContain('npm run typecheck');

    // 4a. hard_guard (commandGuard) -> L3_HOOK rules.json + meta.json
    const res4 = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_item_guard_cmd_4',
      action: 'adopt',
    });
    expect(res4.ok).toBe(true);
    const expectedPolicyPath = vigilProjectPolicyPath(repoDir, { homeDir });
    const expectedMetaPath = vigilProjectMetaPath(repoDir, { homeDir });
    expect(res4.targetPath).toBe(expectedPolicyPath);
    expect(existsSync(expectedPolicyPath)).toBe(true);
    expect(existsSync(expectedMetaPath)).toBe(true);

    // 4b. hard_guard (codeRule) -> L3_HOOK codeRules in rules.json
    const res5 = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_item_guard_code_5',
      action: 'adopt',
    });
    expect(res5.ok).toBe(true);

    const policyJson = JSON.parse(readFileSync(expectedPolicyPath, 'utf8')) as {
      commandGuards: Array<{ assetId?: string; pattern: string; action: string }>;
      codeRules: Array<{ assetId?: string; forbidPattern?: string; files: string[] }>;
    };
    expect(policyJson.commandGuards.some((r) => r.assetId === 'retro_item_guard_cmd_4')).toBe(true);
    expect(policyJson.codeRules.some((r) => r.assetId === 'retro_item_guard_code_5')).toBe(true);

    const metaJson = JSON.parse(readFileSync(expectedMetaPath, 'utf8')) as {
      repoRoot: string;
      slug: string;
    };
    expect(metaJson.repoRoot).toBe(repoDir);
    expect(metaJson.slug).toBe(computeVigilProjectSlug(repoDir));

    // Verify SQLite assets rows
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare('SELECT asset_id, level, scope, project_key, status, final_content FROM assets')
        .all() as Array<{
        asset_id: string;
        level: string;
        scope: string;
        project_key: string;
        status: string;
        final_content: string;
      }>;
      const byId = new Map(rows.map((r) => [r.asset_id, r]));

      expect(byId.get('retro_item_playbook_1')?.level).toBe('L1_RULE');
      expect(byId.get('retro_item_playbook_1')?.status).toBe('active');
      expect(byId.get('retro_item_redline_2')?.level).toBe('L1_RULE');
      expect(byId.get('retro_item_redline_2')?.status).toBe('active');

      const skillRow = byId.get('retro_item_skill_3');
      expect(skillRow?.level).toBe('L2_SKILL');
      expect(skillRow?.status).toBe('active');
      expect(skillRow?.final_content).toContain('<!-- vigil-executable-skill slug=');
      expect(skillRow?.final_content).toContain('```bash');

      expect(byId.get('retro_item_guard_cmd_4')?.level).toBe('L3_HOOK');
      expect(byId.get('retro_item_guard_cmd_4')?.status).toBe('active');
      expect(byId.get('retro_item_guard_code_5')?.level).toBe('L3_HOOK');
      expect(byId.get('retro_item_guard_code_5')?.status).toBe('active');
    } finally {
      db.close();
    }

    // Verify bidirectional sync: markAssetDisabledInReports resets adopted item back to pending
    const resetOk = service.markAssetDisabledInReports('retro_item_skill_3');
    expect(resetOk).toBe(true);
    const reloadedAfterDisable = reportStore.load(repoDir);
    const skillItemAfterDisable = reloadedAfterDisable?.items.find(
      (it) => it.itemId === 'retro_item_skill_3',
    );
    expect(skillItemAfterDisable?.status).toBe('pending');
    expect(skillItemAfterDisable?.adoptedAssetId).toBeUndefined();
    expect(skillItemAfterDisable?.adoptedTargetPath).toBeUndefined();

    // Verify dismiss updates item status to dismissed
    const dismissRes = service.decideItem({
      projectKey: repoDir,
      itemId: 'retro_item_skill_3',
      action: 'dismiss',
    });
    expect(dismissRes.ok).toBe(true);
    const reloadedAfterDismiss = reportStore.load(repoDir);
    const skillItemAfterDismiss = reloadedAfterDismiss?.items.find(
      (it) => it.itemId === 'retro_item_skill_3',
    );
    expect(skillItemAfterDismiss?.status).toBe('dismissed');
  });

  it('preserves existing non-empty report when new synthesis returns empty items despite evidence', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'honour');
    mkdirSync(repoDir, { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = 1_700_000_300_000;
    createTestTraceDb(dbPath, { projectKey: repoDir, projectCwd: repoDir, nowMs: now });

    const existingReport = makeSampleReport({
      projectKey: repoDir,
      projectName: 'honour',
      projectCwd: repoDir,
      generatedAt: now - 10_000,
    });
    const reportStore = new FsRetrospectiveReportStore({
      baseDir: join(homeDir, '.agentpulse', 'retrospectives'),
    });
    reportStore.save(existingReport);

    const emptySynthesizer: ProjectRetrospectiveSynthesizerPort = {
      modelId: 'deepseek-v4.1-flash',
      async synthesize(dossier: ProjectCausalDossier): Promise<ProjectRetrospectiveReport> {
        return {
          reportId: 'retro_empty_overwrite_attempt',
          projectKey: dossier.projectKey,
          projectName: dossier.projectName,
          projectCwd: dossier.projectCwd,
          modelId: 'deepseek-v4.1-flash',
          generatedAt: now,
          executiveSummary: '',
          recurringThemes: [],
          items: [],
          violatedExistingRules: [],
          filteredHallucinationCount: 0,
        };
      },
    };

    const service = new ProjectRetrospectiveService({
      homeDir,
      dbPath,
      reportStore,
      synthesizer: emptySynthesizer,
      now: () => now,
    });

    const result = await service.runRetrospective(repoDir);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('已保留原报告');
    expect(result.snapshot.lastError).toContain('已保留原报告');

    const persisted = reportStore.load(repoDir);
    expect(persisted?.reportId).toBe(existingReport.reportId);
    expect(persisted?.items.length).toBe(5);
  });

  it('preserves existing report and records lastError when synthesizer throws truncation error', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'honour-trunc');
    mkdirSync(repoDir, { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = 1_700_000_400_000;
    createTestTraceDb(dbPath, { projectKey: repoDir, projectCwd: repoDir, nowMs: now });

    const existingReport = makeSampleReport({
      projectKey: repoDir,
      projectName: 'honour-trunc',
      projectCwd: repoDir,
      generatedAt: now - 10_000,
    });
    const reportStore = new FsRetrospectiveReportStore({
      baseDir: join(homeDir, '.agentpulse', 'retrospectives'),
    });
    reportStore.save(existingReport);

    const throwingSynthesizer: ProjectRetrospectiveSynthesizerPort = {
      modelId: 'deepseek-v4.1-flash',
      async synthesize(): Promise<ProjectRetrospectiveReport> {
        throw new Error(
          '单项目深度复盘失败：模型输出达到长度上限被截断（16384 tokens），未生成完整复盘 JSON，请重试',
        );
      },
    };

    const service = new ProjectRetrospectiveService({
      homeDir,
      dbPath,
      reportStore,
      synthesizer: throwingSynthesizer,
      now: () => now,
    });

    const result = await service.runRetrospective(repoDir);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('截断');
    expect(result.snapshot.lastError).toContain('截断');

    const persisted = reportStore.load(repoDir);
    expect(persisted?.reportId).toBe(existingReport.reportId);
    expect(persisted?.items.length).toBe(5);
  });

  it('inherits adopted/dismissed statuses across reruns (including legacy index-based itemIds), injects dismissed negative samples, and honors options.force when no new activity', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'agentBuild-rerun');
    mkdirSync(repoDir, { recursive: true });
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = 1_700_000_500_000;
    createTestTraceDb(dbPath, { projectKey: repoDir, projectCwd: repoDir, nowMs: now - 20_000 });

    // 旧报告采用旧格式 index-based itemId（如 retro_agentbuild-rerun_1_abcd1234）
    const legacyPlaybookId = 'retro_agentbuild-rerun_1_11112222';
    const legacyGuardId = 'retro_agentbuild-rerun_2_33334444';
    const legacySkillId = 'retro_agentbuild-rerun_3_55556666';
    const legacyDisabledGuardId = 'retro_agentbuild-rerun_4_77778888';

    const existingReport: ProjectRetrospectiveReport = {
      reportId: 'retro_report_legacy',
      projectKey: repoDir,
      projectName: 'agentBuild-rerun',
      projectCwd: repoDir,
      generatedAt: now - 5_000, // 晚于 db last_active_at (now - 20_000)，因此 !hasNewActivity
      modelId: 'mock-model',
      dossierStats: {
        sessionCount: 2,
        turnCount: 10,
        debugEpisodeCount: 1,
        correctionEpisodeCount: 0,
        hotspotFileCount: 1,
      },
      executiveSummary: '旧复盘报告',
      recurringThemes: ['沙箱测试'],
      items: [
        {
          itemId: legacyPlaybookId,
          category: 'troubleshooting_playbook',
          exportKind: 'l1_rule',
          title: 'DBG-01 Swift 测试遇沙箱缓存报错改用 --disable-sandbox',
          problemStatement: '直接运行 swift test 会触发沙箱缓存权限错误。',
          rootCause: '受限沙箱禁止写默认缓存。',
          solutionBody: '执行 swift test --disable-sandbox 解决。',
          affectedFiles: ['macos/Package.swift'],
          impactSummary: '减少试错',
          confidence: 0.92,
          evidenceRefs: [{ episodeId: 'DBG-01', date: '2026-12-10', summary: 'old' }],
          status: 'adopted',
          adoptedAssetId: legacyPlaybookId,
          adoptedTargetPath: '/tmp/handbook.md',
          decidedAt: now - 4_000,
        },
        {
          itemId: legacyGuardId,
          category: 'hard_guard',
          exportKind: 'l3_hook',
          title: '旧版强杀拦截',
          problemStatement: '强杀进程造成状态未刷盘',
          rootCause: '使用 pkill -9',
          solutionBody: '改用 SIGTERM',
          affectedFiles: ['macos/scripts/dev.sh'],
          impactSummary: '保护进程状态',
          confidence: 0.9,
          guardKind: 'commandGuard',
          guardAction: 'deny',
          guardPattern: '\\bp?kill\\s+-9\\s+.*Vigil',
          status: 'adopted',
          adoptedAssetId: legacyGuardId,
          adoptedTargetPath: '/tmp/rules.json',
          decidedAt: now - 3_500,
        },
        {
          itemId: legacySkillId,
          category: 'executable_skill',
          exportKind: 'l2_skill',
          title: '冗余双端检查流',
          problemStatement: '步骤过多不想启用',
          rootCause: '已有手动检查',
          solutionBody: '依次执行 swift test 与 npm run typecheck。',
          affectedFiles: ['macos/Package.swift'],
          impactSummary: '省去手敲',
          confidence: 0.85,
          skillSteps: ['swift test --disable-sandbox', 'npm run typecheck'],
          status: 'dismissed',
          decidedAt: now - 3_000,
        },
        {
          itemId: legacyDisabledGuardId,
          category: 'hard_guard',
          exportKind: 'l3_hook',
          title: '已被停用的旧守卫规则',
          problemStatement: '禁止旧命令',
          rootCause: '误操作',
          solutionBody: '避免危险子命令',
          affectedFiles: ['AGENTS.md'],
          impactSummary: '防误删',
          confidence: 0.82,
          guardKind: 'codeRule',
          guardAction: 'confirm',
          guardPattern: 'DispatchQueue\\.main\\.asyncAfter',
          status: 'adopted',
          adoptedAssetId: legacyDisabledGuardId,
          decidedAt: now - 2_500,
        },
      ],
      violatedExistingRules: [],
      filteredHallucinationCount: 0,
    };

    // 在 SQLite assets 中把 legacyGuardId 标为 active，legacyDisabledGuardId 标为 archived（已停用）
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, content_hash, status, evidence_signal_ids, created_at, adopted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        legacyGuardId,
        'L3_HOOK',
        'project',
        repoDir,
        '旧版强杀拦截',
        `retro:${legacyGuardId}`,
        JSON.stringify(['/tmp/rules.json']),
        'h1',
        'active',
        '[]',
        now - 3_500,
        now - 3_500,
      );
      db.prepare(
        `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, content_hash, status, evidence_signal_ids, created_at, adopted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        legacyDisabledGuardId,
        'L3_HOOK',
        'project',
        repoDir,
        '已被停用的旧守卫规则',
        `retro:${legacyDisabledGuardId}`,
        JSON.stringify(['/tmp/rules.json']),
        'h2',
        'archived',
        '[]',
        now - 2_500,
        now - 2_500,
      );
    } finally {
      db.close();
    }

    const reportStore = new FsRetrospectiveReportStore({
      baseDir: join(homeDir, '.agentpulse', 'retrospectives'),
    });
    reportStore.save(existingReport);

    let capturedDossier: ProjectCausalDossier | undefined;
    let synthesizeCalls = 0;
    const rerunSynthesizer: ProjectRetrospectiveSynthesizerPort = {
      modelId: 'mock-model-v2',
      async synthesize(dossier: ProjectCausalDossier): Promise<ProjectRetrospectiveReport> {
        synthesizeCalls += 1;
        capturedDossier = dossier;
        return {
          reportId: 'retro_report_rerun_v2',
          projectKey: dossier.projectKey,
          projectName: dossier.projectName,
          projectCwd: dossier.projectCwd,
          generatedAt: now,
          modelId: 'mock-model-v2',
          dossierStats: {
            sessionCount: 2,
            turnCount: 10,
            debugEpisodeCount: 1,
            correctionEpisodeCount: 0,
            hotspotFileCount: 1,
          },
          executiveSummary: '重跑报告',
          recurringThemes: ['沙箱测试'],
          items: [
            {
              // 新的稳定内容指纹 itemId（不同 ID，去掉 DBG-01 后标题一致）
              itemId: 'retro_troubleshooting_playbook_aaaa111122',
              category: 'troubleshooting_playbook',
              exportKind: 'l1_rule',
              title: 'DBG-09 Swift 测试遇沙箱缓存报错改用 --disable-sandbox',
              problemStatement: '直接运行 swift test 会触发沙箱缓存权限错误。',
              rootCause: '受限沙箱禁止写默认缓存。',
              solutionBody: '执行 swift test --disable-sandbox 解决。',
              affectedFiles: ['macos/Package.swift'],
              impactSummary: '减少试错',
              confidence: 0.93,
              evidenceRefs: [{ episodeId: 'DBG-09', date: '2026-12-10', summary: 'new' }],
              status: 'pending',
            },
            {
              // 标题略改，但 guardKind + guardPattern 完全一致
              itemId: 'retro_hard_guard_bbbb333344',
              category: 'hard_guard',
              exportKind: 'l3_hook',
              title: '禁止对 Vigil 执行 kill -9 强杀',
              problemStatement: '强杀进程造成状态未刷盘',
              rootCause: '使用 pkill -9',
              solutionBody: '改用 SIGTERM',
              affectedFiles: ['macos/scripts/dev.sh'],
              impactSummary: '保护进程状态',
              confidence: 0.91,
              guardKind: 'commandGuard',
              guardAction: 'deny',
              guardPattern: '\\bp?kill\\s+-9\\s+.*Vigil',
              status: 'pending',
            },
            {
              // 之前 dismissed 的技能即使重盘再吐出，也必须继承 dismissed（且即使 skillSteps 一致）
              itemId: 'retro_executable_skill_cccc555566',
              category: 'executable_skill',
              exportKind: 'l2_skill',
              title: 'Swift 沙箱测试与类型校验流',
              problemStatement: '步骤过多不想启用',
              rootCause: '已有手动检查',
              solutionBody: '依次执行 swift test 与 npm run typecheck。',
              affectedFiles: ['macos/Package.swift'],
              impactSummary: '省去手敲',
              confidence: 0.85,
              skillSteps: ['swift test --disable-sandbox', 'npm run typecheck'],
              status: 'pending',
            },
            {
              // 在 assets 中已被停用 (archived) 的条目，重盘应保持 pending 而非继承 adopted
              itemId: 'retro_hard_guard_dddd777788',
              category: 'hard_guard',
              exportKind: 'l3_hook',
              title: '已被停用的旧守卫规则',
              problemStatement: '禁止旧命令',
              rootCause: '误操作',
              solutionBody: '避免危险子命令',
              affectedFiles: ['AGENTS.md'],
              impactSummary: '防误删',
              confidence: 0.82,
              guardKind: 'codeRule',
              guardAction: 'confirm',
              guardPattern: 'DispatchQueue\\.main\\.asyncAfter',
              status: 'pending',
            },
          ],
          violatedExistingRules: [],
          filteredHallucinationCount: 0,
        };
      },
    };

    const service = new ProjectRetrospectiveService({
      homeDir,
      dbPath,
      reportStore,
      synthesizer: rerunSynthesizer,
      now: () => now,
    });

    // 确认 !hasNewActivity 且传入 force: true 仍强制触发重盘
    const snapshotBefore = service.getSnapshot();
    expect(snapshotBefore.projects[0]?.hasNewActivitySinceLastRun).toBe(false);

    const rerunRes = await service.runRetrospective(repoDir, { force: true });
    expect(rerunRes.ok).toBe(true);
    expect(synthesizeCalls).toBe(1);

    // 验证 dismissed 负样本摘要已注入 dossier.existingRuleDocs
    const dismissedDoc = capturedDossier?.existingRuleDocs.find(
      (d) => d.filePath === 'retrospective/dismissed',
    );
    expect(dismissedDoc).toBeDefined();
    expect(dismissedDoc?.excerpt).toContain('冗余双端检查流');

    const saved = reportStore.load(repoDir);
    expect(saved?.reportId).toBe('retro_report_rerun_v2');

    const playbook = saved?.items.find((i) => i.itemId === 'retro_troubleshooting_playbook_aaaa111122');
    expect(playbook?.status).toBe('adopted');
    expect(playbook?.adoptedAssetId).toBe(legacyPlaybookId);
    expect(playbook?.adoptedTargetPath).toBe('/tmp/handbook.md');
    expect(playbook?.decidedAt).toBe(now - 4_000);

    const guard = saved?.items.find((i) => i.itemId === 'retro_hard_guard_bbbb333344');
    expect(guard?.status).toBe('adopted');
    expect(guard?.adoptedAssetId).toBe(legacyGuardId);
    expect(guard?.decidedAt).toBe(now - 3_500);

    // 双向联动仍有效：停用旧 assetId 能把新 itemId 重置为 pending
    expect(service.markAssetDisabledInReports(legacyGuardId)).toBe(true);
    const afterDisable = reportStore.load(repoDir);
    expect(
      afterDisable?.items.find((i) => i.itemId === 'retro_hard_guard_bbbb333344')?.status,
    ).toBe('pending');

    // dismissed 状态继承且不诈尸
    const dismissedSkill = saved?.items.find((i) => i.itemId === 'retro_executable_skill_cccc555566');
    expect(dismissedSkill?.status).toBe('dismissed');
    expect(dismissedSkill?.decidedAt).toBe(now - 3_000);

    // 已在 assets 表停用的资产不再误继承为 adopted
    const disabledGuard = saved?.items.find((i) => i.itemId === 'retro_hard_guard_dddd777788');
    expect(disabledGuard?.status).toBe('pending');
  });

  it('project-causal-dossier scans enabled project/global/assets skills accurately and filters dismissed signals', () => {
    const root = makeTempDir('vigil-dossier-p0-');
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'my-swift-app');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(join(repoDir, '.claude', 'skills', 'local-release-check'), { recursive: true });
    writeFileSync(
      join(repoDir, '.claude', 'skills', 'local-release-check', 'SKILL.md'),
      '---\nname: local-release-check\n---\n# 本地发布前自检技能\n',
      'utf8',
    );

    // 写满 6 份常规规范文档，验证 Vigil 已启用技能不会被 MAX_EXISTING_RULE_DOCS=6 挤掉
    writeFileSync(join(repoDir, 'AGENTS.md'), '# AGENTS\nrule a', 'utf8');
    writeFileSync(join(repoDir, 'CLAUDE.md'), '# CLAUDE\nrule b', 'utf8');
    writeFileSync(join(repoDir, '.cursorrules'), 'rule c', 'utf8');
    mkdirSync(join(repoDir, '.claude'), { recursive: true });
    writeFileSync(join(repoDir, '.claude', 'CLAUDE.md'), 'rule d', 'utf8');
    mkdirSync(join(homeDir, '.vigil', 'handbook'), { recursive: true });
    writeFileSync(join(homeDir, '.vigil', 'handbook', 'global.md'), 'rule e', 'utf8');

    // 在 ~/.vigil/skills 下写入以 <projectName>-retro-<hash8> 命名的托管技能（非 computeVigilProjectSlug 前缀）
    const retroSkillDir = join(homeDir, '.vigil', 'skills', 'my-swift-app-retro-a1b2c3d4');
    mkdirSync(join(retroSkillDir, 'scripts'), { recursive: true });
    writeFileSync(
      join(retroSkillDir, 'SKILL.md'),
      [
        '---',
        'name: vigil-my-swift-app-retro-a1b2c3d4',
        'managed_by: vigil',
        'kind: executable_skill',
        'scope: project',
        'asset_id: retro_executable_skill_1234567890',
        'project_name: my-swift-app',
        `project_cwd: ${JSON.stringify(repoDir)}`,
        'description: Xcode 沙箱校验',
        '---',
        '# Xcode 沙箱增量校验流',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(retroSkillDir, 'scripts', 'run.sh'),
      '#!/usr/bin/env bash\nset -euo pipefail\nrun_step 1 \'swift test --disable-sandbox\'\n',
      'utf8',
    );

    // 全局托管技能
    const globalSkillDir = join(homeDir, '.vigil', 'skills', 'global-purity-gate');
    mkdirSync(globalSkillDir, { recursive: true });
    writeFileSync(
      join(globalSkillDir, 'SKILL.md'),
      [
        '---',
        'name: vigil-global-purity-gate',
        'managed_by: vigil',
        'kind: executable_skill',
        'scope: global',
        'asset_id: global_skill_purity',
        'description: 全局纯度守卫',
        '---',
        '# 全局架构纯度检查',
      ].join('\n'),
      'utf8',
    );

    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const now = 1_700_000_600_000;
    createTestTraceDb(dbPath, { projectKey: repoDir, projectCwd: repoDir, nowMs: now });

    // 添加 signals 表：1 条 raw correction，1 条 dismissed correction，1 条 dismissed trap，以及 1 条仅存在 assets 表的 active L2_SKILL
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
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
      `);
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'sig-active',
        'correction',
        repoDir,
        'fp-active',
        'sess-1',
        now - 10_000,
        '[]',
        JSON.stringify({ userText: '必须先编译 workspaces 再运行类型检查' }),
        'raw',
      );
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'sig-dismissed',
        'correction',
        repoDir,
        'fp-dismissed',
        'sess-2',
        now - 5_000,
        '[]',
        JSON.stringify({ userText: '这条已忽略的信号绝不能出现在复盘卷宗里' }),
        'dismissed',
      );
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, evidence_ids_json, payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'sig-trap-dismissed',
        'trap',
        repoDir,
        'fp-trap-dismissed',
        'sess-2',
        now - 4_000,
        '[]',
        '{}',
        'dismissed',
      );
      db.prepare(
        `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, content_hash, status, evidence_signal_ids, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'db_only_skill_1',
        'L2_SKILL',
        'project',
        repoDir,
        '数据库台账内已启用 L2 技能',
        'fp_db_skill_1',
        '[]',
        'hash_db_skill',
        'active',
        '[]',
        now - 2_000,
      );
    } finally {
      db.close();
    }

    const projects = listRetrospectiveProjects({ dbPath });
    expect(projects).toHaveLength(1);
    // 只有 1 条 raw correction（dismissed correction 和 dismissed trap 均不计入）
    expect(projects[0]?.correctionCount).toBe(1);
    expect(projects[0]?.debugEpisodeCount).toBe(1); // 只有 1 条 failed swift test，无 dismissed trap

    const dossier = buildProjectCausalDossier({
      projectKey: repoDir,
      dbPath,
      homeDir,
      nowMs: now,
    });
    expect(dossier).toBeDefined();
    expect(dossier?.correctionEpisodes.map((e) => e.userCorrection)).toEqual([
      '必须先编译 workspaces 再运行类型检查',
    ]);

    const skillsDoc = dossier?.existingRuleDocs.find(
      (d) => d.sourceLabel === 'Vigil 已启用技能',
    );
    expect(skillsDoc).toBeDefined();
    expect(skillsDoc?.excerpt).toContain('my-swift-app-retro-a1b2c3d4');
    expect(skillsDoc?.excerpt).toContain('global-purity-gate');
    expect(skillsDoc?.excerpt).toContain('local-release-check');
    expect(skillsDoc?.excerpt).toContain('db_only_skill_1');
  });

  it('normalizes bare Maven/Gradle src/main|test globs with leading **/ for multi-module repos', async () => {
    const { normalizeRetroCodeRuleFiles } = await import(
      '../../src/adapters/smartflow/project-retrospective-service.js'
    );
    expect(
      normalizeRetroCodeRuleFiles([
        'src/main/java/**/*.java',
        './src/test/java/**/*.java',
        '**/src/main/java/**/*.java',
        '**/*.ts',
      ]),
    ).toEqual([
      '**/src/main/java/**/*.java',
      '**/src/test/java/**/*.java',
      '**/*.ts',
    ]);
    expect(normalizeRetroCodeRuleFiles(undefined)).toEqual(['**/*']);
  });
});
