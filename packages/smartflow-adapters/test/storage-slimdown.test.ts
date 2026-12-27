import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  emptyTokenAmount,
  extractInvocationPaths,
  type ToolInvocation,
} from "@smartflow/core";
import { AntigravityTraceSource } from "../sources/antigravity-source.js";
import {
  buildToolInvocation,
  compactArgsJsonForStorage,
} from "../sources/common.js";
import { SqliteTraceStore } from "../storage/sqlite-store.js";

function assertFtsIntegrity(db: DatabaseSync): void {
  db.exec(`INSERT INTO turns_fts(turns_fts) VALUES('integrity-check');`);
  db.exec(`INSERT INTO invocations_fts(invocations_fts) VALUES('integrity-check');`);
}

test("External-content FTS5: triggers maintain integrity across INSERT, ON CONFLICT DO UPDATE, pendingResults, ON DELETE CASCADE, and resetTraceData", () => {
  const store = new SqliteTraceStore(":memory:");
  try {
    const ftsDefs = store.db
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'table' AND name IN ('turns_fts', 'invocations_fts')
         ORDER BY name`,
      )
      .all() as Array<{ name: string; sql: string }>;
    assert.equal(ftsDefs.length, 2);
    assert.match(ftsDefs[0]!.sql, /content='tool_invocations'/i);
    assert.match(ftsDefs[1]!.sql, /content='turns'/i);

    const t0 = 1_750_000_000_000;
    // 1. Initial INSERT (including NULL text_content on turn a1)
    store.commitFileBatch(
      {
        filePath: "/tmp/fts-1.jsonl",
        agent: "pi",
        fileSize: 100,
        mtimeMs: t0,
        byteOffset: 100,
        lastSyncedAt: t0,
      },
      {
        session: {
          sessionId: "pi:fts-1",
          agent: "pi",
          filePath: "/tmp/fts-1.jsonl",
          projectKey: "vigil",
          startedAt: t0,
          lastActiveAt: t0 + 1000,
        },
        turns: [
          {
            turnId: "pi:fts-1:u0",
            sessionId: "pi:fts-1",
            seq: 0,
            role: "user",
            timestamp: t0,
            textContent: "alpha_query initial prompt",
            tokens: emptyTokenAmount(),
          },
          {
            turnId: "pi:fts-1:a1",
            sessionId: "pi:fts-1",
            seq: 1,
            role: "assistant",
            timestamp: t0 + 500,
            tokens: emptyTokenAmount(),
          },
        ],
        invocations: [
          {
            invocationId: "pi:fts-1:c1",
            sessionId: "pi:fts-1",
            turnId: "pi:fts-1:a1",
            seq: 0,
            timestamp: t0 + 500,
            toolName: "bash",
            rawToolName: "bash",
            actionKind: "exec",
            rawCommand: "cargo test --workspace",
            cmdSkeleton: "cargo test --workspace",
            isError: -1,
          },
        ],
        pendingResults: [],
        newByteOffset: 100,
      },
    );
    assertFtsIntegrity(store.db);

    // 2. ON CONFLICT DO UPDATE + pendingResults cross-batch update
    store.commitFileBatch(
      {
        filePath: "/tmp/fts-1.jsonl",
        agent: "pi",
        fileSize: 200,
        mtimeMs: t0 + 2000,
        byteOffset: 200,
        lastSyncedAt: t0 + 2000,
      },
      {
        session: {
          sessionId: "pi:fts-1",
          agent: "pi",
          filePath: "/tmp/fts-1.jsonl",
          lastActiveAt: t0 + 2000,
        },
        turns: [
          {
            turnId: "pi:fts-1:u0",
            sessionId: "pi:fts-1",
            seq: 0,
            role: "user",
            timestamp: t0,
            textContent: "beta_updated prompt",
            tokens: emptyTokenAmount(),
          },
        ],
        invocations: [
          {
            invocationId: "pi:fts-1:c1",
            sessionId: "pi:fts-1",
            turnId: "pi:fts-1:a1",
            seq: 0,
            timestamp: t0 + 500,
            toolName: "bash",
            rawToolName: "bash",
            actionKind: "exec",
            rawCommand: "cargo test --workspace",
            cmdSkeleton: "cargo test --workspace",
            isError: -1,
          },
        ],
        pendingResults: [
          {
            sessionId: "pi:fts-1",
            toolCallId: "c1",
            timestamp: t0 + 1500,
            isError: true,
            exitCode: 101,
            errorSnippet: "error[E0425]: unresolved_symbol",
          },
        ],
        newByteOffset: 200,
      },
    );
    assertFtsIntegrity(store.db);

    // Old turn text replaced, new turn text searchable
    assert.equal(store.search({ query: "alpha_query" }).length, 0);
    const betaHits = store.search({ query: "beta_updated" });
    assert.equal(betaHits.length, 1);
    assert.equal(betaHits[0]!.kind, "turn");
    assert.equal(betaHits[0]!.id, "pi:fts-1:u0");

    // Updated errorSnippet from pendingResults is searchable
    const invHits = store.search({ query: "unresolved_symbol", status: "err" });
    assert.equal(invHits.length, 1);
    assert.equal(invHits[0]!.kind, "invocation");
    assert.equal(invHits[0]!.id, "pi:fts-1:c1");

    // 3. ON DELETE CASCADE removes child rows and updates FTS5 via triggers
    store.db.prepare(`DELETE FROM sessions WHERE session_id = ?`).run("pi:fts-1");
    assertFtsIntegrity(store.db);
    assert.equal(store.search({ query: "beta_updated" }).length, 0);
    assert.equal(store.search({ query: "cargo" }).length, 0);

    // 4. Re-insert then resetTraceData keeps FTS5 consistent
    store.commitFileBatch(
      {
        filePath: "/tmp/fts-2.jsonl",
        agent: "pi",
        fileSize: 50,
        mtimeMs: t0 + 3000,
        byteOffset: 50,
        lastSyncedAt: t0 + 3000,
      },
      {
        session: {
          sessionId: "pi:fts-2",
          agent: "pi",
          filePath: "/tmp/fts-2.jsonl",
          startedAt: t0 + 3000,
          lastActiveAt: t0 + 3000,
        },
        turns: [
          {
            turnId: "pi:fts-2:u0",
            sessionId: "pi:fts-2",
            seq: 0,
            role: "user",
            timestamp: t0 + 3000,
            textContent: "gamma_reset_check",
            tokens: emptyTokenAmount(),
          },
        ],
        invocations: [],
        pendingResults: [],
        newByteOffset: 50,
      },
    );
    assertFtsIntegrity(store.db);
    store.resetTraceData();
    assertFtsIntegrity(store.db);
    assert.equal(store.search({ query: "gamma_reset_check" }).length, 0);
  } finally {
    store.close();
  }
});

test("Zero-loss auto-migration upgrades legacy standalone FTS5 tables without losing trace or user asset rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-fts-mig-"));
  const dbPath = join(dir, "legacy-standalone-fts.db");
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, file_path TEXT NOT NULL,
        cwd TEXT, project_key TEXT, git_branch TEXT, title TEXT,
        started_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0, burn_input INTEGER NOT NULL DEFAULT 0,
        burn_output INTEGER NOT NULL DEFAULT 0, burn_reasoning INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0, cost_usd REAL
      );
      CREATE TABLE turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, role TEXT NOT NULL, timestamp INTEGER NOT NULL,
        model TEXT, provider TEXT, text_content TEXT, stop_reason TEXT,
        burn_input INTEGER NOT NULL DEFAULT 0, burn_output INTEGER NOT NULL DEFAULT 0,
        burn_reasoning INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0, raw_byte_offset INTEGER
      );
      CREATE TABLE tool_invocations (
        invocation_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, timestamp INTEGER NOT NULL,
        tool_name TEXT NOT NULL, raw_tool_name TEXT NOT NULL, action_kind TEXT NOT NULL,
        raw_command TEXT, cmd_skeleton TEXT, primary_target TEXT, args_json TEXT,
        is_error INTEGER NOT NULL DEFAULT 0, exit_code INTEGER,
        error_fingerprint TEXT, error_snippet TEXT, duration_ms INTEGER
      );
      CREATE VIRTUAL TABLE turns_fts USING fts5(
        turn_id UNINDEXED, session_id UNINDEXED, text_content, tokenize = 'unicode61'
      );
      CREATE VIRTUAL TABLE invocations_fts USING fts5(
        invocation_id UNINDEXED, session_id UNINDEXED, raw_command, primary_target, error_snippet, tokenize = 'unicode61'
      );
      CREATE TABLE signals (
        signal_id TEXT PRIMARY KEY, signal_type TEXT NOT NULL, project_key TEXT,
        fingerprint TEXT NOT NULL, session_id TEXT NOT NULL, detected_at INTEGER NOT NULL,
        confidence REAL NOT NULL DEFAULT 1.0, evidence_ids_json TEXT NOT NULL,
        payload_json TEXT NOT NULL, llm_verdict_json TEXT, status TEXT NOT NULL DEFAULT 'raw'
      );
      CREATE TABLE assets (
        asset_id TEXT PRIMARY KEY, level TEXT NOT NULL, scope TEXT NOT NULL,
        project_key TEXT, title TEXT NOT NULL, fingerprint TEXT NOT NULL,
        target_paths_json TEXT NOT NULL, content_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft', evidence_signal_ids TEXT NOT NULL,
        violation_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        created_at INTEGER NOT NULL, adopted_at INTEGER
      );
      CREATE TABLE interaction_verdicts (
        episode_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_key TEXT,
        user_turn_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model_id TEXT NOT NULL,
        category TEXT NOT NULL, scope TEXT NOT NULL, canonical_topic TEXT NOT NULL,
        human_summary TEXT NOT NULL, export_target TEXT NOT NULL, draft_content TEXT NOT NULL,
        confidence REAL NOT NULL, evidence_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE immune_traces (
        trace_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, session_id TEXT NOT NULL,
        agent TEXT NOT NULL, rule_id TEXT NOT NULL, category TEXT NOT NULL,
        mode TEXT NOT NULL, evidence_json TEXT NOT NULL
      );

      INSERT INTO sessions (session_id, agent, file_path, project_key, started_at, last_active_at, turn_count)
      VALUES ('pi:leg1', 'pi', '/tmp/leg1.jsonl', 'vigil', 1000, 2000, 1);
      INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content)
      VALUES ('pi:leg1:u0', 'pi:leg1', 0, 'user', 1000, 'legacy_searchable_phrase');
      INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, is_error, error_snippet)
      VALUES ('pi:leg1:i0', 'pi:leg1', 'pi:leg1:u0', 0, 1500, 'bash', 'bash', 'exec', 'xcodebuild test', 1, 'codesign_legacy_err');
      INSERT INTO turns_fts (turn_id, session_id, text_content)
      VALUES ('pi:leg1:u0', 'pi:leg1', 'legacy_searchable_phrase');
      INSERT INTO invocations_fts (invocation_id, session_id, raw_command, primary_target, error_snippet)
      VALUES ('pi:leg1:i0', 'pi:leg1', 'xcodebuild test', '', 'codesign_legacy_err');
      INSERT INTO signals VALUES ('sig:1', 'trap', 'vigil', 'fp1', 'pi:leg1', 1500, 1.0, '[]', '{}', NULL, 'promoted');
      INSERT INTO assets VALUES ('asset:1', 'L1_RULE', 'project', 'vigil', 'Rule', 'fp1', '["AGENTS.md"]', 'h1', 'active', '["sig:1"]', 0, NULL, 1000, 1000);
      INSERT INTO interaction_verdicts VALUES ('ep:1', 'pi:leg1', 'vigil', 'pi:leg1:u0', 'v1', 'm1', 'boundary', 'project', 'topic-1', 'Summary', 'L1_RULE', 'Draft', 0.9, '{"userText":"x","prevContext":{"touchedFiles":[],"execCommands":[]},"followupBurnTokens":0,"followupTurnCount":0,"reworkedFiles":[],"heuristicTags":[],"timestamp":1000}', 1000);
      INSERT INTO immune_traces VALUES ('imm:1', 1500, 'pi:leg1', 'pi', 'r1', 'guard', 'enforce', '{}');
    `);
    legacy.close();

    const store = new SqliteTraceStore(dbPath);
    try {
      assertFtsIntegrity(store.db);

      const ftsDefs = store.db
        .prepare(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'table' AND name IN ('turns_fts', 'invocations_fts')
           ORDER BY name`,
        )
        .all() as Array<{ name: string; sql: string }>;
      assert.match(ftsDefs[0]!.sql, /content='tool_invocations'/i);
      assert.match(ftsDefs[1]!.sql, /content='turns'/i);

      // Search still finds migrated rows
      const tHits = store.search({ query: "legacy_searchable_phrase" });
      assert.equal(tHits.length, 1);
      assert.equal(tHits[0]!.id, "pi:leg1:u0");

      const iHits = store.search({ query: "codesign_legacy_err", status: "err" });
      assert.equal(iHits.length, 1);
      assert.equal(iHits[0]!.id, "pi:leg1:i0");

      // Zero data loss across all tables
      const count = (tbl: string) =>
        Number((store.db.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get() as { c: number }).c);
      assert.equal(count("sessions"), 1);
      assert.equal(count("turns"), 1);
      assert.equal(count("tool_invocations"), 1);
      assert.equal(count("signals"), 1);
      assert.equal(count("assets"), 1);
      assert.equal(count("interaction_verdicts"), 1);
      assert.equal(count("immune_traces"), 1);

      // compactStorage recognizes FTS was migrated on open
      const compactRes = store.compactStorage({ prune: false, vacuum: false });
      assert.equal(compactRes.migratedFts, true);

      // Second compactStorage reports migratedFts: false
      const compactRes2 = store.compactStorage({ prune: false, vacuum: false });
      assert.equal(compactRes2.migratedFts, false);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compactArgsJsonForStorage + sources + commitFileBatch eliminate payload bloat while preserving multi-file DAG and sliced reads", async () => {
  // 1. exec with rawCommand -> undefined
  assert.equal(
    compactArgsJsonForStorage("exec", "bash", { command: "npm test" }, "npm test"),
    undefined,
  );
  const execInv = buildToolInvocation({
    sessionId: "pi:s1",
    turnId: "pi:s1:a0",
    toolCallId: "tc1",
    seq: 0,
    timestamp: 1000,
    rawToolName: "bash",
    args: { command: "npm run build" },
  });
  assert.equal(execInv.rawCommand, "npm run build");
  assert.equal(execInv.argsJson, undefined);

  // 2. single-file write/edit -> strips bulky content, returns undefined when primaryTarget exists
  const writeInv = buildToolInvocation({
    sessionId: "pi:s1",
    turnId: "pi:s1:a0",
    toolCallId: "tc2",
    seq: 1,
    timestamp: 1000,
    rawToolName: "Write",
    args: {
      file_path: "/repo/src/big.ts",
      content: "x".repeat(5000),
    },
  });
  assert.equal(writeInv.primaryTarget, "/repo/src/big.ts");
  assert.equal(writeInv.argsJson, undefined);

  // Without primaryTarget passed, compactArgsJsonForStorage preserves lightweight fields only
  const directMutate = compactArgsJsonForStorage("file_mutate", "write_file", {
    TargetFile: "/repo/a.ts",
    Overwrite: true,
    CodeContent: "y".repeat(3000),
  });
  assert.ok(directMutate);
  assert.ok(!directMutate!.includes("CodeContent"));
  assert.deepEqual(JSON.parse(directMutate!), {
    TargetFile: "/repo/a.ts",
    Overwrite: true,
  });

  // 3. apply_patch string preserves ONLY *** (Update|Add|Delete) File: headers for episode-dag.ts
  const patchPayload = [
    "*** Begin Patch",
    "*** Update File: /repo/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-const a = 1;",
    "+const a = 2;",
    "*** Add File: /repo/src/b.ts",
    "+" + "z".repeat(3000),
    "*** End Patch",
  ].join("\n");
  const patchInv = buildToolInvocation({
    sessionId: "pi:s1",
    turnId: "pi:s1:a0",
    toolCallId: "tc3",
    seq: 2,
    timestamp: 1000,
    rawToolName: "apply_patch",
    args: patchPayload,
  });
  assert.equal(
    patchInv.argsJson,
    "*** Update File: /repo/src/a.ts\n*** Add File: /repo/src/b.ts",
  );
  const patchPaths = extractInvocationPaths(patchInv);
  assert.deepEqual(
    [...patchPaths.writePaths].sort(),
    ["/repo/src/a.ts", "/repo/src/b.ts"],
  );

  // 4. AntigravitySource: fast_run_checks -> undefined argsJson; fast_apply_edits multi-file -> compact edits[]
  const dir = mkdtempSync(join(tmpdir(), "sf-agy-slim-"));
  try {
    const convLogs = join(dir, "brain", "conv-slim", ".system_generated", "logs");
    mkdirSync(convLogs, { recursive: true });
    const transcript = join(convLogs, "transcript.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T10:00:00Z",
          model: "gemini-2.5-pro",
          input_tokens: 10,
          output_tokens: 5,
          tool_calls: [
            {
              id: "c-exec",
              name: "mcp_agy-fast_fast_run_checks",
              args: { commands: JSON.stringify([{ command: "npm run typecheck" }]) },
            },
            {
              id: "c-edits",
              name: "mcp_agy-fast_fast_apply_edits",
              args: {
                cwd: "/repo",
                edits: JSON.stringify([
                  { path: "/repo/src/one.ts", hunks: [{ target: "a".repeat(2000), replacement: "b".repeat(2000) }] },
                  { path: "/repo/src/two.ts", create: "c".repeat(2000) },
                ]),
              },
            },
            {
              id: "c-read",
              name: "read_file",
              args: { Path: "/repo/src/one.ts", StartLine: 10, EndLine: 80 },
            },
          ],
        }),
      ].join("\n") + "\n",
    );

    const src = new AntigravityTraceSource({ rootDir: dir });
    const files = await src.discoverFiles();
    const batch = await src.readIncremental(files[0]!, 0);
    assert.equal(batch.invocations.length, 3);

    const [agyExec, agyEdits, agyRead] = batch.invocations as [
      ToolInvocation,
      ToolInvocation,
      ToolInvocation,
    ];
    assert.equal(agyExec.argsJson, undefined);
    assert.equal(agyExec.rawCommand, "npm run typecheck");

    assert.equal(
      agyEdits.argsJson,
      JSON.stringify({
        edits: [{ path: "/repo/src/one.ts" }, { path: "/repo/src/two.ts" }],
      }),
    );
    const agyWritePaths = extractInvocationPaths(agyEdits);
    assert.deepEqual(
      [...agyWritePaths.writePaths].sort(),
      ["/repo/src/one.ts", "/repo/src/two.ts"],
    );

    assert.ok(agyRead.argsJson);
    assert.ok(agyRead.argsJson!.includes("StartLine"));
    assert.ok(agyRead.argsJson!.length <= 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 5. commitFileBatch caps turn.textContent > 6000 chars (4500 head + marker + 1200 tail)
  const store = new SqliteTraceStore(":memory:");
  try {
    const t0 = 1_750_000_000_000;
    const hugeTurn = `HEAD_MARKER ${"a".repeat(8000)} TAIL_MARKER`;
    store.commitFileBatch(
      {
        filePath: "/tmp/cap.jsonl",
        agent: "pi",
        fileSize: 100,
        mtimeMs: t0,
        byteOffset: 100,
        lastSyncedAt: t0,
      },
      {
        session: {
          sessionId: "pi:cap",
          agent: "pi",
          filePath: "/tmp/cap.jsonl",
          startedAt: t0,
          lastActiveAt: t0,
        },
        turns: [
          {
            turnId: "pi:cap:u0",
            sessionId: "pi:cap",
            seq: 0,
            role: "user",
            timestamp: t0,
            textContent: hugeTurn,
            tokens: emptyTokenAmount(),
          },
        ],
        invocations: [],
        pendingResults: [],
        newByteOffset: 100,
      },
    );
    const sessions = store.listSessionsWithData();
    const storedText = sessions[0]!.turns[0]!.textContent!;
    assert.ok(storedText.length <= 6000);
    assert.ok(storedText.startsWith("HEAD_MARKER "));
    assert.ok(storedText.includes("\n…[truncated]…\n"));
    assert.ok(storedText.endsWith(" TAIL_MARKER"));
    assertFtsIntegrity(store.db);
    assert.equal(store.search({ query: "HEAD_MARKER" }).length, 1);
    assert.equal(store.search({ query: "TAIL_MARKER" }).length, 1);
  } finally {
    store.close();
  }
});

test("compactStorage deduplicates legacy payloads, prunes expired trace rows while preserving assets/verdicts/adoptions, vacuums, and supports sf compact CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-compact-"));
  const dbPath = join(dir, "trace.db");
  try {
    const nowMs = 1_760_000_000_000;
    const oldMs = nowMs - 60 * 86_400_000; // 60 days old (> 45d)
    const recentMs = nowMs - 5 * 86_400_000; // 5 days old (< 45d)

    // Seed legacy DB directly (simulating standalone FTS5 + bloated legacy rows)
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE ingest_cursors (
        file_path TEXT PRIMARY KEY, agent TEXT NOT NULL, file_size INTEGER NOT NULL DEFAULT 0,
        mtime_ms INTEGER NOT NULL DEFAULT 0, byte_offset INTEGER NOT NULL DEFAULT 0,
        last_synced_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, file_path TEXT NOT NULL,
        cwd TEXT, project_key TEXT, git_branch TEXT, title TEXT,
        parent_session_id TEXT, subagent_type TEXT,
        started_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0, burn_input INTEGER NOT NULL DEFAULT 0,
        burn_output INTEGER NOT NULL DEFAULT 0, burn_reasoning INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0, cost_usd REAL
      );
      CREATE TABLE turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, role TEXT NOT NULL, timestamp INTEGER NOT NULL,
        model TEXT, provider TEXT, text_content TEXT, stop_reason TEXT,
        burn_input INTEGER NOT NULL DEFAULT 0, burn_output INTEGER NOT NULL DEFAULT 0,
        burn_reasoning INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0, raw_byte_offset INTEGER
      );
      CREATE TABLE tool_invocations (
        invocation_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, timestamp INTEGER NOT NULL,
        tool_name TEXT NOT NULL, raw_tool_name TEXT NOT NULL, action_kind TEXT NOT NULL,
        raw_command TEXT, cmd_skeleton TEXT, primary_target TEXT, args_json TEXT,
        is_error INTEGER NOT NULL DEFAULT 0, exit_code INTEGER,
        error_fingerprint TEXT, error_snippet TEXT, duration_ms INTEGER, result_bytes INTEGER
      );
      CREATE VIRTUAL TABLE turns_fts USING fts5(turn_id UNINDEXED, session_id UNINDEXED, text_content, tokenize='unicode61');
      CREATE VIRTUAL TABLE invocations_fts USING fts5(invocation_id UNINDEXED, session_id UNINDEXED, raw_command, primary_target, error_snippet, tokenize='unicode61');
      CREATE TABLE signals (
        signal_id TEXT PRIMARY KEY, signal_type TEXT NOT NULL, project_key TEXT,
        fingerprint TEXT NOT NULL, session_id TEXT NOT NULL, detected_at INTEGER NOT NULL,
        confidence REAL NOT NULL DEFAULT 1.0, evidence_ids_json TEXT NOT NULL,
        payload_json TEXT NOT NULL, llm_verdict_json TEXT, status TEXT NOT NULL DEFAULT 'raw'
      );
      CREATE TABLE assets (
        asset_id TEXT PRIMARY KEY, level TEXT NOT NULL, scope TEXT NOT NULL,
        project_key TEXT, title TEXT NOT NULL, fingerprint TEXT NOT NULL,
        signal_fingerprint TEXT, target_paths_json TEXT NOT NULL, content_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft', evidence_signal_ids TEXT NOT NULL,
        violation_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        created_at INTEGER NOT NULL, adopted_at INTEGER,
        ai_review_json TEXT, ai_reviewed_at INTEGER, source_digest TEXT,
        final_content TEXT, dismiss_reason TEXT
      );
      CREATE TABLE interaction_verdicts (
        episode_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_key TEXT,
        user_turn_id TEXT NOT NULL, prompt_version TEXT NOT NULL, model_id TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'repo_rule', feature_key TEXT,
        category TEXT NOT NULL, scope TEXT NOT NULL, canonical_topic TEXT NOT NULL,
        human_summary TEXT NOT NULL, export_target TEXT NOT NULL, draft_content TEXT NOT NULL,
        confidence REAL NOT NULL, evidence_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE harness_adoptions (
        adoption_id TEXT PRIMARY KEY, agent TEXT NOT NULL, pack_version TEXT NOT NULL,
        action TEXT NOT NULL, target_path TEXT, adopted_at INTEGER NOT NULL, note TEXT
      );
      CREATE TABLE subagent_runs (
        run_id TEXT PRIMARY KEY, parent_session_id TEXT NOT NULL, agent TEXT NOT NULL,
        model TEXT NOT NULL, burn_input INTEGER NOT NULL DEFAULT 0,
        burn_output INTEGER NOT NULL DEFAULT 0, burn_reasoning INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL, turns INTEGER NOT NULL DEFAULT 0, exit_code INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL
      );
      CREATE TABLE policy_hits (
        hit_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, agent TEXT NOT NULL,
        project_key TEXT, rule_id TEXT NOT NULL, rule_kind TEXT NOT NULL,
        decision TEXT NOT NULL, tool_name TEXT, target TEXT, asset_id TEXT
      );
      CREATE TABLE immune_traces (
        trace_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, session_id TEXT NOT NULL,
        agent TEXT NOT NULL, rule_id TEXT NOT NULL, category TEXT NOT NULL,
        mode TEXT NOT NULL, evidence_json TEXT NOT NULL
      );
      CREATE TABLE live_correction_events (
        event_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, kind TEXT NOT NULL,
        fingerprint TEXT NOT NULL, agent TEXT NOT NULL, title TEXT NOT NULL
      );
    `);

    // Insert old session (60d) with 1 turn and 1 invocation + old raw & promoted signals + old optional rows
    legacy.prepare(`INSERT INTO sessions (session_id, agent, file_path, started_at, last_active_at, turn_count) VALUES (?, ?, ?, ?, ?, 1)`).run("pi:old", "pi", "/tmp/old.jsonl", oldMs, oldMs);
    legacy.prepare(`INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content) VALUES (?, ?, 0, 'user', ?, ?)`).run("pi:old:u0", "pi:old", oldMs, "old turn text " + "x".repeat(4000));
    legacy.prepare(`INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, args_json) VALUES (?, ?, ?, 0, ?, 'bash', 'bash', 'exec', 'echo old', ?)`).run("pi:old:i0", "pi:old", "pi:old:u0", oldMs, JSON.stringify({ command: "echo old " + "z".repeat(2000) }));
    legacy.prepare(`INSERT INTO ingest_cursors VALUES ('/tmp/old.jsonl', 'pi', 100, ?, 100, ?)`).run(oldMs, oldMs);
    legacy.prepare(`INSERT INTO signals VALUES ('sig:old-raw', 'trap', 'p', 'fp', 'pi:old', ?, 1.0, '[]', '{}', NULL, 'raw')`).run(oldMs);
    legacy.prepare(`INSERT INTO signals VALUES ('sig:old-promoted', 'trap', 'p', 'fp', 'pi:old', ?, 1.0, '[]', '{}', NULL, 'promoted')`).run(oldMs);
    legacy.prepare(`INSERT INTO assets (asset_id, level, scope, project_key, title, fingerprint, target_paths_json, content_hash, status, evidence_signal_ids, created_at) VALUES ('asset:keep', 'L1_RULE', 'project', 'p', 'Keep', 'fp', '[]', 'h', 'active', '[]', ?)`).run(oldMs);
    legacy.prepare(`INSERT INTO interaction_verdicts VALUES ('ep:keep', 'pi:old', 'p', 'pi:old:u0', 'v1', 'm1', 'repo_rule', NULL, 'boundary', 'project', 't', 's', 'L1_RULE', 'd', 0.9, '{}', ?)`).run(oldMs);
    legacy.prepare(`INSERT INTO harness_adoptions VALUES ('ad:keep', 'pi', 'v1', 'enabled', NULL, ?, NULL)`).run(oldMs);
    legacy.prepare(`INSERT INTO subagent_runs (run_id, parent_session_id, agent, model, timestamp) VALUES ('sub:old', 'pi:old', 'worker', 'm', ?)`).run(oldMs);
    legacy.prepare(`INSERT INTO policy_hits (hit_id, timestamp, agent, rule_id, rule_kind, decision) VALUES ('ph:old', ?, 'pi', 'r', 'command_guard', 'deny')`).run(oldMs);
    legacy.prepare(`INSERT INTO immune_traces (trace_id, timestamp, session_id, agent, rule_id, category, mode, evidence_json) VALUES ('im:old', ?, 'pi:old', 'pi', 'r', 'g', 'e', '{}')`).run(oldMs);
    legacy.prepare(`INSERT INTO live_correction_events (event_id, timestamp, kind, fingerprint, agent, title) VALUES ('lc:old', ?, 'c', 'fp', 'pi', 'old')`).run(oldMs);

    // Insert recent session (5d) with bloated exec, bloated single-file edit, bloated multi-file edits, truncated edits, and bloated turn
    legacy.prepare(`INSERT INTO sessions (session_id, agent, file_path, started_at, last_active_at, turn_count) VALUES (?, ?, ?, ?, ?, 1)`).run("pi:rec", "pi", "/tmp/rec.jsonl", recentMs, recentMs);
    const longTurn = `RECENT_HEAD ${"w".repeat(9000)} RECENT_TAIL`;
    legacy.prepare(`INSERT INTO turns (turn_id, session_id, seq, role, timestamp, text_content) VALUES (?, ?, 0, 'user', ?, ?)`).run("pi:rec:u0", "pi:rec", recentMs, longTurn);
    legacy.prepare(`INSERT INTO turns_fts (turn_id, session_id, text_content) VALUES ('pi:rec:u0', 'pi:rec', ?)`).run(longTurn);

    // Multiple bloated recent invocations to ensure measurable DB shrink after VACUUM
    for (let k = 0; k < 40; k++) {
      const id = `pi:rec:exec-${k}`;
      const cmd = `npm test -- --filter case-${k}`;
      const bloatedArgs = JSON.stringify({ command: cmd, padding: "p".repeat(1500) });
      legacy.prepare(`INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, raw_command, args_json) VALUES (?, 'pi:rec', 'pi:rec:u0', ?, ?, 'bash', 'bash', 'exec', ?, ?)`).run(id, k, recentMs + k, cmd, bloatedArgs);
      legacy.prepare(`INSERT INTO invocations_fts (invocation_id, session_id, raw_command, primary_target, error_snippet) VALUES (?, 'pi:rec', ?, '', '')`).run(id, cmd);
    }
    // Single-file bloated mutate
    legacy.prepare(`INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target, args_json) VALUES ('pi:rec:edit1', 'pi:rec', 'pi:rec:u0', 50, ?, 'edit', 'edit_file', 'file_mutate', '/repo/single.ts', ?)`).run(recentMs + 50, JSON.stringify({ TargetFile: "/repo/single.ts", Replacement: "r".repeat(1500) }));
    // Multi-file bloated edits
    legacy.prepare(`INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target, args_json) VALUES ('pi:rec:edits2', 'pi:rec', 'pi:rec:u0', 51, ?, 'edit', 'mcp_agy-fast_fast_apply_edits', 'file_mutate', '/repo/a.ts', ?)`).run(recentMs + 51, JSON.stringify({ edits: [{ path: "/repo/a.ts", hunks: [{ target: "x".repeat(1000), replacement: "y" }] }, { path: "/repo/b.ts", create: "z".repeat(1000) }] }));
    // Truncated legacy edits JSON
    legacy.prepare(`INSERT INTO tool_invocations (invocation_id, session_id, turn_id, seq, timestamp, tool_name, raw_tool_name, action_kind, primary_target, args_json) VALUES ('pi:rec:edits-trunc', 'pi:rec', 'pi:rec:u0', 52, ?, 'edit', 'mcp_agy-fast_fast_apply_edits', 'file_mutate', '/repo/c.ts', ?)`).run(recentMs + 52, `{"edits":[{"path":"/repo/c.ts","hunks":[{"target":"${"t".repeat(700)}"},{"path":"/repo/d.ts","hunks":[{"target":"truncated...`);

    legacy.prepare(`INSERT INTO ingest_cursors VALUES ('/tmp/rec.jsonl', 'pi', 100, ?, 100, ?)`).run(recentMs, recentMs);
    legacy.prepare(`INSERT INTO signals VALUES ('sig:rec-raw', 'trap', 'p', 'fp', 'pi:rec', ?, 1.0, '[]', '{}', NULL, 'raw')`).run(recentMs);
    legacy.prepare(`INSERT INTO subagent_runs (run_id, parent_session_id, agent, model, timestamp) VALUES ('sub:rec', 'pi:rec', 'worker', 'm', ?)`).run(recentMs);
    legacy.prepare(`INSERT INTO policy_hits (hit_id, timestamp, agent, rule_id, rule_kind, decision) VALUES ('ph:rec', ?, 'pi', 'r', 'command_guard', 'deny')`).run(recentMs);
    legacy.prepare(`INSERT INTO immune_traces (trace_id, timestamp, session_id, agent, rule_id, category, mode, evidence_json) VALUES ('im:rec', ?, 'pi:rec', 'pi', 'r', 'g', 'e', '{}')`).run(recentMs);
    legacy.prepare(`INSERT INTO live_correction_events (event_id, timestamp, kind, fingerprint, agent, title) VALUES ('lc:rec', ?, 'c', 'fp', 'pi', 'rec')`).run(recentMs);
    legacy.close();

    const store = new SqliteTraceStore(dbPath);
    try {
      const res = store.compactStorage({ nowMs, retainDays: 45 });
      assert.equal(res.migratedFts, true);
      assert.equal(res.prunedSessions, 1);
      assert.equal(res.prunedTurns, 1);
      assert.equal(res.prunedInvocations, 1);
      assert.equal(res.prunedSignals, 1);
      assert.equal(res.dedupedExecArgs, 40);
      assert.equal(res.trimmedMutateArgs, 3);
      assert.equal(res.trimmedTurns, 1);
      assert.equal(res.vacuumed, true);
      assert.ok(res.afterBytes < res.beforeBytes, `Expected shrink: ${res.beforeBytes} -> ${res.afterBytes}`);
      assert.equal(res.savedBytes, res.beforeBytes - res.afterBytes);

      const autoVac = store.db.prepare(`PRAGMA auto_vacuum`).get() as { auto_vacuum: number };
      assert.equal(autoVac.auto_vacuum, 2);
      assertFtsIntegrity(store.db);

      // Protected tables preserved 100%
      const cnt = (sql: string) => Number((store.db.prepare(sql).get() as { c: number }).c);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM assets`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM interaction_verdicts`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM harness_adoptions`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM signals WHERE status = 'promoted'`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM signals WHERE status = 'raw'`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM ingest_cursors`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM subagent_runs`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM policy_hits`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM immune_traces`), 1);
      assert.equal(cnt(`SELECT COUNT(*) AS c FROM live_correction_events`), 1);

      // Multi-file edits preserved cleanly
      const editsRow = store.db
        .prepare(`SELECT args_json FROM tool_invocations WHERE invocation_id = 'pi:rec:edits2'`)
        .get() as { args_json: string | null };
      assert.equal(
        editsRow.args_json,
        JSON.stringify({ edits: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }] }),
      );

      const truncRow = store.db
        .prepare(`SELECT args_json FROM tool_invocations WHERE invocation_id = 'pi:rec:edits-trunc'`)
        .get() as { args_json: string | null };
      assert.equal(
        truncRow.args_json,
        JSON.stringify({ edits: [{ path: "/repo/c.ts" }, { path: "/repo/d.ts" }] }),
      );

      const singleRow = store.db
        .prepare(`SELECT args_json FROM tool_invocations WHERE invocation_id = 'pi:rec:edit1'`)
        .get() as { args_json: string | null };
      assert.equal(singleRow.args_json, null);

      // Turn truncated & searchable in FTS5
      assert.equal(store.search({ query: "RECENT_HEAD" }).length, 1);
      assert.equal(store.search({ query: "RECENT_TAIL" }).length, 1);
    } finally {
      store.close();
    }

    // Verify CLI `sf compact --db <dbPath> --json`
    const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
    const cliEntry = join(repoRoot, "apps", "smartflow-cli", "src", "index.ts");
    const tsxBin = join(repoRoot, "node_modules", ".bin", "tsx");
    const jsonOut = execFileSync(tsxBin, [cliEntry, "compact", "--db", dbPath, "--no-prune", "--no-vacuum", "--json"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "--no-warnings" },
    });
    const parsedCli = JSON.parse(jsonOut) as Record<string, unknown>;
    assert.equal(parsedCli.vacuumed, false);
    assert.equal(parsedCli.prunedSessions, 0);
    assert.equal(parsedCli.dedupedExecArgs, 0);

    const textOut = execFileSync(tsxBin, [cliEntry, "compact", "--db", dbPath, "--retain-days", "0"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "--no-warnings" },
    });
    assert.match(textOut, /SmartFlow Compact \| DB:/);
    assert.match(textOut, /Pruned: sessions=0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compactStorage uses fast incremental_vacuum when auto_vacuum=INCREMENTAL and freelist is below full VACUUM threshold", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-inc-vac-"));
  const dbPath = join(dir, "incremental.db");
  try {
    const store = new SqliteTraceStore(dbPath);
    try {
      // First verify cache_size is bounded (-4000 = 4 MB)
      const cacheRow = store.db.prepare(`PRAGMA cache_size`).get() as { cache_size?: number };
      assert.equal(cacheRow.cache_size, -4000);

      // Fresh DB starts with auto_vacuum != 2 (NONE) -> first compact migrates with full VACUUM
      const execCalls: string[] = [];
      const origExec = store.db.exec.bind(store.db);
      store.db.exec = ((sql: string) => {
        execCalls.push(sql);
        return origExec(sql);
      }) as typeof store.db.exec;

      const firstRes = store.compactStorage({ prune: false, deduplicateLegacy: false, vacuum: true });
      assert.equal(firstRes.vacuumed, true);
      assert.ok(execCalls.some((s) => /PRAGMA\s+auto_vacuum\s*=\s*INCREMENTAL/i.test(s)));
      assert.ok(execCalls.some((s) => /^\s*VACUUM\s*;?\s*$/i.test(s)));
      const autoVacAfterFirst = store.db.prepare(`PRAGMA auto_vacuum`).get() as { auto_vacuum: number };
      assert.equal(autoVacAfterFirst.auto_vacuum, 2);

      // Insert & delete a small payload so freelist > 0 but well below 16 MB threshold
      const t0 = 1_750_000_000_000;
      store.commitFileBatch(
        { filePath: "/tmp/inc.jsonl", agent: "pi", fileSize: 100, mtimeMs: t0, byteOffset: 100, lastSyncedAt: t0 },
        {
          session: { sessionId: "pi:inc", agent: "pi", filePath: "/tmp/inc.jsonl", startedAt: t0, lastActiveAt: t0 },
          turns: [{ turnId: "pi:inc:u0", sessionId: "pi:inc", seq: 0, role: "user", timestamp: t0, textContent: "x".repeat(20_000), tokens: emptyTokenAmount() }],
          invocations: [],
          pendingResults: [],
          newByteOffset: 100,
        },
      );
      store.db.prepare(`DELETE FROM sessions WHERE session_id = ?`).run("pi:inc");

      execCalls.length = 0;
      const secondRes = store.compactStorage({ prune: false, deduplicateLegacy: false, vacuum: true });
      assert.equal(secondRes.vacuumed, true);
      assert.ok(execCalls.some((s) => /PRAGMA\s+incremental_vacuum/i.test(s)));
      assert.ok(!execCalls.some((s) => /^\s*VACUUM\s*;?\s*$/i.test(s)));

      // Verify FK cascade index on tool_invocations(turn_id) prevents full-table scan during session pruning
      const planRows = store.db
        .prepare(`EXPLAIN QUERY PLAN DELETE FROM tool_invocations WHERE turn_id = ?`)
        .all("pi:inc:u0") as Array<{ detail?: string }>;
      const details = planRows.map((r) => String(r.detail ?? "")).join(" | ");
      assert.match(details, /USING (?:COVERING )?INDEX idx_inv_turn_id/i);
      assert.doesNotMatch(details, /\bSCAN\s+tool_invocations\b/i);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
