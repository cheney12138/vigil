import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyTokenAmount,
  isExplorationOnlyCommand,
  isSideEffectOrUnsafeWorkflowStep,
  mineCorrections,
  mineTraps,
  mineWorkflows,
  toCommandSkeleton,
  toErrorFingerprint,
  type ToolInvocation,
  type TraceSession,
  type TraceTurn,
} from "../index.js";

const makeSession = (id: string, projectKey = "demo"): TraceSession => ({
  sessionId: id,
  agent: "pi",
  filePath: `/tmp/${id}.jsonl`,
  projectKey,
  startedAt: 1_700_000_000_000,
  lastActiveAt: 1_700_000_100_000,
  turnCount: 0,
  tokens: emptyTokenAmount(),
});

const makeExec = (
  sessionId: string,
  seq: number,
  ts: number,
  rawCommand: string,
  isError: number,
  errorText?: string,
): ToolInvocation => {
  const skel = toCommandSkeleton(rawCommand);
  return {
    invocationId: `${sessionId}:call_${seq}`,
    sessionId,
    turnId: `${sessionId}:t_${seq}`,
    seq,
    timestamp: ts,
    toolName: "bash",
    rawToolName: "bash",
    actionKind: "exec",
    rawCommand,
    cmdSkeleton: skel,
    isError,
    errorSnippet: errorText,
    errorFingerprint:
      isError === 1 && errorText ? toErrorFingerprint("bash", skel, errorText) : undefined,
  };
};

const makeMutate = (
  sessionId: string,
  seq: number,
  ts: number,
  target: string,
  turnId?: string,
): ToolInvocation => ({
  invocationId: `${sessionId}:call_${seq}`,
  sessionId,
  turnId: turnId ?? `${sessionId}:t_${seq}`,
  seq,
  timestamp: ts,
  toolName: "edit",
  rawToolName: "edit",
  actionKind: "file_mutate",
  primaryTarget: target,
  isError: 0,
});

test("mineTraps positive: Act1 error -> Act2 file_mutate -> Act3 pass", () => {
  const s = makeSession("pi:s1");
  const t0 = 1_700_000_000_000;
  const invs = [
    makeExec(s.sessionId, 1, t0, "npm test", 1, "ERROR: TypeError in foo.ts:10"),
    makeMutate(s.sessionId, 2, t0 + 10_000, "/repo/src/foo.ts"),
    makeExec(s.sessionId, 3, t0 + 20_000, "npm test", 0),
  ];
  const traps = mineTraps([{ session: s, invocations: invs }]);
  assert.equal(traps.length, 1);
  assert.equal(traps[0].signalType, "trap");
  assert.deepEqual(traps[0].evidenceIds, ["pi:s1:call_1", "pi:s1:call_2", "pi:s1:call_3"]);
  assert.equal((traps[0].payload as Record<string, unknown>).hasFileMutate, true);
});

test("mineTraps positive: Act1 error -> Act2/3 command arg change -> pass", () => {
  const s = makeSession("pi:s2");
  const t0 = 1_700_000_000_000;
  const invs = [
    makeExec(s.sessionId, 1, t0, "mvn compile", 1, "ERROR: .git directory not found"),
    makeExec(
      s.sessionId,
      2,
      t0 + 15_000,
      "mvn compile -DdotGitDirectory=/Users/a/repo/.git",
      0,
    ),
  ];
  const traps = mineTraps([{ session: s, invocations: invs }]);
  assert.equal(traps.length, 1);
  assert.equal((traps[0].payload as Record<string, unknown>).cmdChanged, true);
});

test("mineTraps negative: transient flake (no file edit, identical retry) is discarded", () => {
  const s = makeSession("pi:s3");
  const t0 = 1_700_000_000_000;
  const invs = [
    makeExec(s.sessionId, 1, t0, "curl https://example.com/health", 1, "ERROR: ETIMEDOUT"),
    makeExec(s.sessionId, 2, t0 + 5_000, "curl https://example.com/health", 0),
  ];
  const traps = mineTraps([{ session: s, invocations: invs }]);
  assert.equal(traps.length, 0);
});

test("mineTraps negative: cd prelude + exploration commands (grep/ls) are ignored", () => {
  const s = makeSession("pi:s3b");
  const t0 = 1_700_000_000_000;
  const invs = [
    makeExec(s.sessionId, 1, t0, "cd /repo && grep -rn foo src/", 1, "Exit code 1"),
    makeExec(s.sessionId, 2, t0 + 5_000, "cd /repo && ls -la src/", 0),
  ];
  const traps = mineTraps([{ session: s, invocations: invs }]);
  assert.equal(traps.length, 0);
});

test("mineTraps negative: outside 15m / 12-step window is discarded", () => {
  const s = makeSession("pi:s4");
  const t0 = 1_700_000_000_000;
  const invs = [
    makeExec(s.sessionId, 1, t0, "npm run build", 1, "ERROR: build failed"),
    makeMutate(s.sessionId, 2, t0 + 10_000, "/repo/a.ts"),
    makeExec(s.sessionId, 3, t0 + 20 * 60_000, "npm run build", 0),
  ];
  const traps = mineTraps([{ session: s, invocations: invs }]);
  assert.equal(traps.length, 0);
});

test("mineWorkflows: extracts cross-session >=3-step workflow and denoises exploration", () => {
  const s1 = makeSession("pi:w1", "mac-kit");
  const s2 = makeSession("pi:w2", "mac-kit");
  const t0 = 1_700_000_000_000;

  const invs1 = [
    makeExec(s1.sessionId, 1, t0, "ls -la", 0), // exploration noise
    makeExec(s1.sessionId, 2, t0 + 1_000, "swift build -c release", 0),
    makeExec(s1.sessionId, 3, t0 + 2_000, "git status", 0), // exploration noise
    makeExec(
      s1.sessionId,
      4,
      t0 + 3_000,
      'codesign --force --sign "Developer ID Application: Alice" /Users/a/SmartFlow.app',
      0,
    ),
    makeExec(s1.sessionId, 5, t0 + 4_000, "hdiutil create /Users/a/SmartFlow.dmg", 0),
  ];

  const invs2 = [
    makeExec(s2.sessionId, 1, t0 + 100_000, "swift build -c release", 0),
    makeExec(s2.sessionId, 2, t0 + 102_000, "swift build -c release", 0), // adjacent dup
    makeExec(
      s2.sessionId,
      3,
      t0 + 105_000,
      'codesign --force --sign "Developer ID Application: Bob" /Users/b/SmartFlow.app',
      0,
    ),
    makeExec(s2.sessionId, 4, t0 + 108_000, "hdiutil create /Users/b/SmartFlow.dmg", 0),
  ];

  const wf = mineWorkflows([
    { session: s1, invocations: invs1 },
    { session: s2, invocations: invs2 },
  ]);
  assert.equal(wf.length, 2); // 1 per distinct session with same fingerprint
  assert.equal(wf[0].fingerprint, wf[1].fingerprint);
  assert.equal((wf[0].payload as Record<string, unknown>).stepCount, 3);
  assert.deepEqual((wf[0].payload as Record<string, unknown>).skeletons, [
    "swift build -c release",
    "codesign --force --sign <STR> <PATH:.app>",
    "hdiutil create <PATH:.dmg>",
  ]);
});

test("mineCorrections: Stage 1 catches keyword corrections and same-file rework", () => {
  const s = makeSession("claude:c1");
  const t0 = 1_700_000_000_000;
  const turn = (
    id: string,
    seq: number,
    role: TraceTurn["role"],
    textContent: string,
  ): TraceTurn => ({
    turnId: `${s.sessionId}:${id}`,
    sessionId: s.sessionId,
    seq,
    role,
    timestamp: t0 + seq * 1_000,
    textContent,
    tokens: emptyTokenAmount(),
  });

  const turns: TraceTurn[] = [
    turn("t1", 1, "assistant", "Edited config.ts using axios."),
    turn("t2", 2, "user", "不对，不要用 axios，一律改成原生 fetch。"),
    turn("t3", 3, "assistant", "Switched to native fetch in config.ts."),
    turn("t4", 4, "user", "把颜色调浅一点"),
    turn("t5", 5, "assistant", "Updated button color in styles.css."),
    turn("t6", 6, "user", "<system-reminder>ignored</system-reminder>"),
    turn("t7", 7, "user", "a".repeat(250)), // too long
  ];

  const invs: ToolInvocation[] = [
    makeMutate(s.sessionId, 1, t0 + 1_100, "/repo/config.ts", `${s.sessionId}:t1`),
    makeMutate(s.sessionId, 2, t0 + 3_100, "/repo/config.ts", `${s.sessionId}:t3`),
    makeMutate(s.sessionId, 3, t0 + 5_100, "/repo/styles.css", `${s.sessionId}:t5`),
  ];

  const corrs = mineCorrections([{ session: s, turns, invocations: invs }]);
  assert.equal(corrs.length, 1);
  assert.equal(corrs[0].signalType, "correction");
  assert.equal((corrs[0].payload as Record<string, unknown>).isRework, true);
  assert.deepEqual((corrs[0].payload as Record<string, unknown>).reworkedFiles, [
    "/repo/config.ts",
  ]);
});

test("isExplorationOnlyCommand: filters H=/path ; sed -n / awk / jq / sleep, keeps sed -i", () => {
  assert.equal(isExplorationOnlyCommand("H=/Users/a/repo ; sed -n '110,160p' $H/Foo.java"), true);
  assert.equal(isExplorationOnlyCommand("cat data.json | jq '.items' | sort | uniq"), true);
  assert.equal(isExplorationOnlyCommand("sleep 2"), true);
  assert.equal(isExplorationOnlyCommand("sed -i '' 's/a/b/g' foo.ts"), false);
});

test("mineTraps: filters user rejections and unnamed inline scripts, keeps named python scripts", () => {
  const s = makeSession("pi:s-filter");
  const t0 = 1_700_000_000_000;
  const invs = [
    // User rejection -> must be ignored
    makeExec(s.sessionId, 1, t0, "npm run deploy", 1, "The user doesn't want to proceed with this tool use."),
    makeMutate(s.sessionId, 2, t0 + 1_000, "/repo/a.ts"),
    makeExec(s.sessionId, 3, t0 + 2_000, "npm run deploy", 0),
    // Unnamed inline python3 -c -> must be ignored
    makeExec(s.sessionId, 4, t0 + 10_000, "python3 -c 'import sys; print(x)'", 1, "NameError: name 'x' is not defined"),
    makeExec(s.sessionId, 5, t0 + 11_000, "python3 -c 'import sys; print(1)'", 0),
    // Named script -> MUST be captured
    makeExec(s.sessionId, 6, t0 + 20_000, "python3 .pi/skills/flow_save.py --draft", 1, "ValueError: missing --id"),
    makeExec(s.sessionId, 7, t0 + 25_000, "python3 .pi/skills/flow_save.py --draft --id 123", 0),
  ];

  const traps = mineTraps([{ session: s, invocations: invs }]);
  assert.equal(traps.length, 1);
  assert.ok(String((traps[0].payload as Record<string, unknown>).cmdPrefix).includes("flow_save.py"));
});

test("mineWorkflows: splits && chains, drops pure read-only chains, prunes overlapping variants", () => {
  const s1 = makeSession("pi:chain1", "screenshot");
  const s2 = makeSession("pi:chain2", "screenshot");
  const s3 = makeSession("pi:ro1", "readonly-proj");
  const s4 = makeSession("pi:ro2", "readonly-proj");
  const t0 = 1_700_000_000_000;

  const chained1 = [
    makeExec(
      s1.sessionId,
      1,
      t0,
      'cd /Users/a/screenshot && xcodebuild -scheme App build && rsync -av build/App.app /Applications/ && codesign --force --sign "Developer ID Application: Alice" /Applications/App.app && open /Applications/App.app',
      0,
    ),
  ];
  const chained2 = [
    makeExec(
      s2.sessionId,
      1,
      t0 + 10_000,
      'cd /Users/b/screenshot && xcodebuild -scheme App build && rsync -av build/App.app /Applications/ && codesign --force --sign "Developer ID Application: Bob" /Applications/App.app && open /Applications/App.app',
      0,
    ),
  ];

  // Pure read-only query chain across 2 sessions -> must NOT be promoted to L2 Skill
  const ro1 = [
    makeExec(s3.sessionId, 1, t0, "multica issue get 01a1cde9-e641-7546-bad8-d70f9b894de5 --output json", 0),
    makeExec(s3.sessionId, 2, t0 + 1_000, "multica issue metadata list 01a1cde9-e641-7546-bad8-d70f9b894de5 --output json", 0),
    makeExec(s3.sessionId, 3, t0 + 2_000, "multica issue comment list 01a1cde9-e641-7546-bad8-d70f9b894de5 --output json", 0),
  ];
  const ro2 = [
    makeExec(s4.sessionId, 1, t0 + 5_000, "multica issue get 01a1cde9-e641-7546-bad8-d70f9b894de6 --output json", 0),
    makeExec(s4.sessionId, 2, t0 + 6_000, "multica issue metadata list 01a1cde9-e641-7546-bad8-d70f9b894de6 --output json", 0),
    makeExec(s4.sessionId, 3, t0 + 7_000, "multica issue comment list 01a1cde9-e641-7546-bad8-d70f9b894de6 --output json", 0),
  ];

  const wfs = mineWorkflows([
    { session: s1, invocations: chained1 },
    { session: s2, invocations: chained2 },
    { session: s3, invocations: ro1 },
    { session: s4, invocations: ro2 },
  ]);

  // Only the 4-step screenshot build/sign workflow should survive (overlap-pruned to 1 fingerprint across 2 sessions)
  const uniqueFps = new Set(wfs.map((w) => w.fingerprint));
  assert.equal(uniqueFps.size, 1);
  assert.equal(wfs[0].projectKey, "screenshot");
  assert.equal((wfs[0].payload as Record<string, unknown>).stepCount, 4);
});

test("mineWorkflows: does not split CSS semicolons or for..do..done loops into pseudo-steps", () => {
  const s1 = makeSession("pi:lex1", "css-proj");
  const s2 = makeSession("pi:lex2", "css-proj");
  const t0 = 1_700_000_000_000;

  const cssAndLoop1 = [
    makeExec(s1.sessionId, 1, t0, "node -e 'const s = \"display:flex; align-items:center; justify-content:center\"'", 0),
    makeExec(s1.sessionId, 2, t0 + 1_000, "for f in src/*.js; do cp $f dist/; node --check dist/a.js; done", 0),
  ];
  const cssAndLoop2 = [
    makeExec(s2.sessionId, 1, t0 + 10_000, "node -e 'const s = \"display:flex; align-items:center; justify-content:center\"'", 0),
    makeExec(s2.sessionId, 2, t0 + 11_000, "for f in src/*.js; do cp $f dist/; node --check dist/a.js; done", 0),
  ];

  const wfs = mineWorkflows([
    { session: s1, invocations: cssAndLoop1 },
    { session: s2, invocations: cssAndLoop2 },
  ]);
  assert.equal(wfs.length, 0);
});

test("mineCorrections: filters [Your previous response...] and [system ...] injections", () => {
  const s = makeSession("pi:corr-filter");
  const t0 = 1_700_000_000_000;
  const turns: TraceTurn[] = [
    {
      turnId: `${s.sessionId}:a1`,
      sessionId: s.sessionId,
      seq: 1,
      role: "assistant",
      timestamp: t0,
      textContent: "done",
      tokens: emptyTokenAmount(),
    },
    {
      turnId: `${s.sessionId}:u1`,
      sessionId: s.sessionId,
      seq: 2,
      role: "user",
      timestamp: t0 + 1_000,
      textContent: "[Your previous response had no visible output; please continue instead.]",
      tokens: emptyTokenAmount(),
    },
  ];
  const corrs = mineCorrections([{ session: s, turns, invocations: [] }]);
  assert.equal(corrs.length, 0);
});

test("isSideEffectOrUnsafeWorkflowStep: blocks unsafe git, destructive sys, external release, and ephemeral scripts", () => {
  const blocked = [
    "git add .",
    "git -C /repo commit -m 'save'",
    "git push origin main",
    "git reset --hard HEAD~1",
    "git rebase main",
    "git checkout -b feat/test",
    "git switch -c feat/test",
    "git clean -fd",
    "git tag v1.0.0",
    "git merge main",
    "git cherry-pick abc123",
    "rm -rf ./dist",
    "rm -fr build",
    "rm --recursive --force dist",
    "rm -rf /tmp/../etc",
    "sudo npm run build",
    "mkfs.ext4 /dev/sdb1",
    "dd if=/dev/zero of=/tmp/img",
    "kill -9 12345",
    "pkill -9 node",
    "mcak release 0.1.6",
    "npm publish",
    "pnpm publish",
    "yarn publish",
    "gh release create v0.1.6",
    "docker push ghcr.io/org/app:latest",
    "kubectl apply -f k8s.yaml",
    "kubectl delete pod demo",
    "terraform apply -auto-approve",
    "terraform destroy",
    "helm upgrade my-app ./chart",
    "helm install my-app ./chart",
    "bash /tmp/check.sh",
    "bash /var/folders/aa/bb/run.sh",
    "cat <<EOF > out.txt",
    "python3 -c 'print(1)'",
    "node -e 'console.log(1)'",
  ];
  for (const cmd of blocked) {
    assert.equal(
      isSideEffectOrUnsafeWorkflowStep(cmd, toCommandSkeleton(cmd)),
      true,
      `expected blocked: ${cmd}`,
    );
  }

  const allowed = [
    "npm run typecheck",
    "npx vitest run",
    "swift test",
    "mcak dev --no-restart",
    "kubectl get pods",
    "git status",
    "python3 scripts/verify.py",
    "node probes/check.mjs",
  ];
  for (const cmd of allowed) {
    assert.equal(
      isSideEffectOrUnsafeWorkflowStep(cmd, toCommandSkeleton(cmd)),
      false,
      `expected allowed: ${cmd}`,
    );
  }
});

test("mineWorkflows: extracts pure 2-step cross-session workflow", () => {
  const s1 = makeSession("pi:two1", "vigil");
  const s2 = makeSession("pi:two2", "vigil");
  const t0 = 1_700_000_000_000;

  const invs1 = [
    makeExec(s1.sessionId, 1, t0, "npm run typecheck", 0),
    makeExec(s1.sessionId, 2, t0 + 2_000, "npx vitest run", 0),
  ];
  const invs2 = [
    makeExec(s2.sessionId, 1, t0 + 60_000, "npm run typecheck", 0),
    makeExec(s2.sessionId, 2, t0 + 63_000, "npx vitest run", 0),
  ];

  const wf = mineWorkflows([
    { session: s1, invocations: invs1 },
    { session: s2, invocations: invs2 },
  ]);
  assert.equal(wf.length, 2);
  assert.equal(wf[0].fingerprint, wf[1].fingerprint);
  assert.equal((wf[0].payload as Record<string, unknown>).stepCount, 2);
  assert.deepEqual((wf[0].payload as Record<string, unknown>).skeletons, [
    "npm run typecheck",
    "npx vitest run",
  ]);
});

test("mineWorkflows: preserves clean 2-step prefix before git commit/push and prevents cross-barrier stitching", () => {
  const s1 = makeSession("pi:bar1", "barrier-proj");
  const s2 = makeSession("pi:bar2", "barrier-proj");
  const s3 = makeSession("pi:stitch1", "stitch-proj");
  const s4 = makeSession("pi:stitch2", "stitch-proj");
  const t0 = 1_700_000_000_000;

  // Clean 2-step workflow followed by git add / commit / push -> must keep npm run build -> npm test
  const bar1 = [
    makeExec(s1.sessionId, 1, t0, "npm run build", 0),
    makeExec(s1.sessionId, 2, t0 + 1_000, "npm test", 0),
    makeExec(s1.sessionId, 3, t0 + 2_000, "git add .", 0),
    makeExec(s1.sessionId, 4, t0 + 3_000, 'git commit -m "chore: save"', 0),
    makeExec(s1.sessionId, 5, t0 + 4_000, "git push origin main", 0),
  ];
  const bar2 = [
    makeExec(
      s2.sessionId,
      1,
      t0 + 20_000,
      'npm run build && npm test && git add . && git commit -m "feat: update" && git push',
      0,
    ),
  ];

  // Unrelated commands separated by git push -> barrier MUST prevent stitching npm run build -> npm run lint
  const stitch1 = [
    makeExec(s3.sessionId, 1, t0, "npm run build", 0),
    makeExec(s3.sessionId, 2, t0 + 1_000, "git push", 0),
    makeExec(s3.sessionId, 3, t0 + 2_000, "npm run lint", 0),
  ];
  const stitch2 = [
    makeExec(s4.sessionId, 1, t0 + 10_000, "npm run build", 0),
    makeExec(s4.sessionId, 2, t0 + 11_000, "git push", 0),
    makeExec(s4.sessionId, 3, t0 + 12_000, "npm run lint", 0),
  ];

  const wfs = mineWorkflows([
    { session: s1, invocations: bar1 },
    { session: s2, invocations: bar2 },
    { session: s3, invocations: stitch1 },
    { session: s4, invocations: stitch2 },
  ]);

  assert.equal(wfs.length, 2);
  assert.equal(wfs[0].projectKey, "barrier-proj");
  assert.equal((wfs[0].payload as Record<string, unknown>).stepCount, 2);
  assert.deepEqual((wfs[0].payload as Record<string, unknown>).skeletons, [
    "npm run build",
    "npm test",
  ]);
});
