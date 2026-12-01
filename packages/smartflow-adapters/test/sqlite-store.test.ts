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
