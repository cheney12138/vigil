import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ClaudeTraceSource } from "../sources/claude-source.js";
import { WorkBuddyTraceSource } from "../sources/workbuddy-source.js";

test("WorkBuddyTraceSource: discovers top-level & subagents, skips tool-results & rollback files, parses Claude-compatible & native WorkBuddy traces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-wb-"));
  try {
    const projectsDir = join(dir, "projects");
    const projDir = join(projectsDir, "-Users-test-proj");
    const subagentsDir = join(projDir, "wb-parent-1", "subagents");
    const toolResultsDir = join(projDir, "wb-parent-1", "tool-results");
    mkdirSync(subagentsDir, { recursive: true });
    mkdirSync(toolResultsDir, { recursive: true });

    // Should be ignored: *.file-rollback.ndjson and tool-results/*
    writeFileSync(join(projDir, "wb-parent-1.file-rollback.ndjson"), "{\"id\":\"rb1\"}\n");
    writeFileSync(join(toolResultsDir, "res.jsonl"), JSON.stringify({ type: "user", message: { content: "noise" } }) + "\n");

    // Top-level Claude-compatible session without cwd in JSONL (enriched via workbuddy.db)
    const db = new DatabaseSync(join(dir, "workbuddy.db"));
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, deleted_at TEXT)`);
    db.prepare(`INSERT INTO sessions (id, cwd, title) VALUES (?, ?, ?)`).run(
      "wb-parent-1",
      "/Users/test/proj",
      "Fix build pipeline",
    );
    db.close();

    const mainFile = join(projDir, "wb-parent-1.jsonl");
    const mainLines = [
      JSON.stringify({ type: "user", isSidechain: true, sessionId: "wb-parent-1", uuid: "side", message: { role: "user", content: "ignored inline sidechain" } }),
      JSON.stringify({ type: "user", isSidechain: false, sessionId: "wb-parent-1", uuid: "u1", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Run unit tests" } }),
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        sessionId: "wb-parent-1",
        uuid: "a1",
        timestamp: "2026-12-01T10:00:02Z",
        message: {
          role: "assistant",
          model: "claude-sonnet",
          content: [{ type: "tool_use", id: "tu_wb_1", name: "Bash", input: { command: "npm test" } }],
          usage: { input_tokens: 30, output_tokens: 15, cache_read_input_tokens: 100 },
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: false,
        sessionId: "wb-parent-1",
        uuid: "u2",
        timestamp: "2026-12-01T10:00:05Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_wb_1", is_error: true, content: "Exit code 1\nTest failed" }],
        },
      }),
    ];
    writeFileSync(mainFile, mainLines.join("\n") + "\n");

    // Subagent transcript with isSidechain: true and parent sessionId
    const subFile = join(subagentsDir, "agent-sub1.jsonl");
    const subLines = [
      JSON.stringify({ type: "user", isSidechain: true, sessionId: "wb-parent-1", cwd: "/Users/test/proj", uuid: "su1", timestamp: "2026-12-01T10:01:00Z", message: { role: "user", content: "Inspect failing test" } }),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        sessionId: "wb-parent-1",
        uuid: "sa1",
        timestamp: "2026-12-01T10:01:02Z",
        message: {
          role: "assistant",
          model: "claude-haiku",
          content: [{ type: "tool_use", id: "stu_1", name: "Read", input: { file_path: "/Users/test/proj/src/a.ts" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId: "wb-parent-1",
        uuid: "su2",
        timestamp: "2026-12-01T10:01:03Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "stu_1", is_error: false, content: "ok" }],
        },
      }),
    ];
    writeFileSync(subFile, subLines.join("\n") + "\n");

    const src = new WorkBuddyTraceSource({ rootDir: projectsDir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 2);
    assert.ok(files.every((f) => f.agent === "workbuddy"));
    assert.ok(files.some((f) => f.filePath === mainFile));
    assert.ok(files.some((f) => f.filePath === subFile));

    const mainEntry = files.find((f) => f.filePath === mainFile)!;
    const subEntry = files.find((f) => f.filePath === subFile)!;

    const mainBatch = await src.readIncremental(mainEntry, 0);
    assert.equal(mainBatch.session.agent, "workbuddy");
    assert.equal(mainBatch.session.sessionId, "workbuddy:wb-parent-1");
    assert.equal(mainBatch.session.cwd, "/Users/test/proj");
    assert.equal(mainBatch.turns.length, 2);
    assert.equal(mainBatch.invocations.length, 1);
    assert.equal(mainBatch.invocations[0]!.toolName, "bash");
    assert.equal(mainBatch.invocations[0]!.isError, 1);
    assert.equal(mainBatch.invocations[0]!.exitCode, 1);
    assert.equal(
      mainBatch.invocations[0]!.resultBytes,
      Buffer.byteLength("Exit code 1\nTest failed", "utf8"),
    );

    const subBatch = await src.readIncremental(subEntry, 0);
    assert.equal(subBatch.session.agent, "workbuddy");
    assert.equal(subBatch.session.sessionId, "workbuddy:wb-parent-1:agent-sub1");
    assert.equal(subBatch.session.parentSessionId, "workbuddy:wb-parent-1");
    assert.equal(subBatch.session.subagentType, "subagent");
    assert.notEqual(subBatch.session.sessionId, mainBatch.session.sessionId);
    assert.equal(subBatch.turns.length, 2);
    assert.equal(subBatch.invocations.length, 1);
    assert.equal(subBatch.invocations[0]!.toolName, "read");
    assert.equal(subBatch.invocations[0]!.isError, 0);
    assert.equal(subBatch.invocations[0]!.resultBytes, Buffer.byteLength("ok", "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkBuddyTraceSource: parses native WorkBuddy session-meta / message / function_call / function_call_result and supports incremental cursor resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-wb-native-"));
  try {
    const projDir = join(dir, "projects", "-repo-demo");
    mkdirSync(projDir, { recursive: true });
    const file = join(projDir, "wb-native-1.jsonl");
    const part1 = [
      JSON.stringify({ type: "session-meta", id: "wb-native-1", cwd: "/repo/demo", timestamp: "2026-12-02T09:00:00Z" }),
      JSON.stringify({ type: "message", role: "user", timestamp: "2026-12-02T09:00:01Z", content: [{ type: "input_text", text: "<system-reminder>x</system-reminder>\nBuild project" }] }),
      JSON.stringify({ type: "function_call", callId: "fc_1", name: "Bash", timestamp: "2026-12-02T09:00:02Z", arguments: JSON.stringify({ command: "npm run build" }) }),
    ].join("\n") + "\n";
    writeFileSync(file, part1);

    const src = new WorkBuddyTraceSource({ rootDir: join(dir, "projects") });
    const files1 = await src.discoverFiles();
    assert.equal(files1.length, 1);

    const b1 = await src.readIncremental(files1[0]!, 0);
    assert.equal(b1.session.sessionId, "workbuddy:wb-native-1");
    assert.equal(b1.turns.filter((t) => t.role === "user")[0]?.textContent, "Build project");
    assert.equal(b1.invocations.length, 1);
    assert.equal(b1.invocations[0]!.isError, -1);

    const part2 = [
      JSON.stringify({ type: "function_call_result", callId: "fc_1", timestamp: "2026-12-02T09:00:04Z", output: "Build ok" }),
      JSON.stringify({ type: "message", role: "assistant", status: "completed", timestamp: "2026-12-02T09:00:05Z", providerData: { model: "glm-5", usage: { input_tokens: 100, output_tokens: 25 } }, content: [{ type: "output_text", text: "Done." }] }),
    ].join("\n") + "\n";
    writeFileSync(file, part1 + part2);

    const files2 = await src.discoverFiles();
    const b2 = await src.readIncremental(files2[0]!, b1.newByteOffset, {
      sessionId: b1.session.sessionId,
      nextTurnSeq: b1.turns.length,
      nextInvocationSeq: b1.invocations.length,
      cwd: b1.session.cwd,
      projectKey: b1.session.projectKey,
    });
    assert.equal(b2.pendingResults.length, 1);
    assert.equal(b2.pendingResults[0]!.toolCallId, "fc_1");
    assert.equal(b2.pendingResults[0]!.isError, false);
    assert.equal(b2.pendingResults[0]!.resultBytes, Buffer.byteLength("Build ok", "utf8"));
    assert.equal(b2.turns.length, 1);
    assert.equal(b2.turns[0]!.model, "glm-5");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ClaudeTraceSource: preserves subagents/agent-*.jsonl with isSidechain: true without colliding with parent sessionId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-claude-sub-"));
  try {
    const projDir = join(dir, "-Users-test-proj");
    const subDir = join(projDir, "parent-uuid", "subagents");
    const toolResultsDir = join(projDir, "parent-uuid", "tool-results");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(toolResultsDir, { recursive: true });

    writeFileSync(join(toolResultsDir, "ignored.jsonl"), JSON.stringify({ type: "user", message: { content: "x" } }) + "\n");

    const parentFile = join(projDir, "parent-uuid.jsonl");
    writeFileSync(
      parentFile,
      [
        JSON.stringify({ type: "user", isSidechain: true, sessionId: "parent-uuid", uuid: "inline-side", message: { role: "user", content: "skip inline sidechain" } }),
        JSON.stringify({ type: "user", isSidechain: false, sessionId: "parent-uuid", uuid: "u1", cwd: "/Users/test/proj", timestamp: "2026-12-01T12:00:00Z", message: { role: "user", content: "Main prompt" } }),
      ].join("\n") + "\n",
    );

    const subFile = join(subDir, "agent-helper99.jsonl");
    writeFileSync(
      subFile,
      [
        JSON.stringify({ type: "user", isSidechain: true, sessionId: "parent-uuid", cwd: "/Users/test/proj", uuid: "su1", timestamp: "2026-12-01T12:00:10Z", message: { role: "user", content: "Subagent prompt" } }),
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          sessionId: "parent-uuid",
          uuid: "sa1",
          timestamp: "2026-12-01T12:00:12Z",
          message: {
            role: "assistant",
            model: "claude-haiku",
            content: [{ type: "tool_use", id: "tu_sub", name: "Grep", input: { pattern: "foo" } }],
          },
        }),
        JSON.stringify({
          type: "user",
          isSidechain: true,
          sessionId: "parent-uuid",
          uuid: "su2",
          timestamp: "2026-12-01T12:00:13Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu_sub", is_error: false, content: "found" }],
          },
        }),
      ].join("\n") + "\n",
    );

    const src = new ClaudeTraceSource({ projectsDir: dir });
    const files = await src.discoverFiles();
    assert.equal(files.length, 2);

    const parentEntry = files.find((f) => f.filePath === parentFile)!;
    const subEntry = files.find((f) => f.filePath === subFile)!;

    const parentBatch = await src.readIncremental(parentEntry, 0);
    assert.equal(parentBatch.session.sessionId, "claude:parent-uuid");
    assert.equal(parentBatch.turns.length, 1);

    const subBatch = await src.readIncremental(subEntry, 0);
    assert.equal(subBatch.session.sessionId, "claude:parent-uuid:agent-helper99");
    assert.notEqual(subBatch.session.sessionId, parentBatch.session.sessionId);
    assert.equal(subBatch.turns.length, 2);
    assert.equal(subBatch.invocations.length, 1);
    assert.equal(subBatch.invocations[0]!.toolName, "grep");
    assert.equal(subBatch.invocations[0]!.isError, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
