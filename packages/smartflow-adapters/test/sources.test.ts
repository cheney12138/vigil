import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PiTraceSource } from "../sources/pi-source.js";
import { ClaudeTraceSource } from "../sources/claude-source.js";
import { CodexTraceSource } from "../sources/codex-source.js";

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
    assert.ok(batch.turns.some((t) => t.tokens.burn.input === 40 && t.tokens.cache.read === 10));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
