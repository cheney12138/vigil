import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  DistillInteractions,
  emptyTokenAmount,
  MineSignals,
  type LlmAnnotator,
} from "@smartflow/core";
import { SqliteTraceStore } from "../storage/sqlite-store.js";

test("SqliteTraceStore: schema, incremental commit, cross-batch tool_result, FTS5 search, stats, inspect", () => {
  const store = new SqliteTraceStore(":memory:");
  try {
    const tables = store.db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
      .all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);
    for (const required of [
      "ingest_cursors",
      "sessions",
      "turns",
      "tool_invocations",
      "turns_fts",
      "invocations_fts",
      "signals",
      "assets",
      "interaction_verdicts",
      "harness_adoptions",
      "subagent_runs",
      "policy_hits",
    ]) {
      assert.ok(names.includes(required), `Missing table: ${required}`);
    }

    const t0 = 1_700_000_000_000;
    // Batch 1: unpaired toolCall + user/assistant turns
    store.commitFileBatch(
      {
        filePath: "/tmp/s1.jsonl",
        agent: "pi",
        fileSize: 500,
        mtimeMs: t0,
        byteOffset: 500,
        lastSyncedAt: t0,
      },
      {
        session: {
          sessionId: "pi:s1",
          agent: "pi",
          filePath: "/tmp/s1.jsonl",
          cwd: "/repo/smartFlow",
          projectKey: "smartFlow",
          startedAt: t0,
          lastActiveAt: t0 + 1000,
        },
        turns: [
          {
            turnId: "pi:s1:u0",
            sessionId: "pi:s1",
            seq: 0,
            role: "user",
            timestamp: t0,
            textContent: "Please compile maven with dotGitDirectory",
            tokens: emptyTokenAmount(),
          },
          {
            turnId: "pi:s1:a1",
            sessionId: "pi:s1",
            seq: 1,
            role: "assistant",
            timestamp: t0 + 1000,
            model: "test-model",
            provider: "test",
            tokens: { burn: { input: 100, output: 50 }, cache: { read: 500, write: 0 } },
          },
        ],
        invocations: [
          {
            invocationId: "pi:s1:call1",
            sessionId: "pi:s1",
            turnId: "pi:s1:a1",
            seq: 0,
            timestamp: t0 + 1000,
            toolName: "bash",
            rawToolName: "bash",
            actionKind: "exec",
            rawCommand: "mvn compile -DdotGitDirectory=/repo/.git",
            cmdSkeleton: "mvn compile -DdotGitDirectory=<PATH>",
            isError: -1,
          },
        ],
        pendingResults: [],
        newByteOffset: 500,
      },
    );

    const resume = store.getResumeContext("/tmp/s1.jsonl");
    assert.equal(resume?.sessionId, "pi:s1");
    assert.equal(resume?.nextTurnSeq, 2);
    assert.equal(resume?.nextInvocationSeq, 1);

    // Batch 2: cross-batch tool_result closes call1 with error, then edit + pass
    store.commitFileBatch(
      {
        filePath: "/tmp/s1.jsonl",
        agent: "pi",
        fileSize: 900,
        mtimeMs: t0 + 5000,
        byteOffset: 900,
        lastSyncedAt: t0 + 5000,
      },
      {
        session: {
          sessionId: "pi:s1",
          agent: "pi",
          filePath: "/tmp/s1.jsonl",
          lastActiveAt: t0 + 5000,
        },
        turns: [
          {
            turnId: "pi:s1:a2",
            sessionId: "pi:s1",
            seq: 2,
            role: "assistant",
            timestamp: t0 + 4000,
            tokens: { burn: { input: 50, output: 20 }, cache: { read: 0, write: 0 } },
          },
        ],
        invocations: [
          {
            invocationId: "pi:s1:call2",
            sessionId: "pi:s1",
            turnId: "pi:s1:a2",
            seq: 1,
            timestamp: t0 + 3000,
            toolName: "edit",
            rawToolName: "edit",
            actionKind: "file_mutate",
            primaryTarget: "/repo/pom.xml",
            isError: 0,
          },
          {
            invocationId: "pi:s1:call3",
            sessionId: "pi:s1",
            turnId: "pi:s1:a2",
            seq: 2,
            timestamp: t0 + 4000,
            toolName: "bash",
            rawToolName: "bash",
            actionKind: "exec",
            rawCommand: "mvn compile -DdotGitDirectory=/repo/.git",
            cmdSkeleton: "mvn compile -DdotGitDirectory=<PATH>",
            isError: 0,
          },
        ],
        pendingResults: [
          {
            sessionId: "pi:s1",
            toolCallId: "call1",
            timestamp: t0 + 2000,
            isError: true,
            exitCode: 1,
            errorSnippet: "ERROR: missing git directory",
          },
        ],
        newByteOffset: 900,
      },
    );

    // Search with hyphens & filters
    const errHits = store.search({ query: "mvn -DdotGitDirectory", status: "err" });
    assert.equal(errHits.length, 1);
    assert.equal(errHits[0].isError, 1);
    assert.equal(errHits[0].errorSnippet, "ERROR: missing git directory");

    const okHits = store.search({ query: "mvn", status: "ok", agent: "pi", projectKey: "smartFlow" });
    assert.equal(okHits.length, 1);

    // Add a transient edit error to verify stats default filtering vs --raw-errors
    store.commitFileBatch(
      {
        filePath: "/tmp/s1.jsonl",
        agent: "pi",
        fileSize: 1100,
        mtimeMs: t0 + 6000,
        byteOffset: 1100,
        lastSyncedAt: t0 + 6000,
      },
      {
        session: {
          sessionId: "pi:s1",
          agent: "pi",
          filePath: "/tmp/s1.jsonl",
          lastActiveAt: t0 + 6000,
        },
        turns: [],
        invocations: [
          {
            invocationId: "pi:s1:call_edit_err",
            sessionId: "pi:s1",
            turnId: "pi:s1:a2",
            seq: 3,
            timestamp: t0 + 5500,
            toolName: "edit",
            rawToolName: "edit",
            actionKind: "file_mutate",
            primaryTarget: "/repo/pom.xml",
            isError: 1,
            errorFingerprint: "editerr12345",
            errorSnippet: "Could not find the exact text in /repo/pom.xml",
          },
        ],
        pendingResults: [],
        newByteOffset: 1100,
      },
    );

    const stats = store.getStats(undefined, null);
    assert.equal(stats.totals.sessions, 1);
    assert.equal(stats.totals.turns, 3);
    assert.equal(stats.totals.invocations, 4);
    assert.equal(stats.totals.errors, 2);
    assert.equal(stats.totals.burnInput, 150);
    assert.equal(stats.suppressedErrorGroups, 1);
    assert.equal(stats.suppressedErrorHits, 1);
    assert.equal(stats.topErrors.length, 1);
    assert.equal(stats.topErrors[0].toolName, "bash");

    const rawStats = store.getStats(undefined, null, { rawErrors: true });
    assert.equal(rawStats.topErrors.length, 2);
    assert.ok(rawStats.topErrors.some((e) => e.toolName === "edit"));

    // Mine + inspect evidence bundle
    const mineUc = new MineSignals(store);
    const mineRes = mineUc.execute({ includePool: true });
    assert.equal(mineRes.discovered.trap, 1);
    const trapId = mineRes.candidates.find((c) => c.signalType === "trap")?.representativeSignalId;
    assert.ok(trapId);
    const bundle = mineUc.inspect(trapId!);
    assert.ok(bundle);
    assert.equal(bundle.invocations.length, 3);

    // resetTraceData clears trace tables & raw signals for --rebuild
    store.resetTraceData();
    assert.equal(store.getCursor("/tmp/s1.jsonl"), null);
    assert.equal(store.listSessionsWithData().length, 0);
    assert.equal(store.listSignals().length, 0);
  } finally {
    store.close();
  }
});

test("SqliteTraceStore + DistillInteractions: caches interaction_verdicts by promptVersion without duplicate LLM calls", async () => {
  const store = new SqliteTraceStore(":memory:");
  try {
    const t0 = 1_700_000_000_000;
    store.commitFileBatch(
      {
        filePath: "/tmp/int1.jsonl",
        agent: "pi",
        fileSize: 200,
        mtimeMs: t0,
        byteOffset: 200,
        lastSyncedAt: t0,
      },
      {
        session: {
          sessionId: "pi:int1",
          agent: "pi",
          filePath: "/tmp/int1.jsonl",
          projectKey: "honour",
          startedAt: t0,
          lastActiveAt: t0 + 5000,
        },
        turns: [
          {
            turnId: "pi:int1:a0",
            sessionId: "pi:int1",
            seq: 0,
            role: "assistant",
            timestamp: t0,
            textContent: "I pushed directly to origin.",
            tokens: emptyTokenAmount(),
          },
          {
            turnId: "pi:int1:u1",
            sessionId: "pi:int1",
            seq: 1,
            role: "user",
            timestamp: t0 + 1000,
            textContent: "别直接 push！先让我本地看 diff 再推。",
            tokens: emptyTokenAmount(),
          },
          {
            turnId: "pi:int1:a2",
            sessionId: "pi:int1",
            seq: 2,
            role: "assistant",
            timestamp: t0 + 2000,
            textContent: "好的，已撤回。",
            tokens: { burn: { input: 500, output: 100 }, cache: { read: 0, write: 0 } },
          },
        ],
        invocations: [],
        pendingResults: [],
        newByteOffset: 200,
      },
    );

    let llmCalls = 0;
    const fakeAnnotator: LlmAnnotator = {
      modelId: "mock-flash",
      async annotateBatch(input) {
        llmCalls++;
        return input.episodes.map((ep) => ({
          episodeId: ep.episodeId,
          sessionId: ep.sessionId,
          projectKey: ep.projectKey,
          userTurnId: ep.userTurnId,
          promptVersion: input.promptVersion,
          modelId: "mock-flash",
          tier: "global_stage" as const,
          category: "boundary" as const,
          scope: "global" as const,
          canonicalTopic: "no-auto-push",
          humanSummary: "禁止未经确认直接 git push",
          exportTarget: "L1_RULE" as const,
          draftContent: "禁止擅自 git push。",
          confidence: 0.95,
          evidence: {
            userText: ep.userText,
            prevContext: ep.prevContext,
            followupBurnTokens: ep.nextResponse.followupBurnTokens,
            followupTurnCount: ep.nextResponse.followupTurnCount,
            reworkedFiles: ep.nextResponse.reworkedFiles,
            heuristicTags: ep.heuristicTags,
            timestamp: ep.timestamp,
          },
          createdAt: Date.now(),
        }));
      },
    };

    const uc = new DistillInteractions(store, fakeAnnotator);
    const r1 = await uc.execute({ days: null, now: t0 + 10_000 });
    assert.equal(llmCalls, 1);
    assert.equal(r1.newlyAnnotated, 1);
    assert.equal(r1.cacheHits, 0);
    assert.equal(r1.report.clusters.length, 1);

    // Second run with same promptVersion hits cache with 0 LLM calls
    const r2 = await uc.execute({ days: null, now: t0 + 10_000 });
    assert.equal(llmCalls, 1);
    assert.equal(r2.newlyAnnotated, 0);
    assert.equal(r2.cacheHits, 1);
    assert.deepEqual(store.listKnownInteractionTopics("honour"), ["no-auto-push"]);
  } finally {
    store.close();
  }
});

test("SqliteTraceStore: idempotently migrates legacy v0.2 interaction_verdicts table with tier & feature_key", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-mig-"));
  const dbPath = join(dir, "legacy.db");
  try {
    // Simulate legacy v0.2 DB without tier / feature_key columns
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE interaction_verdicts (
        episode_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_key TEXT,
        user_turn_id TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        model_id TEXT NOT NULL,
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
      INSERT INTO interaction_verdicts VALUES (
        'ep:old1', 'pi:old', 'honour', 'pi:old:u1', 'v0.2.1', 'glm',
        'boundary', 'project', 'old-topic', 'Old summary', 'L1_RULE', 'Old draft',
        0.9, '{"userText":"old","prevContext":{"touchedFiles":[],"execCommands":[]},"followupBurnTokens":0,"followupTurnCount":0,"reworkedFiles":[],"heuristicTags":[],"timestamp":1}', 1
      );
    `);
    legacy.close();

    const store = new SqliteTraceStore(dbPath);
    try {
      const cols = store.db
        .prepare(`PRAGMA table_info(interaction_verdicts)`)
        .all() as Array<{ name: string }>;
      const colNames = cols.map((c) => c.name);
      assert.ok(colNames.includes("tier"));
      assert.ok(colNames.includes("feature_key"));

      const oldVerdict = store.getInteractionVerdictByEpisodeId("ep:old1");
      assert.ok(oldVerdict);
      assert.equal(oldVerdict.tier, "repo_rule");
      assert.equal(oldVerdict.featureKey, undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SqliteTraceStore: harness_adoptions upsert, claude-code normalization, ASC ordering, and preservation across resetTraceData", () => {
  const store = new SqliteTraceStore(":memory:");
  try {
    const t0 = 1_700_000_000_000;
    store.recordHarnessAdoption({
      adoptionId: "ad-2",
      agent: "Claude-Code",
      packVersion: "v1",
      action: "enabled",
      targetPath: "/Users/test/.claude/CLAUDE.md",
      adoptedAt: t0 + 2000,
      note: "initial",
    });
    store.recordHarnessAdoption({
      adoptionId: "ad-1",
      agent: "pi",
      packVersion: "v1",
      action: "enabled",
      adoptedAt: t0 + 1000,
    });
    // Upsert existing adoption_id
    store.recordHarnessAdoption({
      adoptionId: "ad-2",
      agent: "claude-code",
      packVersion: "v2",
      action: "disabled",
      targetPath: "/Users/test/.claude/CLAUDE.md",
      adoptedAt: t0 + 3000,
      note: "updated",
    });

    const all = store.listHarnessAdoptions();
    assert.equal(all.length, 2);
    assert.equal(all[0]!.adoptionId, "ad-1");
    assert.equal(all[1]!.adoptionId, "ad-2");
    assert.equal(all[1]!.agent, "claude");
    assert.equal(all[1]!.packVersion, "v2");
    assert.equal(all[1]!.action, "disabled");
    assert.equal(all[1]!.note, "updated");

    const claudeOnly = store.listHarnessAdoptions({ agent: "CLAUDE-CODE" });
    assert.equal(claudeOnly.length, 1);
    assert.equal(claudeOnly[0]!.agent, "claude");

    // resetTraceData must preserve harness_adoptions history
    store.resetTraceData();
    assert.equal(store.listHarnessAdoptions().length, 2);
  } finally {
    store.close();
  }
});

test("SqliteTraceStore: busy_timeout >= 3000 on read-write, readOnly mode skips DDL & handles missing harness_adoptions", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-ro-"));
  const dbPath = join(dir, "store.db");
  try {
    // 1. Read-write store sets PRAGMA busy_timeout >= 3000 and persists session + adoption
    const rw = new SqliteTraceStore(dbPath);
    try {
      const timeoutRow = rw.db.prepare(`PRAGMA busy_timeout`).get() as { timeout?: number } | undefined;
      assert.ok((timeoutRow?.timeout ?? 0) >= 3000, `Expected busy_timeout >= 3000, got ${timeoutRow?.timeout}`);

      const t0 = 1_700_000_000_000;
      rw.commitFileBatch(
        {
          filePath: "/tmp/wb-ro.jsonl",
          agent: "workbuddy",
          fileSize: 120,
          mtimeMs: t0,
          byteOffset: 120,
          lastSyncedAt: t0,
        },
        {
          session: {
            sessionId: "workbuddy:ro-1",
            agent: "workbuddy",
            filePath: "/tmp/wb-ro.jsonl",
            cwd: "/repo/app",
            projectKey: "app",
            startedAt: t0,
            lastActiveAt: t0 + 1000,
          },
          turns: [
            {
              turnId: "workbuddy:ro-1:u0",
              sessionId: "workbuddy:ro-1",
              seq: 0,
              role: "user",
              timestamp: t0,
              textContent: "Hello readOnly",
              tokens: emptyTokenAmount(),
            },
          ],
          invocations: [],
          pendingResults: [],
          newByteOffset: 120,
        },
      );
      rw.recordHarnessAdoption({
        adoptionId: "ad-ro-1",
        agent: "workbuddy",
        packVersion: "v1",
        action: "enabled",
        adoptedAt: t0,
      });
    } finally {
      rw.close();
    }

    // 2. Opening with { readOnly: true } reads sessions & adoptions without writes
    const ro = new SqliteTraceStore(dbPath, { readOnly: true });
    try {
      const sessions = ro.listSessionsWithData();
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]!.session.sessionId, "workbuddy:ro-1");
      assert.equal(sessions[0]!.turns.length, 1);

      const adoptions = ro.listHarnessAdoptions();
      assert.equal(adoptions.length, 1);
      assert.equal(adoptions[0]!.adoptionId, "ad-ro-1");
      assert.throws(() => {
        ro.db.exec(`CREATE TABLE should_fail (id TEXT)`);
      });
    } finally {
      ro.close();
    }

    // 3. Older DB missing harness_adoptions table opened read-only gracefully returns []
    const legacyPath = join(dir, "older-no-adoptions.db");
    const legacyDb = new DatabaseSync(legacyPath);
    legacyDb.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        file_path TEXT NOT NULL,
        cwd TEXT,
        project_key TEXT,
        git_branch TEXT,
        title TEXT,
        started_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0,
        burn_input INTEGER NOT NULL DEFAULT 0,
        burn_output INTEGER NOT NULL DEFAULT 0,
        burn_reasoning INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL
      );
      CREATE TABLE turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        model TEXT,
        provider TEXT,
        text_content TEXT,
        stop_reason TEXT,
        burn_input INTEGER NOT NULL DEFAULT 0,
        burn_output INTEGER NOT NULL DEFAULT 0,
        burn_reasoning INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0,
        raw_byte_offset INTEGER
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
      INSERT INTO sessions (session_id, agent, file_path, started_at, last_active_at)
      VALUES ('pi:old', 'pi', '/tmp/old.jsonl', 1000, 2000);
    `);
    legacyDb.close();

    const roLegacy = new SqliteTraceStore(legacyPath, { readOnly: true });
    try {
      assert.deepEqual(roLegacy.listHarnessAdoptions(), []);
      const sessions = roLegacy.listSessionsWithData();
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]!.session.sessionId, "pi:old");
      const tableCheck = roLegacy.db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='harness_adoptions'`)
        .get();
      assert.equal(tableCheck, undefined);
      assert.deepEqual(roLegacy.listSubagentRuns(), []);
    } finally {
      roLegacy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SqliteTraceStore: migrates legacy schema for parent_session_id, subagent_type, result_bytes, subagent_runs and supports idempotent subagent CRUD", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-sub-mig-"));
  const dbPath = join(dir, "legacy-trace.db");
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        file_path TEXT NOT NULL,
        cwd TEXT,
        project_key TEXT,
        git_branch TEXT,
        title TEXT,
        started_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0,
        burn_input INTEGER NOT NULL DEFAULT 0,
        burn_output INTEGER NOT NULL DEFAULT 0,
        burn_reasoning INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL
      );
      CREATE TABLE turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        model TEXT,
        provider TEXT,
        text_content TEXT,
        stop_reason TEXT,
        burn_input INTEGER NOT NULL DEFAULT 0,
        burn_output INTEGER NOT NULL DEFAULT 0,
        burn_reasoning INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0,
        raw_byte_offset INTEGER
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
      INSERT INTO sessions (session_id, agent, file_path, started_at, last_active_at)
      VALUES ('claude:old-root', 'claude', '/tmp/old-root.jsonl', 1000, 2000);
    `);
    legacy.close();

    const store = new SqliteTraceStore(dbPath);
    try {
      const sCols = new Set(
        (store.db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>).map((c) => c.name),
      );
      assert.ok(sCols.has("parent_session_id"));
      assert.ok(sCols.has("subagent_type"));

      const iCols = new Set(
        (store.db.prepare(`PRAGMA table_info(tool_invocations)`).all() as Array<{ name: string }>).map((c) => c.name),
      );
      assert.ok(iCols.has("result_bytes"));

      const t0 = 1_700_000_000_000;
      store.commitFileBatch(
        {
          filePath: "/tmp/sub.jsonl",
          agent: "claude",
          fileSize: 200,
          mtimeMs: t0,
          byteOffset: 200,
          lastSyncedAt: t0,
        },
        {
          session: {
            sessionId: "claude:old-root:agent-1",
            agent: "claude",
            filePath: "/tmp/sub.jsonl",
            parentSessionId: "claude:old-root",
            subagentType: "Explore",
            startedAt: t0,
            lastActiveAt: t0 + 1000,
          },
          turns: [
            {
              turnId: "claude:old-root:agent-1:a0",
              sessionId: "claude:old-root:agent-1",
              seq: 0,
              role: "assistant",
              timestamp: t0,
              tokens: emptyTokenAmount(),
            },
          ],
          invocations: [
            {
              invocationId: "claude:old-root:agent-1:call1",
              sessionId: "claude:old-root:agent-1",
              turnId: "claude:old-root:agent-1:a0",
              seq: 0,
              timestamp: t0,
              toolName: "read",
              rawToolName: "Read",
              actionKind: "file_read",
              primaryTarget: "/tmp/a.ts",
              isError: -1,
            },
          ],
          pendingResults: [],
          newByteOffset: 200,
        },
      );

      // Subsequent incremental batch omits parentSessionId & closes call1 with resultBytes
      store.commitFileBatch(
        {
          filePath: "/tmp/sub.jsonl",
          agent: "claude",
          fileSize: 300,
          mtimeMs: t0 + 2000,
          byteOffset: 300,
          lastSyncedAt: t0 + 2000,
        },
        {
          session: {
            sessionId: "claude:old-root:agent-1",
            agent: "claude",
            filePath: "/tmp/sub.jsonl",
            lastActiveAt: t0 + 2000,
          },
          turns: [],
          invocations: [],
          pendingResults: [
            {
              sessionId: "claude:old-root:agent-1",
              toolCallId: "call1",
              timestamp: t0 + 1500,
              isError: false,
              resultBytes: 4096,
            },
          ],
          newByteOffset: 300,
        },
      );

      const loaded = store
        .listSessionsWithData()
        .find((x) => x.session.sessionId === "claude:old-root:agent-1");
      assert.ok(loaded);
      assert.equal(loaded!.session.parentSessionId, "claude:old-root");
      assert.equal(loaded!.session.subagentType, "Explore");
      assert.equal(loaded!.invocations[0]!.isError, 0);
      assert.equal(loaded!.invocations[0]!.resultBytes, 4096);

      // Subagent runs CRUD + deduplication + filtering + resetTraceData
      store.upsertSubagentRuns([
        {
          runId: "r-1",
          parentSessionId: "pi:p1",
          agent: "worker",
          model: "glm-5",
          tokens: { burn: { input: 100, output: 50 }, cache: { read: 200, write: 10 } },
          cost: 0.01,
          turns: 3,
          exitCode: 0,
          timestamp: t0 + 1000,
        },
        {
          runId: "r-2",
          parentSessionId: "pi:p2",
          agent: "scout",
          model: "glm-5-flash",
          tokens: { burn: { input: 50, output: 20 }, cache: { read: 100, write: 0 } },
          turns: 2,
          exitCode: 1,
          timestamp: t0 + 5000,
        },
      ]);
      // Idempotent upsert updates r-1 without duplicating
      store.upsertSubagentRuns([
        {
          runId: "r-1",
          parentSessionId: "pi:p1",
          agent: "worker",
          model: "glm-5",
          tokens: { burn: { input: 150, output: 60 }, cache: { read: 250, write: 10 } },
          cost: 0.02,
          turns: 4,
          exitCode: 0,
          timestamp: t0 + 1000,
        },
      ]);

      assert.equal(store.listSubagentRuns().length, 2);
      const p1Runs = store.listSubagentRuns({ parentSessionId: "pi:p1" });
      assert.equal(p1Runs.length, 1);
      assert.equal(p1Runs[0]!.tokens.burn.input, 150);
      assert.equal(p1Runs[0]!.cost, 0.02);

      const recentRuns = store.listSubagentRuns({ sinceMs: t0 + 3000 });
      assert.equal(recentRuns.length, 1);
      assert.equal(recentRuns[0]!.runId, "r-2");

      store.resetTraceData();
      assert.equal(store.listSubagentRuns().length, 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SqliteTraceStore: migrates assets 6 columns, matches signal_fingerprint for MineSignals markAssetViolated, and records policy_hits", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-assets-mig-"));
  const dbPath = join(dir, "legacy-assets.db");
  try {
    // 1. Legacy DB with old assets table (missing 6 new columns) & without policy_hits
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE assets (
        asset_id               TEXT PRIMARY KEY,
        level                  TEXT NOT NULL,
        scope                  TEXT NOT NULL,
        project_key            TEXT,
        title                  TEXT NOT NULL,
        fingerprint            TEXT NOT NULL,
        target_paths_json      TEXT NOT NULL,
        content_hash           TEXT NOT NULL,
        status                 TEXT NOT NULL DEFAULT 'draft',
        evidence_signal_ids    TEXT NOT NULL,
        violation_count        INTEGER NOT NULL DEFAULT 0,
        last_hit_at            INTEGER,
        created_at             INTEGER NOT NULL,
        adopted_at             INTEGER
      );
      INSERT INTO assets (
        asset_id, level, scope, project_key, title, fingerprint,
        target_paths_json, content_hash, status, evidence_signal_ids,
        violation_count, created_at
      ) VALUES (
        'asset:legacy-1', 'L1_RULE', 'project', 'smartFlow', 'Legacy Rule', 'trap:legacy-fp',
        '["AGENTS.md"]', 'hash1', 'active', '[]', 0, 1000
      );
    `);
    legacy.close();

    // Open in read-only mode on legacy DB without policy_hits -> graceful []
    const roLegacy = new SqliteTraceStore(dbPath, { readOnly: true });
    try {
      assert.deepEqual(roLegacy.listPolicyHitStats(), []);
    } finally {
      roLegacy.close();
    }

    // Open read-write -> triggers lossless 6-col migration + idx_assets_signal_fp + policy_hits table
    const store = new SqliteTraceStore(dbPath);
    try {
      const assetCols = new Set(
        (store.db.prepare(`PRAGMA table_info(assets)`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      for (const col of [
        "signal_fingerprint",
        "ai_review_json",
        "ai_reviewed_at",
        "source_digest",
        "final_content",
        "dismiss_reason",
      ]) {
        assert.ok(assetCols.has(col), `Missing migrated column: ${col}`);
      }
      const idxRow = store.db
        .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_assets_signal_fp'`)
        .get();
      assert.ok(idxRow, "Missing idx_assets_signal_fp index");

      // Legacy row preserved
      const legacyAsset = store.getActiveAssetByFingerprint("trap:legacy-fp");
      assert.ok(legacyAsset);
      assert.equal(legacyAsset!.assetId, "asset:legacy-1");

      // Seed two sessions triggering a trap signal with bare fingerprint,
      // and upsert an active L1_RULE asset with prefixed fingerprint + bare signalFingerprint.
      const t0 = 1_700_100_000_000;
      for (const idx of [1, 2]) {
        const sid = `pi:v${idx}`;
        const fpath = `/tmp/v${idx}.jsonl`;
        store.commitFileBatch(
          {
            filePath: fpath,
            agent: "pi",
            fileSize: 100,
            mtimeMs: t0 + idx * 1000,
            byteOffset: 100,
            lastSyncedAt: t0 + idx * 1000,
          },
          {
            session: {
              sessionId: sid,
              agent: "pi",
              filePath: fpath,
              cwd: "/repo/app",
              projectKey: "app",
              startedAt: t0,
              lastActiveAt: t0 + 5000,
            },
            turns: [
              {
                turnId: `${sid}:a0`,
                sessionId: sid,
                seq: 0,
                role: "assistant",
                timestamp: t0,
                tokens: emptyTokenAmount(),
              },
            ],
            invocations: [
              {
                invocationId: `${sid}:c1`,
                sessionId: sid,
                turnId: `${sid}:a0`,
                seq: 0,
                timestamp: t0 + 100,
                toolName: "bash",
                rawToolName: "bash",
                actionKind: "exec",
                rawCommand: "mvn compile",
                cmdSkeleton: "mvn compile",
                isError: 1,
                errorFingerprint: "errfp-mvn",
                errorSnippet: "missing dotGitDirectory",
              },
              {
                invocationId: `${sid}:c2`,
                sessionId: sid,
                turnId: `${sid}:a0`,
                seq: 1,
                timestamp: t0 + 200,
                toolName: "edit",
                rawToolName: "edit",
                actionKind: "file_mutate",
                primaryTarget: "/repo/app/pom.xml",
                isError: 0,
              },
              {
                invocationId: `${sid}:c3`,
                sessionId: sid,
                turnId: `${sid}:a0`,
                seq: 2,
                timestamp: t0 + 300,
                toolName: "bash",
                rawToolName: "bash",
                actionKind: "exec",
                rawCommand: "mvn compile -DdotGitDirectory=/repo/app/.git",
                cmdSkeleton: "mvn compile -DdotGitDirectory=<PATH>",
                isError: 0,
              },
            ],
            pendingResults: [],
            newByteOffset: 100,
          },
        );
      }

      // Discover the mined trap's bare fingerprint first, then bind an active asset via signalFingerprint
      const mineUc = new MineSignals(store);
      const firstMine = mineUc.execute({ projectKey: "app", includePool: true });
      const trapCandidate = firstMine.candidates.find((c) => c.signalType === "trap");
      assert.ok(trapCandidate);
      const bareFp = trapCandidate!.fingerprint;

      store.upsertAsset({
        assetId: "asset:prefixed-trap",
        level: "L1_RULE",
        scope: "project",
        projectKey: "app",
        title: "Pass -DdotGitDirectory to mvn compile",
        fingerprint: `trap:${bareFp}`,
        signalFingerprint: bareFp,
        targetPaths: ["AGENTS.md"],
        contentHash: "hash-2",
        status: "active",
        evidenceSignalIds: [trapCandidate!.representativeSignalId],
        violationCount: 0,
        createdAt: t0,
        adoptedAt: t0,
      });

      const foundBySignalFp = store.getActiveAssetByFingerprint(bareFp);
      assert.ok(foundBySignalFp);
      assert.equal(foundBySignalFp!.assetId, "asset:prefixed-trap");
      assert.equal(foundBySignalFp!.signalFingerprint, bareFp);

      // Re-run MineSignals -> hits active asset via bareFp -> triggers markAssetViolated
      const secondMine = mineUc.execute({ projectKey: "app", includePool: true });
      const violatedCandidate = secondMine.candidates.find(
        (c) => c.signalType === "trap" && c.fingerprint === bareFp,
      );
      assert.ok(violatedCandidate);
      assert.equal(violatedCandidate!.decision.violatedAssetId, "asset:prefixed-trap");
      assert.equal(violatedCandidate!.decision.action, "upgrade_to_l3");

      const updatedAsset = store.getActiveAssetByFingerprint(bareFp);
      assert.ok(updatedAsset);
      assert.equal(updatedAsset!.status, "violated");
      assert.equal(updatedAsset!.violationCount, 1);

      // policy_hits write (idempotent INSERT OR IGNORE) & stats aggregation
      store.recordPolicyHit({
        hitId: "hit-1",
        timestamp: t0 + 1000,
        agent: "claude",
        projectKey: "app",
        ruleId: "rule-no-force-push",
        ruleKind: "command_guard",
        decision: "deny",
        toolName: "bash",
        target: "git push --force",
        assetId: "asset:prefixed-trap",
      });
      // Duplicate hitId must be ignored
      store.recordPolicyHit({
        hitId: "hit-1",
        timestamp: t0 + 1000,
        agent: "claude",
        projectKey: "app",
        ruleId: "rule-no-force-push",
        ruleKind: "command_guard",
        decision: "deny",
      });
      store.recordPolicyHit({
        hitId: "hit-2",
        timestamp: t0 + 3000,
        agent: "dsh",
        projectKey: "app",
        ruleId: "rule-no-force-push",
        ruleKind: "command_guard",
        decision: "confirm",
      });
      store.recordPolicyHit({
        hitId: "hit-3",
        timestamp: t0 + 2000,
        agent: "copilot",
        ruleId: "rule-contract-check",
        ruleKind: "delivery_contract",
        decision: "confirm",
      });

      const allStats = store.listPolicyHitStats();
      assert.equal(allStats.length, 2);
      assert.equal(allStats[0]!.ruleId, "rule-no-force-push");
      assert.equal(allStats[0]!.ruleKind, "command_guard");
      assert.equal(allStats[0]!.denyCount, 1);
      assert.equal(allStats[0]!.confirmCount, 1);
      assert.equal(allStats[0]!.lastHitAt, t0 + 3000);

      assert.equal(allStats[1]!.ruleId, "rule-contract-check");
      assert.equal(allStats[1]!.denyCount, 0);
      assert.equal(allStats[1]!.confirmCount, 1);

      const recentStats = store.listPolicyHitStats({ sinceMs: t0 + 2500 });
      assert.equal(recentStats.length, 1);
      assert.equal(recentStats[0]!.ruleId, "rule-no-force-push");
      assert.equal(recentStats[0]!.denyCount, 0);
      assert.equal(recentStats[0]!.confirmCount, 1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
