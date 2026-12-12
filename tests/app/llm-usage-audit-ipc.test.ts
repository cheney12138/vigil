import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { OpenAIProjectRetrospectiveSynthesizer } from '../../src/adapters/diagnoser/index.js';
import { JsonlUsageLedger } from '../../src/adapters/diagnoser/usage-ledger.js';
import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { ProjectRetrospectiveService } from '../../src/adapters/smartflow/project-retrospective-service.js';
import { FsRetrospectiveReportStore } from '../../src/adapters/smartflow/retrospective-report-store.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  LlmUsageRecord,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-usage-audit-ipc-'): string {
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
      id: `ann:${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

function makeUsageRecord(overrides: Partial<LlmUsageRecord> = {}): LlmUsageRecord {
  return {
    ts: Date.now(),
    provider: 'deepseek',
    model: 'deepseek-chat',
    sessionId: 'sess-1',
    targetId: 'target-1',
    reason: 'alert_review',
    outcome: 'remote_call',
    promptTokens: 200,
    completionTokens: 50,
    totalTokens: 250,
    promptCacheHitTokens: 40,
    latencyMs: 320,
    ...overrides,
  };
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
    db.prepare(
      `INSERT INTO sessions (session_id, agent, cwd, project_key, started_at, last_active_at, turn_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(s1, 'claude', params.projectCwd, params.projectKey, params.nowMs - 60_000, params.nowMs, 4);

    db.prepare(
      `INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('t-1', s1, 1, 'user', params.nowMs - 50_000, '跑一下 swift test');

    db.prepare(
      `INSERT INTO tool_invocations (
        invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind,
        raw_command, cmd_skeleton, primary_target, is_error, error_fingerprint, error_snippet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'inv-1',
      s1,
      't-1',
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
      'error: sandbox denied',
    );
  } finally {
    db.close();
  }
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('LLM Usage Audit IPC (Wave 2A)', () => {
  it('supports llm_usage_audit_get (with/without limit), validates limit, and broadcasts via broadcastLlmUsageAudit', async () => {
    const root = makeTempDir();
    const socketPath = join(root, 'audit.sock');
    const ledgerPath = join(root, 'usage-ledger.jsonl');
    const ledger = new JsonlUsageLedger({ filePath: ledgerPath });

    const now = Date.now();
    // 10 天前的历史记录：仅计入 allTime
    ledger.record(
      makeUsageRecord({
        ts: now - 10 * 24 * 60 * 60 * 1000,
        targetId: 'old-alert',
        reason: 'alert_review',
        totalTokens: 500,
        promptTokens: 400,
        completionTokens: 100,
      }),
    );
    // 2 天前：计入 last7Days 与 allTime
    ledger.record(
      makeUsageRecord({
        ts: now - 2 * 24 * 60 * 60 * 1000,
        targetId: 'conn-test-1',
        reason: 'connectivity_test',
        totalTokens: 30,
        promptTokens: 25,
        completionTokens: 5,
      }),
    );
    // 今天两条：计入 today、last7Days、allTime
    ledger.record(
      makeUsageRecord({
        ts: now - 5_000,
        targetId: 'retro-1',
        reason: 'project_retrospective',
        totalTokens: 2400,
        promptTokens: 2000,
        completionTokens: 400,
        promptCacheHitTokens: 600,
      }),
    );
    ledger.record(
      makeUsageRecord({
        ts: now - 1_000,
        targetId: 'review-1',
        reason: 'asset_review',
        totalTokens: 600,
        promptTokens: 500,
        completionTokens: 100,
      }),
    );

    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onLlmUsageAuditGet: (req) =>
        ledger.getAuditSnapshot(req?.limit === undefined ? undefined : { limit: req.limit }),
    });
    cleanupFns.push(() => server.stop());

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => messages.push(msg));
    await client.connect();
    cleanupFns.push(() => client.close());

    await waitFor(
      () => messages.find((m) => m.type === 'snapshot'),
      'initial snapshot',
    );

    // 1) 不带 limit 查询全量审计快照
    const offset1 = messages.length;
    expect(client.send({ type: 'llm_usage_audit_get' })).toBe(true);

    const update1 = await waitFor(
      () =>
        messages
          .slice(offset1)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'llm_usage_audit_update' }> =>
              m.type === 'llm_usage_audit_update',
          ),
      'llm_usage_audit_update without limit',
    );
    const ack1 = await waitFor(
      () =>
        messages
          .slice(offset1)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'llm_usage_audit_get',
          ),
      'llm_usage_audit_get ack',
    );
    expect(ack1.ok).toBe(true);

    expect(update1.audit.ledgerPath).toBe(ledgerPath);
    expect(update1.audit.today.totalTokens).toBe(3000);
    expect(update1.audit.last7Days.totalTokens).toBe(3030);
    expect(update1.audit.allTime.totalTokens).toBe(3530);

    const byReason = new Map(update1.audit.allTime.byCategory.map((c) => [c.reason, c]));
    expect(byReason.get('project_retrospective')?.label).toBe('项目深度复盘');
    expect(byReason.get('asset_review')?.label).toBe('经验 AI 复核');
    expect(byReason.get('alert_review')?.label).toBe('异常告警诊断');
    expect(byReason.get('connectivity_test')?.label).toBe('模型连通测试');

    // recentRecords 必须按时间倒序排列
    expect(update1.audit.recentRecords.map((r) => r.targetId)).toEqual([
      'review-1',
      'retro-1',
      'conn-test-1',
      'old-alert',
    ]);

    // 2) 带 limit 查询：recentRecords 截断为最新 2 条，聚合窗口仍为完整统计
    const offset2 = messages.length;
    expect(client.send({ type: 'llm_usage_audit_get', limit: 2 })).toBe(true);
    const update2 = await waitFor(
      () =>
        messages
          .slice(offset2)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'llm_usage_audit_update' }> =>
              m.type === 'llm_usage_audit_update',
          ),
      'llm_usage_audit_update with limit=2',
    );
    expect(update2.audit.recentRecords.map((r) => r.targetId)).toEqual(['review-1', 'retro-1']);
    expect(update2.audit.allTime.totalTokens).toBe(3530);

    // 3) 非法 limit 返回 ack(ok: false)
    const offsetInvalid = messages.length;
    expect(
      client.send({ type: 'llm_usage_audit_get', limit: -1 } as unknown as {
        type: 'llm_usage_audit_get';
        limit?: number;
      }),
    ).toBe(true);
    const invalidAck = await waitFor(
      () =>
        messages
          .slice(offsetInvalid)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
              m.type === 'ack' && m.requestType === 'llm_usage_audit_get',
          ),
      'invalid limit ack',
    );
    expect(invalidAck.ok).toBe(false);

    // 4) broadcastLlmUsageAudit 主动向已订阅客户端推送最新消费
    const offsetPush = messages.length;
    ledger.record(
      makeUsageRecord({
        ts: now + 1000,
        targetId: 'pushed-refine',
        reason: 'asset_refine',
        totalTokens: 777,
        promptTokens: 600,
        completionTokens: 177,
      }),
    );
    server.broadcastLlmUsageAudit(ledger.getAuditSnapshot());

    const pushed = await waitFor(
      () =>
        messages
          .slice(offsetPush)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'llm_usage_audit_update' }> =>
              m.type === 'llm_usage_audit_update',
          ),
      'broadcastLlmUsageAudit push',
    );
    expect(pushed.audit.allTime.totalTokens).toBe(3530 + 777);
    expect(pushed.audit.recentRecords[0]?.targetId).toBe('pushed-refine');
  });

  it('LiveDaemon automatically broadcasts llm_usage_audit_update after onRetrospectiveRun even when synthesis truncates/fails', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const vigilRoot = join(root, 'vigil');
    const socketPath = join(root, 'daemon.sock');
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const ledgerPath = join(vigilRoot, 'usage-ledger.jsonl');
    const projectCwd = join(root, 'workspace', 'sample-repo');
    mkdirSync(projectCwd, { recursive: true });

    const nowMs = Date.now();
    const projectKey = 'proj_audit_retro';
    createTraceDb(dbPath, { projectKey, projectCwd, nowMs });

    const usageLedger = new JsonlUsageLedger({
      filePath: ledgerPath,
      defaultModel: 'deepseek-v4.1-flash',
    });

    // 模拟深度复盘触发截断（usage 已产生 26384 token，但输出 JSON 截断导致抛出异常）
    const synthesizer = new OpenAIProjectRetrospectiveSynthesizer({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-retro-ipc-test',
      model: 'deepseek-v4.1-flash',
      usageLedger,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '{"executiveSummary": "truncated...' },
              },
            ],
            usage: {
              prompt_tokens: 10000,
              completion_tokens: 16384,
              total_tokens: 26384,
              prompt_cache_hit_tokens: 4096,
            },
          }),
          { status: 200 },
        )) as typeof fetch,
    });

    let daemonRef: LiveDaemon | undefined;
    const projectRetrospective = new ProjectRetrospectiveService({
      dbPath,
      homeDir,
      pathOpts: { homeDir, vigilRoot },
      reportStore: new FsRetrospectiveReportStore({
        baseDir: join(vigilRoot, 'retrospectives'),
      }),
      synthesizer,
      now: () => Date.now(),
      onSnapshotChange: (snapshot, meta) => {
        daemonRef?.broadcastProjectRetrospectiveSnapshot(snapshot, meta);
      },
    });

    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      usageLedger,
      createEngine: () => new SessionEngine(),
      projectRetrospective,
      homeDir,
      vigilRoot,
    });
    daemonRef = daemon;

    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => messages.push(msg));
    await client.connect();
    cleanupFns.push(() => client.close());

    await waitFor(
      () => messages.find((m) => m.type === 'snapshot'),
      'daemon initial snapshot',
    );

    const offsetBeforeRun = messages.length;
    expect(client.send({ type: 'retrospective_run', projectKey })).toBe(true);

    const auditPush = await waitFor(
      () =>
        messages
          .slice(offsetBeforeRun)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'llm_usage_audit_update' }> =>
              m.type === 'llm_usage_audit_update' && m.audit.allTime.totalTokens > 0,
          ),
      'auto-pushed llm_usage_audit_update after retrospective_run',
    );

    expect(auditPush.audit.ledgerPath).toBe(ledgerPath);
    expect(auditPush.audit.today.totalTokens).toBe(26384);
    expect(auditPush.audit.today.degradedCalls).toBe(1);
    expect(auditPush.audit.allTime.totalTokens).toBe(26384);
    expect(auditPush.audit.allTime.byCategory[0]).toMatchObject({
      reason: 'project_retrospective',
      label: '项目深度复盘',
      totalTokens: 26384,
      promptCacheHitTokens: 4096,
    });
    expect(auditPush.audit.recentRecords[0]).toMatchObject({
      reason: 'project_retrospective',
      outcome: 'degraded',
      promptTokens: 10000,
      completionTokens: 16384,
      totalTokens: 26384,
    });

    // 通过 llm_usage_audit_get 查询 LiveDaemon 同样能读到相同账本
    const offsetAfterRun = messages.length;
    expect(client.send({ type: 'llm_usage_audit_get', limit: 5 })).toBe(true);
    const queried = await waitFor(
      () =>
        messages
          .slice(offsetAfterRun)
          .find(
            (m): m is Extract<IpcServerMessage, { type: 'llm_usage_audit_update' }> =>
              m.type === 'llm_usage_audit_update',
          ),
      'llm_usage_audit_get after retrospective_run',
    );
    expect(queried.audit.allTime.totalTokens).toBe(26384);
  });
});
