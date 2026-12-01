import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commandPrefix,
  isTransientAgentSlip,
  normalizeTool,
  toCommandSkeleton,
  toErrorFingerprint,
} from "../index.js";

test("toCommandSkeleton: preserves extensions and strips volatile literals", () => {
  const raw =
    'codesign --force --deep --sign "Developer ID Application: Example Dev" /Users/dev/dist/SmartFlow.app';
  assert.equal(
    toCommandSkeleton(raw),
    "codesign --force --deep --sign <STR> <PATH:.app>",
  );

  assert.equal(
    toCommandSkeleton("hdiutil create -srcfolder /tmp/out/App.dmg /Users/a/b/c.plist"),
    "hdiutil create -srcfolder <PATH:.dmg> <PATH:.plist>",
  );
});

test("toCommandSkeleton: strips env prefixes, UUID, SHA, SemVer, timestamps, pipelines", () => {
  const raw =
    "FOO=secret123 git checkout 01a1cde9-e641-7546-bad8-d70f9b894de5 && npm version v1.2.3-beta.1 --date 2026-11-23 --ts 1795423781";
  assert.equal(
    toCommandSkeleton(raw),
    "FOO=<VAL> git checkout <HASH> && npm version <VER> --date <TS> --ts <TS>",
  );

  const shaCmd = "git show a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 | head -n 5";
  assert.equal(toCommandSkeleton(shaCmd), "git show <HASH> | head -n 5");
});

test("commandPrefix: extracts command + subcommand ignoring env, cd prelude & flags", () => {
  assert.equal(commandPrefix("FOO=<VAL> mvn compile -DdotGitDirectory=<PATH>"), "mvn compile");
  assert.equal(commandPrefix("codesign --force --sign <STR> <PATH:.app>"), "codesign");
  assert.equal(commandPrefix("cd <PATH> && python3 -c <STR>"), "python3");
  assert.equal(
    commandPrefix("python3 -m application.freeze_snapshots --flag"),
    "python3 -m application.freeze_snapshots",
  );
});

test("toCommandSkeleton: strips comment lines and heredoc bodies", () => {
  const raw = [
    "# comment line should be dropped",
    "cd /tmp/work && cat > /tmp/run.py <<'EOF'",
    "print('hello world')",
    "EOF",
    "python3 /tmp/run.py",
  ].join("\n");
  assert.equal(
    toCommandSkeleton(raw),
    "cd <PATH> && cat > <PATH:.py> <<EOF <HEREDOC> python3 <PATH:.py>",
  );
});

test("toErrorFingerprint: stable across volatile line numbers, paths, addresses", () => {
  const errA = [
    "Compiling src...",
    "ERROR: Cannot open /Users/alice/repo/src/main.ts:42:10 at 0x7fff1234abcd",
    "Exit code 1 at 2026-11-23T10:00:00Z",
  ].join("\n");
  const errB = [
    "Compiling src...",
    "ERROR: Cannot open /Users/bob/other/src/main.ts:99:1 at 0x7fff9999ef01",
    "Exit code 1 at 2026-11-24T12:30:00Z",
  ].join("\n");

  const fpA = toErrorFingerprint("bash", "tsc --noEmit", errA);
  const fpB = toErrorFingerprint("bash", "tsc --noEmit", errB);
  assert.equal(fpA.length, 12);
  assert.equal(fpA, fpB);

  const fpDifferent = toErrorFingerprint(
    "bash",
    "tsc --noEmit",
    "FATAL: Out of memory heap limit",
  );
  assert.notEqual(fpA, fpDifferent);
  assert.equal(toErrorFingerprint("bash", "tsc --noEmit", "   \n  "), "");
});

test("toErrorFingerprint: Python Traceback extracts tail exception and avoids head collision", () => {
  const tbKey = [
    "Traceback (most recent call last):",
    '  File "<string>", line 3, in <module>',
    "KeyError: 'missing_key'",
  ].join("\n");
  const tbVal = [
    "Traceback (most recent call last):",
    '  File "<string>", line 12, in <module>',
    "ValueError: invalid literal for int()",
  ].join("\n");

  const fpKey = toErrorFingerprint("bash", "python3 <PATH:.py>", tbKey);
  const fpVal = toErrorFingerprint("bash", "python3 <PATH:.py>", tbVal);
  assert.equal(fpKey.length, 12);
  assert.equal(fpVal.length, 12);
  assert.notEqual(fpKey, fpVal);
});

test("toErrorFingerprint: bare Exit code / (no output) returns empty string", () => {
  assert.equal(toErrorFingerprint("bash", "grep foo bar", "(no output)\nCommand exited with code 1"), "");
  assert.equal(toErrorFingerprint("bash", "test -f a", "Exit code 1"), "");
});

test("normalizeTool: maps multi-agent tool names into unified ActionKind", () => {
  assert.deepEqual(normalizeTool("Bash"), { toolName: "bash", actionKind: "exec" });
  assert.deepEqual(normalizeTool("exec_command"), { toolName: "bash", actionKind: "exec" });
  assert.deepEqual(normalizeTool("apply_patch"), { toolName: "edit", actionKind: "file_mutate" });
  assert.deepEqual(normalizeTool("Write"), { toolName: "write", actionKind: "file_mutate" });
  assert.deepEqual(normalizeTool("Read"), { toolName: "read", actionKind: "file_read" });
  assert.deepEqual(normalizeTool("Grep"), { toolName: "grep", actionKind: "search" });
  assert.deepEqual(normalizeTool("mcp__github__get_issue"), { toolName: "mcp", actionKind: "mcp" });
  assert.deepEqual(normalizeTool("Skill"), { toolName: "skill", actionKind: "skill" });
});

test("isTransientAgentSlip: filters local agent slips and keeps real engineering errors", () => {
  assert.equal(isTransientAgentSlip("edit", undefined, "Could not find the exact text", "file_mutate"), true);
  assert.equal(isTransientAgentSlip("read", undefined, "ENOENT: no such file", "file_read"), true);
  assert.equal(isTransientAgentSlip("subagent", undefined, "options.script replaces workflow", "other"), true);
  assert.equal(isTransientAgentSlip("contact_supervisor", undefined, "works only inside a subagent", "other"), true);
  assert.equal(isTransientAgentSlip("bash", "grep -rn foo src/", "Exit code 1", "exec"), true);
  assert.equal(isTransientAgentSlip("bash", "python3 -c 'print(1)'", "NameError: x", "exec"), true);
  assert.equal(
    isTransientAgentSlip("bash", "npm run deploy", "The user doesn't want to proceed", "exec"),
    true,
  );
  assert.equal(
    isTransientAgentSlip("bash", "bash x.sh", "The assistant message that issued this call has no text", "exec"),
    true,
  );

  // Real engineering / CLI errors MUST be kept
  assert.equal(
    isTransientAgentSlip("bash", "mvn compile", "ERROR: dotGitDirectory missing", "exec"),
    false,
  );
  assert.equal(
    isTransientAgentSlip("bash", "python3 .pi/skills/flow_save.py 123", "ValueError: missing block", "exec"),
    false,
  );
});
