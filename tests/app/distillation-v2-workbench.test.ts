import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { OpenAISemanticJudgeAdapter } from '../../src/adapters/diagnoser/openai-semantic-judge.js';
import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import {
  compilePolicyDraftForCandidate,
  SqliteAssetWorkbenchAdapter,
} from '../../src/adapters/smartflow/asset-workbench.js';
import { recordLiveCorrectionBestEffort } from '../../src/adapters/smartflow/correction-recorder.js';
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
  WaveCheckpointPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-v2-wb-'): Promise<string> {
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

function createFullTraceDb(dbPath: string): DatabaseSync {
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
  return db;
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
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('Distillation v2 Workbench (Phase A2 End-to-End)', () => {
  it('1. 精准降噪与新旧对比：噪音/横幅/常规修Bug/泛化前缀入 rejectedCandidates 且带中文 trace，精确规则与大手册后半段去重精准生效', async () => {
    const home = await makeTempDir();
    const repoDir = path.join(home, 'work', 'core-svc');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });

    // Write > 10KB AGENTS.md where covered rule sits AFTER 8KB (verifies 8KB truncation removal)
    const padding = Array.from({ length: 160 }, (_, i) => `- 历史规范条目 #${i + 1}: 保持代码模块职责清晰与单测覆盖`).join('\n');
    await writeFile(
      path.join(repoDir, 'AGENTS.md'),
      `# Core Service Rules\n\n${padding}\n\n- 严禁在核心链路里使用 legacySyncClient 同步阻塞调用\n`,
      'utf8',
    );
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();

    for (const sid of ['s1', 's2', 's3']) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(sid, 'claude-code', 'core-svc', repoDir, now - 20_000, now);
    }

    // A) Noisy casual chatter correction -> MUST go to rejectedCandidates
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-chat-1', 'correction', 'core-svc', 'corr:chat_push', 's1', ?, 0.7, '["t1"]', ?, 'raw')`,
    ).run(now - 5_000, JSON.stringify({ userText: '顺便说下刚才那个 git push 好像卡了' }));

    // B) Vitest RUN v3.2.7 banner trap -> MUST go to rejectedCandidates (noise_error_signature)
    for (const [idx, sid] of ['s1', 's2', 's3'].entries()) {
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'trap', 'core-svc', 'trap:vitest_banner', ?, ?, 0.9, '[]', ?, 'raw')`,
      ).run(
        `sig-banner-${idx}`,
        sid,
        now - 4_000 + idx * 100,
        JSON.stringify({
          cmdPrefix: 'npx',
          act1: { rawCommand: 'npx vitest run', errorSnippet: 'RUN  v3.2.7 /Users/dev/app' },
          act3: { rawCommand: 'npx vitest run --reporter=verbose' },
        }),
      );
    }

    // C) Normal source edit -> rerun test cycle trap -> MUST go to rejectedCandidates (normal_source_fix_cycle)
    for (const [idx, sid] of ['s1', 's2', 's3'].entries()) {
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'trap', 'core-svc', 'trap:normal_bug', ?, ?, 0.9, '[]', ?, 'raw')`,
      ).run(
        `sig-bug-${idx}`,
        sid,
        now - 3_000 + idx * 100,
        JSON.stringify({
          cmdPrefix: 'npm',
          act1: { rawCommand: 'npm test', errorSnippet: 'AssertionError: expected 1 to be 2' },
          act3: { rawCommand: 'npm test' },
          changedFiles: ['src/domain/calc.ts'],
        }),
      );
    }

    // D) Covered verdict >8KB into AGENTS.md -> MUST go to rejectedCandidates (duplicate_existing_rule)
    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts (episode_id, session_id, project_key, user_turn_id, prompt_version, model_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, 'core-svc', ?, 'v1', 'judge', 'repo_rule', 'boundary', 'project', ?, ?, 'REPO_AGENTS_MD', ?, 0.94, ?, ?)`,
    );
    for (const [idx, sid] of ['s1', 's2'].entries()) {
      insertVerdict.run(
        `ep-dup-${idx}`,
        sid,
        `td-${idx}`,
        '禁止使用 legacySyncClient',
        '严禁在核心链路里使用 legacySyncClient 同步阻塞调用',
        '严禁在核心链路里使用 legacySyncClient 同步阻塞调用',
        JSON.stringify({ userText: '别用 legacySyncClient' }),
        now - 2_000,
      );
      // E) High-value uncovered verdict -> MUST pass with white-box trace
      insertVerdict.run(
        `ep-good-${idx}`,
        sid,
        `tg-${idx}`,
        '数据库事务禁止嵌套开启',
        'Repository 层事务方法严禁嵌套开启新事务，必须复用传入 TransactionContext',
        'Repository 层事务方法严禁嵌套开启新事务，必须复用传入 TransactionContext',
        JSON.stringify({ userText: '事务禁止嵌套开启，复用 TransactionContext' }),
        now - 1_500,
      );
    }
    db.close();

    // F) Live corrections:
    //  - overly generic `npm run` without reason -> rejected
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoDir,
        projectName: 'core-svc',
        title: '拒绝 npm run',
        command: 'npm run',
        sessionId: 's1',
        timestamp: now - 900,
      },
      dbPath,
    );
    //  - generic `python3` WITH meaningful reason -> gracefully downgraded to L1
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoDir,
        projectName: 'core-svc',
        title: 'python3 虚拟环境规范',
        command: 'python3',
        reason: '必须先激活项目专属 venv 虚拟环境再执行 Python',
        sessionId: 's1',
        timestamp: now - 800,
      },
      dbPath,
    );
    //  - exact `git push --force origin main` -> compiles to exact L3 guard
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoDir,
        projectName: 'core-svc',
        title: '禁止强推主分支',
        command: 'git push --force origin main',
        reason: '严禁未经代码评审直接强制推送主分支',
        sessionId: 's1',
        timestamp: now - 700,
      },
      dbPath,
    );
    //  - hollow wave rollback -> rejected (hollow_wave_rollback)
    recordLiveCorrectionBestEffort(
      {
        kind: 'wave_rollback',
        agent: 'codex',
        cwd: repoDir,
        projectName: 'core-svc',
        title: '波次变更回退',
        detail: '已回退 1 个文件',
        sessionId: 's2',
        timestamp: now - 600,
      },
      dbPath,
    );

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const snap = workbench.getWorkbenchSnapshot();

    // Active candidates: only the real uncovered verdict, exact git push --force L3, and L1-downgraded python3 rule
    expect(snap.candidates.some((c) => c.title.includes('legacySyncClient'))).toBe(false);
    expect(snap.candidates.some((c) => c.title.includes('RUN  v3.2.7'))).toBe(false);
    expect(snap.candidates.some((c) => c.title.includes('git push --force'))).toBe(true);
    expect(snap.candidates.some((c) => c.title.includes('TransactionContext'))).toBe(true);

    const forcePush = snap.candidates.find((c) => c.title.includes('git push --force'))!;
    expect(forcePush.exportKind).toBe('l3_hook');
    expect(forcePush.detectorId).toBe('approval_reject_exact');
    expect(forcePush.decisionTrace?.length).toBeGreaterThan(0);
    expect(forcePush.triggeredInLiveFlow).toBe(true);
    const parsedForceJson = JSON.parse(forcePush.draftContent) as {
      rule: { pattern: string };
    };
    expect(new RegExp(parsedForceJson.rule.pattern, 'i').test('git push --force origin main')).toBe(true);
    expect(new RegExp(parsedForceJson.rule.pattern, 'i').test('git push origin feat/abc')).toBe(false);

    const downgradedPython = snap.candidates.find((c) => c.title.includes('venv') || c.draftContent.includes('venv'));
    expect(downgradedPython).toBeDefined();
    expect(downgradedPython?.exportKind).toBe('l1_rule');
    expect(downgradedPython?.downgradedFromL3Reason).toBeTruthy();

    const txVerdict = snap.candidates.find((c) => c.title.includes('TransactionContext'))!;
    expect(txVerdict.detectorId).toBe('semantic_correction');
    expect(txVerdict.detectorLabel).toBe('对话语义精判');
    expect(txVerdict.decisionTrace?.some((t) => t.outcome === 'pass')).toBe(true);

    // Rejected candidates contain all noise with Chinese trace
    const rejectedCodes = new Set(snap.rejectedCandidates.map((r) => r.filteredReasonCode));
    expect(rejectedCodes.has('casual_chatter_noise')).toBe(true);
    expect(rejectedCodes.has('noise_error_signature')).toBe(true);
    expect(rejectedCodes.has('normal_source_fix_cycle')).toBe(true);
    expect(rejectedCodes.has('duplicate_existing_rule')).toBe(true);
    expect(rejectedCodes.has('overly_generic_command')).toBe(true);
    expect(rejectedCodes.has('hollow_wave_rollback')).toBe(true);
    for (const r of snap.rejectedCandidates) {
      expect(r.trace.length).toBeGreaterThan(0);
      expect(r.filteredReason.length).toBeGreaterThan(0);
    }
  });

  it('2. 诚实 Shadow Replay：历史 0 命中时绝不拿 hitCount 兜底或按 8000 虚报省量', async () => {
    const home = await makeTempDir();
    const repoDir = path.join(home, 'work', 'honest-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'claude-code', 'honest-repo', repoDir, now - 5_000, now);

    // Insert unrelated invocation only (0 matching hits for our L3 candidate)
    db.prepare(
      `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, is_error)
       VALUES ('inv-1', 's1', 't1', 1, ?, 'bash', 'Bash', 'command', 'ls -la', 0)`,
    ).run(now - 1_000);
    db.close();

    // Record 3 rejections of `terraform destroy` -> hitCount = 3, but 0 matching tool_invocations
    for (let i = 1; i <= 3; i += 1) {
      recordLiveCorrectionBestEffort(
        {
          kind: 'approval_deny',
          agent: 'claude-code',
          cwd: repoDir,
          projectName: 'honest-repo',
          title: '禁止执行 terraform destroy',
          command: 'terraform destroy -auto-approve',
          reason: '严禁无审批执行 terraform destroy 销毁环境',
          sessionId: `s${i}`,
          timestamp: now - i * 100,
        },
        dbPath,
      );
    }

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const [cand] = workbench.listCandidates();
    expect(cand).toBeDefined();
    expect(cand?.hitCount).toBe(3);
    expect(cand?.shadowReplay).toMatchObject({
      scannedInvocations: 1,
      matchedFailureCount: 0,
      verified: false,
      estimatedAvoidedTokens: 0,
    });
    expect(cand?.shadowReplay?.headline).toContain('历史暂未搜到同类命令');
  });

  it('3. 版本升级板控与一次性幂等迁移：100% 保留存量 active 资产、产出只读审计提示、首次升级生成横幅且二次启动不重复扫描', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'legacy-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'claude-code', 'legacy-repo', repoDir, now - 20_000, now);

    // Legacy active L3 rule with overbroad pattern `\bnpm\s+run\b`
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, final_content)
       VALUES ('legacy-broad-l3', 'L3_HOOK', 'project', 'legacy-repo', '旧版 npm run 门禁', 'fp-legacy-1', '[]', 'active', ?, ?)`,
    ).run(
      now - 5 * 86_400_000,
      JSON.stringify({
        kind: 'commandGuard',
        rule: { id: 'old-npm', pattern: '\\bnpm\\s+run\\b', action: 'confirm', reason: 'confirm' },
      }),
    );

    // Legacy active L2 skill with hardcoded /Users/alice path
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, final_content)
       VALUES ('legacy-hardcoded-l2', 'L2_SKILL', 'project', 'legacy-repo', '旧版写死路径脚本', 'fp-legacy-2', '[]', 'active', ?, ?)`,
    ).run(now - 5 * 86_400_000, 'cd /Users/alice/work/legacy-repo && npm run build');

    // Legacy noisy signal that will be filtered on v1->v2 migration
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-legacy-noise', 'correction', 'legacy-repo', 'corr:legacy_noise', 's1', ?, 0.6, '[]', ?, 'raw')`,
    ).run(now - 1000, JSON.stringify({ userText: '那个动画有点卡顿' }));
    db.close();

    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    expect(existsSync(policyPath)).toBe(false);

    const socketPath1 = path.join(home, 'pulse1.sock');
    const wb1 = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      distillPolicyPath: policyPath,
    });
    expect(wb1.needsV2MigrationScan()).toBe(true);

    const daemon1 = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath: socketPath1 }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: wb1,
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
      v2MigrationDelayMs: 30,
    });
    await daemon1.start();
    cleanupFns.push(() => daemon1.stop());

    const messages1: IpcServerMessage[] = [];
    const client1 = new UnixSocketClient({ socketPath: socketPath1, reconnect: false });
    client1.onMessage((m) => messages1.push(m));
    await client1.connect();
    cleanupFns.push(() => client1.close());

    const migratedMsg = await waitFor(
      () =>
        existsSync(policyPath)
          ? messages1.findLast(
              (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
                m.type === 'asset_candidates_update' && m.migrationNotice !== undefined,
            )
          : undefined,
      'v2 migration notice broadcast after persisted scan',
    );
    expect(migratedMsg.migrationNotice?.fromEngineVersion).toBe(1);
    expect(migratedMsg.migrationNotice?.toEngineVersion).toBe(2);
    expect(migratedMsg.migrationNotice?.preservedActiveAssetCount).toBe(2);
    expect(migratedMsg.migrationNotice?.filteredLegacyCandidateCount).toBeGreaterThanOrEqual(1);
    expect(migratedMsg.legacyAuditFindings?.some((f) => f.code === 'overbroad_regex')).toBe(true);
    expect(migratedMsg.legacyAuditFindings?.some((f) => f.code === 'hardcoded_l2_script')).toBe(true);

    // Persisted policy file is 0600 and records migrationCompletedAt
    expect(existsSync(policyPath)).toBe(true);
    expect(statSync(policyPath).mode & 0o777).toBe(0o600);
    const savedState = JSON.parse(await readFile(policyPath, 'utf8')) as {
      policy: { engineVersion: number };
      migrationCompletedAt?: number;
    };
    expect(savedState.policy.engineVersion).toBe(2);
    expect(savedState.migrationCompletedAt).toBeTypeOf('number');

    // Legacy active assets in SQLite are 100% preserved untouched
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const activeCount = (
      verifyDb.prepare("SELECT COUNT(*) AS cnt FROM assets WHERE status = 'active'").get() as {
        cnt: number;
      }
    ).cnt;
    verifyDb.close();
    expect(activeCount).toBe(2);

    // Dismiss migration notice via IPC
    client1.send({ type: 'dismiss_migration_notice' });
    const dismissedMsg = await waitFor(
      () =>
        messages1.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.distillPolicy !== undefined &&
            m.migrationNotice === undefined &&
            messages1.indexOf(m) > messages1.indexOf(migratedMsg),
        ),
      'migrationNotice dismissed',
    );
    expect(dismissedMsg.migrationNotice).toBeUndefined();

    await client1.close();
    await daemon1.stop();

    // Second startup: needsV2MigrationScan() MUST be false (never repeats migration scan)
    const wb2 = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      distillPolicyPath: policyPath,
    });
    expect(wb2.needsV2MigrationScan()).toBe(false);
    expect(wb2.getWorkbenchSnapshot().migrationNotice).toBeUndefined();
  });

  it('4. 闭环流程：捞回、策略开关、忽略记忆防复发、闲时精判隐私脱敏与预算、live_distill_action 完整闭环', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'loop-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();
    for (const sid of ['s1', 's2']) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(sid, 'claude-code', 'loop-repo', repoDir, now - 10_000, now);
    }

    // Semantic correction signal containing sensitive user path & bearer token
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-sem-1', 'correction', 'loop-repo', 'corr:no_token_log', 's1', ?, 0.9, '["t1"]', ?, 'raw')`,
    ).run(
      now - 2_000,
      JSON.stringify({
        userText:
          '严禁在 /Users/secretuser/work/app 日志中打印 Bearer sk-abc1234567890xyz 密钥，' +
          '重复说明：'.repeat(30),
      }),
    );
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-sem-2', 'correction', 'loop-repo', 'corr:no_token_log', 's2', ?, 0.9, '["t2"]', ?, 'raw')`,
    ).run(
      now - 1_500,
      JSON.stringify({
        userText: '绝对禁止在日志文件里打印 Bearer token 原文',
      }),
    );

    // Rejected signal (hollow wave rollback) for rescue test
    db.close();
    recordLiveCorrectionBestEffort(
      {
        kind: 'wave_rollback',
        agent: 'codex',
        cwd: repoDir,
        projectName: 'loop-repo',
        title: '波次变更回退',
        sessionId: 's1',
        timestamp: now - 1_000,
      },
      dbPath,
    );
    // Live approval rejection for live_distill_action test & dismissed memory test
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoDir,
        projectName: 'loop-repo',
        title: '禁止删除迁移目录',
        command: 'rm -rf prisma/migrations',
        reason: '禁止删除历史数据库迁移脚本目录',
        sessionId: 's1',
        timestamp: now - 500,
      },
      dbPath,
    );

    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    // Mark migration done upfront so test focuses on loop controls
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });

    const capturedPrompts: string[] = [];
    const fakeSecretKey = 'sk-judge-secret-9999';
    const semanticJudge = new OpenAISemanticJudgeAdapter({
      baseUrl: 'https://api.example.com/v1',
      apiKey: fakeSecretKey,
      model: 'gpt-4o-mini',
      policyStore,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = body.messages?.find((m) => m.role === 'user')?.content ?? '';
        capturedPrompts.push(userMsg);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reusable: true,
                    confidence: 0.93,
                    suggestedLayer: 'L1',
                    normalizedTitle: '严禁日志打印 Bearer Token',
                    normalizedConstraint: '任何日志输出严禁包含 Bearer Token 或私钥明文',
                    rationale: '跨会话安全合规红线',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
      hasLlmConfigured: true,
    });
    const socketPath = path.join(home, 'pulse-loop.sock');
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: workbench,
      semanticJudge,
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    const initialUpdate = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update',
        ),
      'initial asset_candidates_update',
    );
    expect(initialUpdate.liveDistillPrompts?.length).toBe(1);
    const livePrompt = initialUpdate.liveDistillPrompts![0]!;
    expect(livePrompt.targetLayer).toBe('L3');

    // 1) Trigger distill_scan_now with includeSemanticJudge -> runs OpenAISemanticJudgeAdapter
    client.send({ type: 'distill_scan_now', includeSemanticJudge: true });
    const afterJudge = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.assetCandidates.some((c) => c.title.includes('Bearer Token')),
        ),
      'semantic judge promoted candidate',
    );
    expect(capturedPrompts).toHaveLength(1);
    // Privacy check: /Users/secretuser and sk-abc... were scrubbed, quotes truncated
    expect(capturedPrompts[0]).not.toContain('/Users/secretuser');
    expect(capturedPrompts[0]).not.toContain('sk-abc1234567890xyz');
    expect(capturedPrompts[0]).not.toContain(fakeSecretKey);
    // 手动触发 AI 提炼不占用后台自动额度
    expect(afterJudge.idleBudgetStatus?.usedToday).toBe(0);

    // 2) Update policy via IPC (`strictness: 'standard'`, `idleSemanticBudgetPerDay: 5`)
    client.send({
      type: 'distill_policy_update',
      patch: { strictness: 'standard', idleSemanticBudgetPerDay: 5 },
    });
    const afterPolicy = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.distillPolicy?.strictness === 'standard' &&
            m.distillPolicy?.idleSemanticBudgetPerDay === 5,
        ),
      'distill_policy_update broadcast',
    );
    expect(afterPolicy.distillPolicy?.strictness).toBe('standard');

    // 3) Rescue rejected hollow rollback via IPC
    const hollowRejected = afterPolicy.rejectedCandidates?.find(
      (r) => r.filteredReasonCode === 'hollow_wave_rollback',
    );
    expect(hollowRejected).toBeDefined();
    client.send({
      type: 'distill_rescue_rejected',
      fingerprint: hollowRejected!.fingerprint,
    });
    const afterRescue = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.assetCandidates.some((c) => c.rawSignalFingerprint === hollowRejected!.fingerprint),
        ),
      'rescue rejected candidate',
    );
    expect(
      afterRescue.rejectedCandidates?.some((r) => r.fingerprint === hollowRejected!.fingerprint),
    ).toBe(false);

    // 4) live_distill_action('dismiss') with dismissReason -> removes livePrompt AND records DismissedNegativeMemory
    client.send({
      type: 'live_distill_action',
      promptId: livePrompt.promptId,
      action: 'dismiss',
      dismissReason: 'too_broad',
    });
    const afterDismiss = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            (m.liveDistillPrompts?.length ?? 0) === 0 &&
            m.lastDecision?.action === 'dismiss',
        ),
      'live_distill_action dismiss',
    );
    expect(afterDismiss.liveDistillPrompts).toHaveLength(0);

    // Verify DismissedNegativeMemory persists across fresh workbench instance even if DB `assets` row is cleared
    const cleanDb = new DatabaseSync(dbPath);
    cleanDb.exec('DELETE FROM assets');
    cleanDb.close();
    const wbRestarted = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      distillPolicyPath: policyPath,
    });
    const restartedSnap = wbRestarted.getWorkbenchSnapshot();
    expect(
      restartedSnap.candidates.some((c) => c.title.includes('rm -rf')),
    ).toBe(false);
    expect(
      restartedSnap.rejectedCandidates.some((r) => r.filteredReasonCode === 'dismissed_negative_memory'),
    ).toBe(true);
  });

  it('5. Wave 2 收口：未读角标已读态、存量审计 keep/narrow、升级后新信号 migratedFromLegacy=false、非核心仓可见可捞回', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const coreRepo = path.join(home, 'work', 'core-app');
    const sideRepo = path.join(home, 'work', 'side-sandbox');
    await mkdir(path.join(coreRepo, '.git'), { recursive: true });
    await mkdir(path.join(sideRepo, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [coreRepo] } }),
      'utf8',
    );

    const rulesPath = path.join(vigilRoot, 'projects', 'core-app', 'rules.json');
    await mkdir(path.dirname(rulesPath), { recursive: true });
    await writeFile(
      rulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'guard-old-npm',
              pattern: '\\bnpm\\s+run\\b',
              action: 'confirm',
              reason: '旧版宽泛 npm run 拦截',
              assetId: 'legacy-broad-guard',
              source: 'smartflow',
            },
          ],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const baseTs = Date.now() - 10_000;
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-core', 'claude-code', 'core-app', coreRepo, baseTs - 5_000, baseTs);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-side', 'claude-code', 'side-sandbox', sideRepo, baseTs - 5_000, baseTs);

    // 2 legacy active assets that trigger audit findings
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, final_content)
       VALUES ('legacy-broad-guard', 'L3_HOOK', 'project', 'core-app', '旧版 npm run 门禁', 'fp-broad', ?, 'active', ?, ?)`,
    ).run(
      JSON.stringify([rulesPath]),
      baseTs - 86_400_000,
      JSON.stringify({
        kind: 'commandGuard',
        rule: {
          id: 'guard-old-npm',
          pattern: '\\bnpm\\s+run\\b',
          action: 'confirm',
          reason: '旧版宽泛 npm run 拦截',
          assetId: 'legacy-broad-guard',
        },
      }),
    );
    db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, status, created_at, final_content)
       VALUES ('legacy-hardcoded-script', 'L2_SKILL', 'project', 'core-app', '旧版写死路径脚本', 'fp-l2', '[]', 'active', ?, ?)`,
    ).run(baseTs - 86_400_000, 'cd /Users/alice/work/core-app && npm run build');

    // Non-core repo signal -> MUST appear in rejectedCandidates (non_core_project) and be rescuable
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-side-1', 'correction', 'side-sandbox', 'corr:side_rule', 's-side', ?, 0.9, '[]', ?, 'raw')`,
    ).run(baseTs, JSON.stringify({ userText: '严禁在该沙盒仓库直接执行 rm -rf 删除构建缓存' }));
    db.close();

    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 2 });

    // Record new post-upgrade noisy signal AFTER migrationCompletedAt -> migratedFromLegacy MUST be false
    const postUpgradeTs = (policyStore.getState().migrationCompletedAt ?? Date.now()) + 1_000;
    recordLiveCorrectionBestEffort(
      {
        kind: 'wave_rollback',
        agent: 'codex',
        cwd: coreRepo,
        projectName: 'core-app',
        title: '波次变更回退',
        detail: '已回退 1 个文件',
        sessionId: 's-core',
        timestamp: postUpgradeTs,
      },
      dbPath,
    );
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: coreRepo,
        projectName: 'core-app',
        title: '禁止删除生产备份',
        command: 'rm -rf backups/prod',
        reason: '严禁无审批删除 backups/prod 目录',
        sessionId: 's-core',
        timestamp: postUpgradeTs + 100,
      },
      dbPath,
    );

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });
    const socketPath = path.join(home, 'pulse-w2-audit.sock');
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

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    const snap1 = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update',
        ),
      'initial w2 snapshot',
    );

    // ⑤ Post-upgrade rejected signal has migratedFromLegacy === false
    const hollowAfterUpgrade = snap1.rejectedCandidates?.find(
      (r) => r.filteredReasonCode === 'hollow_wave_rollback',
    );
    expect(hollowAfterUpgrade).toBeDefined();
    expect(hollowAfterUpgrade?.migratedFromLegacy).toBe(false);

    // Non-core repo signal is visible in rejectedCandidates (non_core_project) & rescuable
    const sideRejected = snap1.rejectedCandidates?.find(
      (r) => r.filteredReasonCode === 'non_core_project',
    );
    expect(sideRejected).toBeDefined();
    expect(sideRejected?.filteredReason).toContain('非当前聚焦项目工作区');

    // ① unreadCandidateCount starts at 1 -> mark_seen clears to 0 -> new candidate makes unread = 1
    expect(snap1.unreadCandidateCount).toBe(1);
    const initialCandidateId = snap1.assetCandidates[0]?.id;
    expect(initialCandidateId).toBeDefined();
    expect(snap1.unreadCandidateIds).toEqual([initialCandidateId]);
    client.send({ type: 'distill_mark_seen' });
    const afterSeen = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' && m.unreadCandidateCount === 0,
        ),
      'mark_seen resets unreadCandidateCount to 0',
    );
    expect(afterSeen.unreadCandidateCount).toBe(0);
    expect(afterSeen.unreadCandidateIds).toEqual([]);

    // Add a second distinct candidate -> unreadCandidateCount becomes 1 (only newly added candidate)
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: coreRepo,
        projectName: 'core-app',
        title: '禁止强制清理 git 工作区',
        command: 'git clean -fdx',
        reason: '严禁未经确认执行 git clean -fdx 清空未跟踪文件',
        sessionId: 's-core',
        timestamp: postUpgradeTs + 500,
      },
      dbPath,
    );
    client.send({ type: 'distill_scan_now' });
    const afterNewCand = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            m.assetCandidates.length === 2 &&
            m.unreadCandidateCount === 1,
        ),
      'only new candidate counted as unread',
    );
    expect(afterNewCand.unreadCandidateCount).toBe(1);
    const secondCandidate = afterNewCand.assetCandidates.find((c) => c.id !== initialCandidateId);
    expect(secondCandidate).toBeDefined();
    expect(afterNewCand.unreadCandidateIds).toEqual([secondCandidate?.id]);
    expect(afterNewCand.unreadCandidateIds).not.toContain(initialCandidateId);

    // ② legacy_audit_action('keep') persists dismissal across restarts
    expect(
      afterNewCand.legacyAuditFindings?.some(
        (f) => f.assetId === 'legacy-hardcoded-script' && f.code === 'hardcoded_l2_script',
      ),
    ).toBe(true);
    client.send({
      type: 'legacy_audit_action',
      assetId: 'legacy-hardcoded-script',
      code: 'hardcoded_l2_script',
      action: 'keep',
    });
    const afterKeep = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            !m.legacyAuditFindings?.some((f) => f.assetId === 'legacy-hardcoded-script'),
        ),
      'legacy audit keep persisted',
    );
    expect(
      afterKeep.legacyAuditFindings?.some((f) => f.assetId === 'legacy-broad-guard'),
    ).toBe(true);

    // ③ legacy_audit_action('narrow') rejects forbidden broad regex, then accepts safe narrowed regex
    client.send({
      type: 'legacy_audit_action',
      assetId: 'legacy-broad-guard',
      code: 'overbroad_regex',
      action: 'narrow',
      narrowPattern: '\\bgit\\b',
    });
    const rejectedNarrowAck = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'legacy_audit_action' && m.ok === false,
        ),
      'overbroad narrow pattern rejected',
    );
    expect(rejectedNarrowAck.ok).toBe(false);

    // rules.json still untouched after rejected narrow
    const rawRulesBefore = JSON.parse(await readFile(rulesPath, 'utf8')) as {
      commandGuards: Array<{ pattern: string }>;
    };
    expect(rawRulesBefore.commandGuards[0]?.pattern).toBe('\\bnpm\\s+run\\b');

    const narrowAckCountBefore = messages.filter(
      (m) => m.type === 'ack' && m.requestType === 'legacy_audit_action' && m.ok === true,
    ).length;
    client.send({
      type: 'legacy_audit_action',
      assetId: 'legacy-broad-guard',
      code: 'overbroad_regex',
      action: 'narrow',
      narrowPattern: '\\bnpm\\s+run\\s+deploy:prod\\b',
    });
    const acceptedNarrowAck = await waitFor(() => {
      const okAcks = messages.filter(
        (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
          m.type === 'ack' && m.requestType === 'legacy_audit_action' && m.ok === true,
      );
      return okAcks.length > narrowAckCountBefore ? okAcks[okAcks.length - 1] : undefined;
    }, 'valid narrow pattern accepted');
    expect(acceptedNarrowAck.ok).toBe(true);

    const rawRulesAfter = JSON.parse(await readFile(rulesPath, 'utf8')) as {
      commandGuards: Array<{ pattern: string }>;
    };
    expect(rawRulesAfter.commandGuards[0]?.pattern).toBe('\\bnpm\\s+run\\s+deploy:prod\\b');

    const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
    const updatedAssetRow = dbCheck
      .prepare('SELECT final_content FROM assets WHERE asset_id = ?')
      .get('legacy-broad-guard') as { final_content: string };
    dbCheck.close();
    expect(updatedAssetRow.final_content).toContain('deploy:prod');

    // Fresh workbench instance confirms keep & narrow persisted
    const wbReloaded = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore: new DistillPolicyStore({ filePath: policyPath, homeDir: home, traceDbPath: dbPath }),
    });
    expect(wbReloaded.getWorkbenchSnapshot().legacyAuditFindings).toHaveLength(0);
  });

  it('6. 触点②（波次回退 livePrompts）生效，触点③后台防抖/无 manual 静默调模退场，仅 manual=true 显式触发语义精判', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'live-touch-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    db.close();

    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    // Explicitly opt into auto idle budget (15/day) to verify Touchpoint ③ live debounced judge
    policyStore.updatePolicy({ idleSemanticBudgetPerDay: 15 });

    let judgeCallCount = 0;
    const semanticJudge = new OpenAISemanticJudgeAdapter({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-live-touch-test',
      model: 'gpt-4o-mini',
      policyStore,
      fetchImpl: (async () => {
        judgeCallCount += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reusable: true,
                    confidence: 0.92,
                    suggestedLayer: 'L1',
                    normalizedTitle: '禁止直连生产主库执行变更',
                    normalizedConstraint: '严禁在迁移脚本外直连生产主库执行手写 DML/DDL',
                    rationale: '高风险数据安全边界',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const mockCheckpointPort: WaveCheckpointPort = {
      capture: async (cwd, waveId) => ({
        checkpointId: `cp-${waveId}`,
        waveId,
        cwd,
        repoRoot: cwd,
        treeSha: 'abc123',
        capturedAt: Date.now(),
      }),
      rollback: async (req) => ({
        ok: true,
        checkpointId: req.checkpointId,
        restoredFiles: [...req.filePaths],
        removedNewFiles: [],
        summary: `已回退 ${req.filePaths.length} 个工作区文件`,
      }),
      undoRollback: async (checkpointId) => ({
        ok: true,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '已撤销回退',
      }),
    };

    let beforeScanCalls = 0;
    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
      hasLlmConfigured: true,
    });

    const socketPath = path.join(home, 'pulse-touchpoints.sock');
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: workbench,
      semanticJudge,
      waveCheckpoint: mockCheckpointPort,
      onBeforeDistillScan: async () => {
        beforeScanCalls += 1;
      },
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    // 1) Touchpoint ②: rollback_wave_checkpoint with explicit reason -> livePrompt generated!
    client.send({
      type: 'rollback_wave_checkpoint',
      requestId: 'rb-1',
      cwd: repoDir,
      waveId: 'wave-1',
      checkpointId: 'cp-wave-1',
      filePaths: ['src/db.ts'],
      reason: '严禁修改核心事务锁顺序导致死锁回退',
    });

    const tp2Msg = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update' &&
            (m.liveDistillPrompts?.some((p) => p.detectorId === 'wave_rollback_context') ?? false),
        ),
      'touchpoint 2 livePrompt from rollback_wave_checkpoint with reason',
    );
    expect(tp2Msg.liveDistillPrompts?.some((p) => p.detectorId === 'wave_rollback_context')).toBe(
      true,
    );

    // 2) Touchpoint ③: record_live_correction(copy_steering) no longer triggers silent background debounced semanticJudge
    client.send({
      type: 'record_live_correction',
      kind: 'copy_steering',
      agent: 'codex',
      cwd: repoDir,
      projectName: 'live-touch-repo',
      title: '追评纠偏',
      reason: '严禁在迁移脚本外直连生产主库执行 DDL 变更',
      sessionId: 's-steer-1',
    });

    await delay(150);
    expect(judgeCallCount).toBe(0);

    // 3) Background runIdleSemanticJudgePass without { manual: true } MUST stay zero-consumption
    const db2 = new DatabaseSync(dbPath);
    db2.prepare(
      `INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at)
       VALUES ('s-idle-1', 'claude', 'live-touch-repo', ?, ?, ?)`,
    ).run(repoDir, Date.now() - 5000, Date.now());
    db2.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-busy-skip', 'correction', 'live-touch-repo', 'corr:busy_skip', 's-idle-1', ?, 0.9, '[]', ?, 'raw')`,
    ).run(Date.now(), JSON.stringify({ userText: '必须先备份再执行全量索引重建' }));
    db2.close();

    await daemon.runIdleSemanticJudgePass();
    expect(judgeCallCount).toBe(0);

    // Explicit manual distill_scan_now MUST invoke onBeforeDistillScan & manual semantic judge
    client.send({ type: 'distill_scan_now', includeSemanticJudge: true });
    await waitFor(
      () => (beforeScanCalls >= 1 && judgeCallCount >= 1 ? true : false),
      'distill_scan_now runs onBeforeDistillScan and manual judge',
    );
    expect(beforeScanCalls).toBe(1);
    expect(judgeCallCount).toBeGreaterThanOrEqual(1);
  });

  it('7. 日预算耗尽记入 rejectedCandidates 且 autoDeliveryContractsEnabled=false 绝不合成交付契约', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'budget-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();
    for (let i = 1; i <= 4; i += 1) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`s-${i}`, 'claude-code', 'budget-repo', repoDir, now - 10_000, now);
      db.prepare(
        `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton, is_error, exit_code)
         VALUES (?, ?, ?, 1, ?, 'bash', 'Bash', 'command', 'npm run typecheck', 'npm run typecheck', 0, 0)`,
      ).run(`inv-${i}`, `s-${i}`, `t-${i}`, now - i * 100);
    }

    // Verdict cluster that looks like a delivery contract -> MUST NOT compile to deliveryContract when disabled
    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts (episode_id, session_id, project_key, user_turn_id, prompt_version, model_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, 'budget-repo', ?, 'v1', 'judge', 'repo_rule', 'human_sop', 'project', ?, ?, 'REPO_AGENTS_MD', ?, 0.93, ?, ?)`,
    );
    for (const idx of [1, 2]) {
      insertVerdict.run(
        `ep-dc-${idx}`,
        `s-${idx}`,
        `tdc-${idx}`,
        '改完代码提交前必须跑 vitest',
        '修改 TS 源码后提交前必须执行 vitest 校验通过',
        '修改 TS 源码后提交前必须执行 vitest 校验通过',
        JSON.stringify({ userText: '改完代码提交前必须跑 vitest' }),
        now - 2_000 + idx * 10,
      );
    }

    // Two uncached semantic signals while remaining daily budget = 1 (limit=2, usedToday=1)
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-b-1', 'correction', 'budget-repo', 'corr:b1', 's-1', ?, 0.9, '[]', ?, 'raw')`,
    ).run(now - 500, JSON.stringify({ userText: '严禁在领域层直接引入 node:fs 模块' }));
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-b-2', 'correction', 'budget-repo', 'corr:b2', 's-2', ?, 0.9, '[]', ?, 'raw')`,
    ).run(now - 600, JSON.stringify({ userText: '严禁跳过幂等锁直接并发写盘' }));
    db.close();

    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.updatePolicy({ idleSemanticBudgetPerDay: 2, autoDeliveryContractsEnabled: false });
    policyStore.consumeIdleBudget(1, now); // usedToday=1 -> remainingBudget=1

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
      hasLlmConfigured: true,
    });

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });

    // Remaining budget = 1 -> only 1 item enters pendingSemanticBatch; the 2nd goes to rejectedCandidates
    expect(workbench.getPendingSemanticBatch()).toHaveLength(1);
    const budgetRejected = snap.rejectedCandidates.find(
      (r) => r.filteredReasonCode === 'idle_semantic_budget_exceeded',
    );
    expect(budgetRejected).toBeDefined();
    expect(budgetRejected?.filteredReason).toContain('今日 AI 精判额度已用完（已用 1/2）');
    expect(
      budgetRejected?.trace.some(
        (step) => step.gateId === 'semantic_judge' && step.outcome === 'reject',
      ),
    ).toBe(true);

    // autoDeliveryContractsEnabled === false -> NO auto_contract and NO deliveryContract L3 draft from cluster
    expect(snap.candidates.some((c) => c.id.startsWith('sf_contract_'))).toBe(false);
    expect(
      snap.candidates.some(
        (c) =>
          c.exportKind === 'l3_hook' && /"kind"\s*:\s*"deliveryContract"/u.test(c.draftContent),
      ),
    ).toBe(false);
    expect(
      compilePolicyDraftForCandidate({
        id: 'sf_cluster_dc_off',
        title: '修改 TS 源码后提交前必须执行 vitest 校验通过',
        body: '改完代码提交前必须跑 vitest',
      }),
    ).toBeUndefined();
  });

  it('8. 默认仅手动(0)全链路：后台 0 偷跑、pendingSemanticCount 准确、manual=true 单次上限 20 条并透明记录 originModel', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'manual-only-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();
    for (let i = 1; i <= 22; i += 1) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`s-m-${i}`, 'claude-code', 'manual-only-repo', repoDir, now - 10_000, now);
      db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'correction', 'manual-only-repo', ?, ?, ?, 0.9, '[]', ?, 'raw')`,
      ).run(
        `sig-m-${i}`,
        `corr:manual_${i}`,
        `s-m-${i}`,
        now - i * 100,
        JSON.stringify({ userText: `严禁跳过第 ${i} 号校验步骤直接修改核心配置文件` }),
      );
    }

    // Also insert an interaction_verdicts cluster with explicit model_id to verify originModel extraction
    const insertVerdict = db.prepare(
      `INSERT INTO interaction_verdicts (episode_id, session_id, project_key, user_turn_id, prompt_version, model_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, 'manual-only-repo', ?, 'v1', 'claude-sonnet-4-5', 'repo_rule', 'boundary', 'project', '禁止跳过发布前校验', '发布前必须运行完整校验', 'REPO_AGENTS_MD', '发布前必须先运行完整类型检查与单元测试', 0.94, ?, ?)`,
    );
    insertVerdict.run(
      'ep-verdict-1',
      's-m-1',
      'tv-1',
      JSON.stringify({ userText: '发布前必须运行完整校验' }),
      now - 500,
    );
    insertVerdict.run(
      'ep-verdict-2',
      's-m-2',
      'tv-2',
      JSON.stringify({ userText: '发布前必须运行完整校验' }),
      now - 400,
    );
    db.close();

    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    expect(policyStore.getPolicy().idleSemanticBudgetPerDay).toBe(0);

    let fetchCallCount = 0;
    const semanticJudge = new OpenAISemanticJudgeAdapter({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-manual-test',
      model: 'gpt-4o-mini-judge',
      policyStore,
      fetchImpl: (async (_url, init) => {
        fetchCallCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const usr = body.messages?.find((m) => m.role === 'user')?.content ?? '';
        const numMatch = /第 (\d+) 号/.exec(usr);
        const idx = numMatch?.[1] ?? String(fetchCallCount);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reusable: true,
                    confidence: 0.92,
                    suggestedLayer: 'L1',
                    normalizedTitle: `禁止跳过第 ${idx} 号校验步骤`,
                    normalizedConstraint: `修改核心配置前必须执行第 ${idx} 号校验步骤`,
                    rationale: '跨会话核心配置校验红线',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
      hasLlmConfigured: true,
    });

    // 1) Even with dailyLimit === 0, pendingSemanticBatch accurately counts all 22 clues and exposes pendingSemanticCount
    const initialSnap = workbench.getWorkbenchSnapshot({ nowMs: now });
    expect(initialSnap.idleBudgetStatus.dailyLimit).toBe(0);
    expect(initialSnap.idleBudgetStatus.pendingSemanticCount).toBe(22);
    expect(workbench.getPendingSemanticBatch()).toHaveLength(22);

    // Candidate from interaction_verdicts has originModel filled from model_id
    const verdictCand = initialSnap.candidates.find((c) => c.source === 'verdict_cluster');
    expect(verdictCand?.originModel).toBe('claude-sonnet-4-5');

    // 2) Auto judgeBatch (without manual: true) MUST make 0 network requests when dailyLimit === 0
    const autoVerdicts = await semanticJudge.judgeBatch(workbench.getPendingSemanticBatch());
    expect(autoVerdicts.size).toBe(0);
    expect(fetchCallCount).toBe(0);

    const socketPath = path.join(home, 'pulse-manual-only.sock');
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: workbench,
      semanticJudge,
      homeDir: home,
      vigilRoot,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const messages: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => messages.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    // 3) Live correction when dailyLimit === 0 MUST NOT auto-trigger LLM, AND runIdleSemanticJudgePass() without manual MUST skip
    client.send({
      type: 'record_live_correction',
      kind: 'copy_steering',
      agent: 'codex',
      cwd: repoDir,
      projectName: 'manual-only-repo',
      title: '追评纠偏',
      reason: '严禁跳过集成测试直接合入主分支',
      sessionId: 's-m-1',
    });
    await delay(260);
    await daemon.runIdleSemanticJudgePass();
    expect(fetchCallCount).toBe(0);

    // 4) Local refresh scan (includeSemanticJudge !== true) makes 0 LLM calls and returns ack message
    client.send({ type: 'distill_scan_now', includeSemanticJudge: false });
    const localAck = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'distill_scan_now',
        ),
      'local distill_scan_now ack',
    );
    expect(localAck.ok).toBe(true);
    expect(localAck.message).toBe('本地规则已刷新');
    expect(fetchCallCount).toBe(0);

    // 5) Manual AI 提炼 (includeSemanticJudge: true) runs at most 20 items, records lastRunModel & originModel, and sends Chinese summary
    const ackCountBeforeManual = messages.filter(
      (m) => m.type === 'ack' && m.requestType === 'distill_scan_now',
    ).length;
    client.send({ type: 'distill_scan_now', includeSemanticJudge: true });
    const manualAck = await waitFor(() => {
      const acks = messages.filter(
        (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
          m.type === 'ack' && m.requestType === 'distill_scan_now',
      );
      return acks.length > ackCountBeforeManual ? acks[acks.length - 1] : undefined;
    }, 'manual distill_scan_now ack');
    expect(fetchCallCount).toBe(20);
    expect(manualAck.ok).toBe(true);
    expect(manualAck.message).toContain('已分析 20 条新纠偏');
    expect(manualAck.message).toContain('还有 3 条可继续');

    const afterManualSnap = workbench.getWorkbenchSnapshot({ nowMs: now });
    expect(afterManualSnap.idleBudgetStatus.lastRunModel).toBe('gpt-4o-mini-judge');
    expect(afterManualSnap.idleBudgetStatus.usedToday).toBe(0);
    expect(afterManualSnap.idleBudgetStatus.pendingSemanticCount).toBe(3); // 22 + 1 live - 20 judged

    const judgeCands = afterManualSnap.candidates.filter(
      (c) => c.originModel === 'gpt-4o-mini-judge',
    );
    expect(judgeCands.length).toBeGreaterThan(0);
  });

  it('9. 14 天待精判时间窗：超 14 天未精判语义线索跳过待审队列，14 天内入队，已有缓存裁决不受影响', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'window14-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);
    const now = Date.now();
    const dayMs = 86_400_000;

    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-w-1', 'claude-code', 'window14-repo', repoDir, now - 25 * dayMs, now);

    // 1) 15-day-old unjudged semantic clue -> skipped from pendingSemanticBatch & rejectedCandidates
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-old-unjudged', 'correction', 'window14-repo', 'corr:old_unjudged', 's-w-1', ?, 0.9, '[]', ?, 'raw')`,
    ).run(now - 15 * dayMs, JSON.stringify({ userText: '严禁跳过过期语义线索的旧校验' }));

    // 2) 3-day-old unjudged semantic clue -> queued in pendingSemanticBatch
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-fresh-unjudged', 'correction', 'window14-repo', 'corr:fresh_unjudged', 's-w-1', ?, 0.9, '[]', ?, 'raw')`,
    ).run(now - 3 * dayMs, JSON.stringify({ userText: '严禁绕过新语义线索的集成校验' }));

    // 3) 20-day-old semantic clue WITH cached verdict -> still passes normally into candidates
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES ('sig-old-cached', 'correction', 'window14-repo', 'corr:old_cached', 's-w-1', ?, 0.9, '[]', ?, 'raw')`,
    ).run(now - 20 * dayMs, JSON.stringify({ userText: '严禁提交未经评审的缓存旧规则' }));
    db.close();

    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.setCachedSemanticVerdict('corr:old_cached', {
      reusable: true,
      confidence: 0.94,
      suggestedLayer: 'L1',
      normalizedTitle: '禁止提交未评审的旧缓存规则',
      normalizedConstraint: '所有规则提交前必须经过人工评审确认',
      rationale: '已缓存的语义裁决不受 14 天窗口限制',
      modelId: 'cached-judge',
    });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
      hasLlmConfigured: true,
    });

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const pending = workbench.getPendingSemanticBatch();

    expect(pending.some((a) => a.fingerprint === 'corr:fresh_unjudged')).toBe(true);
    expect(pending.some((a) => a.fingerprint === 'corr:old_unjudged')).toBe(false);
    expect(snap.rejectedCandidates.some((r) => r.fingerprint === 'corr:old_unjudged')).toBe(false);
    expect(snap.candidates.some((c) => c.rawSignalFingerprint === 'corr:old_cached')).toBe(true);
  });

  it('10. 已沉淀规则可观测性快照：准确聚合 L3 policy_hits（effective/noisy/unnecessary）与 L1 复发/查阅（effective/violated/unnecessary）并随 IPC 下发', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'obs-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(path.join(vigilRoot, 'handbook', 'projects'), { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const rulesPath = path.join(repoDir, '.agentpulse', 'rules.json');
    await writeFile(
      rulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'guard-eff-1',
              pattern: '\\bprisma\\s+migrate\\s+reset\\b',
              action: 'deny',
              reason: '禁止清库',
              enabled: true,
              assetId: 'asset-l3-eff',
            },
            {
              id: 'guard-noisy-1',
              pattern: '\\bnpm\\s+run\\b',
              action: 'deny',
              reason: '禁止脚本',
              enabled: true,
              assetId: 'asset-l3-noisy',
            },
            {
              id: 'guard-unnec-1',
              pattern: '\\bdocker\\s+system\\s+prune\\b',
              action: 'confirm',
              reason: '清理容器',
              enabled: true,
              assetId: 'asset-l3-unnec',
            },
          ],
          codeRules: [],
          deliveryContracts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const handbookEffPath = path.join(vigilRoot, 'handbook', 'projects', 'obs-eff.md');
    const handbookViolPath = path.join(vigilRoot, 'handbook', 'projects', 'obs-viol.md');
    const handbookUnnecPath = path.join(vigilRoot, 'handbook', 'projects', 'obs-unnec.md');
    await writeFile(handbookEffPath, '### 必须先跑 typecheck\n- 修改后运行 npm run typecheck\n', 'utf8');
    await writeFile(handbookViolPath, '### 禁止跳过单测\n- 严禁不跑测试直接交付\n', 'utf8');
    await writeFile(handbookUnnecPath, '### 陈旧格式约定\n- 旧约定\n', 'utf8');

    const now = Date.now();
    const dayMs = 86_400_000;
    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const db = createFullTraceDb(dbPath);

    // 6 sessions after 20 days ago so observedSessions >= 5 for unnecessary check
    for (let i = 1; i <= 6; i += 1) {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`s-obs-${i}`, 'claude-code', 'obs-repo', repoDir, now - i * dayMs, now - i * dayMs + 1000);
    }

    const insertAsset = db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, ?, 'project', ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    );
    insertAsset.run(
      'asset-l3-eff',
      'L3_HOOK',
      repoDir,
      '禁止 prisma migrate reset',
      'fp:l3-eff',
      null,
      JSON.stringify([rulesPath]),
      now - 5 * dayMs,
      now - 5 * dayMs,
      JSON.stringify({ kind: 'commandGuard', rule: { id: 'guard-eff-1', pattern: '\\bprisma\\s+migrate\\s+reset\\b', action: 'deny' } }),
    );
    insertAsset.run(
      'asset-l3-noisy',
      'L3_HOOK',
      repoDir,
      '禁止 npm run',
      'fp:l3-noisy',
      null,
      JSON.stringify([rulesPath]),
      now - 5 * dayMs,
      now - 5 * dayMs,
      JSON.stringify({ kind: 'commandGuard', rule: { id: 'guard-noisy-1', pattern: '\\bnpm\\s+run\\b', action: 'deny' } }),
    );
    insertAsset.run(
      'asset-l3-unnec',
      'L3_HOOK',
      repoDir,
      '清理 docker system prune',
      'fp:l3-unnec',
      null,
      JSON.stringify([rulesPath]),
      now - 20 * dayMs,
      now - 20 * dayMs,
      JSON.stringify({ kind: 'commandGuard', rule: { id: 'guard-unnec-1', pattern: '\\bdocker\\s+system\\s+prune\\b', action: 'confirm' } }),
    );
    insertAsset.run(
      'asset-l1-eff',
      'L1_RULE',
      repoDir,
      '必须先跑 typecheck',
      'fp:l1-eff',
      'signal:correction:obs-repo:corr:typecheck',
      JSON.stringify([handbookEffPath]),
      now - 10 * dayMs,
      now - 10 * dayMs,
      '### 必须先跑 typecheck\n- 修改后运行 npm run typecheck',
    );
    insertAsset.run(
      'asset-l1-viol',
      'L1_RULE',
      repoDir,
      '禁止跳过单测',
      'fp:l1-viol',
      'signal:correction:obs-repo:corr:skip_test',
      JSON.stringify([handbookViolPath]),
      now - 10 * dayMs,
      now - 10 * dayMs,
      '### 禁止跳过单测\n- 严禁不跑测试直接交付',
    );
    insertAsset.run(
      'asset-l1-unnec',
      'L1_RULE',
      repoDir,
      '陈旧格式约定',
      'fp:l1-unnec',
      'signal:correction:obs-repo:corr:old_style',
      JSON.stringify([handbookUnnecPath]),
      now - 20 * dayMs,
      now - 20 * dayMs,
      '### 陈旧格式约定\n- 旧约定',
    );

    const insertHit = db.prepare(
      `INSERT INTO policy_hits (hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id)
       VALUES (?, ?, 'claude-code', ?, ?, 'command_guard', ?, 'Bash', ?, ?)`,
    );
    insertHit.run('h-eff-1', now - 2 * dayMs, repoDir, 'guard-eff-1', 'deny', 'npx prisma migrate reset', 'asset-l3-eff');
    insertHit.run('h-eff-2', now - 1 * dayMs, repoDir, 'guard-eff-1', 'confirm', 'npx prisma migrate reset --force', null);
    insertHit.run('h-noisy-1', now - 2 * dayMs, repoDir, 'guard-noisy-1', 'allow', 'npm run test', 'asset-l3-noisy');
    insertHit.run('h-noisy-2', now - 1 * dayMs, repoDir, 'guard-noisy-1', 'allow', 'npm run build', 'asset-l3-noisy');

    // L1 effective: handbook read in tool_invocations
    db.prepare(
      `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target, args_json)
       VALUES ('inv-read-1', 's-obs-1', 't1', 1, ?, 'read_file', 'Read', 'inspect', ?, ?)`,
    ).run(now - 2 * dayMs, handbookEffPath, JSON.stringify({ path: handbookEffPath }));

    // L1 violated: 2 post-adoption recurrence signals
    const insertSig = db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
       VALUES (?, 'correction', 'obs-repo', ?, ?, ?, 0.9, '[]', ?, 'raw')`,
    );
    insertSig.run('sig-v-1', 'corr:skip_test', 's-obs-1', now - 3 * dayMs, JSON.stringify({ userText: '怎么又没跑单测' }));
    insertSig.run('sig-v-2', 'corr:skip_test', 's-obs-2', now - 1 * dayMs, JSON.stringify({ userText: '说了严禁跳过单测' }));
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
    const obs = snap.observability;
    expect(obs).toBeDefined();
    expect(obs!.summary.totalActive).toBe(6);
    expect(obs!.summary.effectiveCount).toBe(2);
    expect(obs!.summary.unnecessaryCount).toBe(2);
    expect(obs!.summary.attentionCount).toBe(4); // noisy + violated + 2 unnecessary

    const byId = new Map(obs!.activeRules.map((r) => [r.assetId, r]));
    expect(byId.get('asset-l3-eff')?.status).toBe('effective');
    expect(byId.get('asset-l3-eff')?.denyCount).toBe(1);
    expect(byId.get('asset-l3-eff')?.confirmCount).toBe(1);
    expect(byId.get('asset-l3-noisy')?.status).toBe('noisy');
    expect(byId.get('asset-l3-noisy')?.overrideAllowCount).toBe(2);
    expect(byId.get('asset-l3-unnec')?.status).toBe('unnecessary');
    expect(byId.get('asset-l1-eff')?.status).toBe('effective');
    expect(byId.get('asset-l1-eff')?.handbookReadCount).toBe(1);
    expect(byId.get('asset-l1-viol')?.status).toBe('violated');
    expect(byId.get('asset-l1-viol')?.afterRecurrenceCount).toBe(2);
    expect(byId.get('asset-l1-unnec')?.status).toBe('unnecessary');

    expect(obs!.auditRecords.some((a) => a.id === 'hit:h-eff-1' && a.outcome === 'blocked')).toBe(true);
    expect(obs!.auditRecords.some((a) => a.id === 'hit:h-eff-2' && a.outcome === 'confirmed')).toBe(true);
    expect(obs!.auditRecords.some((a) => a.id === 'hit:h-noisy-1' && a.outcome === 'override_allow')).toBe(true);
    expect(obs!.auditRecords.some((a) => a.id === 'read:inv-read-1' && a.outcome === 'rule_read')).toBe(true);
    expect(obs!.auditRecords.some((a) => a.id === 'sig:sig-v-1' && a.outcome === 'rule_violated')).toBe(true);

    // Verify IPC snapshot delivers distilledObservability
    const socketPath = path.join(home, 'pulse-obs.sock');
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

    const ipcMsgs: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => ipcMsgs.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    const snapMsg = await waitFor(
      () =>
        ipcMsgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> =>
            m.type === 'snapshot' && m.distilledObservability !== undefined,
        ),
      'snapshot with distilledObservability',
    );
    expect(snapMsg.distilledObservability?.summary.totalActive).toBe(6);
  });

  it('11. disableActiveAsset + distill_disable_asset IPC：精准移除 rules.json 单条规则保留同级规则、归档为 disabled_by_user 且恢复信号回流待审池（无未读红点）', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'disable-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const rulesPath = path.join(repoDir, '.agentpulse', 'rules.json');
    await writeFile(
      rulesPath,
      JSON.stringify(
        {
          version: 1,
          commandGuards: [
            {
              id: 'guard-target',
              pattern: '\\brm\\s+-rf\\s+/tmp/target\\b',
              action: 'deny',
              reason: '禁止删除 target',
              enabled: true,
              assetId: 'asset-disable-target',
            },
            {
              id: 'guard-sibling',
              pattern: '\\bgit\\s+push\\s+--force\\b',
              action: 'deny',
              reason: '禁止强推',
              enabled: true,
              assetId: 'asset-keep-sibling',
            },
          ],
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
    const db = createFullTraceDb(dbPath);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-dis-1', 'claude-code', 'disable-repo', repoDir, now - 10_000, now);
    db.prepare(
      `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, llm_verdict_json, status)
       VALUES ('sig-dis-1', 'correction', 'disable-repo', 'corr:disable_target', 's-dis-1', ?, 0.9, '[]', ?, ?, 'promoted')`,
    ).run(
      now - 5000,
      JSON.stringify({ userText: '严禁执行 rm -rf /tmp/target' }),
      JSON.stringify({
        reusable: true,
        confidence: 0.92,
        suggestedLayer: 'L3',
        normalizedTitle: '禁止删除 target',
        normalizedConstraint: '严禁执行 rm -rf /tmp/target',
        rationale: '明确高危命令禁令',
      }),
    );

    const insertAsset = db.prepare(
      `INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint, target_paths_json, status, created_at, adopted_at, final_content)
       VALUES (?, 'L3_HOOK', 'project', ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    );
    insertAsset.run(
      'asset-disable-target',
      repoDir,
      '禁止删除 target',
      'signal:correction:disable-repo:corr:disable_target',
      'corr:disable_target',
      JSON.stringify([rulesPath]),
      now - 4000,
      now - 4000,
      JSON.stringify({ kind: 'commandGuard', rule: { id: 'guard-target', pattern: '\\brm\\s+-rf\\s+/tmp/target\\b', action: 'deny' } }),
    );
    insertAsset.run(
      'asset-keep-sibling',
      repoDir,
      '禁止强推',
      'fp:keep-sibling',
      null,
      JSON.stringify([rulesPath]),
      now - 4000,
      now - 4000,
      JSON.stringify({ kind: 'commandGuard', rule: { id: 'guard-sibling', pattern: '\\bgit\\s+push\\s+--force\\b', action: 'deny' } }),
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

    const socketPath = path.join(home, 'pulse-disable.sock');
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

    client.send({ type: 'distill_disable_asset', assetId: 'asset-disable-target' });
    const disableAck = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'distill_disable_asset',
        ),
      'distill_disable_asset ack',
    );
    expect(disableAck.ok).toBe(true);
    expect(disableAck.detail).toContain('禁止删除 target');
    expect(disableAck.detail).toContain('已退回「规则管理 → 待审建议」列表');

    // Sibling rule preserved, disabled rule removed from rules.json
    const updatedRules = JSON.parse(await readFile(rulesPath, 'utf8')) as {
      commandGuards: Array<{ id: string }>;
    };
    expect(updatedRules.commandGuards.map((g) => g.id)).toEqual(['guard-sibling']);

    // DB asset archived with disabled_by_user, signals reset to raw, no dismissed memory recorded
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const assetRow = verifyDb
      .prepare('SELECT status, dismiss_reason FROM assets WHERE asset_id = ?')
      .get('asset-disable-target') as { status: string; dismiss_reason: string };
    const sigRow = verifyDb
      .prepare('SELECT status FROM signals WHERE signal_id = ?')
      .get('sig-dis-1') as { status: string };
    verifyDb.close();
    expect(assetRow.status).toBe('archived');
    expect(assetRow.dismiss_reason).toBe('disabled_by_user');
    expect(sigRow.status).toBe('raw');
    expect(
      policyStore
        .getDismissedMemories()
        .some((m) => m.fingerprint.includes('corr:disable_target') || m.fingerprint === 'asset-disable-target'),
    ).toBe(false);

    // Disabled rule disappears from activeRules and returns to pending candidates without unread badge
    const afterSnap = workbench.getWorkbenchSnapshot({ nowMs: now });
    expect(afterSnap.observability?.activeRules.some((r) => r.assetId === 'asset-disable-target')).toBe(false);
    expect(afterSnap.observability?.activeRules.some((r) => r.assetId === 'asset-keep-sibling')).toBe(true);
    expect(afterSnap.candidates.some((c) => c.rawSignalFingerprint === 'corr:disable_target')).toBe(true);
    expect(afterSnap.unreadCandidateCount).toBe(0);
  });

  it('12. judgeBatch 并发执行：遵守 maxItems 上限与 concurrency 并发度控制', async () => {
    const home = await makeTempDir();
    const policyStore = new DistillPolicyStore({
      filePath: path.join(home, '.agentpulse', 'distill-policy.json'),
      homeDir: home,
      traceDbPath: path.join(home, '.smartflow', 'trace.db'),
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let totalCalls = 0;

    const judge = new OpenAISemanticJudgeAdapter({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-conc-test',
      model: 'gpt-4o-mini-conc',
      policyStore,
      fetchImpl: (async (_url, init) => {
        totalCalls += 1;
        inFlight += 1;
        if (inFlight > maxInFlight) {
          maxInFlight = inFlight;
        }
        await delay(30);
        inFlight -= 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const usr = body.messages?.find((m) => m.role === 'user')?.content ?? '';
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reusable: true,
                    confidence: 0.9,
                    suggestedLayer: 'L1',
                    normalizedTitle: `规则-${usr.slice(0, 12)}`,
                    normalizedConstraint: `约束-${usr.slice(0, 20)}`,
                    rationale: '并发精判测试',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const now = Date.now();
    const atoms = Array.from({ length: 6 }, (_, idx) => ({
      atomId: `atom-conc-${idx + 1}`,
      detectorId: 'semantic_correction' as const,
      scope: 'project' as const,
      projectName: 'conc-repo',
      fingerprint: `corr:conc_${idx + 1}`,
      summary: `并发校验规则 ${idx + 1}`,
      evidence: [{ quote: `并发校验规则 ${idx + 1}` }],
      distinctSessions: 1,
      totalOccurrences: 1,
      latestAt: now - idx * 100,
      triggeredInLiveFlow: false,
    }));

    const verdicts = await judge.judgeBatch(atoms, {
      manual: true,
      maxItems: 4,
      concurrency: 2,
    });

    expect(verdicts.size).toBe(4);
    expect(totalCalls).toBe(4);
    expect(maxInFlight).toBe(2);
  });

  it('13. 语义精判护栏：后台无 manual=true 零消耗退场，显式 { manual: true } 手动触发保留按批分析能力', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'reserve-repo');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const socketPath = path.join(home, 'live.sock');
    const now = Date.now();

    const db = createFullTraceDb(dbPath);
    try {
      for (let i = 1; i <= 6; i += 1) {
        db.prepare(
          'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(`sess-res-${i}`, 'claude-code', 'reserve-repo', repoDir, now - 20_000, now);
        db.prepare(
          `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
           VALUES (?, 'correction', 'reserve-repo', ?, ?, ?, 0.92, '[]', ?, 'raw')`,
        ).run(
          `sig-res-${i}`,
          `corr:reserve_item_${i}`,
          `sess-res-${i}`,
          now - i * 10_000,
          JSON.stringify({ userText: `以后 reserve-repo 禁止出现第 ${i} 类隐式强转` }),
        );
      }
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({ filePath: policyPath, homeDir: home, traceDbPath: dbPath });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.updatePolicy({ idleSemanticBudgetPerDay: 5 });

    let remoteCalls = 0;
    const semanticJudge = new OpenAISemanticJudgeAdapter({
      baseUrl: 'https://mock.local/v1',
      apiKey: 'test-key',
      model: 'mock-reserve-judge',
      policyStore,
      fetchImpl: (async () => {
        remoteCalls += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reusable: true,
                    confidence: 0.9,
                    suggestedLayer: 'L1',
                    normalizedTitle: `预留验证规则-${remoteCalls}`,
                    normalizedConstraint: `禁止第 ${remoteCalls} 类隐式强转`,
                    rationale: '明确要求',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
      hasLlmConfigured: true,
    });
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir: home,
      vigilRoot,
      assetWorkbench: workbench,
      semanticJudge,
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    // 1) 无 manual: true 的后台空闲扫描已退场：必须 0 消耗直接返回
    await daemon.runIdleSemanticJudgePass();
    expect(remoteCalls).toBe(0);
    expect(policyStore.getIdleBudgetStatus(true).usedToday).toBe(0);

    // 2) 显式 { manual: true, maxItems: 3 } 手动触发仍保留工作能力，仅按批分析 3 条
    await daemon.runIdleSemanticJudgePass({ manual: true, maxItems: 3 });
    expect(remoteCalls).toBe(3);

    // 3) 再次显式 { manual: true, maxItems: 2 } 继续分析剩余待精判条目
    await daemon.runIdleSemanticJudgePass({ manual: true, maxItems: 2 });
    expect(remoteCalls).toBe(5);
  });

  it('14. 第 6 原子 workflow_skill 端到端：占位符回退、standard 放宽、可观测审计与停用防回流', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'demo-app');
    await mkdir(path.join(repoDir, '.git'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const now = Date.now();

    const db = createFullTraceDb(dbPath);
    try {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-wf-1', 'claude-code', 'demo-app', repoDir, now - 30_000, now - 10_000);
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-wf-2', 'codex', 'demo-app', repoDir, now - 25_000, now - 5_000);

      const insertSig = db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'workflow', 'demo-app', ?, ?, ?, 0.92, '[]', ?, 'raw')`,
      );

      // Group A: 2 sessions, first row has <STR> placeholder, second row has concrete command
      insertSig.run(
        'sig-wf-a1',
        'wf-concrete-fallback',
        's-wf-1',
        now - 1000,
        JSON.stringify({
          stepSamples: [
            { step: 1, skeleton: 'npm run build:<STR>', samples: ['npm run build:<STR>'] },
            { step: 2, skeleton: 'npx vitest run', samples: ['npx vitest run'] },
          ],
        }),
      );
      insertSig.run(
        'sig-wf-a2',
        'wf-concrete-fallback',
        's-wf-2',
        now - 2000,
        JSON.stringify({
          stepSamples: [
            { step: 1, skeleton: 'npm run build:<STR>', samples: ['npm run build:web'] },
            { step: 2, skeleton: 'npx vitest run', samples: ['npx vitest run'] },
          ],
        }),
      );

      // Group B: single session repeated twice (rejected under strict, accepted under standard)
      const singleSessionPayload = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run check:purity', samples: ['npm run check:purity'] },
          { step: 2, skeleton: 'npm run build', samples: ['npm run build'] },
        ],
      });
      insertSig.run('sig-wf-b1', 'wf-single-sess', 's-wf-1', now - 3000, singleSessionPayload);
      insertSig.run('sig-wf-b2', 'wf-single-sess', 's-wf-1', now - 3500, singleSessionPayload);

      // Group C: unsafe git commit workflow -> must be rejected into rejectedCandidates
      const unsafePayload = JSON.stringify({
        stepSamples: [
          { step: 1, skeleton: 'npm run test', samples: ['npm run test'] },
          { step: 2, skeleton: 'git commit -m <STR>', samples: ['git commit -m "chore: save"'] },
        ],
      });
      insertSig.run('sig-wf-c1', 'wf-unsafe-git', 's-wf-1', now - 4000, unsafePayload);
      insertSig.run('sig-wf-c2', 'wf-unsafe-git', 's-wf-2', now - 4500, unsafePayload);
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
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

    // Default policy has workflow_skill & autoL2ScriptsEnabled = false, strictness = strict
    const defaultSnap = workbench.getWorkbenchSnapshot({ nowMs: now });
    expect(defaultSnap.distillPolicy.enabledDetectors.workflow_skill).toBe(false);
    expect(defaultSnap.distillPolicy.autoL2ScriptsEnabled).toBe(false);

    // Manually enable workflow_skill / autoL2ScriptsEnabled for end-to-end verification
    workbench.updateDistillPolicy({ autoL2ScriptsEnabled: true });
    const strictSnap = workbench.getWorkbenchSnapshot({ nowMs: now });
    expect(strictSnap.distillPolicy.enabledDetectors.workflow_skill).toBe(true);
    expect(strictSnap.distillPolicy.autoL2ScriptsEnabled).toBe(true);

    const candA = strictSnap.candidates.find((c) => c.rawSignalFingerprint === 'wf-concrete-fallback');
    expect(candA).toBeDefined();
    expect(candA?.detectorId).toBe('workflow_skill');
    expect(candA?.detectorLabel).toBe('高频多步工作流');
    expect(candA?.categoryLabel).toBe('可执行技能');
    expect(candA?.draftContent).toContain('npm run build:web');
    expect(candA?.draftContent).not.toContain('<STR>');
    expect(candA?.evidences[0]?.contextNote).toContain('跨 2 会话');

    // Group B & C rejected under strict
    expect(
      strictSnap.rejectedCandidates.some(
        (r) => r.detectorId === 'workflow_skill' && r.filteredReasonCode === 'insufficient_recurrence',
      ),
    ).toBe(true);
    expect(
      strictSnap.rejectedCandidates.some(
        (r) =>
          r.detectorId === 'workflow_skill' &&
          r.filteredReasonCode === 'unsafe_or_generic_git_workflow',
      ),
    ).toBe(true);

    // Switch to standard -> Group B now passes
    workbench.updateDistillPolicy({ strictness: 'standard' });
    const stdSnap = workbench.getWorkbenchSnapshot({ nowMs: now });
    expect(stdSnap.candidates.some((c) => c.rawSignalFingerprint === 'wf-single-sess')).toBe(true);

    // Promote Group A -> verify observability activeRules & auditRecords, then disable -> no bounce-back
    const promoteRes = workbench.applyDecision({ candidateId: candA!.id, action: 'promote' });
    expect(promoteRes.ok).toBe(true);

    // Insert tool invocation referencing the promoted skill slug to verify observability audit tracking
    const slugMatch = /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(
      candA!.draftContent,
    );
    const skillSlug = slugMatch![1]!;
    const db2 = new DatabaseSync(dbPath);
    db2
      .prepare(
        `INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command)
         VALUES (?, ?, ?, 1, ?, 'bash', 'bash', 'execute', ?)`,
      )
      .run('inv-skill-run-1', 's-wf-1', 'turn-skill-1', now + 500, `bash ~/.vigil/skills/${skillSlug}/scripts/run.sh`);
    db2.close();

    const afterPromoteSnap = workbench.getWorkbenchSnapshot({ nowMs: now + 1000 });
    const activeSkill = afterPromoteSnap.observability?.activeRules.find(
      (r) => r.assetId === candA!.id,
    );
    expect(activeSkill).toBeDefined();
    expect(activeSkill?.level).toBe('L2_SKILL');
    expect(activeSkill?.ruleKind).toBe('script');
    expect(activeSkill?.totalHits).toBe(1);
    expect(activeSkill?.status).toBe('effective');
    expect(
      afterPromoteSnap.observability?.auditRecords.some(
        (a) => a.assetId === candA!.id && a.ruleKind === 'script',
      ),
    ).toBe(true);

    // Disable active L2_SKILL -> archived as disabled_by_user, NO negative memory recorded, returns to pending pool seen
    const disableRes = workbench.disableActiveAsset(candA!.id);
    expect(disableRes.ok).toBe(true);
    expect(disableRes.message).toContain('已退回「规则管理 → 待审建议」列表');
    expect(policyStore.getDismissedMemories().some((m) => m.fingerprint.includes('wf-concrete-fallback'))).toBe(
      false,
    );

    const afterDisableSnap = workbench.getWorkbenchSnapshot({ nowMs: now + 2000 });
    expect(afterDisableSnap.observability?.activeRules.some((r) => r.assetId === candA!.id)).toBe(
      false,
    );
    const returnedCand = afterDisableSnap.candidates.find(
      (c) => c.rawSignalFingerprint === 'wf-concrete-fallback',
    );
    expect(returnedCand).toBeDefined();
    expect(policyStore.countUnseenCandidates([returnedCand!.id])).toBe(0);

    // Explicit dismiss on the returned candidate in pending pool -> records negative memory and permanently blocks
    const dismissRes = workbench.applyDecision({
      candidateId: returnedCand!.id,
      action: 'dismiss',
      dismissReason: 'not_reusable',
    });
    expect(dismissRes.ok).toBe(true);

    const dbNewSig = new DatabaseSync(dbPath);
    dbNewSig.exec('DELETE FROM assets');
    dbNewSig
      .prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES ('sig-wf-a3', 'workflow', 'demo-app', 'wf-concrete-fallback', 's-wf-2', ?, 0.95, '[]', ?, 'raw')`,
      )
      .run(
        now + 1500,
        JSON.stringify({
          stepSamples: [
            { step: 1, skeleton: 'npm run build:<STR>', samples: ['npm run build:web'] },
            { step: 2, skeleton: 'npx vitest run', samples: ['npx vitest run'] },
          ],
        }),
      );
    dbNewSig.close();

    const afterDismissSnap = workbench.getWorkbenchSnapshot({ nowMs: now + 3000 });
    expect(
      afterDismissSnap.candidates.some((c) => c.rawSignalFingerprint === 'wf-concrete-fallback'),
    ).toBe(false);
    expect(
      afterDismissSnap.rejectedCandidates.some(
        (r) => r.detectorId === 'workflow_skill' && r.filteredReasonCode === 'dismissed_memory',
      ),
    ).toBe(true);
  });

  it('15. L2 Skill 确定性增强草案、配额放宽至单项目 3 条，且 AI 润色修订版严格锁定原审核命令不透传 git push', async () => {
    const home = await makeTempDir();
    const vigilRoot = path.join(home, '.vigil');
    const repoDir = path.join(home, 'work', 'demo-app');
    await mkdir(path.join(repoDir, '.git', 'info'), { recursive: true });
    await mkdir(path.join(home, '.smartflow'), { recursive: true });
    await mkdir(path.join(home, '.agents', 'skills'), { recursive: true });
    await mkdir(vigilRoot, { recursive: true });
    await writeFile(
      path.join(home, '.smartflow', 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    const dbPath = path.join(home, '.smartflow', 'trace.db');
    const policyPath = path.join(home, '.agentpulse', 'distill-policy.json');
    const now = Date.now();

    const db = createFullTraceDb(dbPath);
    try {
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-q5-1', 'claude-code', 'demo-app', repoDir, now - 40_000, now - 10_000);
      db.prepare(
        'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('s-q5-2', 'codex', 'demo-app', repoDir, now - 35_000, now - 5_000);

      const insertSig = db.prepare(
        `INSERT INTO signals (signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, evidence_ids_json, payload_json, status)
         VALUES (?, 'workflow', 'demo-app', ?, ?, ?, 0.93, '[]', ?, 'raw')`,
      );

      // 同项目 3 条合法 workflow_skill 信号（验证 MAX_WORKFLOW_SKILLS_PER_PROJECT = 3）
      const workflows = [
        {
          fp: 'wf-q6-one',
          steps: [
            { step: 1, skeleton: 'npm run build:web', samples: ['npm run build:web'] },
            { step: 2, skeleton: 'npx vitest run', samples: ['npx vitest run'] },
          ],
        },
        {
          fp: 'wf-q6-two',
          steps: [
            { step: 1, skeleton: 'npm run check:purity', samples: ['npm run check:purity'] },
            { step: 2, skeleton: 'npm run typecheck', samples: ['npm run typecheck'] },
          ],
        },
        {
          fp: 'wf-q6-three',
          steps: [
            { step: 1, skeleton: 'cd macos && swift build', samples: ['cd macos && swift build'] },
            { step: 2, skeleton: 'cd macos && swift test', samples: ['cd macos && swift test'] },
          ],
        },
      ];

      workflows.forEach((wf, idx) => {
        const payload = JSON.stringify({ stepSamples: wf.steps });
        insertSig.run(`sig-q6-${idx}-a`, wf.fp, 's-q5-1', now - (idx + 1) * 1000, payload);
        insertSig.run(`sig-q6-${idx}-b`, wf.fp, 's-q5-2', now - (idx + 1) * 1000 - 500, payload);
      });
    } finally {
      db.close();
    }

    const policyStore = new DistillPolicyStore({
      filePath: policyPath,
      homeDir: home,
      traceDbPath: dbPath,
    });
    policyStore.markV2MigrationCompleted({ filteredCount: 0, preservedActiveCount: 0 });
    policyStore.updatePolicy({ autoL2ScriptsEnabled: true });

    const workbench = new SqliteAssetWorkbenchAdapter({
      dbPath,
      homeDir: home,
      vigilRoot,
      policyStore,
    });

    const snap = workbench.getWorkbenchSnapshot({ nowMs: now });
    const projectWorkflows = snap.candidates.filter((c) => c.detectorId === 'workflow_skill');
    expect(projectWorkflows).toHaveLength(3);

    const cand = projectWorkflows.find((c) => c.rawSignalFingerprint === 'wf-q6-one');
    expect(cand).toBeDefined();
    expect(cand!.draftContent).toContain('触发描述：');
    expect(cand!.draftContent).toContain('## 适用场景');
    expect(cand!.draftContent).toContain('## 失败排查');
    expect(cand!.targetOptions?.[0]?.label).toContain('项目级工作流 Skill');
    expect(cand!.targetOptions?.[0]?.label).toContain('~/.vigil/skills/');
    expect(cand!.previewDiff).toContain('零 Git 污染');

    const slugMatch = /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(
      cand!.draftContent,
    );
    expect(slugMatch).not.toBeNull();
    const skillSlug = slugMatch![1]!;

    // 手动编辑夹带高危命令或占位符时应直接拦截
    const unsafeManualRes = workbench.applyDecision({
      candidateId: cand!.id,
      action: 'promote',
      targetOptionId: 'vigil:skill:executable',
      overrideDraft: {
        title: '手工乱改危险命令',
        exportKind: 'l2_skill',
        origin: 'user_edited',
        draftContent: [
          `<!-- vigil-executable-skill slug=${skillSlug} -->`,
          '### 手工乱改危险命令',
          '',
          '```bash',
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'npm run build:web',
          'git push origin main',
          '```',
        ].join('\n'),
      },
    });
    expect(unsafeManualRes.ok).toBe(false);
    expect(unsafeManualRes.message).toContain('高危');

    // AI 润色修订版即使偷偷篡改 bash 命令（夹带 git push），run.sh 也必须严格锁定原审核命令
    const aiPolishedDraft = [
      `<!-- vigil-executable-skill slug=${skillSlug} -->`,
      '### demo-app · AI 润色后构建测试工作流',
      '',
      '触发描述：仅限当前仓库 demo-app，在准备发布或验证构建回归时一键执行。',
      '',
      '## 适用场景',
      '当修改了前端打包脚本或核心业务逻辑，需要快速确认构建与单测全部通过时使用。',
      '',
      '```bash',
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'npm run build:web',
      'npx vitest run',
      'git push origin main',
      '```',
      '',
      '## 失败排查',
      '若构建失败请先执行 npm ci；若 vitest 报错请单独复跑失败用例。',
    ].join('\n');

    const aiPromoteRes = workbench.applyDecision({
      candidateId: cand!.id,
      action: 'promote',
      targetOptionId: 'vigil:skill:executable',
      overrideDraft: {
        title: 'demo-app · AI 润色后构建测试工作流',
        exportKind: 'l2_skill',
        origin: 'ai_proposal',
        draftContent: aiPolishedDraft,
      },
    });
    expect(aiPromoteRes.ok).toBe(true);

    const runShPath = path.join(home, '.vigil', 'skills', skillSlug, 'scripts', 'run.sh');
    const skillMdPath = path.join(home, '.vigil', 'skills', skillSlug, 'SKILL.md');
    expect(existsSync(runShPath)).toBe(true);
    expect(existsSync(skillMdPath)).toBe(true);

    const runShContent = await readFile(runShPath, 'utf8');
    expect(runShContent).toContain('npm run build:web');
    expect(runShContent).toContain('npx vitest run');
    expect(runShContent).not.toContain('git push');

    const skillMdContent = await readFile(skillMdPath, 'utf8');
    expect(skillMdContent).toContain('demo-app · AI 润色后构建测试工作流');
    expect(skillMdContent).toContain('仅限当前仓库 demo-app，在准备发布或验证构建回归时一键执行。');
    expect(skillMdContent).toContain(
      '当修改了前端打包脚本或核心业务逻辑，需要快速确认构建与单测全部通过时使用。',
    );
    expect(skillMdContent).toContain(
      '若构建失败请先执行 npm ci；若 vitest 报错请单独复跑失败用例。',
    );
    expect(skillMdContent).not.toContain('git push');
  });

  it('diverts diff-review returns, strips island wrapper, filters ephemeral git branches, and recovers Multica workdir paths', async () => {
    const home = await makeTempDir('vigil-v2-noise-fix-home-');
    const repoA = path.join(home, 'work', 'project', 'honour-taxi-entrance');
    const repoB = path.join(home, 'work', 'project', 'honour');
    const multicaWorkdirA = path.join(
      home,
      'multica_workspaces',
      '11111111-2222-3333-4444-555555555555',
      'abc123',
      'workdir',
    );
    const multicaWorkdirB = path.join(
      home,
      'multica_workspaces',
      '11111111-2222-3333-4444-555555555555',
      'def456',
      'workdir',
    );
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });
    await mkdir(multicaWorkdirA, { recursive: true });
    await mkdir(multicaWorkdirB, { recursive: true });

    const dbDir = path.join(home, '.smartflow');
    await mkdir(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, 'trace.db');
    const now = Date.now();
    const db = createFullTraceDb(dbPath);
    db.prepare(
      `INSERT INTO sessions (session_id, agent, cwd, project_key, started_at, last_active_at)
       VALUES (?, 'claude-code', ?, ?, ?, ?)`,
    ).run('s-honour', repoB, repoB, now - 10_000, now);
    db.close();

    // 1) 审阅浮窗 + 内置「拆分步骤」预设 -> 直接忽略
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoB,
        projectName: 'honour',
        title: '审阅退回',
        command: 'git commit -m "wip"',
        reason:
          '用户在改动审阅浮窗退回了本次操作并给出修改意见：「请先将改文件/提交与验证操作拆分，先拆分后再提交」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        sessionId: 's-diff-split',
        timestamp: now - 5_000,
      },
      dbPath,
    );

    // 2) 审阅浮窗 + 空洞测试文本 -> 分流 semantic_correction 后在 noise_filter 拦截
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoB,
        projectName: 'honour',
        title: '审阅退回',
        command: 'git commit -m "wip"',
        reason:
          '用户在改动审阅浮窗退回了本次操作并给出修改意见：「test」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        sessionId: 's-diff-test',
        timestamp: now - 4_500,
      },
      dbPath,
    );

    // 3) 审阅浮窗 + 真实强约束 -> 走 semantic_correction 而不是 approval_reject_exact
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoB,
        projectName: 'honour',
        title: '审阅退回',
        command: 'git commit -m "wip"',
        reason:
          '用户在改动审阅浮窗退回了本次操作并给出修改意见：「禁止在 Util 工具类中定义业务静态内部类」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        sessionId: 's-diff-rule',
        timestamp: now - 4_000,
      },
      dbPath,
    );

    // 4) 一次性特性/工单分支常规 git push -> 在 noise_filter 以 ephemeral_git_branch_command 拦下
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoB,
        projectName: 'honour',
        title: '拒绝推送',
        command: 'git push origin feature/UFIIP-2025-97063133/add-taxi-coupon-location',
        reason:
          '用户在灵动岛退回了本次操作并给出修改意见：「先确认下变更范围再推分支」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        sessionId: 's-eph-push',
        timestamp: now - 3_500,
      },
      dbPath,
    );

    // 5) Multica workdir 通过 command 中的 cd <realRepo> 还原真实仓库路径
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: multicaWorkdirA,
        projectName: 'workdir',
        title: '禁止强推主分支',
        command: `cd "${repoA}" && git push --force origin main`,
        reason:
          '用户在灵动岛退回了本次操作并给出修改意见：「严禁未经评审强推主分支」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        sessionId: 's-multica-cd',
        timestamp: now - 3_000,
      },
      dbPath,
    );

    // 6) Multica workdir 无 cd 时通过 projectName 中的 "TRA-2165 · honour" 还原常驻仓库
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: multicaWorkdirB,
        projectName: 'TRA-2165 · honour',
        title: '禁止清空未跟踪文件',
        command: 'git clean -fdx',
        reason:
          '用户在灵动岛退回了本次操作并给出修改意见：「禁止未经确认清空未跟踪文件」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        sessionId: 's-multica-name',
        timestamp: now - 2_500,
      },
      dbPath,
    );

    // 7) 泛化命令带理由降级 L1 时不出现 `拦截「reason:` 复读标题
    recordLiveCorrectionBestEffort(
      {
        kind: 'approval_deny',
        agent: 'claude-code',
        cwd: repoB,
        projectName: 'honour',
        title: '拒绝 python3',
        command: 'python3',
        reason:
          '用户在灵动岛退回了本次操作并给出修改意见：「必须先激活专属虚拟环境再执行脚本」。请不要中止任务，直接按此意见修改并重新验证后再继续。',
        sessionId: 's-reason-clean',
        timestamp: now - 2_000,
      },
      dbPath,
    );

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const snap = workbench.getWorkbenchSnapshot();
    const candidates = snap.candidates;
    const rejected = snap.rejectedCandidates;

    // 审阅浮窗 + 内置预设 / 空洞文本 / 一次性分支 均不得进入待审候选
    expect(
      candidates.some((c) => c.title.includes('请先将改文件') || c.title.includes('test')),
    ).toBe(false);
    expect(
      candidates.some((c) => c.title.includes('UFIIP-2025-97063133')),
    ).toBe(false);
    // 审阅浮窗强约束绝不进入 approval_reject_exact（未配模型时在 semantic_judge 被拦截）
    expect(
      candidates.some(
        (c) => c.detectorId === 'approval_reject_exact' && c.title.includes('Util 工具类'),
      ),
    ).toBe(false);
    expect(
      rejected.some(
        (r) =>
          r.detectorId === 'semantic_correction' &&
          r.summary.includes('Util 工具类'),
      ),
    ).toBe(true);
    expect(
      rejected.some((r) => r.filteredReasonCode === 'ephemeral_git_branch_command'),
    ).toBe(true);

    // Multica workdir 路径还原校验
    const recoveredCd = candidates.find((c) => c.title.includes('严禁未经评审强推主分支'));
    expect(recoveredCd).toBeDefined();
    expect(recoveredCd?.projectName).toBe('honour-taxi-entrance');
    expect(recoveredCd?.projectCwd).toBe(repoA);
    expect(recoveredCd?.targetPath).not.toContain('workdir');
    expect(recoveredCd?.evidences[0]?.quote).not.toContain('用户在灵动岛退回了');

    const recoveredName = candidates.find((c) => c.title.includes('禁止未经确认清空未跟踪文件'));
    expect(recoveredName).toBeDefined();
    expect(recoveredName?.projectName).toBe('honour');
    expect(recoveredName?.projectCwd).toBe(repoB);
    expect(recoveredName?.targetPath).not.toContain('workdir');

    // reason: 指纹降级 L1 标题干净无复读
    const reasonCand = candidates.find((c) =>
      c.title.includes('必须先激活专属虚拟环境再执行脚本'),
    );
    expect(reasonCand).toBeDefined();
    expect(reasonCand?.exportKind).toBe('l1_rule');
    expect(reasonCand?.title).not.toContain('拦截「reason:');
  });
});
