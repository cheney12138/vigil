import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AuditHarnessEfficacy,
  DEFAULT_LLM_TURN_GAP_CAP_MS,
  DEFAULT_PARALLEL_OVERHEAD_PER_BRANCH_MS,
  analyzeEpisodeDag,
  classifyScaleBucket,
  compareHarnessCohorts,
  emptyTokenAmount,
  extractSessionEpisodes,
  fmtDuration,
  isContinuationOnlyUserPrompt,
  isExplicitCorrectionPrompt,
  type HarnessEpisode,
  type ToolInvocation,
  type TraceSession,
  type TraceStore,
  type TraceTurn,
} from "../index.js";

const T0 = 1_700_000_000_000;

function makeSession(
  sessionId: string,
  agent: TraceSession["agent"] = "claude",
  projectKey = "alpha",
): TraceSession {
  return {
    sessionId,
    agent,
    filePath: `/tmp/${sessionId}.jsonl`,
    projectKey,
    startedAt: T0,
    lastActiveAt: T0 + 600_000,
    turnCount: 4,
    tokens: emptyTokenAmount(),
  };
}

function makeTurn(
  sessionId: string,
  seq: number,
  role: TraceTurn["role"],
  textContent = "",
  opts: {
    input?: number;
    cacheRead?: number;
    cacheWrite?: number;
    output?: number;
    tsOffsetMs?: number;
  } = {},
): TraceTurn {
  return {
    turnId: `${sessionId}:turn_${seq}`,
    sessionId,
    seq,
    role,
    timestamp: T0 + (opts.tsOffsetMs ?? seq * 1_000),
    textContent,
    tokens: {
      burn: { input: opts.input ?? 0, output: opts.output ?? 0 },
      cache: { read: opts.cacheRead ?? 0, write: opts.cacheWrite ?? 0 },
    },
  };
}

function makeInv(
  sessionId: string,
  seq: number,
  overrides: Partial<ToolInvocation> = {},
): ToolInvocation {
  return {
    invocationId: `${sessionId}:inv_${seq}`,
    sessionId,
    turnId: overrides.turnId ?? `${sessionId}:turn_1`,
    seq,
    timestamp: T0 + seq * 1_000,
    toolName: "read",
    rawToolName: "read",
    actionKind: "file_read",
    isError: 0,
    ...overrides,
  };
}

test("1. Linear 40-step single-file iteration has k=1, speedup=1.0, isParallelizable=false", () => {
  const sid = "claude:linear40";
  const invs: ToolInvocation[] = [];
  let seq = 1;
  for (let round = 0; round < 10; round++) {
    invs.push(
      makeInv(sid, seq++, {
        toolName: "read",
        rawToolName: "read_file",
        actionKind: "file_read",
        primaryTarget: "/repo/src/engine.ts",
        durationMs: 200,
      }),
    );
    invs.push(
      makeInv(sid, seq++, {
        toolName: "edit",
        rawToolName: "edit_file",
        actionKind: "file_mutate",
        primaryTarget: "/repo/src/engine.ts",
        durationMs: 1_500,
      }),
    );
    invs.push(
      makeInv(sid, seq++, {
        toolName: "bash",
        rawToolName: "run_command",
        actionKind: "exec",
        rawCommand: "npm test",
        cmdSkeleton: "npm test",
        isError: round < 9 ? 1 : 0,
        durationMs: 2_000,
      }),
    );
    invs.push(
      makeInv(sid, seq++, {
        toolName: "grep",
        rawToolName: "grep",
        actionKind: "search",
        primaryTarget: "TypeError",
        durationMs: 150,
      }),
    );
  }
  assert.equal(invs.length, 40);

  const dag = analyzeEpisodeDag(invs);
  assert.deepEqual(dag.uniqueMutatedFiles, ["/repo/src/engine.ts"]);
  assert.equal(dag.parallelComponentCount, 1);
  assert.equal(dag.theoreticalSpeedup, 1.0);
  assert.equal(dag.isParallelizable, false);
  assert.equal(dag.serialDurationMs, dag.criticalPathDurationMs);
});

test("2. Three disjoint module edits before npm test barrier yields k=3 and accurate critical path", () => {
  const sid = "claude:disjoint3";
  const invs: ToolInvocation[] = [
    makeInv(sid, 1, {
      toolName: "read",
      rawToolName: "read_file",
      actionKind: "file_read",
      primaryTarget: "/repo/src/auth.ts",
      durationMs: 500,
    }),
    makeInv(sid, 2, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/auth.ts",
      durationMs: 2_500,
    }),
    makeInv(sid, 3, {
      toolName: "read",
      rawToolName: "read_file",
      actionKind: "file_read",
      primaryTarget: "/repo/src/billing.ts",
      durationMs: 500,
    }),
    makeInv(sid, 4, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/billing.ts",
      durationMs: 3_500,
    }),
    makeInv(sid, 5, {
      toolName: "edit",
      rawToolName: "write_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/metrics.ts",
      durationMs: 2_000,
    }),
    makeInv(sid, 6, {
      toolName: "bash",
      rawToolName: "run_command",
      actionKind: "exec",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      durationMs: 1_000,
    }),
  ];

  const dag = analyzeEpisodeDag(invs);
  assert.equal(dag.parallelComponentCount, 3);
  assert.deepEqual(dag.uniqueMutatedFiles, [
    "/repo/src/auth.ts",
    "/repo/src/billing.ts",
    "/repo/src/metrics.ts",
  ]);
  // Component durations: auth=3000, billing=4000, metrics=2000; verify=1000
  assert.equal(dag.verifyDurationMs, 1_000);
  assert.equal(dag.serialDurationMs, 10_000);
  assert.equal(dag.criticalPathDurationMs, 5_000);
  assert.equal(dag.theoreticalSpeedup, 2.0);
  assert.equal(dag.isParallelizable, true);
});

test("3. Cross-file RAW/WAR dependency merges two files into 1 component (k=2 instead of 3)", () => {
  const sid = "codex:coupled";
  const invs: ToolInvocation[] = [
    makeInv(sid, 1, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/types.ts",
      durationMs: 2_000,
    }),
    // read_slices reads BOTH types.ts and parser.ts, coupling types.ts <-> parser.ts
    makeInv(sid, 2, {
      toolName: "read",
      rawToolName: "mcp_agy-fast_fast_read_slices",
      actionKind: "file_read",
      argsJson: JSON.stringify({
        lineRanges: ["/repo/src/types.ts:1-40", "/repo/src/parser.ts:10-50"],
      }),
      durationMs: 500,
    }),
    makeInv(sid, 3, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/parser.ts",
      durationMs: 2_500,
    }),
    makeInv(sid, 4, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/ui.tsx",
      durationMs: 4_000,
    }),
    // Non-concrete search pattern should NOT falsely couple parser.ts and ui.tsx
    makeInv(sid, 5, {
      toolName: "grep",
      rawToolName: "grep_search",
      actionKind: "search",
      primaryTarget: "export interface|render",
      durationMs: 200,
    }),
  ];

  const dag = analyzeEpisodeDag(invs);
  assert.equal(dag.parallelComponentCount, 2);
  assert.deepEqual(dag.components[0]?.touchedFiles, [
    "/repo/src/parser.ts",
    "/repo/src/types.ts",
  ]);
  assert.deepEqual(dag.components[1]?.touchedFiles, ["/repo/src/ui.tsx"]);
  assert.equal(dag.serialDurationMs, 9_000);
  assert.equal(dag.criticalPathDurationMs, 5_000);
  assert.equal(dag.theoreticalSpeedup, 1.8);
  assert.equal(dag.isParallelizable, true);
});

test("4. Multi-file apply_edits argsJson extraction couples co-edited files and handles truncated JSON", () => {
  const sid = "antigravity:apply_edits";
  const invs: ToolInvocation[] = [
    makeInv(sid, 1, {
      toolName: "edit",
      rawToolName: "mcp_agy-fast_fast_apply_edits",
      actionKind: "file_mutate",
      primaryTarget: undefined,
      argsJson: JSON.stringify({
        edits: [
          { path: "src/a.ts", hunks: [{ target: "x", replacement: "y" }] },
          { path: "./src/b.ts", hunks: [{ target: "p", replacement: "q" }] },
        ],
      }),
      durationMs: 3_000,
    }),
    // Truncated argsJson simulating 4KB cap
    makeInv(sid, 2, {
      toolName: "edit",
      rawToolName: "mcp_agy-fast_fast_apply_edits",
      actionKind: "file_mutate",
      primaryTarget: undefined,
      argsJson: '{"edits":[{"path":"src/c.ts","hunks":[{"target":"long...',
      durationMs: 3_000,
    }),
  ];

  const dag = analyzeEpisodeDag(invs);
  assert.deepEqual(dag.uniqueMutatedFiles, ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.equal(dag.parallelComponentCount, 2);
  assert.equal(dag.theoreticalSpeedup, 2.0);
  assert.equal(dag.isParallelizable, true);
});

test("5. Already-parallelized episode (usedSubagent=true) is NOT flagged as missed parallelization", () => {
  const sid = "antigravity:subagent";
  const invs: ToolInvocation[] = [
    makeInv(sid, 1, {
      toolName: "subagent",
      rawToolName: "invoke_subagent",
      actionKind: "other",
      primaryTarget: "Worker A",
      durationMs: 500,
    }),
    makeInv(sid, 2, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/x.ts",
      durationMs: 3_000,
    }),
    makeInv(sid, 3, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/y.ts",
      durationMs: 3_000,
    }),
    makeInv(sid, 4, {
      toolName: "edit",
      rawToolName: "edit_file",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/z.ts",
      durationMs: 3_000,
    }),
  ];

  const dag = analyzeEpisodeDag(invs);
  assert.equal(dag.parallelComponentCount, 3);
  assert.equal(dag.theoreticalSpeedup, 3.0);
  assert.equal(dag.isParallelizable, false);
});

test("6. Read-only episode has k=0, isParallelizable=false, and is excluded from S/M/L buckets", () => {
  const session = makeSession("pi:readonly", "pi", "demo");
  const turns = [
    makeTurn(session.sessionId, 1, "user", "inspect codebase"),
    makeTurn(session.sessionId, 2, "assistant", "done", { input: 500, cacheRead: 200 }),
  ];
  const invs = [
    makeInv(session.sessionId, 1, {
      turnId: turns[1]!.turnId,
      actionKind: "file_read",
      primaryTarget: "/repo/README.md",
      durationMs: 400,
    }),
    makeInv(session.sessionId, 2, {
      turnId: turns[1]!.turnId,
      actionKind: "search",
      primaryTarget: "foo",
      durationMs: 300,
    }),
  ];

  const eps = extractSessionEpisodes(session, turns, invs);
  assert.equal(eps.length, 1);
  assert.equal(eps[0]!.dag.parallelComponentCount, 0);
  assert.equal(eps[0]!.dag.isParallelizable, false);
  assert.equal(classifyScaleBucket(eps[0]!.dag.uniqueMutatedFiles.length), null);

  const report = compareHarnessCohorts(eps);
  assert.equal(report.readOnlyEpisodes, 1);
  assert.equal(report.mutatingEpisodes, 0);
  assert.equal(report.matrix.length, 0);
});

test("7. extractSessionEpisodes computes plan, subagent, compaction, tokens, rework, and user correction", () => {
  const session = makeSession("claude:rich", "claude", "vigil");
  const t1 = makeTurn(session.sessionId, 1, "user", "Implement feature X", { tsOffsetMs: 0 });
  const t2 = makeTurn(session.sessionId, 2, "assistant", "Editing files", {
    input: 1_200,
    cacheRead: 3_000,
    cacheWrite: 800,
    tsOffsetMs: 2_000,
  });
  const t3 = makeTurn(session.sessionId, 3, "compaction", "compacted", { tsOffsetMs: 10_000 });
  const t4 = makeTurn(session.sessionId, 4, "user", "不对，不要用同步 IO，改成异步", {
    tsOffsetMs: 12_000,
  });
  const t5 = makeTurn(session.sessionId, 5, "assistant", "Fixing", {
    input: 600,
    cacheRead: 400,
    tsOffsetMs: 15_000,
  });

  const invs: ToolInvocation[] = [
    makeInv(session.sessionId, 1, {
      turnId: t2.turnId,
      toolName: "todowrite",
      rawToolName: "TodoWrite",
      actionKind: "other",
      timestamp: T0 + 2_500,
    }),
    makeInv(session.sessionId, 2, {
      turnId: t2.turnId,
      toolName: "edit",
      rawToolName: "edit",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/io.ts",
      timestamp: T0 + 3_000,
      durationMs: 2_000,
    }),
    makeInv(session.sessionId, 3, {
      turnId: t2.turnId,
      toolName: "bash",
      rawToolName: "bash",
      actionKind: "exec",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 1,
      errorFingerprint: "err_1",
      errorSnippet: "Error: test failed",
      timestamp: T0 + 5_000,
      durationMs: 1_500,
    }),
    makeInv(session.sessionId, 4, {
      turnId: t2.turnId,
      toolName: "edit",
      rawToolName: "edit",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/io.ts",
      timestamp: T0 + 7_000,
      durationMs: 2_000,
    }),
    // Episode 2 also touches io.ts (rework triggered by user correction)
    makeInv(session.sessionId, 5, {
      turnId: t5.turnId,
      toolName: "edit",
      rawToolName: "edit",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/io.ts",
      timestamp: T0 + 13_000,
      durationMs: 2_000,
    }),
  ];

  const eps = extractSessionEpisodes(session, [t1, t2, t3, t4, t5], invs);
  assert.equal(eps.length, 2);

  const ep1 = eps[0]!;
  assert.equal(ep1.usedPlanTool, true);
  assert.equal(ep1.usedSubagent, false);
  assert.equal(ep1.compactionCount, 1);
  assert.equal(ep1.totalInputTokens, 5_000);
  // netBurnTokens = burn.input (1_200) + burn.output (0) + cache.write (800) = 2_000（不含 cacheRead 3_000）
  assert.equal(ep1.netBurnTokens, 2_000);
  assert.equal(ep1.reworkCount, 1); // unclosed mutate->err->mutate cycle
  assert.equal(ep1.hasUserCorrection, true); // next user turn t4 is a correction
  assert.equal(ep1.durationMs, 10_000);

  const ep2 = eps[1]!;
  assert.equal(ep2.usedPlanTool, false);
  assert.equal(ep2.compactionCount, 0);
  assert.equal(ep2.totalInputTokens, 1_000);
  assert.equal(ep2.netBurnTokens, 600);
  assert.equal(ep2.reworkCount, 0);
});

test("8. Session with 0 user turns is handled as 1 episode when invocations exist", () => {
  const session = makeSession("pi:nouser", "pi", "demo");
  const turns = [makeTurn(session.sessionId, 1, "assistant", "auto run", { input: 300 })];
  const invs = [
    makeInv(session.sessionId, 1, {
      turnId: turns[0]!.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/a.ts",
      durationMs: 1_000,
    }),
  ];

  const eps = extractSessionEpisodes(session, turns, invs);
  assert.equal(eps.length, 1);
  assert.deepEqual(eps[0]!.dag.uniqueMutatedFiles, ["/repo/a.ts"]);
});

function makeSyntheticEpisode(overrides: {
  id: string;
  agent?: HarnessEpisode["agent"];
  projectKey?: string | null;
  files: string[];
  durationMs?: number;
  usedPlanTool?: boolean;
  usedSubagent?: boolean;
  compactionCount?: number;
  reworkCount?: number;
  hasUserCorrection?: boolean;
  verifiedPass?: boolean;
  parallelComponentCount?: number;
  theoreticalSpeedup?: number;
  isParallelizable?: boolean;
}): HarnessEpisode {
  const k = overrides.parallelComponentCount ?? 1;
  const speedup = overrides.theoreticalSpeedup ?? 1.0;
  const usedSubagent = overrides.usedSubagent ?? false;
  const isPar = overrides.isParallelizable ?? (k >= 2 && speedup >= 1.5 && !usedSubagent);
  const serial = overrides.durationMs ?? 10_000;
  const crit = speedup > 0 ? serial / speedup : serial;
  const parallelOverheadMs =
    k >= 2 ? (k - 1) * DEFAULT_PARALLEL_OVERHEAD_PER_BRANCH_MS : 0;
  const estimatedSavedMs =
    k <= 1 ? 0 : Math.max(0, serial - (crit + parallelOverheadMs));
  return {
    episodeId: overrides.id,
    sessionId: `sess:${overrides.id}`,
    agent: overrides.agent ?? "claude",
    projectKey: overrides.projectKey ?? "proj",
    startedAt: T0,
    endedAt: T0 + serial,
    durationMs: serial,
    usedPlanTool: overrides.usedPlanTool ?? false,
    usedSubagent,
    compactionCount: overrides.compactionCount ?? 0,
    totalInputTokens: 1_000,
    reworkCount: overrides.reworkCount ?? 0,
    hasUserCorrection: overrides.hasUserCorrection ?? false,
    verifiedPass: overrides.verifiedPass ?? false,
    dag: {
      uniqueMutatedFiles: overrides.files,
      parallelComponentCount: k,
      components: [],
      verifyDurationMs: 1_000,
      serialDurationMs: serial,
      criticalPathDurationMs: crit,
      parallelOverheadMs,
      estimatedSavedMs,
      theoreticalSpeedup: speedup,
      isParallelizable: isPar,
    },
  };
}

test("9. Scale bucketing S/M/L and silence gate (<5 samples emits 0 insights)", () => {
  assert.equal(classifyScaleBucket(0), null);
  assert.equal(classifyScaleBucket(1), "S");
  assert.equal(classifyScaleBucket(2), "S");
  assert.equal(classifyScaleBucket(3), "M");
  assert.equal(classifyScaleBucket(5), "M");
  assert.equal(classifyScaleBucket(6), "L");
  assert.equal(classifyScaleBucket(12), "L");

  // 4 parallelizable M-scale episodes (< minSamples=5) MUST emit 0 insights
  const eps: HarnessEpisode[] = [1, 2, 3, 4].map((i) =>
    makeSyntheticEpisode({
      id: `ep_${i}`,
      agent: "claude",
      files: ["a.ts", "b.ts", "c.ts"],
      parallelComponentCount: 3,
      theoreticalSpeedup: 2.2,
      reworkCount: 1,
    }),
  );

  const report = compareHarnessCohorts(eps, { minSamples: 5 });
  assert.equal(report.scaleCounts.M, 4);
  assert.equal(report.insights.length, 0);
  assert.ok(report.internalComparisons.every((c) => c.status === "insufficient_samples"));
  assert.ok(report.crossAgentComparisons.every((c) => c.status === "insufficient_samples"));
});

test("10. DAG-backed Parallel Opportunity insight emits with exact evidence when M/L>=5 & parallelizable>=3", () => {
  const eps: HarnessEpisode[] = [
    makeSyntheticEpisode({
      id: "p1",
      agent: "codex",
      files: ["a.ts", "b.ts", "c.ts"],
      parallelComponentCount: 3,
      theoreticalSpeedup: 2.4,
      reworkCount: 1,
      compactionCount: 1,
    }),
    makeSyntheticEpisode({
      id: "p2",
      agent: "codex",
      files: ["d.ts", "e.ts", "f.ts"],
      parallelComponentCount: 3,
      theoreticalSpeedup: 2.0,
      reworkCount: 0,
    }),
    makeSyntheticEpisode({
      id: "p3",
      agent: "codex",
      files: ["g.ts", "h.ts", "i.ts", "j.ts", "k.ts", "l.ts"], // L scale
      parallelComponentCount: 2,
      theoreticalSpeedup: 1.8,
      reworkCount: 1,
    }),
    makeSyntheticEpisode({
      id: "s1",
      agent: "codex",
      files: ["m.ts", "n.ts", "o.ts"],
      parallelComponentCount: 1,
      theoreticalSpeedup: 1.0,
    }),
    makeSyntheticEpisode({
      id: "s2",
      agent: "codex",
      files: ["p.ts", "q.ts", "r.ts"],
      parallelComponentCount: 1,
      theoreticalSpeedup: 1.0,
    }),
  ];

  const report = compareHarnessCohorts(eps, { minSamples: 5 });
  const parInsight = report.insights.find((ins) => ins.kind === "parallel_opportunity");
  assert.ok(parInsight);
  assert.equal(parInsight.agent, "codex");
  assert.equal(parInsight.scale, "M/L");
  assert.equal(parInsight.evidence.sampleCount, 5);
  assert.equal(parInsight.evidence.parallelizableCount, 3);
  assert.equal(parInsight.evidence.medianSpeedup, 2.0);
  assert.deepEqual(parInsight.evidence.episodeIds, ["p1", "p2", "p3"]);
});

test("11. Single-agent internal cohort comparison: planned vs unplanned outcome delta >= 15%", () => {
  const planned = [1, 2, 3, 4, 5].map((i) =>
    makeSyntheticEpisode({
      id: `plan_${i}`,
      agent: "claude",
      files: ["a.ts", "b.ts", "c.ts"],
      usedPlanTool: true,
      reworkCount: 0,
      hasUserCorrection: false,
      durationMs: 15_000,
    }),
  );
  const unplanned = [1, 2, 3, 4, 5].map((i) =>
    makeSyntheticEpisode({
      id: `noplan_${i}`,
      agent: "claude",
      files: ["a.ts", "b.ts", "c.ts"],
      usedPlanTool: false,
      reworkCount: i <= 3 ? 1 : 0, // 60% rework
      hasUserCorrection: i <= 2, // 40% correction
      durationMs: 30_000,
    }),
  );

  const report = compareHarnessCohorts([...planned, ...unplanned], { minSamples: 5 });
  const planningComp = report.internalComparisons.find(
    (c) => c.agent === "claude" && c.scale === "M" && c.dimension === "planning",
  );
  assert.ok(planningComp);
  assert.equal(planningComp.status, "comparable");
  assert.equal(planningComp.treatment.reworkRate, 0);
  assert.equal(planningComp.control.reworkRate, 0.6);

  const deltaInsight = report.insights.find((ins) => ins.kind === "internal_cohort_delta");
  assert.ok(deltaInsight);
  assert.equal(deltaInsight.evidence.treatmentSampleCount, 5);
  assert.equal(deltaInsight.evidence.controlSampleCount, 5);
  assert.equal(deltaInsight.evidence.reworkRateDelta, -0.6);
  assert.equal(deltaInsight.evidence.correctionRateDelta, -0.4);
});

test("12. Cross-agent cohort comparison excludes under-sampled agents and detects >=15% outcome delta", () => {
  const claudeS = [1, 2, 3, 4, 5].map((i) =>
    makeSyntheticEpisode({
      id: `cl_${i}`,
      agent: "claude",
      files: ["a.ts"],
      reworkCount: 0,
      durationMs: 5_000,
    }),
  );
  const codexS = [1, 2, 3, 4, 5].map((i) =>
    makeSyntheticEpisode({
      id: `cx_${i}`,
      agent: "codex",
      files: ["a.ts"],
      reworkCount: i <= 2 ? 1 : 0, // 40% rework vs 0%
      durationMs: 10_000,
    }),
  );
  const piS = [1, 2].map((i) =>
    makeSyntheticEpisode({
      id: `pi_${i}`,
      agent: "pi",
      files: ["a.ts"],
      reworkCount: 1,
      durationMs: 20_000,
    }),
  );

  const report = compareHarnessCohorts([...claudeS, ...codexS, ...piS], { minSamples: 5 });
  const crossS = report.crossAgentComparisons.find((c) => c.scale === "S");
  assert.ok(crossS);
  assert.equal(crossS.status, "comparable");
  assert.deepEqual(
    crossS.eligibleAgents.map((a) => a.agent),
    ["claude", "codex"],
  );
  assert.deepEqual(crossS.excludedAgents, [{ agent: "pi", sampleCount: 2 }]);

  const crossInsight = report.insights.find((ins) => ins.kind === "cross_agent_delta");
  assert.ok(crossInsight);
  assert.equal(crossInsight.scale, "S");
  assert.equal(crossInsight.evidence.sampleCount, 10);
  assert.equal(crossInsight.evidence.reworkRateDelta, 0.4);
});

test("13. AuditHarnessEfficacy filters by project/agent and strips user prompt text from topParallelizableEpisodes", () => {
  const s1 = makeSession("claude:s1", "claude", "projA");
  const s2 = makeSession("codex:s2", "codex", "projB");

  const t1 = makeTurn(s1.sessionId, 1, "user", "SECRET_PROMPT_SHOULD_NOT_LEAK");
  const t2 = makeTurn(s1.sessionId, 2, "assistant", "working", { tsOffsetMs: 4_000 });
  const invs1: ToolInvocation[] = [
    makeInv(s1.sessionId, 1, {
      turnId: t2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/a.ts",
      durationMs: 20_000,
    }),
    makeInv(s1.sessionId, 2, {
      turnId: t2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/b.ts",
      durationMs: 20_000,
    }),
    makeInv(s1.sessionId, 3, {
      turnId: t2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/c.ts",
      durationMs: 20_000,
    }),
  ];

  const t3 = makeTurn(s2.sessionId, 1, "user", "other project");
  const t4 = makeTurn(s2.sessionId, 2, "assistant", "done");
  const invs2: ToolInvocation[] = [
    makeInv(s2.sessionId, 1, {
      turnId: t4.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/other/x.ts",
      durationMs: 1_000,
    }),
  ];

  const mockStore = {
    listSessionsWithData(opts?: { projectKey?: string; sinceMs?: number }) {
      const all = [
        { session: s1, turns: [t1, t2], invocations: invs1 },
        { session: s2, turns: [t3, t4], invocations: invs2 },
      ];
      return opts?.projectKey ? all.filter((x) => x.session.projectKey === opts.projectKey) : all;
    },
    listSubagentRuns: () => [],
    upsertSubagentRuns: () => {},
    recordPolicyHit: () => {},
    listPolicyHitStats: () => [],
  } as unknown as TraceStore;

  const uc = new AuditHarnessEfficacy(mockStore);
  const res = uc.execute({ projectKey: "projA", days: null, minSamples: 5 });

  assert.equal(res.scannedSessions, 1);
  assert.equal(res.mutatingEpisodes, 1);
  assert.equal(res.scaleCounts.M, 1);
  assert.equal(res.topParallelizableEpisodes.length, 1);
  assert.equal(res.topParallelizableEpisodes[0]!.parallelComponentCount, 3);
  assert.ok(res.topParallelizableEpisodes[0]!.theoreticalSpeedup > 1.5);
  assert.ok(res.topParallelizableEpisodes[0]!.estimatedSavedMs > 0);
  assert.equal(JSON.stringify(res.topParallelizableEpisodes).includes("SECRET_PROMPT"), false);
  assert.equal(res.report.insights.length, 0);
});

test("14. fmtDuration formats ms/s/m cleanly and cohort insights never emit raw high ms numbers", () => {
  assert.equal(fmtDuration(0), "0ms");
  assert.equal(fmtDuration(850), "850ms");
  assert.equal(fmtDuration(2_500), "2.5s");
  assert.equal(fmtDuration(184_500), "3.1m");
  assert.equal(fmtDuration(683_000), "11.4m");

  // Internal cohort delta: 11.4m vs 2.5m (3 files -> 683_000 * 3 vs 152_000 * 3)
  const planned = [1, 2, 3, 4, 5].map((i) =>
    makeSyntheticEpisode({
      id: `p_${i}`,
      agent: "claude",
      files: ["a.ts", "b.ts", "c.ts"],
      usedPlanTool: true,
      durationMs: 150_000 * 3, // 2.5m/file
    }),
  );
  const unplanned = [1, 2, 3, 4, 5].map((i) =>
    makeSyntheticEpisode({
      id: `u_${i}`,
      agent: "claude",
      files: ["a.ts", "b.ts", "c.ts"],
      usedPlanTool: false,
      durationMs: 684_000 * 3, // 11.4m/file
    }),
  );
  const codex = [1, 2, 3, 4, 5].map((i) =>
    makeSyntheticEpisode({
      id: `cx_${i}`,
      agent: "codex",
      files: ["a.ts", "b.ts", "c.ts"],
      durationMs: 184_500 * 3, // 3.1m/file
    }),
  );

  const report = compareHarnessCohorts([...planned, ...unplanned, ...codex], { minSamples: 5 });
  const internal = report.insights.find((ins) => ins.kind === "internal_cohort_delta");
  assert.ok(internal);
  assert.equal(internal.summary.includes("2.5m vs 11.4m"), true);
  assert.equal(/\d{4,}ms/.test(internal.summary), false);

  const cross = report.insights.find((ins) => ins.kind === "cross_agent_delta");
  assert.ok(cross);
  assert.equal(cross.summary.includes("3.1m/文件"), true);
  assert.equal(cross.summary.includes("ms/file"), false);
  assert.equal(/\d{4,}ms/.test(cross.summary), false);
});

test("15. AuditHarnessEfficacy extracts topUnplannedReworkEpisodes and topSmallTaskOverheadEpisodes without prompt leaks", () => {
  const s1 = makeSession("pi:rework", "pi", "vigil");
  const t1 = makeTurn(s1.sessionId, 1, "user", "PRIVATE_USER_PROMPT_A");
  const t2 = makeTurn(s1.sessionId, 2, "assistant", "working", { tsOffsetMs: 90_000 });
  const invs1: ToolInvocation[] = [
    makeInv(s1.sessionId, 1, {
      turnId: t2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/Users/alice/repo/src/a.ts",
      durationMs: 10_000,
    }),
    makeInv(s1.sessionId, 2, {
      turnId: t2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/Users/alice/repo/src/b.ts",
      durationMs: 10_000,
    }),
    makeInv(s1.sessionId, 3, {
      turnId: t2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/Users/alice/repo/src/c.ts",
      durationMs: 10_000,
    }),
    makeInv(s1.sessionId, 4, {
      turnId: t2.turnId,
      toolName: "bash",
      rawToolName: "bash",
      actionKind: "exec",
      rawCommand: "npm test",
      isError: 1,
      durationMs: 5_000,
    }),
    makeInv(s1.sessionId, 5, {
      turnId: t2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/Users/alice/repo/src/a.ts",
      durationMs: 10_000,
    }),
  ];

  const s2 = makeSession("claude:small", "claude", "vigil");
  const t3 = makeTurn(s2.sessionId, 1, "user", "PRIVATE_USER_PROMPT_B");
  const t4 = makeTurn(s2.sessionId, 2, "assistant", "overthinking", { tsOffsetMs: 120_000 });
  const invs2: ToolInvocation[] = [
    makeInv(s2.sessionId, 1, {
      turnId: t4.turnId,
      toolName: "todowrite",
      rawToolName: "TodoWrite",
      actionKind: "other",
      durationMs: 2_000,
    }),
    makeInv(s2.sessionId, 2, {
      turnId: t4.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/Users/alice/repo/src/tiny.ts",
      durationMs: 118_000,
    }),
  ];

  const mockStore = {
    listSessionsWithData() {
      return [
        { session: s1, turns: [t1, t2], invocations: invs1 },
        { session: s2, turns: [t3, t4], invocations: invs2 },
      ];
    },
    listSubagentRuns: () => [],
    upsertSubagentRuns: () => {},
    recordPolicyHit: () => {},
    listPolicyHitStats: () => [],
  } as unknown as TraceStore;

  const res = new AuditHarnessEfficacy(mockStore).execute({ days: null, minSamples: 2 });
  assert.equal(res.topUnplannedReworkEpisodes.length, 1);
  assert.equal(res.topUnplannedReworkEpisodes[0]!.agent, "pi");
  assert.equal(res.topUnplannedReworkEpisodes[0]!.reworkCount, 1);
  assert.equal(res.topUnplannedReworkEpisodes[0]!.scale, "M");

  assert.equal(res.topSmallTaskOverheadEpisodes.length, 1);
  assert.equal(res.topSmallTaskOverheadEpisodes[0]!.agent, "claude");
  assert.equal(res.topSmallTaskOverheadEpisodes[0]!.usedPlanTool, true);
  assert.deepEqual(res.topSmallTaskOverheadEpisodes[0]!.uniqueMutatedFiles, [
    "/Users/alice/repo/src/tiny.ts",
  ]);

  const serialized = JSON.stringify({
    unplanned: res.topUnplannedReworkEpisodes,
    small: res.topSmallTaskOverheadEpisodes,
  });
  assert.equal(serialized.includes("PRIVATE_USER_PROMPT"), false);
});

test("16. Continuation prompts do not fragment episodes and normal requirements do not trigger hasUserCorrection", () => {
  for (const prompt of ["继续", "好的", "ok", "go on", "continue", "下一步", "继续吧", "好", "ok!"]) {
    assert.equal(isContinuationOnlyUserPrompt(prompt), true, `Expected continuation: ${prompt}`);
  }
  for (const prompt of [undefined, "", "继续修改 auth.ts", "接下来必须加一个接口并修改配置"]) {
    assert.equal(isContinuationOnlyUserPrompt(prompt), false, `Expected non-continuation: ${prompt}`);
  }

  assert.equal(isExplicitCorrectionPrompt("接下来必须加一个接口并修改配置"), false);
  assert.equal(isExplicitCorrectionPrompt("以后每次都要跑完单测再提交"), false);
  assert.equal(isExplicitCorrectionPrompt("不对，还是报错了，请回退刚才的修改"), true);
  assert.equal(isExplicitCorrectionPrompt("wrong implementation, please revert it"), true);

  const session = makeSession("claude:cont", "claude", "vigil");
  const t1 = makeTurn(session.sessionId, 1, "user", "重构 auth 模块", { tsOffsetMs: 0 });
  const t2 = makeTurn(session.sessionId, 2, "assistant", "reading", { input: 200, tsOffsetMs: 1_000 });
  const t3 = makeTurn(session.sessionId, 3, "user", "继续", { tsOffsetMs: 2_000 });
  const t4 = makeTurn(session.sessionId, 4, "assistant", "editing auth", { input: 300, tsOffsetMs: 3_000 });
  const t5 = makeTurn(session.sessionId, 5, "user", "ok", { tsOffsetMs: 4_000 });
  const t6 = makeTurn(session.sessionId, 6, "assistant", "editing session", { input: 400, tsOffsetMs: 5_000 });
  const t7 = makeTurn(session.sessionId, 7, "user", "接下来必须加一个接口并修改配置", { tsOffsetMs: 6_000 });
  const t8 = makeTurn(session.sessionId, 8, "assistant", "adding route", { input: 500, tsOffsetMs: 7_000 });
  const t9 = makeTurn(session.sessionId, 9, "user", "不对，还是报错了，请回退刚才的修改", { tsOffsetMs: 8_000 });
  const t10 = makeTurn(session.sessionId, 10, "assistant", "reverting", { input: 200, tsOffsetMs: 9_000 });

  const invs: ToolInvocation[] = [
    makeInv(session.sessionId, 1, {
      turnId: t2.turnId,
      actionKind: "file_read",
      primaryTarget: "/repo/auth.ts",
      timestamp: T0 + 1_200,
    }),
    makeInv(session.sessionId, 2, {
      turnId: t4.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/auth.ts",
      timestamp: T0 + 3_200,
    }),
    makeInv(session.sessionId, 3, {
      turnId: t6.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/session.ts",
      timestamp: T0 + 5_200,
    }),
    makeInv(session.sessionId, 4, {
      turnId: t8.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/routes.ts",
      timestamp: T0 + 7_200,
    }),
    makeInv(session.sessionId, 5, {
      turnId: t10.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/routes.ts",
      timestamp: T0 + 9_200,
    }),
  ];

  const eps = extractSessionEpisodes(
    session,
    [t1, t2, t3, t4, t5, t6, t7, t8, t9, t10],
    invs,
  );
  assert.equal(eps.length, 3);

  // Episode 1 merged t1..t6 across "继续" and "ok", and next turn t7 is a normal requirement
  assert.deepEqual(eps[0]!.dag.uniqueMutatedFiles, ["/repo/auth.ts", "/repo/session.ts"]);
  assert.equal(eps[0]!.hasUserCorrection, false);
  assert.equal(eps[0]!.totalInputTokens, 900);

  // Episode 2 (t7..t8) is followed by t9 explicit correction
  assert.deepEqual(eps[1]!.dag.uniqueMutatedFiles, ["/repo/routes.ts"]);
  assert.equal(eps[1]!.hasUserCorrection, true);

  // Episode 3 (the fix-up turn t9..t10) is not double-counted as corrected itself
  assert.equal(eps[2]!.hasUserCorrection, false);
});

test("17. Turn-level LLM gap is capped at 45s (no 10-minute AFK phantom speedup) and splits evenly across batched tool calls", () => {
  const sid = "claude:turn_cap";
  // 10-minute (600_000ms) gap between user prompt / previous turn and assistant turn
  const tUser = makeTurn(sid, 1, "user", "Edit 4 independent files", { tsOffsetMs: 0 });
  const tAssist1 = makeTurn(sid, 2, "assistant", "first", { tsOffsetMs: 600_000 });
  // Another 10-minute AFK gap before continuation user turn + second assistant turn
  const tCont = makeTurn(sid, 3, "user", "继续", { tsOffsetMs: 1_200_000 });
  const tAssist2 = makeTurn(sid, 4, "assistant", "second", { tsOffsetMs: 1_210_000 });

  const invs: ToolInvocation[] = [
    // 4 parallel tool calls in tAssist1, each 100ms tool time -> 45_000ms cap split 4 ways = 11_250ms LLM each
    makeInv(sid, 1, {
      turnId: tAssist1.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/f1.ts",
      timestamp: T0 + 600_100,
      durationMs: 100,
    }),
    makeInv(sid, 2, {
      turnId: tAssist1.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/f2.ts",
      timestamp: T0 + 600_200,
      durationMs: 100,
    }),
    makeInv(sid, 3, {
      turnId: tAssist1.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/f3.ts",
      timestamp: T0 + 600_300,
      durationMs: 100,
    }),
    makeInv(sid, 4, {
      turnId: tAssist1.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/f4.ts",
      timestamp: T0 + 600_400,
      durationMs: 100,
    }),
    // Second assistant turn (10_000ms gap after tCont) runs 1 verify barrier
    makeInv(sid, 5, {
      turnId: tAssist2.turnId,
      toolName: "bash",
      rawToolName: "run_command",
      actionKind: "exec",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      timestamp: T0 + 1_210_100,
      durationMs: 1_000,
    }),
  ];

  const dag = analyzeEpisodeDag(invs, {
    turns: [tUser, tAssist1, tCont, tAssist2],
    episodeStartedAt: tUser.timestamp,
  });

  assert.equal(dag.parallelComponentCount, 4);
  const totalToolMs = dag.components.reduce((s, c) => s + c.toolDurationMs, 0);
  const totalLlmMs = dag.components.reduce((s, c) => s + c.llmDurationMs, 0);
  assert.equal(totalToolMs, 400);
  // Anti-batching: total LLM attributed across all 4 batched calls equals <= 45_000ms (never 4 * 45_000 or 600_000)
  assert.equal(totalLlmMs, DEFAULT_LLM_TURN_GAP_CAP_MS);
  for (const c of dag.components) {
    assert.equal(c.toolDurationMs, 100);
    assert.equal(c.llmDurationMs, DEFAULT_LLM_TURN_GAP_CAP_MS / 4);
    assert.equal(c.durationMs, 100 + DEFAULT_LLM_TURN_GAP_CAP_MS / 4);
  }
  assert.equal(dag.verifyDurationMs, 11_000); // 10_000 LLM + 1_000 tool
  assert.equal(dag.parallelOverheadMs, 3 * DEFAULT_PARALLEL_OVERHEAD_PER_BRANCH_MS);
  assert.ok(dag.serialDurationMs < 60_000);
});

test("18. Parallel overhead prevents trivial 2-file edits from showing speedup while substantial 30s branches remain parallelizable", () => {
  // Case A: trivial 2-file edits (100ms tool + 1_000ms LLM each = 1_100ms per branch) with 5s overhead
  const trivialSid = "claude:trivial";
  const tt1 = makeTurn(trivialSid, 1, "user", "tiny fix", { tsOffsetMs: 0 });
  const tt2 = makeTurn(trivialSid, 2, "assistant", "a", { tsOffsetMs: 1_000 });
  const tt3 = makeTurn(trivialSid, 3, "assistant", "b", { tsOffsetMs: 2_100 });
  const trivialInvs: ToolInvocation[] = [
    makeInv(trivialSid, 1, {
      turnId: tt2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/a.ts",
      timestamp: T0 + 1_000,
      durationMs: 100,
    }),
    makeInv(trivialSid, 2, {
      turnId: tt3.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/b.ts",
      timestamp: T0 + 2_100,
      durationMs: 100,
    }),
  ];

  const trivialDag = analyzeEpisodeDag(trivialInvs, {
    turns: [tt1, tt2, tt3],
    episodeStartedAt: tt1.timestamp,
  });
  assert.equal(trivialDag.parallelComponentCount, 2);
  assert.equal(trivialDag.parallelOverheadMs, 5_000);
  assert.equal(trivialDag.estimatedSavedMs, 0);
  assert.equal(trivialDag.theoreticalSpeedup, 1.0);
  assert.equal(trivialDag.isParallelizable, false);

  // Case B: two substantial 30s branches with 5s overhead
  const bigSid = "claude:big";
  const bt1 = makeTurn(bigSid, 1, "user", "big refactor", { tsOffsetMs: 0 });
  const bt2 = makeTurn(bigSid, 2, "assistant", "work", { tsOffsetMs: 0 });
  const bigInvs: ToolInvocation[] = [
    makeInv(bigSid, 1, {
      turnId: bt2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/modA.ts",
      timestamp: T0,
      durationMs: 30_000,
    }),
    makeInv(bigSid, 2, {
      turnId: bt2.turnId,
      actionKind: "file_mutate",
      primaryTarget: "/repo/modB.ts",
      timestamp: T0 + 30_000,
      durationMs: 30_000,
    }),
  ];

  const bigDag = analyzeEpisodeDag(bigInvs, {
    turns: [bt1, bt2],
    episodeStartedAt: bt1.timestamp,
  });
  assert.equal(bigDag.parallelComponentCount, 2);
  assert.equal(bigDag.serialDurationMs, 60_000);
  assert.equal(bigDag.criticalPathDurationMs, 30_000);
  assert.equal(bigDag.parallelOverheadMs, 5_000);
  assert.equal(bigDag.estimatedSavedMs, 25_000);
  assert.ok(bigDag.theoreticalSpeedup > 1.5);
  assert.equal(bigDag.isParallelizable, true);
});

test("19. verifiedPass checks whether a passing verification barrier follows the final mutation", () => {
  const runCase = (
    name: string,
    buildInvs: (sid: string, turnId: string) => ToolInvocation[],
  ): HarnessEpisode => {
    const session = makeSession(`claude:${name}`, "claude", "vigil");
    const u = makeTurn(session.sessionId, 1, "user", "do work", { tsOffsetMs: 0 });
    const a = makeTurn(session.sessionId, 2, "assistant", "done", { tsOffsetMs: 1_000 });
    const eps = extractSessionEpisodes(session, [u, a], buildInvs(session.sessionId, a.turnId));
    assert.equal(eps.length, 1);
    return eps[0]!;
  };

  // edit -> test(ok) => true
  const passEp = runCase("pass", (sid, turnId) => [
    makeInv(sid, 1, { turnId, actionKind: "file_mutate", primaryTarget: "/repo/a.ts", durationMs: 500 }),
    makeInv(sid, 2, {
      turnId,
      toolName: "bash",
      rawToolName: "run_command",
      actionKind: "exec",
      rawCommand: "npm test",
      isError: 0,
      durationMs: 500,
    }),
  ]);
  assert.equal(passEp.verifiedPass, true);

  // edit -> test(fail) => false
  const failEp = runCase("fail", (sid, turnId) => [
    makeInv(sid, 1, { turnId, actionKind: "file_mutate", primaryTarget: "/repo/a.ts", durationMs: 500 }),
    makeInv(sid, 2, {
      turnId,
      toolName: "bash",
      rawToolName: "run_command",
      actionKind: "exec",
      rawCommand: "npm test",
      isError: 1,
      durationMs: 500,
    }),
  ]);
  assert.equal(failEp.verifiedPass, false);

  // test(ok) -> edit => false
  const staleEp = runCase("stale", (sid, turnId) => [
    makeInv(sid, 1, {
      turnId,
      toolName: "bash",
      rawToolName: "run_command",
      actionKind: "exec",
      rawCommand: "npm test",
      isError: 0,
      durationMs: 500,
    }),
    makeInv(sid, 2, { turnId, actionKind: "file_mutate", primaryTarget: "/repo/a.ts", durationMs: 500 }),
  ]);
  assert.equal(staleEp.verifiedPass, false);
});

test("20. AuditHarnessEfficacy populates topUnverifiedMutationEpisodes for unverified M/L episodes (top 8, sorted, sanitized)", () => {
  const sessionsData: Array<{
    session: TraceSession;
    turns: TraceTurn[];
    invocations: ToolInvocation[];
  }> = [];

  // 10 unverified M/L episodes with varying reworkCount, mutatedFileCount, durationMs
  for (let i = 0; i < 10; i++) {
    const s = makeSession(`claude:unv_${i}`, "claude", "vigil");
    const t1 = makeTurn(s.sessionId, 1, "user", `SECRET_PROMPT_${i}`);
    const t2 = makeTurn(s.sessionId, 2, "assistant", "editing", { tsOffsetMs: (i + 1) * 5_000 });
    const fileCount = i === 0 ? 6 : 3 + (i % 3); // mix of M and L
    const invs: ToolInvocation[] = [];
    let seq = 1;
    for (let f = 0; f < fileCount; f++) {
      invs.push(
        makeInv(s.sessionId, seq++, {
          turnId: t2.turnId,
          actionKind: "file_mutate",
          primaryTarget: `/repo/src/mod_${i}_${f}.ts`,
          timestamp: T0 + seq * 1_000,
          durationMs: 2_000,
        }),
      );
    }
    // Add rework cycle on higher-indexed episodes so sorting is exercised
    if (i >= 7) {
      invs.push(
        makeInv(s.sessionId, seq++, {
          turnId: t2.turnId,
          toolName: "bash",
          rawToolName: "run_command",
          actionKind: "exec",
          rawCommand: "npm test",
          isError: 1,
          timestamp: T0 + seq * 1_000,
          durationMs: 1_000,
        }),
        makeInv(s.sessionId, seq++, {
          turnId: t2.turnId,
          actionKind: "file_mutate",
          primaryTarget: `/repo/src/mod_${i}_0.ts`,
          timestamp: T0 + seq * 1_000,
          durationMs: 2_000,
        }),
      );
    }
    sessionsData.push({ session: s, turns: [t1, t2], invocations: invs });
  }

  // Verified M-scale episode (verifiedPass === true) -> MUST be excluded
  {
    const s = makeSession("claude:verified_ml", "claude", "vigil");
    const t1 = makeTurn(s.sessionId, 1, "user", "SECRET_VERIFIED");
    const t2 = makeTurn(s.sessionId, 2, "assistant", "done", { tsOffsetMs: 10_000 });
    const invs: ToolInvocation[] = [
      makeInv(s.sessionId, 1, { turnId: t2.turnId, actionKind: "file_mutate", primaryTarget: "/repo/a.ts", durationMs: 2_000 }),
      makeInv(s.sessionId, 2, { turnId: t2.turnId, actionKind: "file_mutate", primaryTarget: "/repo/b.ts", durationMs: 2_000 }),
      makeInv(s.sessionId, 3, { turnId: t2.turnId, actionKind: "file_mutate", primaryTarget: "/repo/c.ts", durationMs: 2_000 }),
      makeInv(s.sessionId, 4, {
        turnId: t2.turnId,
        toolName: "bash",
        rawToolName: "run_command",
        actionKind: "exec",
        rawCommand: "npm test",
        isError: 0,
        durationMs: 1_000,
      }),
    ];
    sessionsData.push({ session: s, turns: [t1, t2], invocations: invs });
  }

  // Unverified S-scale episode (2 files < 3) -> MUST be excluded
  {
    const s = makeSession("claude:unv_small", "claude", "vigil");
    const t1 = makeTurn(s.sessionId, 1, "user", "SECRET_SMALL");
    const t2 = makeTurn(s.sessionId, 2, "assistant", "done", { tsOffsetMs: 5_000 });
    const invs: ToolInvocation[] = [
      makeInv(s.sessionId, 1, { turnId: t2.turnId, actionKind: "file_mutate", primaryTarget: "/repo/s1.ts", durationMs: 1_000 }),
      makeInv(s.sessionId, 2, { turnId: t2.turnId, actionKind: "file_mutate", primaryTarget: "/repo/s2.ts", durationMs: 1_000 }),
    ];
    sessionsData.push({ session: s, turns: [t1, t2], invocations: invs });
  }

  const mockStore = {
    listSessionsWithData() {
      return sessionsData;
    },
    listSubagentRuns: () => [],
    upsertSubagentRuns: () => {},
    recordPolicyHit: () => {},
    listPolicyHitStats: () => [],
  } as unknown as TraceStore;

  const res = new AuditHarnessEfficacy(mockStore).execute({ days: null, minSamples: 2 });
  assert.equal(res.topUnverifiedMutationEpisodes.length, 8);
  assert.equal(
    res.topUnverifiedMutationEpisodes.some((e) => e.sessionId === "claude:verified_ml"),
    false,
  );
  assert.equal(
    res.topUnverifiedMutationEpisodes.some((e) => e.sessionId === "claude:unv_small"),
    false,
  );

  // Top entries must be the ones with reworkCount=1, sorted by reworkCount DESC, mutatedFileCount DESC, durationMs DESC
  assert.equal(res.topUnverifiedMutationEpisodes[0]!.reworkCount, 1);
  assert.ok(res.topUnverifiedMutationEpisodes[0]!.mutatedFileCount >= 3);
  assert.ok(res.topUnverifiedMutationEpisodes[0]!.touchedFiles.length === res.topUnverifiedMutationEpisodes[0]!.mutatedFileCount);
  assert.equal(res.topUnverifiedMutationEpisodes[0]!.projectKey, "vigil");

  for (let i = 1; i < res.topUnverifiedMutationEpisodes.length; i++) {
    const prev = res.topUnverifiedMutationEpisodes[i - 1]!;
    const curr = res.topUnverifiedMutationEpisodes[i]!;
    const okOrder =
      prev.reworkCount > curr.reworkCount ||
      (prev.reworkCount === curr.reworkCount &&
        (prev.mutatedFileCount > curr.mutatedFileCount ||
          (prev.mutatedFileCount === curr.mutatedFileCount &&
            prev.durationMs >= curr.durationMs)));
    assert.equal(okOrder, true);
  }

  assert.equal(
    JSON.stringify(res.topUnverifiedMutationEpisodes).includes("SECRET_"),
    false,
  );
});
