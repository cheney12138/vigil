import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { SqliteAssetWorkbenchAdapter } from '../../src/adapters/smartflow/asset-workbench.js';
import { ProjectRetrospectiveService } from '../../src/adapters/smartflow/project-retrospective-service.js';
import { FsRetrospectiveReportStore } from '../../src/adapters/smartflow/retrospective-report-store.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import type {
  ProjectCausalDossier,
  ProjectRetrospectiveReport,
  RetrospectiveDeliverableItem,
} from '../../src/domain/distillation/retrospective-types.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  ProjectRetrospectiveSynthesizerPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-retro-ipc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function createTraceDb(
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
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        file_path TEXT NOT NULL DEFAULT '',
        cwd TEXT,
        project_key TEXT,
        started_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0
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
        raw_tool_name TEXT NOT NULL DEFAULT '',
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

    const s1 = 'sess-retro-1';
    const s2 = 'sess-retro-2';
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
    ).run('t-2', s1, 2, 'assistant', params.nowMs - 40_000, '改用 swift test --disable-sandbox 通过');

    db.prepare(
      `INSERT INTO tool_invocations (
        invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind,
        raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'inv-1',
      s1,
      't-2',
      1,
      params.nowMs - 45_000,
      'bash',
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
        invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind,
        raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'inv-2',
      s1,
      't-2',
      2,
      params.nowMs - 35_000,
      'bash',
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

function buildVerifiedReport(dossier: ProjectCausalDossier, nowMs: number): ProjectRetrospectiveReport {
  const items: RetrospectiveDeliverableItem[] = [
    {
      itemId: 'retro_item_playbook_1',
      category: 'troubleshooting_playbook',
      exportKind: 'l1_rule',
      title: 'Swift 测试遇沙箱缓存报错改用 --disable-sandbox',
      problemStatement: '直接运行 swift test 会触发沙箱缓存权限错误。',
      rootCause: '受限沙箱环境禁止写入默认 SwiftPM module cache。',
      solutionBody: '执行 swift test --disable-sandbox 并检查 macos/Package.swift。',
      antiPattern: '连续无参重试 swift test',
      affectedFiles: ['macos/Package.swift'],
      impactSummary: '避免每次排障多浪费 3 轮试错',
      confidence: 0.91,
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
      itemId: 'retro_item_skill_1',
      category: 'executable_skill',
      exportKind: 'l2_skill',
      title: 'Swift 沙箱豁免单测标准工作流',
      problemStatement: '常规 swift test 在沙箱内必挂，需要携带 --disable-sandbox 跑单测。',
      rootCause: 'SwiftPM 默认缓存目录与沙箱冲突。',
      solutionBody: '先用 swift test --disable-sandbox 验证，再核对 macos/Package.swift。',
      antiPattern: '直接跑 swift test',
      affectedFiles: ['macos/Package.swift'],
      impactSummary: '一键固化可复用的 Swift 测试脚本',
      confidence: 0.94,
      evidenceRefs: [
        {
          episodeId: 'CMD-01',
          date: '2026-12-10',
          summary: 'swift test --disable-sandbox 成功运行',
        },
      ],
      skillSteps: ['swift test --disable-sandbox'],
      skillTriggerHint: '修改 macos/Sources 下代码并需要跑单测时执行',
      status: 'pending',
    },
  ];

  return {
    reportId: `retro_${dossier.projectKey}_${nowMs}`,
    projectKey: dossier.projectKey,
    projectName: dossier.projectName,
    ...(dossier.projectCwd === undefined ? {} : { projectCwd: dossier.projectCwd }),
    generatedAt: nowMs,
    modelId: 'mock-retro-model',
    dossierStats: {
      sessionCount: dossier.stats.sessionCount,
      turnCount: dossier.stats.turnCount,
      debugEpisodeCount: dossier.debugEpisodes.length,
      correctionEpisodeCount: dossier.correctionEpisodes.length,
      hotspotFileCount: dossier.hotspotFiles.length,
    },
    executiveSummary: '主要痛点在于受限沙箱中直接执行 swift test 引发重复报错。',
    recurringThemes: ['SwiftPM 沙箱缓存冲突'],
    items,
    violatedExistingRules: [],
    filteredHallucinationCount: 0,
    usage: {
      promptTokens: 1200,
      completionTokens: 450,
      totalTokens: 1650,
    },
  };
}

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Project Retrospective IPC End-to-End', () => {
  it('覆盖 subscribe snapshot、retrospective_list、retrospective_run、adopt 入审计与 distill_disable_asset 双向状态恢复', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const vigilRoot = join(root, 'vigil');
    const socketPath = join(root, 'daemon.sock');
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const projectCwd = join(root, 'workspace', 'sample-repo');
    mkdirSync(projectCwd, { recursive: true });

    const nowMs = Date.now();
    const projectKey = 'proj_sample_repo';
    createTraceDb(dbPath, { projectKey, projectCwd, nowMs });

    let beforeScanCalls = 0;
    let synthesizeCalls = 0;
    const mockSynthesizer: ProjectRetrospectiveSynthesizerPort = {
      modelId: 'mock-retro-model',
      async synthesize(dossier: ProjectCausalDossier): Promise<ProjectRetrospectiveReport> {
        synthesizeCalls += 1;
        return buildVerifiedReport(dossier, nowMs + 100);
      },
    };

    let daemonRef: LiveDaemon | undefined;
    const projectRetrospective = new ProjectRetrospectiveService({
      dbPath,
      homeDir,
      pathOpts: { homeDir, vigilRoot },
      reportStore: new FsRetrospectiveReportStore({
        baseDir: join(vigilRoot, 'retrospectives'),
      }),
      synthesizer: mockSynthesizer,
      now: () => Date.now(),
      onSnapshotChange: (snapshot, meta) => {
        daemonRef?.broadcastProjectRetrospectiveSnapshot(snapshot, meta);
      },
    });

    const assetWorkbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir,
      vigilRoot,
    });
    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench,
      projectRetrospective,
      onBeforeDistillScan: async () => {
        beforeScanCalls += 1;
      },
      homeDir,
      vigilRoot,
    });
    daemonRef = daemon;

    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const client = new UnixSocketClient({
      socketPath,
      reconnect: false,
    });
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => {
      messages.push(msg);
    });
    await client.connect();
    cleanupFns.push(() => client.close());

    // 1. subscribe 后收到的 snapshot 包含 projectRetrospective 项目列表
    const initialSnapshot = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'initial snapshot',
    );
    expect(initialSnapshot.projectRetrospective).toBeDefined();
    expect(initialSnapshot.projectRetrospective?.projects.some((p) => p.projectKey === projectKey)).toBe(
      true,
    );

    // 2. retrospective_list -> 收到 retrospective_snapshot 与 ack(ok: true)
    const msgOffsetAfterInit = messages.length;
    expect(client.send({ type: 'retrospective_list' })).toBe(true);

    const listSnap = await waitFor(
      () =>
        messages
          .slice(msgOffsetAfterInit)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'retrospective_snapshot' }> =>
              m.type === 'retrospective_snapshot',
          ),
      'retrospective_list snapshot',
    );
    expect(listSnap.snapshot.projects.some((p) => p.projectKey === projectKey)).toBe(true);

    const listAck = await waitFor(
      () =>
        messages
          .slice(msgOffsetAfterInit)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'retrospective_list',
          ),
      'retrospective_list ack',
    );
    expect(listAck.ok).toBe(true);

    // 3. retrospective_run -> 先触发 onBeforeDistillScan，再生成含 2 条交付物的报告
    const msgOffsetBeforeRun = messages.length;
    expect(client.send({ type: 'retrospective_run', projectKey })).toBe(true);

    const runAck = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeRun)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'retrospective_run',
          ),
      'retrospective_run ack',
    );
    expect(runAck.ok).toBe(true);
    expect(beforeScanCalls).toBe(1);
    expect(synthesizeCalls).toBe(1);

    const runSnap = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeRun)
          .reverse()
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'retrospective_snapshot' }> =>
              m.type === 'retrospective_snapshot' &&
              m.snapshot.reportsByProjectKey[projectKey] !== undefined &&
              m.lastActionOk === true,
          ),
      'retrospective_run snapshot with report',
    );
    const report = runSnap.snapshot.reportsByProjectKey[projectKey];
    expect(report?.items.map((item) => item.itemId)).toEqual([
      'retro_item_playbook_1',
      'retro_item_skill_1',
    ]);

    // 4. retrospective_decide_item(adopt executable_skill) -> 收到 lastAdoptedAssetId 与 asset_candidates_update(activeRules)
    const msgOffsetBeforeAdopt = messages.length;
    expect(
      client.send({
        type: 'retrospective_decide_item',
        projectKey,
        itemId: 'retro_item_skill_1',
        action: 'adopt',
      }),
    ).toBe(true);

    const adoptAck = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeAdopt)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'retrospective_decide_item',
          ),
      'retrospective_decide_item ack',
    );
    expect(adoptAck.ok).toBe(true);

    const adoptRetroSnap = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeAdopt)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'retrospective_snapshot' }> =>
              m.type === 'retrospective_snapshot' &&
              m.lastAdoptedAssetId === 'retro_item_skill_1',
          ),
      'retrospective_snapshot with lastAdoptedAssetId',
    );
    expect(adoptRetroSnap.lastActionOk).toBe(true);
    expect(
      adoptRetroSnap.snapshot.reportsByProjectKey[projectKey]?.items.find(
        (item) => item.itemId === 'retro_item_skill_1',
      )?.status,
    ).toBe('adopted');

    const candidatesUpdateAfterAdopt = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeAdopt)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
              m.type === 'asset_candidates_update' &&
              (m.distilledObservability?.activeRules.some(
                (rule) => rule.assetId === 'retro_item_skill_1',
              ) ??
                false),
          ),
      'asset_candidates_update with adopted skill in activeRules',
    );
    expect(
      candidatesUpdateAfterAdopt.distilledObservability?.activeRules.find(
        (rule) => rule.assetId === 'retro_item_skill_1',
      )?.level,
    ).toBe('L2_SKILL');

    // 5. distill_disable_asset 停用该技能 -> 复盘报告里条目自动恢复为 pending
    const msgOffsetBeforeDisable = messages.length;
    expect(
      client.send({
        type: 'distill_disable_asset',
        assetId: 'retro_item_skill_1',
      }),
    ).toBe(true);

    const disableAck = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeDisable)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'distill_disable_asset',
          ),
      'distill_disable_asset ack',
    );
    expect(disableAck.ok).toBe(true);

    const retroSnapAfterDisable = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeDisable)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'retrospective_snapshot' }> =>
              m.type === 'retrospective_snapshot' &&
              m.snapshot.reportsByProjectKey[projectKey]?.items.find(
                (item) => item.itemId === 'retro_item_skill_1',
              )?.status === 'pending',
          ),
      'retrospective_snapshot restored to pending after disable',
    );
    expect(
      retroSnapAfterDisable.snapshot.reportsByProjectKey[projectKey]?.items.find(
        (item) => item.itemId === 'retro_item_skill_1',
      )?.status,
    ).toBe('pending');

    const candidatesUpdateAfterDisable = await waitFor(
      () =>
        messages
          .slice(msgOffsetBeforeDisable)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
              m.type === 'asset_candidates_update' &&
              !(
                m.distilledObservability?.activeRules.some(
                  (rule) => rule.assetId === 'retro_item_skill_1',
                ) ?? true
              ),
          ),
      'asset_candidates_update removed disabled skill from activeRules',
    );
    expect(
      candidatesUpdateAfterDisable.distilledObservability?.activeRules.some(
        (rule) => rule.assetId === 'retro_item_skill_1',
      ),
    ).toBe(false);
  });
});
