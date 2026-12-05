import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SyncTraces } from "@smartflow/core";
import { PiTraceSource } from "../sources/pi-source.js";
import { ClaudeTraceSource } from "../sources/claude-source.js";
import { CodexTraceSource } from "../sources/codex-source.js";
import { AntigravityTraceSource } from "../sources/antigravity-source.js";
import { DshTraceSource } from "../sources/dsh-source.js";
import { CopilotTraceSource } from "../sources/copilot-source.js";
import { SqliteTraceStore } from "../storage/sqlite-store.js";

test("PiTraceSource: keeps user turns, pairs toolResult, preserves >80 char commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-pi-"));
  try {
    const projDir = join(dir, "--Users-test-app--");
    mkdirSync(projDir, { recursive: true });
    const file = join(projDir, "s1.jsonl");
    const longCmd =
      "codesign --force --deep --sign 'Developer ID Application: Very Long Name Example' /Users/test/dist/MyApp.app && echo done";
    assert.ok(longCmd.length > 80);

    const lines = [
      JSON.stringify({ type: "session", id: "pi-123", timestamp: "2026-11-20T10:00:00Z", cwd: "/Users/test/app" }),
      JSON.stringify({ type: "message", id: "u1", timestamp: "2026-11-20T10:00:01Z", message: { role: "user", content: [{ type: "text", text: "Sign the app" }] } }),
      JSON.stringify({
        type: "message",
        id: "a1",
        timestamp: "2026-11-20T10:00:02Z",
        message: {
          role: "assistant",
          model: "glm-5",
          provider: "catboss",
          content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: longCmd } }],
          usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0 },
        },
      }),
      JSON.stringify({
        type: "message",
        id: "tr1",
        timestamp: "2026-11-20T10:00:04Z",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "bash",
          isError: true,
          content: [{ type: "text", text: "error: The specified item could not be found in the keychain." }],
        },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    const src = new PiTraceSource({ sessionsDirs: [dir] });
    const files = await src.discoverFiles();
    assert.equal(files.length, 1);

    const batch = await src.readIncremental(files[0], 0);
    assert.equal(batch.session.sessionId, "pi:pi-123");
    assert.equal(batch.turns.filter((t) => t.role === "user").length, 1);
    assert.equal(batch.invocations.length, 1);
    assert.equal(batch.invocations[0].rawCommand, longCmd);
    assert.equal(batch.invocations[0].isError, 1);
    assert.equal(batch.invocations[0].durationMs, 2000);
    assert.equal(
      batch.invocations[0].resultBytes,
      Buffer.byteLength("error: The specified item could not be found in the keychain.", "utf8"),
    );
    assert.ok(batch.invocations[0].errorFingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiTraceSource: skips pre-fork inherited history when parentSession is set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-pi-fork-"));
  try {
    const file = join(dir, "forked.jsonl");
    const lines = [
      JSON.stringify({
        type: "session",
        id: "child-1",
        timestamp: "2026-11-20T12:00:00Z",
        cwd: "/Users/test/app",
        parentSession: "/tmp/parent.jsonl",
      }),
      JSON.stringify({
        type: "message",
        id: "old-u1",
        timestamp: "2026-11-20T10:00:00Z",
        message: { role: "user", content: [{ type: "text", text: "Inherited parent turn" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "new-u1",
        timestamp: "2026-11-20T12:00:05Z",
        message: { role: "user", content: [{ type: "text", text: "Child new turn" }] },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    const src = new PiTraceSource({ sessionsDirs: [dir] });
    const files = await src.discoverFiles();
    const batch = await src.readIncremental(files[0], 0);
    assert.equal(batch.turns.length, 1);
    assert.equal(batch.turns[0].textContent, "Child new turn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ClaudeTraceSource: filters observer dir, sidechain, noise types; pairs tool_use/tool_result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-claude-"));
  try {
    const observerDir = join(dir, "-Users-test--claude-mem-observer-sessions");
    const realDir = join(dir, "-Users-test-proj");
    mkdirSync(observerDir, { recursive: true });
    mkdirSync(realDir, { recursive: true });

    writeFileSync(join(observerDir, "obs.jsonl"), JSON.stringify({ type: "user", message: { content: "obs" } }) + "\n");
    const file = join(realDir, "c1.jsonl");
    const lines = [
      JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: "c-1" }),
      JSON.stringify({ type: "api-request-blob", sessionId: "c-1" }),
      JSON.stringify({ type: "atis-latch", sessionId: "c-1" }),
      JSON.stringify({ type: "user", isSidechain: true, uuid: "side", sessionId: "c-1", message: { role: "user", content: "sidechain" } }),
      JSON.stringify({ type: "user", isSidechain: false, uuid: "u1", sessionId: "c-1", cwd: "/Users/test/proj", timestamp: "2026-11-20T10:00:00Z", message: { role: "user", content: "Run tests" } }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        uuid: "a1",
        timestamp: "2026-11-20T10:00:02Z",
        message: {
          role: "assistant",
          model: "claude-opus",
          content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "npm test" } }],
          usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 5 },
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        uuid: "u2",
        timestamp: "2026-11-20T10:00:05Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: true, content: "Exit code 2\nTest failed" }],
        },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    const src = new ClaudeTraceSource({ projectsDir: dir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 1);
    assert.equal(files[0].filePath, file);

    const batch = await src.readIncremental(files[0], 0);
    assert.equal(batch.session.sessionId, "claude:c-1");
    assert.equal(batch.turns.length, 2); // u1 and a1 (u2 only had tool_result, no text)
    assert.equal(batch.invocations.length, 1);
    assert.equal(batch.invocations[0].toolName, "bash");
    assert.equal(batch.invocations[0].isError, 1);
    assert.equal(batch.invocations[0].exitCode, 2);
    assert.equal(
      batch.invocations[0].resultBytes,
      Buffer.byteLength("Exit code 2\nTest failed", "utf8"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CodexTraceSource: parses session_meta, event_msg, response_item function_call/output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-codex-"));
  try {
    const file = join(dir, "rollout-1.jsonl");
    const lines = [
      JSON.stringify({
        timestamp: "2026-11-20T10:00:00Z",
        type: "session_meta",
        payload: { id: "codex-99", cwd: "/Users/test/repo", git: { branch: "main" } },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T10:00:01Z",
        type: "event_msg",
        payload: { type: "user_message", message: "Check git status" },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T10:00:02Z",
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "npm run build" }),
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T10:00:04Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_1",
          output: JSON.stringify({ output: "Build succeeded", metadata: { exit_code: 0 } }),
        },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T10:00:05Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 40, cached_input_tokens: 10, output_tokens: 15 } },
        },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    const src = new CodexTraceSource({ sessionsDir: dir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 1);

    const batch = await src.readIncremental(files[0], 0);
    assert.equal(batch.session.sessionId, "codex:codex-99");
    assert.equal(batch.session.gitBranch, "main");
    assert.equal(batch.invocations.length, 1);
    assert.equal(batch.invocations[0].toolName, "bash");
    assert.equal(batch.invocations[0].rawCommand, "npm run build");
    assert.equal(batch.invocations[0].isError, 0);
    assert.equal(batch.invocations[0].exitCode, 0);
    assert.equal(
      batch.invocations[0].resultBytes,
      Buffer.byteLength("Build succeeded", "utf8"),
    );
    // OpenAI input_tokens (40) already includes cached_input_tokens (10) -> burn.input = 30
    assert.ok(
      batch.turns.some(
        (t) =>
          t.tokens.burn.input === 30 &&
          t.tokens.cache.read === 10 &&
          t.tokens.burn.output === 15,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CodexTraceSource: subtracts cached_input_tokens in total_token_usage delta and links thread_spawn & SQLite edges", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-codex-sub-"));
  try {
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const db = new DatabaseSync(join(dir, "state_5.sqlite"));
    db.exec(`CREATE TABLE thread_spawn_edges (child_thread_id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL)`);
    db.prepare(`INSERT INTO thread_spawn_edges (child_thread_id, parent_thread_id) VALUES (?, ?)`).run(
      "codex-child-db",
      "codex-parent-db",
    );
    db.close();

    // 1. Subagent via session_meta.source.subagent.thread_spawn + total_token_usage delta
    const metaSubFile = join(sessionsDir, "rollout-meta-sub.jsonl");
    writeFileSync(
      metaSubFile,
      [
        JSON.stringify({
          timestamp: "2026-12-01T10:00:00Z",
          type: "session_meta",
          payload: {
            id: "codex-child-meta",
            cwd: "/Users/test/repo",
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: "codex-root-1",
                  subagent_type: "explorer",
                },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-01T10:00:01Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "Turn 1" },
        }),
        JSON.stringify({
          timestamp: "2026-12-01T10:00:02Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } },
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-01T10:00:03Z",
          type: "event_msg",
          payload: { type: "agent_message", message: "Turn 2" },
        }),
        JSON.stringify({
          timestamp: "2026-12-01T10:00:04Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 180, cached_input_tokens: 100, output_tokens: 30 } },
          },
        }),
      ].join("\n") + "\n",
    );

    // 2. Subagent fallback via state_5.sqlite thread_spawn_edges
    const dbSubFile = join(sessionsDir, "rollout-db-sub.jsonl");
    writeFileSync(
      dbSubFile,
      [
        JSON.stringify({
          timestamp: "2026-12-01T10:05:00Z",
          type: "session_meta",
          payload: { id: "codex-child-db", cwd: "/Users/test/repo" },
        }),
        JSON.stringify({
          timestamp: "2026-12-01T10:05:01Z",
          type: "event_msg",
          payload: { type: "user_message", message: "Run sub check" },
        }),
      ].join("\n") + "\n",
    );

    const src = new CodexTraceSource({ sessionsDir, codexRoot: dir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 2);

    const metaEntry = files.find((f) => f.filePath === metaSubFile)!;
    const metaBatch = await src.readIncremental(metaEntry, 0);
    assert.equal(metaBatch.session.parentSessionId, "codex:codex-root-1");
    assert.equal(metaBatch.session.subagentType, "explorer");
    const usageTurns = metaBatch.turns.filter((t) => t.role === "assistant");
    assert.equal(usageTurns.length, 2);
    assert.equal(usageTurns[0]!.tokens.burn.input, 60);
    assert.equal(usageTurns[0]!.tokens.cache.read, 40);
    assert.equal(usageTurns[1]!.tokens.burn.input, 20);
    assert.equal(usageTurns[1]!.tokens.cache.read, 60);
    assert.equal(usageTurns[1]!.tokens.burn.output, 20);

    const dbEntry = files.find((f) => f.filePath === dbSubFile)!;
    const dbBatch = await src.readIncremental(dbEntry, 0);
    assert.equal(dbBatch.session.parentSessionId, "codex:codex-parent-db");
    assert.equal(dbBatch.session.subagentType, "subagent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiTraceSource + SqliteTraceStore: parses subagent-artifacts/*_meta.json into subagent_runs without polluting sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-pi-meta-"));
  try {
    const projDir = join(dir, "--Users-test-app--");
    const artifactsDir = join(projDir, "subagent-artifacts");
    mkdirSync(artifactsDir, { recursive: true });

    const sessionFile = join(projDir, "main.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", id: "pi-main-1", timestamp: "2026-12-01T10:00:00Z", cwd: "/Users/test/app" }),
        JSON.stringify({ type: "message", id: "u1", timestamp: "2026-12-01T10:00:01Z", message: { role: "user", content: [{ type: "text", text: "Analyze repo" }] } }),
      ].join("\n") + "\n",
    );

    const metaFile = join(artifactsDir, "run-abc_worker_meta.json");
    writeFileSync(
      metaFile,
      JSON.stringify({
        runId: "run-abc",
        parentSessionId: "pi-main-1",
        agent: "worker",
        model: "glm-5.3-flash",
        exitCode: 0,
        timestamp: 1796119210000,
        usage: {
          input: 1200,
          output: 340,
          cacheRead: 5000,
          cacheWrite: 100,
          cost: 0.015,
          turns: 8,
        },
      }),
    );

    const src = new PiTraceSource({ sessionsDirs: [dir] });
    const store = new SqliteTraceStore(":memory:");
    try {
      const syncUc = new SyncTraces([src], store);
      const res1 = await syncUc.execute({ lookbackDays: null });
      assert.equal(res1.totals.discoveredFiles, 2);
      assert.equal(res1.totals.syncedFiles, 2);

      // Must NOT insert a shell session for *_meta.json
      const sessions = store.listSessionsWithData();
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]!.session.sessionId, "pi:pi-main-1");

      const runs = store.listSubagentRuns({ parentSessionId: "pi:pi-main-1" });
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.runId, "run-abc");
      assert.equal(runs[0]!.agent, "worker");
      assert.equal(runs[0]!.model, "glm-5.3-flash");
      assert.equal(runs[0]!.tokens.burn.input, 1200);
      assert.equal(runs[0]!.tokens.burn.output, 340);
      assert.equal(runs[0]!.tokens.cache.read, 5000);
      assert.equal(runs[0]!.tokens.cache.write, 100);
      assert.equal(runs[0]!.cost, 0.015);
      assert.equal(runs[0]!.turns, 8);

      // Second sync skips both unchanged files cleanly
      const res2 = await syncUc.execute({ lookbackDays: null });
      assert.equal(res2.totals.skippedFiles, 2);
      assert.equal(store.listSubagentRuns().length, 1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ClaudeTraceSource: preserves parentSessionId, subagentType, compact_boundary turn, and resultBytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-claude-compact-"));
  try {
    const projDir = join(dir, "-Users-test-proj");
    const subDir = join(projDir, "parent-100", "subagents");
    mkdirSync(subDir, { recursive: true });

    const mainFile = join(projDir, "parent-100.jsonl");
    writeFileSync(
      mainFile,
      [
        JSON.stringify({
          type: "user",
          isSidechain: false,
          uuid: "u1",
          sessionId: "parent-100",
          cwd: "/Users/test/proj",
          timestamp: "2026-12-01T10:00:00Z",
          message: { role: "user", content: "Inspect logs" },
        }),
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          uuid: "cb1",
          sessionId: "parent-100",
          timestamp: "2026-12-01T10:01:00Z",
          compactMetadata: { preTokens: 85000 },
          content: "Conversation compacted",
        }),
      ].join("\n") + "\n",
    );

    const subFile = join(subDir, "agent-scout1.jsonl");
    writeFileSync(
      subFile,
      [
        JSON.stringify({
          type: "user",
          isSidechain: true,
          uuid: "su1",
          sessionId: "parent-100",
          agentType: "Explore",
          cwd: "/Users/test/proj",
          timestamp: "2026-12-01T10:02:00Z",
          message: { role: "user", content: "Find tests" },
        }),
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          uuid: "sa1",
          sessionId: "parent-100",
          timestamp: "2026-12-01T10:02:01Z",
          message: {
            role: "assistant",
            model: "claude-haiku",
            content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "/Users/test/proj/a.ts" } }],
          },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          uuid: "su2",
          sessionId: "parent-100",
          timestamp: "2026-12-01T10:02:02Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: false, content: "hello world" }],
          },
        }),
      ].join("\n") + "\n",
    );

    const src = new ClaudeTraceSource({ projectsDir: dir });
    const files = await src.discoverFiles();
    const mainBatch = await src.readIncremental(files.find((f) => f.filePath === mainFile)!, 0);
    const compactTurn = mainBatch.turns.find((t) => t.role === "compaction");
    assert.ok(compactTurn);
    assert.ok(compactTurn!.textContent?.includes("Conversation compacted"));
    assert.ok(compactTurn!.textContent?.includes("85000"));

    const subBatch = await src.readIncremental(files.find((f) => f.filePath === subFile)!, 0);
    assert.equal(subBatch.session.parentSessionId, "claude:parent-100");
    assert.equal(subBatch.session.subagentType, "Explore");
    assert.equal(subBatch.invocations[0]!.resultBytes, Buffer.byteLength("hello world", "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AntigravityTraceSource: extracts parentSessionId from conversation_summaries.db and records resultBytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-agy-"));
  try {
    const convLogs = join(dir, "brain", "conv-child", ".system_generated", "logs");
    mkdirSync(convLogs, { recursive: true });

    const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        agent_name TEXT
      )
    `);
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)`,
    ).run("conv-child", "Child task", '["file:///Users/test/repo"]', "conv-parent", "research");
    db.close();

    const transcript = join(convLogs, "transcript.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: "2026-12-01T10:00:00Z", content: "Inspect file" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T10:00:01Z",
          model: "gemini-2.5-pro",
          input_tokens: 100,
          output_tokens: 20,
          tool_calls: [{ id: "tc-1", name: "read_file", args: { Path: "/Users/test/repo/a.ts" } }],
        }),
        JSON.stringify({
          type: "TOOL_RESPONSE",
          step_index: 2,
          created_at: "2026-12-01T10:00:02Z",
          tool_call_id: "tc-1",
          content: "export const x = 1;",
        }),
      ].join("\n") + "\n",
    );

    const src = new AntigravityTraceSource({ rootDir: dir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 1);
    const batch = await src.readIncremental(files[0]!, 0);
    assert.equal(batch.session.sessionId, "antigravity:conv-child");
    assert.equal(batch.session.parentSessionId, "antigravity:conv-parent");
    assert.equal(batch.session.subagentType, "research");
    assert.equal(batch.invocations[0]!.resultBytes, Buffer.byteLength("export const x = 1;", "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DshTraceSource: discovers sessions, normalizes parentSessionId, subtracts prompt_cache_hit_tokens, pairs tools, and ignores missing dir or corrupt zst", async () => {
  const missingSrc = new DshTraceSource({ rootDir: "/tmp/nonexistent-dsh-dir-12345" });
  assert.deepEqual(await missingSrc.discoverFiles(), []);

  const dir = mkdtempSync(join(tmpdir(), "sf-dsh-"));
  try {
    const sessDir = join(dir, "proj-a", "dsh-child-1");
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, "session.jsonl");
    const lines = [
      JSON.stringify({
        type: "session/header",
        data: {
          id: "dsh-child-1",
          cwd: "/Users/test/repo",
          model: "deepseek-reasoner",
          parentSessionId: "dsh-root-0",
          agentPreset: "coder",
          createdAt: "2026-12-02T10:00:00Z",
        },
      }),
      JSON.stringify({
        type: "user/message",
        seq: 1,
        time: "2026-12-02T10:00:01Z",
        data: { prompt: "Run build and fix errors" },
      }),
      JSON.stringify({
        type: "tool/call",
        seq: 2,
        time: "2026-12-02T10:00:02Z",
        data: {
          callId: "call_dsh_1",
          name: "bash",
          input: { command: "npm run build" },
        },
      }),
      JSON.stringify({
        type: "tool/result",
        seq: 3,
        time: "2026-12-02T10:00:04Z",
        data: {
          callId: "call_dsh_1",
          isError: true,
          exitCode: 2,
          output: "Build error TS2304",
        },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 4,
        time: "2026-12-02T10:00:05Z",
        data: {
          text: "Found missing type.",
          usage: {
            prompt_tokens: 1500,
            prompt_cache_hit_tokens: 1000,
            completion_tokens: 200,
            reasoning_tokens: 80,
          },
        },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    // Corrupt .jsonl.zst should not throw during discoverFiles or readIncremental
    const zstFile = join(sessDir, "broken.jsonl.zst");
    writeFileSync(zstFile, Buffer.from("not-valid-zstd-payload"));

    const src = new DshTraceSource({ rootDir: dir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 2);

    const jsonlEntry = files.find((f) => f.filePath === file)!;
    const batch = await src.readIncremental(jsonlEntry, 0);
    assert.equal(batch.session.sessionId, "dsh:dsh-child-1");
    assert.equal(batch.session.cwd, "/Users/test/repo");
    assert.equal(batch.session.projectKey, "repo");
    assert.equal(batch.session.parentSessionId, "dsh:dsh-root-0");
    assert.equal(batch.session.subagentType, "coder");

    const userTurns = batch.turns.filter((t) => t.role === "user");
    const assistantTurns = batch.turns.filter((t) => t.role === "assistant");
    assert.equal(userTurns.length, 1);
    assert.equal(assistantTurns.length, 1);
    assert.equal(assistantTurns[0]!.textContent, "Found missing type.");
    assert.equal(assistantTurns[0]!.tokens.burn.input, 500);
    assert.equal(assistantTurns[0]!.tokens.cache.read, 1000);
    assert.equal(assistantTurns[0]!.tokens.burn.output, 200);
    assert.equal(assistantTurns[0]!.tokens.burn.reasoning, 80);

    assert.equal(batch.invocations.length, 1);
    assert.equal(batch.invocations[0]!.toolName, "bash");
    assert.equal(batch.invocations[0]!.isError, 1);
    assert.equal(batch.invocations[0]!.exitCode, 2);
    assert.equal(
      batch.invocations[0]!.resultBytes,
      Buffer.byteLength("Build error TS2304", "utf8"),
    );

    const zstEntry = files.find((f) => f.filePath === zstFile)!;
    const zstBatch = await src.readIncremental(zstEntry, 0);
    assert.equal(zstBatch.turns.length, 0);
    assert.equal(zstBatch.invocations.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CopilotTraceSource: parses session.start, user/assistant messages, tool execution, compaction, and ignores missing dir", async () => {
  const missingSrc = new CopilotTraceSource({ rootDir: "/tmp/nonexistent-copilot-dir-12345" });
  assert.deepEqual(await missingSrc.discoverFiles(), []);

  const dir = mkdtempSync(join(tmpdir(), "sf-copilot-"));
  try {
    const sessDir = join(dir, "cp-sess-42");
    mkdirSync(sessDir, { recursive: true });
    const file = join(sessDir, "events.jsonl");
    const lines = [
      JSON.stringify({
        type: "session.start",
        timestamp: "2026-12-03T09:00:00Z",
        data: {
          sessionId: "cp-sess-42",
          context: { cwd: "/Users/test/workspace", branch: "feat/x" },
          selectedModel: "claude-sonnet-4",
        },
      }),
      JSON.stringify({
        type: "user.message",
        timestamp: "2026-12-03T09:00:01Z",
        data: { content: "Check git diff and run tests" },
      }),
      JSON.stringify({
        type: "assistant.message",
        timestamp: "2026-12-03T09:00:02Z",
        data: {
          content: "Running tests now.",
          usage: { inputTokens: 300, outputTokens: 45, cacheReadTokens: 1200, cacheWriteTokens: 50 },
        },
      }),
      JSON.stringify({
        type: "tool.execution_start",
        timestamp: "2026-12-03T09:00:03Z",
        data: {
          toolCallId: "cp_tc_1",
          toolName: "bash",
          toolArgs: JSON.stringify({ command: "npm test" }),
        },
      }),
      JSON.stringify({
        type: "tool.execution_complete",
        timestamp: "2026-12-03T09:00:06Z",
        data: {
          toolCallId: "cp_tc_1",
          success: false,
          result: "1 failing test",
          exitCode: 1,
        },
      }),
      JSON.stringify({
        type: "session.compaction_complete",
        timestamp: "2026-12-03T09:01:00Z",
        data: {
          preTokens: 64000,
          summary: "Compacted earlier turns",
        },
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    const src = new CopilotTraceSource({ rootDir: dir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 1);

    const batch = await src.readIncremental(files[0]!, 0);
    assert.equal(batch.session.sessionId, "copilot:cp-sess-42");
    assert.equal(batch.session.cwd, "/Users/test/workspace");
    assert.equal(batch.session.projectKey, "workspace");
    assert.equal(batch.session.gitBranch, "feat/x");

    assert.equal(batch.turns.length, 3);
    assert.equal(batch.turns[0]!.role, "user");
    assert.equal(batch.turns[1]!.role, "assistant");
    assert.equal(batch.turns[1]!.model, "claude-sonnet-4");
    assert.equal(batch.turns[1]!.tokens.burn.input, 300);
    assert.equal(batch.turns[1]!.tokens.burn.output, 45);
    assert.equal(batch.turns[1]!.tokens.cache.read, 1200);
    assert.equal(batch.turns[1]!.tokens.cache.write, 50);
    assert.equal(batch.turns[2]!.role, "compaction");
    assert.ok(batch.turns[2]!.textContent?.includes("Compacted earlier turns"));
    assert.ok(batch.turns[2]!.textContent?.includes("64000"));

    assert.equal(batch.invocations.length, 1);
    assert.equal(batch.invocations[0]!.toolName, "bash");
    assert.equal(batch.invocations[0]!.rawCommand, "npm test");
    assert.equal(batch.invocations[0]!.isError, 1);
    assert.equal(batch.invocations[0]!.exitCode, 1);
    assert.equal(batch.invocations[0]!.durationMs, 3000);
    assert.equal(
      batch.invocations[0]!.resultBytes,
      Buffer.byteLength("1 failing test", "utf8"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
