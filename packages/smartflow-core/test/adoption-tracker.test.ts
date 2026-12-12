import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AuditHarnessEfficacy,
  TRACKED_PLAYBOOK_IDS,
  classifyScaleBucket,
  emptyTokenAmount,
  evaluateHarnessAdoptions,
  normalizeAdoptionAgent,
  parsePlaybooksFromPackVersion,
  rollupChildSessionEpisodes,
  type HarnessAdoptionEvent,
  type HarnessEpisode,
  type ToolInvocation,
  type TraceSession,
  type TraceStore,
  type TraceTurn,
} from "../index.js";

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

function makeEpisode(
  id: string,
  opts: {
    agent?: HarnessEpisode["agent"];
    startedAt: number;
    fileCount?: number;
    durationMs?: number;
    usedPlanTool?: boolean;
    usedSubagent?: boolean;
    reworkCount?: number;
    hasUserCorrection?: boolean;
    compactionCount?: number;
    isParallelizable?: boolean;
    totalInputTokens?: number;
    netBurnTokens?: number;
    verifiedPass?: boolean;
  },
): HarnessEpisode {
  const fileCount = opts.fileCount ?? 4; // default "M" bucket (3-5 files)
  const files = Array.from({ length: fileCount }, (_, i) => `/repo/src/f${i}.ts`);
  const durationMs = opts.durationMs ?? fileCount * 10_000;
  const k = opts.isParallelizable ? 2 : 1;
  const crit = opts.isParallelizable ? durationMs / 2 : durationMs;
  const parallelOverheadMs = k >= 2 ? 5_000 : 0;
  return {
    episodeId: id,
    sessionId: `${opts.agent ?? "claude"}:sess_${id}`,
    agent: opts.agent ?? "claude",
    projectKey: "alpha",
    startedAt: opts.startedAt,
    endedAt: opts.startedAt + durationMs,
    durationMs,
    usedPlanTool: opts.usedPlanTool ?? false,
    usedSubagent: opts.usedSubagent ?? false,
    compactionCount: opts.compactionCount ?? 0,
    totalInputTokens: opts.totalInputTokens ?? 1000,
    ...(opts.netBurnTokens !== undefined ? { netBurnTokens: opts.netBurnTokens } : {}),
    reworkCount: opts.reworkCount ?? 0,
    hasUserCorrection: opts.hasUserCorrection ?? false,
    verifiedPass: opts.verifiedPass ?? false,
    dag: {
      uniqueMutatedFiles: files,
      parallelComponentCount: k,
      components: [],
      verifyDurationMs: 1000,
      serialDurationMs: durationMs,
      criticalPathDurationMs: crit,
      parallelOverheadMs,
      estimatedSavedMs: k <= 1 ? 0 : Math.max(0, durationMs - (crit + parallelOverheadMs)),
      theoreticalSpeedup: opts.isParallelizable ? 2.0 : 1.0,
      isParallelizable: opts.isParallelizable ?? false,
    },
  };
}

function makeAdoption(
  adoptionId: string,
  agent: string,
  action: HarnessAdoptionEvent["action"],
  adoptedAt: number,
  packVersion = "v1",
): HarnessAdoptionEvent {
  return {
    adoptionId,
    agent,
    packVersion,
    action,
    adoptedAt,
    note: "test",
  };
}

test("1. Insufficient after-M/L samples triggers silent gate (pending_samples)", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a1", "pi", "enabled", adoptTs)];
  const episodes: HarnessEpisode[] = [
    ...Array.from({ length: 6 }, (_, i) =>
      makeEpisode(`b${i}`, { agent: "pi", startedAt: T0 + i * DAY, fileCount: 4 }),
    ),
    ...Array.from({ length: 3 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "pi",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        usedPlanTool: true,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  assert.equal(report.trackedAgents, 1);
  assert.equal(report.activeAgents, 1);
  const ev = report.evaluations[0]!;
  assert.equal(ev.status, "insufficient_samples");
  assert.equal(ev.verdict, "pending_samples");
  assert.equal(ev.netBenefitScore, null);
  assert.equal(ev.mlDelta.after.sampleCount, 3);
  assert.match(ev.recommendation, /3\/5/);
});

test("2. Missing baseline returns no_baseline when compliant, or low_compliance when compliance < 20%", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [
    makeAdoption("a1", "pi", "enabled", adoptTs),
    makeAdoption("a2", "codex", "enabled", adoptTs),
  ];

  const episodes: HarnessEpisode[] = [
    // Only 2 before M/L episodes for pi (< 5)
    makeEpisode("pi-b0", { agent: "pi", startedAt: T0 + DAY, fileCount: 4 }),
    makeEpisode("pi-b1", { agent: "pi", startedAt: T0 + 2 * DAY, fileCount: 4 }),
    // 5 after M/L episodes for pi with high compliance (4/5 = 80%)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`pi-a${i}`, {
        agent: "pi",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        usedPlanTool: i < 4,
      }),
    ),
    // 6 after M/L episodes for codex with 0% compliance and 0 baseline
    ...Array.from({ length: 6 }, (_, i) =>
      makeEpisode(`cx-a${i}`, {
        agent: "codex",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        usedPlanTool: false,
        usedSubagent: false,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const piEval = report.evaluations.find((e) => e.agent === "pi")!;
  const codexEval = report.evaluations.find((e) => e.agent === "codex")!;

  assert.equal(piEval.status, "no_baseline");
  assert.equal(piEval.verdict, "no_baseline");
  assert.equal(piEval.netBenefitScore, null);
  assert.equal(piEval.compliance.combinedComplianceRate, 0.8);

  assert.equal(codexEval.status, "no_baseline");
  assert.equal(codexEval.verdict, "low_compliance");
  assert.equal(codexEval.compliance.combinedComplianceRate, 0);
  assert.ok(codexEval.warnings.length > 0);
});

test("3. Effective adoption yields positive netBenefitScore and verdict='effective'", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a1", "claude", "enabled", adoptTs)];
  const episodes: HarnessEpisode[] = [
    // Before M/L (N=6): high rework (4/6), high correction (3/6), slow (20s/file)
    ...Array.from({ length: 6 }, (_, i) =>
      makeEpisode(`b${i}`, {
        agent: "claude",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 80_000,
        reworkCount: i < 4 ? 1 : 0,
        hasUserCorrection: i < 3,
      }),
    ),
    // After M/L (N=6): zero rework, zero correction, fast (10s/file), high compliance + parallel subagent
    ...Array.from({ length: 6 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "claude",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        usedPlanTool: true,
        usedSubagent: i < 4,
        isParallelizable: i < 2,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const ev = report.evaluations[0]!;
  assert.equal(ev.status, "evaluated");
  assert.equal(ev.verdict, "effective");
  assert.ok(ev.netBenefitScore !== null && ev.netBenefitScore > 0.3);
  assert.equal(ev.compliance.planComplianceRate, 1);
  assert.equal(ev.compliance.parallelizableAfterMLCount, 2);
  assert.equal(ev.compliance.parallelComplianceRate, 1);
  assert.equal(ev.warnings.length, 0);
});

test("4. Negative netBenefitScore triggers rollback_recommended", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a1", "codex", "enabled", adoptTs)];
  const episodes: HarnessEpisode[] = [
    // Before M/L (N=5): clean, 0 rework, 0 correction
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`b${i}`, {
        agent: "codex",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
      }),
    ),
    // After M/L (N=5): compliant (usedPlanTool=true), but rework/correction surged
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "codex",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 60_000,
        usedPlanTool: true,
        reworkCount: i < 4 ? 1 : 0,
        hasUserCorrection: i < 3,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const ev = report.evaluations[0]!;
  assert.equal(ev.status, "evaluated");
  assert.equal(ev.verdict, "rollback_recommended");
  assert.ok(ev.netBenefitScore !== null && ev.netBenefitScore < -0.05);
  assert.ok(ev.warnings.some((w) => w.includes("净收益分")));
});

test("5. S-bucket ceremony overhead triggers tighten_small_task_floor", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a1", "pi", "enabled", adoptTs)];
  const episodes: HarnessEpisode[] = [
    // Before M/L (N=5) & After M/L (N=5): neutral/slightly positive
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`mlb${i}`, {
        agent: "pi",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
      }),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`mla${i}`, {
        agent: "pi",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        usedPlanTool: true,
      }),
    ),
    // Before S (N=5): quick 1-file edits (10s, no plan/subagent)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`sb${i}`, {
        agent: "pi",
        startedAt: T0 + i * DAY + 1000,
        fileCount: 1,
        durationMs: 10_000,
        usedPlanTool: false,
      }),
    ),
    // After S (N=5): bloated 1-file edits (18s -> +80% > 25%) with plan tool abuse (4/5 = 80%)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`sa${i}`, {
        agent: "pi",
        startedAt: adoptTs + (i + 1) * DAY + 1000,
        fileCount: 1,
        durationMs: 18_000,
        usedPlanTool: i < 4,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const ev = report.evaluations[0]!;
  assert.equal(ev.status, "evaluated");
  assert.equal(ev.verdict, "tighten_small_task_floor");
  assert.ok((ev.scaleDeltas.S.medianDurationDeltaRatio ?? 0) > 0.25);
  assert.ok(ev.warnings.some((w) => w.includes("S 桶")));
});

test("6. Low compliance (< 20%) overrides neutral netBenefitScore -> verdict='low_compliance'", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a1", "antigravity", "enabled", adoptTs)];
  const episodes: HarnessEpisode[] = [
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`b${i}`, {
        agent: "antigravity",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
      }),
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "antigravity",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        usedPlanTool: false,
        usedSubagent: false,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const ev = report.evaluations[0]!;
  assert.equal(ev.status, "evaluated");
  assert.equal(ev.netBenefitScore, 0);
  assert.equal(ev.verdict, "low_compliance");
  assert.ok(ev.warnings.some((w) => w.includes("遵循率")));
});

test("7. Multiple toggles (enable -> disable -> enable) isolate baseline and support disabled cutoff", () => {
  const tEnable1 = T0 + 10 * DAY;
  const tDisable1 = T0 + 20 * DAY;
  const tEnable2 = T0 + 30 * DAY;
  const tDisable2 = T0 + 40 * DAY;

  // Part A: enable1 -> disable1 -> enable2 (currently active)
  const eventsActive = [
    makeAdoption("e1", "pi", "enabled", tEnable1, "v1"),
    makeAdoption("d1", "pi", "disabled", tDisable1, "v1"),
    makeAdoption("e2", "pi", "enabled", tEnable2, "v2"),
  ];
  const episodesA: HarnessEpisode[] = [
    // Pure before (t < tEnable1): 3 episodes, 0 rework
    ...Array.from({ length: 3 }, (_, i) =>
      makeEpisode(`pre${i}`, {
        agent: "pi",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        reworkCount: 0,
      }),
    ),
    // Old enabled interval [tEnable1, tDisable1): 5 episodes with 100% rework — MUST NOT pollute Before!
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`oldOn${i}`, {
        agent: "pi",
        startedAt: tEnable1 + (i + 1) * DAY,
        fileCount: 4,
        reworkCount: 1,
      }),
    ),
    // Gap [tDisable1, tEnable2): 2 unenhanced episodes, 0 rework -> included in Before (total Before = 3 + 2 = 5)
    ...Array.from({ length: 2 }, (_, i) =>
      makeEpisode(`gap${i}`, {
        agent: "pi",
        startedAt: tDisable1 + (i + 1) * DAY,
        fileCount: 4,
        reworkCount: 0,
      }),
    ),
    // Current enabled (>= tEnable2): 5 episodes, 0 rework, usedPlanTool=true
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`cur${i}`, {
        agent: "pi",
        startedAt: tEnable2 + (i + 1) * DAY,
        fileCount: 4,
        usedPlanTool: true,
      }),
    ),
  ];

  const repA = evaluateHarnessAdoptions(episodesA, eventsActive, { minSamples: 5 });
  const evalA = repA.evaluations[0]!;
  assert.equal(evalA.isActive, true);
  assert.equal(evalA.packVersion, "v2");
  assert.equal(evalA.totalToggleCount, 3);
  assert.equal(evalA.mlDelta.before.sampleCount, 5);
  assert.equal(evalA.mlDelta.before.reworkRate, 0); // oldOn episodes were excluded
  assert.equal(evalA.mlDelta.after.sampleCount, 5);

  // Part B: latest toggle is disabled -> bounded at disabledAt, isActive = false
  const eventsDisabled = [
    ...eventsActive,
    makeAdoption("d2", "pi", "disabled", tDisable2, "v2"),
  ];
  const episodesB: HarnessEpisode[] = [
    ...episodesA,
    // Post-disable2 episodes (>= tDisable2) must NOT enter afterEps
    ...Array.from({ length: 4 }, (_, i) =>
      makeEpisode(`postOff${i}`, {
        agent: "pi",
        startedAt: tDisable2 + (i + 1) * DAY,
        fileCount: 4,
        reworkCount: 1,
      }),
    ),
  ];

  const repB = evaluateHarnessAdoptions(episodesB, eventsDisabled, { minSamples: 5 });
  const evalB = repB.evaluations[0]!;
  assert.equal(evalB.isActive, false);
  assert.equal(evalB.disabledAt, tDisable2);
  assert.equal(evalB.mlDelta.after.sampleCount, 5);
  assert.equal(evalB.mlDelta.after.reworkRate, 0);
});

test("8. Normalizes claude-code to claude and integrates with AuditHarnessEfficacy(includeAb)", () => {
  assert.equal(normalizeAdoptionAgent(" Claude-Code "), "claude");
  assert.equal(normalizeAdoptionAgent("PI"), "pi");

  const adoptTs = T0 + 10 * DAY;
  const events: HarnessAdoptionEvent[] = [
    makeAdoption("a1", "claude-code", "enabled", adoptTs, "v1"),
  ];
  const episodes: HarnessEpisode[] = [
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`b${i}`, {
        agent: "claude",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 60_000,
        reworkCount: 1,
      }),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "claude",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 30_000,
        usedPlanTool: true,
        reworkCount: 0,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  assert.equal(report.evaluations.length, 1);
  assert.equal(report.evaluations[0]!.agent, "claude");
  assert.equal(report.evaluations[0]!.verdict, "effective");

  // Also verify AuditHarnessEfficacy omits abReport unless includeAb=true
  let listCalls = 0;
  const stubStore = {
    listSessionsWithData: () => [],
    listSubagentRuns: () => [],
    upsertSubagentRuns: () => {},
    listHarnessAdoptions: () => {
      listCalls++;
      return events;
    },
    recordPolicyHit: () => {},
    listPolicyHitStats: () => [],
  } as unknown as TraceStore;

  const uc = new AuditHarnessEfficacy(stubStore);
  const withoutAb = uc.execute({ days: null });
  assert.equal(withoutAb.abReport, undefined);
  assert.equal(listCalls, 0);

  const withAb = uc.execute({ days: null, includeAb: true, agent: "claude" });
  assert.equal(listCalls, 1);
  assert.ok(withAb.abReport);
  assert.equal(withAb.abReport.trackedAgents, 1);
});

test("9. parsePlaybooksFromPackVersion parses v2 lists, disabled remainders, and legacy v1 packs", () => {
  assert.deepEqual([...TRACKED_PLAYBOOK_IDS], [
    "checklist-anchoring",
    "disjoint-parallel-subagents",
    "small-task-fast-path",
    "targeted-verify-first",
  ]);

  assert.deepEqual(
    [...parsePlaybooksFromPackVersion("v2:checklist-anchoring,small-task-fast-path", "enabled")].sort(),
    ["checklist-anchoring", "small-task-fast-path"],
  );
  assert.deepEqual(
    [...parsePlaybooksFromPackVersion("v2:checklist-anchoring,targeted-verify-first", "enabled")].sort(),
    ["checklist-anchoring", "targeted-verify-first"],
  );
  assert.deepEqual(
    [...parsePlaybooksFromPackVersion("v2:checklist-anchoring+targeted-verify-first", "enabled")].sort(),
    ["checklist-anchoring", "targeted-verify-first"],
  );
  assert.deepEqual(
    [...parsePlaybooksFromPackVersion("v2:checklist-anchoring", "disabled")],
    ["checklist-anchoring"],
  );
  assert.deepEqual([...parsePlaybooksFromPackVersion("v2:none", "disabled")], []);
  assert.deepEqual([...parsePlaybooksFromPackVersion("v2:", "disabled")], []);
  assert.deepEqual([...parsePlaybooksFromPackVersion("v1", "disabled")], []);
  assert.deepEqual([...parsePlaybooksFromPackVersion("", "disabled")], []);
  assert.deepEqual(
    [...parsePlaybooksFromPackVersion("v1", "enabled")].sort(),
    ["checklist-anchoring", "disjoint-parallel-subagents"],
  );
  assert.deepEqual(
    [...parsePlaybooksFromPackVersion("1.0", "enabled")].sort(),
    ["checklist-anchoring", "disjoint-parallel-subagents"],
  );
});

test("10. Toggling Playbook B while Playbook A is active preserves Playbook A adoptedAt and afterSampleCount", () => {
  const t1 = T0 + 10 * DAY;
  const t2 = T0 + 24 * DAY;

  const events: HarnessAdoptionEvent[] = [
    makeAdoption("e1", "claude", "enabled", t1, "v2:checklist-anchoring"),
    makeAdoption(
      "e2",
      "claude",
      "enabled",
      t2,
      "v2:checklist-anchoring,small-task-fast-path",
    ),
  ];

  const episodes: HarnessEpisode[] = [
    // Before t1 M/L (N=5): high rework, no plan
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`ml-pre-${i}`, {
        agent: "claude",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 80_000,
        reworkCount: i < 4 ? 1 : 0,
        usedPlanTool: false,
      }),
    ),
    // Between t1 and t2 M/L (N=3): checklist-anchoring already active -> must NOT be dropped!
    ...Array.from({ length: 3 }, (_, i) =>
      makeEpisode(`ml-mid-${i}`, {
        agent: "claude",
        startedAt: t1 + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        usedPlanTool: true,
      }),
    ),
    // After t2 M/L (N=3): total after for checklist-anchoring = 6
    ...Array.from({ length: 3 }, (_, i) =>
      makeEpisode(`ml-post-${i}`, {
        agent: "claude",
        startedAt: t2 + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        usedPlanTool: true,
      }),
    ),
    // Before t2 S (N=5): slow small tasks with unnecessary plan tool
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`s-pre-${i}`, {
        agent: "claude",
        startedAt: t1 + i * DAY + 500,
        fileCount: 1,
        durationMs: 25_000,
        usedPlanTool: true,
      }),
    ),
    // After t2 S (N=5): fast-path S tasks without plan or subagent
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`s-post-${i}`, {
        agent: "claude",
        startedAt: t2 + (i + 1) * DAY + 500,
        fileCount: 1,
        durationMs: 8_000,
        usedPlanTool: false,
        usedSubagent: false,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const checklist = report.playbookEvaluations.find(
    (p) => p.agent === "claude" && p.playbookId === "checklist-anchoring",
  );
  const fastPath = report.playbookEvaluations.find(
    (p) => p.agent === "claude" && p.playbookId === "small-task-fast-path",
  );
  const parallel = report.playbookEvaluations.find(
    (p) => p.agent === "claude" && p.playbookId === "disjoint-parallel-subagents",
  );

  assert.ok(checklist);
  assert.equal(checklist.isActive, true);
  assert.equal(checklist.adoptedAt, t1);
  assert.equal(checklist.beforeSampleCount, 5);
  assert.equal(checklist.afterSampleCount, 6);
  assert.equal(checklist.complianceRate, 1);
  assert.equal(checklist.complianceDelta, 1);
  assert.equal(checklist.verdict, "effective");

  assert.ok(fastPath);
  assert.equal(fastPath.isActive, true);
  assert.equal(fastPath.adoptedAt, t2);
  assert.equal(fastPath.beforeSampleCount, 5);
  assert.equal(fastPath.afterSampleCount, 5);
  assert.equal(fastPath.complianceRate, 1);
  assert.equal(fastPath.complianceDelta, 1);
  assert.equal(fastPath.verdict, "effective");

  assert.equal(parallel, undefined);
});

test("11. Playbook-specific compliance (parallelizable M/L, S regression) and zero ghost warnings when inactive", () => {
  const t1 = T0 + 10 * DAY;
  const t2 = T0 + 25 * DAY;

  // Part A: disjoint-parallel-subagents uses parallelizable M/L when >=2 exist, and small-task-fast-path detects S regression
  const eventsActive: HarnessAdoptionEvent[] = [
    makeAdoption(
      "e1",
      "codex",
      "enabled",
      t1,
      "v2:disjoint-parallel-subagents,small-task-fast-path",
    ),
  ];
  const episodesA: HarnessEpisode[] = [
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`mlb-${i}`, {
        agent: "codex",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
      }),
    ),
    // After M/L (5 episodes): 2 parallelizable (1 usedSubagent, 1 did not -> 0.5), 3 non-parallelizable (0 usedSubagent)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`mla-${i}`, {
        agent: "codex",
        startedAt: t1 + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        isParallelizable: i < 2,
        usedSubagent: i === 0,
      }),
    ),
    // Before S (5 episodes): fast, no plan
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`sb-${i}`, {
        agent: "codex",
        startedAt: T0 + i * DAY + 500,
        fileCount: 1,
        durationMs: 10_000,
        usedPlanTool: false,
      }),
    ),
    // After S (5 episodes): slow (+80%) with plan ceremony overhead
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`sa-${i}`, {
        agent: "codex",
        startedAt: t1 + (i + 1) * DAY + 500,
        fileCount: 1,
        durationMs: 18_000,
        usedPlanTool: i < 3,
      }),
    ),
  ];

  const repA = evaluateHarnessAdoptions(episodesA, eventsActive, { minSamples: 5 });
  const parEval = repA.playbookEvaluations.find(
    (p) => p.playbookId === "disjoint-parallel-subagents",
  )!;
  assert.equal(parEval.complianceRate, 0.5);

  const fastEval = repA.playbookEvaluations.find(
    (p) => p.playbookId === "small-task-fast-path",
  )!;
  assert.equal(fastEval.complianceRate, 0.4);
  assert.ok(
    fastEval.verdict === "tighten_small_task_floor" ||
      fastEval.verdict === "rollback_recommended",
  );
  assert.ok(fastEval.warnings.length > 0);

  // Part B: Disabling pack clears warnings on BOTH AgentAdoptionEvaluation and PlaybookAdoptionEvaluation
  const eventsDisabled: HarnessAdoptionEvent[] = [
    makeAdoption("e2", "pi", "enabled", t1, "v2:checklist-anchoring"),
    makeAdoption("d2", "pi", "disabled", t2, "v2:none"),
  ];
  const episodesB: HarnessEpisode[] = [
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`pi-b-${i}`, {
        agent: "pi",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
      }),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`pi-a-${i}`, {
        agent: "pi",
        startedAt: t1 + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 60_000,
        usedPlanTool: false,
        reworkCount: 1,
      }),
    ),
  ];

  const repB = evaluateHarnessAdoptions(episodesB, eventsDisabled, { minSamples: 5 });
  const agentEvalB = repB.evaluations[0]!;
  const pbEvalB = repB.playbookEvaluations[0]!;
  assert.equal(agentEvalB.isActive, false);
  assert.equal(agentEvalB.disabledAt, t2);
  assert.deepEqual(agentEvalB.warnings, []);

  assert.equal(pbEvalB.isActive, false);
  assert.equal(pbEvalB.disabledAt, t2);
  assert.deepEqual(pbEvalB.warnings, []);
});

test("12. medianTokensPerFile and verifiedPassRate propagate to AdoptionScaleDelta and boost netBenefitScore", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a1", "claude", "enabled", adoptTs, "v2:checklist-anchoring")];
  const episodes: HarnessEpisode[] = [
    // Before: 4 files, 4_000 tokens -> 1_000 tokens/file, verifiedPass=false (0%)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`b${i}`, {
        agent: "claude",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
        totalInputTokens: 4_000,
        verifiedPass: false,
      }),
    ),
    // After: 4 files, 2_000 tokens -> 500 tokens/file (-50%), verifiedPass=true (100%)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "claude",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        usedPlanTool: true,
        totalInputTokens: 2_000,
        verifiedPass: true,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const ev = report.evaluations[0]!;
  assert.equal(ev.mlDelta.before.medianTokensPerFile, 1_000);
  assert.equal(ev.mlDelta.after.medianTokensPerFile, 500);
  assert.equal(ev.mlDelta.tokensPerFileDeltaRatio, -0.5);
  assert.equal(ev.mlDelta.before.verifiedPassRate, 0);
  assert.equal(ev.mlDelta.after.verifiedPassRate, 1);
  assert.equal(ev.mlDelta.verifiedPassRateDelta, 1);
  // verifiedPassRateDelta (+1 * 0.25) lifts neutral rework/duration into effective
  assert.equal(ev.netBenefitScore, 0.25);
  assert.equal(ev.verdict, "effective");
  const pbEv = report.playbookEvaluations.find(
    (p) => p.playbookId === "checklist-anchoring",
  );
  assert.ok(pbEv?.evidenceSummary?.includes("验证通过率 +100%"));
});

test("12b. Parallel subagents playbook waives raw token penalty when verifiedPassRate jumps >= 15% and emits evidenceSummary", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [
    makeAdoption("a1", "antigravity", "enabled", adoptTs, "v2:disjoint-parallel-subagents"),
  ];
  const episodes: HarnessEpisode[] = [
    // Before: 5 episodes, verifiedPass=60% (3/5), 1_000 tokens/file, 40s (10s/file)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`b${i}`, {
        agent: "antigravity",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
        totalInputTokens: 4_000,
        verifiedPass: i < 3,
      }),
    ),
    // After: 5 episodes, parallel subagent used, verifiedPass=80% (+20%), token +95%, duration +40%
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "antigravity",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 56_000,
        totalInputTokens: 7_800,
        usedSubagent: true,
        verifiedPass: i < 4,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const parEv = report.playbookEvaluations.find(
    (p) => p.playbookId === "disjoint-parallel-subagents",
  )!;
  assert.equal(parEv.status, "evaluated");
  assert.notEqual(parEv.verdict, "rollback_recommended");
  assert.ok(parEv.evidenceSummary?.includes("验证通过率 +20%"));
  assert.ok(parEv.evidenceSummary?.includes("单文件耗时 +40%"));
  assert.ok(parEv.evidenceSummary?.includes("Token +95%"));
});

test("13. Token cost inflation penalty blocks 4x token-burning strategy from scoring effective and emits warning when active", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a1", "codex", "enabled", adoptTs, "v2:checklist-anchoring")];
  const episodes: HarnessEpisode[] = [
    // Before: 4 files, 40s (10s/file), 1_000 tokens/file (4_000 total), 0 rework
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`b${i}`, {
        agent: "codex",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
        totalInputTokens: 4_000,
        reworkCount: 0,
      }),
    ),
    // After: saves 10s (30s total -> -25% duration), flat rework (0), but burns 4x tokens (16_000 total -> +300%)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`a${i}`, {
        agent: "codex",
        startedAt: adoptTs + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 30_000,
        usedPlanTool: true,
        totalInputTokens: 16_000,
        reworkCount: 0,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const ev = report.evaluations[0]!;
  assert.equal(ev.mlDelta.tokensPerFileDeltaRatio, 3);
  assert.notEqual(ev.verdict, "effective");
  assert.ok(ev.netBenefitScore !== null && ev.netBenefitScore < 0);
  assert.ok(ev.warnings.some((w) => w.includes("Token") && w.includes("返工率")));

  const pb = report.playbookEvaluations.find((p) => p.playbookId === "checklist-anchoring")!;
  assert.notEqual(pb.verdict, "effective");
  assert.ok(pb.netBenefitScore !== null && pb.netBenefitScore < 0);
  assert.ok(pb.warnings.some((w) => w.includes("Token") && w.includes("返工率")));
});

test("14. targeted-verify-first tracks verifiedPass on M/L independently, rates effective when verifiedPass rises & rework drops, and emits zero ghost warnings when inactive", () => {
  const t1 = T0 + 10 * DAY;
  const t2 = T0 + 20 * DAY;
  const t3 = T0 + 35 * DAY;

  // Part A: checklist-anchoring enabled at t1; targeted-verify-first added at t2
  const eventsActive: HarnessAdoptionEvent[] = [
    makeAdoption("e1", "claude", "enabled", t1, "v2:checklist-anchoring"),
    makeAdoption(
      "e2",
      "claude",
      "enabled",
      t2,
      "v2:checklist-anchoring,targeted-verify-first",
    ),
  ];

  const episodesA: HarnessEpisode[] = [
    // Before t1 M/L (N=5): no plan, no verifiedPass, high rework (4/5)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`pre-${i}`, {
        agent: "claude",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 60_000,
        usedPlanTool: false,
        verifiedPass: false,
        reworkCount: i < 4 ? 1 : 0,
      }),
    ),
    // Between t1 and t2 M/L (N=5): checklist-anchoring active, targeted-verify-first NOT active yet (low verifiedPass=0/5, rework=3/5)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`mid-${i}`, {
        agent: "claude",
        startedAt: t1 + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 50_000,
        usedPlanTool: true,
        verifiedPass: false,
        reworkCount: i < 3 ? 1 : 0,
      }),
    ),
    // After t2 M/L (N=5): both active, verifiedPass rises to 5/5 (100%), rework drops to 0/5
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`post-${i}`, {
        agent: "claude",
        startedAt: t2 + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        usedPlanTool: true,
        verifiedPass: true,
        reworkCount: 0,
      }),
    ),
    // S-bucket episodes after t2 with verifiedPass=false MUST NOT pollute M/L targeted-verify-first compliance
    ...Array.from({ length: 4 }, (_, i) =>
      makeEpisode(`s-post-${i}`, {
        agent: "claude",
        startedAt: t2 + (i + 1) * DAY + 500,
        fileCount: 1,
        durationMs: 5_000,
        verifiedPass: false,
      }),
    ),
  ];

  const repA = evaluateHarnessAdoptions(episodesA, eventsActive, { minSamples: 5 });
  const checklist = repA.playbookEvaluations.find(
    (p) => p.agent === "claude" && p.playbookId === "checklist-anchoring",
  )!;
  const verifyFirst = repA.playbookEvaluations.find(
    (p) => p.agent === "claude" && p.playbookId === "targeted-verify-first",
  )!;

  assert.equal(checklist.adoptedAt, t1);
  assert.equal(checklist.afterSampleCount, 10);

  assert.equal(verifyFirst.isActive, true);
  assert.equal(verifyFirst.adoptedAt, t2);
  assert.equal(verifyFirst.beforeSampleCount, 10);
  assert.equal(verifyFirst.afterSampleCount, 5);
  assert.equal(verifyFirst.complianceRate, 1);
  assert.equal(verifyFirst.complianceDelta, 1);
  assert.equal(verifyFirst.verdict, "effective");
  assert.ok(verifyFirst.netBenefitScore !== null && verifyFirst.netBenefitScore >= 0.03);
  assert.deepEqual(verifyFirst.warnings, []);

  // Part B: Inactive targeted-verify-first with low compliance & negative benefit emits zero ghost warnings
  const eventsDisabled: HarnessAdoptionEvent[] = [
    makeAdoption("e3", "pi", "enabled", t1, "v2:targeted-verify-first"),
    makeAdoption("d3", "pi", "disabled", t3, "v2:none"),
  ];
  const episodesB: HarnessEpisode[] = [
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`pi-b-${i}`, {
        agent: "pi",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 40_000,
        verifiedPass: true,
        reworkCount: 0,
      }),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`pi-a-${i}`, {
        agent: "pi",
        startedAt: t1 + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 80_000,
        verifiedPass: false,
        reworkCount: 1,
        hasUserCorrection: true,
      }),
    ),
  ];

  const repB = evaluateHarnessAdoptions(episodesB, eventsDisabled, { minSamples: 5 });
  const verifyDisabled = repB.playbookEvaluations.find(
    (p) => p.agent === "pi" && p.playbookId === "targeted-verify-first",
  )!;
  assert.equal(verifyDisabled.isActive, false);
  assert.equal(verifyDisabled.disabledAt, t3);
  assert.equal(verifyDisabled.complianceRate, 0);
  assert.equal(verifyDisabled.verdict, "low_compliance");
  assert.deepEqual(verifyDisabled.warnings, []);
});

test("15. rollupChildSessionEpisodes merges disjoint subagent edits into parent L-bucket episode, handles raw parentSessionId & 3-level nesting, and preserves orphans", () => {
  const mkSession = (
    sessionId: string,
    agent: TraceSession["agent"],
    parentSessionId?: string,
    startedAt = T0,
  ): TraceSession => ({
    sessionId,
    agent,
    filePath: `/tmp/${sessionId}.jsonl`,
    projectKey: "alpha",
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    startedAt,
    lastActiveAt: startedAt + 30_000,
    turnCount: 2,
    tokens: emptyTokenAmount(),
  });

  const mkEp = (
    episodeId: string,
    sessionId: string,
    agent: TraceSession["agent"],
    startedAt: number,
    durationMs: number,
    files: string[],
    opts: {
      usedSubagent?: boolean;
      usedPlanTool?: boolean;
      reworkCount?: number;
      hasUserCorrection?: boolean;
      compactionCount?: number;
      totalInputTokens?: number;
      verifiedPass?: boolean;
    } = {},
  ): HarnessEpisode => ({
    episodeId,
    sessionId,
    agent,
    projectKey: "alpha",
    startedAt,
    endedAt: startedAt + durationMs,
    durationMs,
    usedPlanTool: opts.usedPlanTool ?? false,
    usedSubagent: opts.usedSubagent ?? false,
    compactionCount: opts.compactionCount ?? 0,
    totalInputTokens: opts.totalInputTokens ?? 500,
    reworkCount: opts.reworkCount ?? 0,
    hasUserCorrection: opts.hasUserCorrection ?? false,
    verifiedPass: opts.verifiedPass ?? false,
    dag: {
      uniqueMutatedFiles: files,
      parallelComponentCount: files.length > 0 ? 1 : 0,
      components: [],
      verifyDurationMs: 0,
      serialDurationMs: durationMs,
      criticalPathDurationMs: durationMs,
      parallelOverheadMs: 0,
      estimatedSavedMs: 0,
      theoreticalSpeedup: 1.0,
      isParallelizable: false,
    },
  });

  // Case 1: Parent mutates 0 files (usedSubagent=true), 2 children each mutate 3 disjoint files
  const rootSid = "antigravity:root-1";
  const child1Sid = "antigravity:child-1";
  const child2Sid = "antigravity:child-2";
  // Case 2: Unprefixed parentSessionId ("root-2") + 3-level nesting (root-2 -> mid-2 -> grand-2)
  const root2Sid = "antigravity:root-2";
  const mid2Sid = "antigravity:mid-2";
  const grand2Sid = "antigravity:grand-2";
  // Case 3: Orphan child whose parent is NOT in sessions window
  const orphanSid = "antigravity:orphan-1";

  const sessions: TraceSession[] = [
    mkSession(rootSid, "antigravity", undefined, T0),
    mkSession(child1Sid, "antigravity", rootSid, T0 + 2_000),
    mkSession(child2Sid, "antigravity", rootSid, T0 + 2_500),
    mkSession(root2Sid, "antigravity", undefined, T0 + 200_000),
    mkSession(mid2Sid, "antigravity", "root-2", T0 + 201_000),
    mkSession(grand2Sid, "antigravity", "mid-2", T0 + 202_000),
    mkSession(orphanSid, "antigravity", "missing-parent-999", T0 + 400_000),
  ];

  const parent1Ep = mkEp("ep-root1", rootSid, "antigravity", T0, 5_000, [], {
    usedSubagent: true,
    usedPlanTool: true,
    totalInputTokens: 1_000,
  });
  const child1Ep = mkEp(
    "ep-c1",
    child1Sid,
    "antigravity",
    T0 + 2_000,
    20_000,
    ["/repo/a1.ts", "/repo/a2.ts", "/repo/a3.ts"],
    { reworkCount: 1, totalInputTokens: 2_000 },
  );
  const child2Ep = mkEp(
    "ep-c2",
    child2Sid,
    "antigravity",
    T0 + 2_500,
    20_000,
    ["/repo/b1.ts", "/repo/b2.ts", "/repo/b3.ts"],
    { verifiedPass: true, compactionCount: 1, totalInputTokens: 2_500 },
  );

  // Multiple episodes on root2 to verify time-window matching
  const root2EpEarly = mkEp("ep-root2-early", root2Sid, "antigravity", T0 + 200_000, 15_000, [
    "/repo/r1.ts",
  ]);
  const root2EpLate = mkEp("ep-root2-late", root2Sid, "antigravity", T0 + 350_000, 10_000, [
    "/repo/r2.ts",
  ]);
  const mid2Ep = mkEp(
    "ep-mid2",
    mid2Sid,
    "antigravity",
    T0 + 201_000,
    10_000,
    ["/repo/m1.ts", "/repo/m2.ts"],
  );
  const grand2Ep = mkEp(
    "ep-grand2",
    grand2Sid,
    "antigravity",
    T0 + 202_000,
    10_000,
    ["/repo/g1.ts", "/repo/g2.ts"],
    { hasUserCorrection: true },
  );

  const orphanEp = mkEp("ep-orphan", orphanSid, "antigravity", T0 + 400_000, 12_000, [
    "/repo/o1.ts",
    "/repo/o2.ts",
    "/repo/o3.ts",
  ]);

  const inputEpisodes = [
    parent1Ep,
    child1Ep,
    child2Ep,
    root2EpEarly,
    root2EpLate,
    mid2Ep,
    grand2Ep,
    orphanEp,
  ];
  const rolled = rollupChildSessionEpisodes(sessions, inputEpisodes);

  // Children merged into parents are removed from top-level; orphan stays
  assert.deepEqual(
    rolled.map((e) => e.episodeId),
    ["ep-root1", "ep-root2-early", "ep-root2-late", "ep-orphan"],
  );

  // Verify immutability of original parent1Ep
  assert.equal(parent1Ep.dag.uniqueMutatedFiles.length, 0);

  // Case 1 assertions: L bucket (6 files), usedSubagent=true, parallelComponentCount=2, speedup=2.0 -> counts as compliant!
  const merged1 = rolled[0]!;
  assert.equal(classifyScaleBucket(merged1.dag.uniqueMutatedFiles.length), "L");
  assert.deepEqual(merged1.dag.uniqueMutatedFiles, [
    "/repo/a1.ts",
    "/repo/a2.ts",
    "/repo/a3.ts",
    "/repo/b1.ts",
    "/repo/b2.ts",
    "/repo/b3.ts",
  ]);
  assert.equal(merged1.usedSubagent, true);
  assert.equal(merged1.usedPlanTool, true);
  assert.equal(merged1.dag.isParallelizable, false);
  assert.equal(merged1.dag.parallelComponentCount, 2);
  assert.equal(merged1.dag.theoreticalSpeedup, 2.0);
  assert.equal(merged1.endedAt, T0 + 22_500);
  assert.equal(merged1.durationMs, 22_500);
  assert.equal(merged1.reworkCount, 1);
  assert.equal(merged1.compactionCount, 1);
  assert.equal(merged1.verifiedPass, true);
  assert.equal(merged1.totalInputTokens, 5_500);

  // Case 2 assertions: mid2 + grand2 both rolled into root2EpEarly (not root2EpLate)
  const merged2Early = rolled[1]!;
  assert.deepEqual(merged2Early.dag.uniqueMutatedFiles, [
    "/repo/g1.ts",
    "/repo/g2.ts",
    "/repo/m1.ts",
    "/repo/m2.ts",
    "/repo/r1.ts",
  ]);
  assert.equal(merged2Early.usedSubagent, true);
  assert.equal(merged2Early.hasUserCorrection, true);
  assert.equal(rolled[2]!.dag.uniqueMutatedFiles.length, 1);

  // Case 3 assertions: orphan preserved untouched
  assert.equal(rolled[3]!.episodeId, "ep-orphan");
  assert.deepEqual(rolled[3]!.dag.uniqueMutatedFiles, [
    "/repo/o1.ts",
    "/repo/o2.ts",
    "/repo/o3.ts",
  ]);

  // Verify AuditHarnessEfficacy end-to-end integration with AuditHarnessEfficacy.execute()
  const adoptTs = T0 - 1_000;
  const subagentInv: ToolInvocation = {
    invocationId: `${rootSid}:inv_1`,
    sessionId: rootSid,
    turnId: `${rootSid}:turn_1`,
    seq: 1,
    timestamp: T0 + 500,
    toolName: "invoke_subagent",
    rawToolName: "invoke_subagent",
    actionKind: "other",
    isError: 0,
  };
  const mkMutateInv = (sid: string, seq: number, file: string, ts: number): ToolInvocation => ({
    invocationId: `${sid}:inv_${seq}`,
    sessionId: sid,
    turnId: `${sid}:turn_1`,
    seq,
    timestamp: ts,
    toolName: "edit",
    rawToolName: "edit_file",
    actionKind: "file_mutate",
    primaryTarget: file,
    durationMs: 10_000,
    isError: 0,
  });
  const mkUserTurn = (sid: string, ts: number): TraceTurn => ({
    turnId: `${sid}:turn_1`,
    sessionId: sid,
    seq: 1,
    role: "user",
    timestamp: ts,
    textContent: "implement feature",
    tokens: emptyTokenAmount(),
  });

  const storeData = [
    {
      session: mkSession(rootSid, "antigravity", undefined, T0),
      turns: [mkUserTurn(rootSid, T0)],
      invocations: [subagentInv],
    },
    {
      session: mkSession(child1Sid, "antigravity", rootSid, T0 + 2_000),
      turns: [mkUserTurn(child1Sid, T0 + 2_000)],
      invocations: [
        mkMutateInv(child1Sid, 1, "/repo/a1.ts", T0 + 2_000),
        mkMutateInv(child1Sid, 2, "/repo/a2.ts", T0 + 12_000),
        mkMutateInv(child1Sid, 3, "/repo/a3.ts", T0 + 22_000),
      ],
    },
    {
      session: mkSession(child2Sid, "antigravity", rootSid, T0 + 2_500),
      turns: [mkUserTurn(child2Sid, T0 + 2_500)],
      invocations: [
        mkMutateInv(child2Sid, 1, "/repo/b1.ts", T0 + 2_500),
        mkMutateInv(child2Sid, 2, "/repo/b2.ts", T0 + 12_500),
        mkMutateInv(child2Sid, 3, "/repo/b3.ts", T0 + 22_500),
      ],
    },
  ];
  const auditStore = {
    listSessionsWithData: () => storeData,
    listSubagentRuns: () => [],
    upsertSubagentRuns: () => {},
    listHarnessAdoptions: () => [
      makeAdoption("a-par", "antigravity", "enabled", adoptTs, "v2:disjoint-parallel-subagents"),
    ],
    recordPolicyHit: () => {},
    listPolicyHitStats: () => [],
  } as unknown as TraceStore;

  const auditRes = new AuditHarnessEfficacy(auditStore).execute({
    days: null,
    includeAb: true,
    minSamples: 1,
  });
  assert.equal(auditRes.totalEpisodes, 1);
  assert.equal(auditRes.scaleCounts.L, 1);
  const parPb = auditRes.abReport?.playbookEvaluations.find(
    (p) => p.agent === "antigravity" && p.playbookId === "disjoint-parallel-subagents",
  );
  assert.ok(parPb);
  assert.equal(parPb.afterSampleCount, 1);
  assert.equal(parPb.complianceRate, 1);
});

test("17. A/B token delta prefers netBurnTokens over cache-read-inflated totalInputTokens and guards small samples", () => {
  const adoptTs = T0 + 10 * DAY;
  const events = [makeAdoption("a-burn", "pi", "enabled", adoptTs, "v2:checklist-anchoring")];
  // Before: 12 episodes, raw totalInputTokens=800k (mostly cacheRead), real netBurnTokens=20k
  const beforeEps = Array.from({ length: 12 }, (_, i) =>
    makeEpisode(`before-${i}`, {
      agent: "pi",
      startedAt: T0 + i * 10_000,
      fileCount: 4,
      durationMs: 40_000,
      totalInputTokens: 800_000,
      netBurnTokens: 20_000,
      reworkCount: 1,
    }),
  );
  // After: 6 episodes (<10), raw cacheRead jumps +51% to 1.21M, but real netBurnTokens drops -10% to 18k
  const afterEps = Array.from({ length: 6 }, (_, i) =>
    makeEpisode(`after-${i}`, {
      agent: "pi",
      startedAt: adoptTs + (i + 1) * 10_000,
      fileCount: 4,
      durationMs: 40_000,
      usedPlanTool: true,
      totalInputTokens: 1_210_000,
      netBurnTokens: 18_000,
      reworkCount: 0,
    }),
  );

  const report = evaluateHarnessAdoptions([...beforeEps, ...afterEps], events, { minSamples: 5 });
  const ev = report.evaluations[0]!;
  assert.equal(ev.mlDelta.before.medianTokensPerFile, 5_000);
  assert.equal(ev.mlDelta.after.medianTokensPerFile, 4_500);
  assert.equal(ev.mlDelta.tokensPerFileDeltaRatio, -0.1);
  const pbEv = report.playbookEvaluations.find((p) => p.playbookId === "checklist-anchoring")!;
  assert.equal(pbEv.verdict, "effective");
  assert.ok(!pbEv.evidenceSummary?.includes("Token +"));

  // Small sample (<10) suppresses moderate +50% netBurn jitter from evidenceSummary, while >=10 surfaces it
  const afterModerateSmall = Array.from({ length: 6 }, (_, i) =>
    makeEpisode(`after-mod-s-${i}`, {
      agent: "pi",
      startedAt: adoptTs + (i + 1) * 10_000,
      fileCount: 4,
      durationMs: 40_000,
      usedPlanTool: true,
      netBurnTokens: 30_000, // +50%
    }),
  );
  const smallReport = evaluateHarnessAdoptions([...beforeEps, ...afterModerateSmall], events, {
    minSamples: 5,
  });
  const smallPb = smallReport.playbookEvaluations.find((p) => p.playbookId === "checklist-anchoring")!;
  assert.ok(!smallPb.evidenceSummary?.includes("Token"));

  const afterModerateLarge = Array.from({ length: 10 }, (_, i) =>
    makeEpisode(`after-mod-l-${i}`, {
      agent: "pi",
      startedAt: adoptTs + (i + 1) * 10_000,
      fileCount: 4,
      durationMs: 40_000,
      usedPlanTool: true,
      netBurnTokens: 30_000, // +50% with N=10
    }),
  );
  const largeReport = evaluateHarnessAdoptions([...beforeEps, ...afterModerateLarge], events, {
    minSamples: 5,
  });
  const largePb = largeReport.playbookEvaluations.find((p) => p.playbookId === "checklist-anchoring")!;
  assert.ok(largePb.evidenceSummary?.includes("Token +50%"));
});

test("18. disjoint-parallel-subagents gates low_compliance behind parallelizable sample count", () => {
  const adoptTs = T0 + 10 * DAY;
  const events: HarnessAdoptionEvent[] = [
    makeAdoption("e-par", "codex", "enabled", adoptTs, "v2:disjoint-parallel-subagents"),
  ];
  const beforeEps = Array.from({ length: 5 }, (_, i) =>
    makeEpisode(`b-${i}`, {
      agent: "codex",
      startedAt: T0 + i * DAY,
      fileCount: 4,
      durationMs: 40_000,
    }),
  );

  // 6 M/L episodes after adoption, but only 2 are parallelizable (0 usedSubagent -> complianceRate=0)
  // Must stay pending_samples with afterSampleCount=2 (2/5), NOT low_compliance!
  const afterTooFewParallel = Array.from({ length: 6 }, (_, i) =>
    makeEpisode(`a-few-${i}`, {
      agent: "codex",
      startedAt: adoptTs + (i + 1) * DAY,
      fileCount: 4,
      durationMs: 40_000,
      isParallelizable: i < 2,
      usedSubagent: false,
    }),
  );
  const resPending = evaluateHarnessAdoptions(
    [...beforeEps, ...afterTooFewParallel],
    events,
    { minSamples: 5 },
  );
  const pbPending = resPending.playbookEvaluations.find(
    (p) => p.playbookId === "disjoint-parallel-subagents",
  )!;
  assert.equal(pbPending.status, "insufficient_samples");
  assert.equal(pbPending.verdict, "pending_samples");
  assert.equal(pbPending.afterSampleCount, 2);
  assert.equal(pbPending.netBenefitScore, null);
  assert.match(pbPending.recommendation, /可并行任务样本仅 2\/5/);
  assert.deepEqual(pbPending.warnings, []);

  // Once >= 5 parallelizable tasks accumulate with 0 compliance -> evaluates to low_compliance
  const afterEnoughParallel = Array.from({ length: 5 }, (_, i) =>
    makeEpisode(`a-enough-${i}`, {
      agent: "codex",
      startedAt: adoptTs + (i + 1) * DAY,
      fileCount: 4,
      durationMs: 40_000,
      isParallelizable: true,
      usedSubagent: false,
    }),
  );
  const resLow = evaluateHarnessAdoptions(
    [...beforeEps, ...afterEnoughParallel],
    events,
    { minSamples: 5 },
  );
  const pbLow = resLow.playbookEvaluations.find(
    (p) => p.playbookId === "disjoint-parallel-subagents",
  )!;
  assert.equal(pbLow.status, "evaluated");
  assert.equal(pbLow.verdict, "low_compliance");
  assert.equal(pbLow.afterSampleCount, 5);
  assert.ok(pbLow.warnings.length > 0);
});

test("19. promoted_to_top resets observation window without polluting baseline with pre-promotion episodes", () => {
  const tEnable = T0 + 10 * DAY;
  const tPromote = T0 + 25 * DAY;

  const events: HarnessAdoptionEvent[] = [
    makeAdoption("e1", "pi", "enabled", tEnable, "v2:checklist-anchoring"),
    {
      adoptionId: "e2",
      agent: "pi",
      packVersion: "v2:checklist-anchoring",
      action: "enabled",
      adoptedAt: tPromote,
      note: "promoted_to_top",
    },
  ];

  const episodes: HarnessEpisode[] = [
    // Pure baseline before tEnable (N=5, rework=1)
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`pre-${i}`, {
        agent: "pi",
        startedAt: T0 + i * DAY,
        fileCount: 4,
        durationMs: 60_000,
        reworkCount: 1,
        usedPlanTool: false,
      }),
    ),
    // Pre-promotion active period [tEnable, tPromote): N=5 ignored checklist & 0 rework
    // Must neither count into afterEps nor leak into beforeEps!
    ...Array.from({ length: 5 }, (_, i) =>
      makeEpisode(`mid-${i}`, {
        agent: "pi",
        startedAt: tEnable + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 60_000,
        reworkCount: 0,
        usedPlanTool: false,
      }),
    ),
    // Post-promotion observation period (>= tPromote): only 2 samples so far, compliant
    ...Array.from({ length: 2 }, (_, i) =>
      makeEpisode(`post-${i}`, {
        agent: "pi",
        startedAt: tPromote + (i + 1) * DAY,
        fileCount: 4,
        durationMs: 40_000,
        reworkCount: 0,
        usedPlanTool: true,
      }),
    ),
  ];

  const report = evaluateHarnessAdoptions(episodes, events, { minSamples: 5 });
  const pb = report.playbookEvaluations.find(
    (p) => p.agent === "pi" && p.playbookId === "checklist-anchoring",
  )!;
  assert.equal(pb.isActive, true);
  assert.equal(pb.adoptedAt, tPromote);
  assert.equal(pb.beforeSampleCount, 5);
  assert.equal(pb.afterSampleCount, 2);
  assert.equal(pb.status, "insufficient_samples");
  assert.equal(pb.verdict, "pending_samples");
  assert.equal(pb.complianceRate, 1);

  // Add 3 more post-promotion samples (total 5) -> evaluates against pure pre-tEnable baseline (5/5 rework -> 0/5 rework)
  const extraPost = Array.from({ length: 3 }, (_, i) =>
    makeEpisode(`post-extra-${i}`, {
      agent: "pi",
      startedAt: tPromote + (i + 3) * DAY,
      fileCount: 4,
      durationMs: 40_000,
      reworkCount: 0,
      usedPlanTool: true,
    }),
  );
  const fullReport = evaluateHarnessAdoptions([...episodes, ...extraPost], events, {
    minSamples: 5,
  });
  const fullPb = fullReport.playbookEvaluations.find(
    (p) => p.agent === "pi" && p.playbookId === "checklist-anchoring",
  )!;
  assert.equal(fullPb.status, "evaluated");
  assert.equal(fullPb.verdict, "effective");
  assert.equal(fullPb.beforeSampleCount, 5);
  assert.equal(fullPb.afterSampleCount, 5);
  assert.ok(fullPb.evidenceSummary?.includes("返工 -100%"));
});
