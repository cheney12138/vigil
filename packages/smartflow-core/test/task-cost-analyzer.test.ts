import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyzeTaskCosts,
  auditTaskCost,
  buildGuardrailOpportunities,
  buildGuardrailScorecard,
  emptyTokenAmount,
  type PolicyHitRecord,
  type SubagentRun,
  type ToolInvocation,
  type TraceSession,
  type TraceStore,
  type TraceTurn,
} from "../index.js";

const T0 = 1_700_000_000_000;

function makeSession(
  sessionId: string,
  opts: Partial<TraceSession> = {},
): TraceSession {
  const agent = opts.agent ?? (sessionId.includes(":") ? (sessionId.split(":")[0] as TraceSession["agent"]) : "pi");
  return {
    sessionId,
    agent,
    filePath: `/tmp/${sessionId.replace(":", "_")}.jsonl`,
    projectKey: "vigil",
    startedAt: T0,
    lastActiveAt: T0 + 60_000,
    turnCount: 0,
    tokens: emptyTokenAmount(),
    ...opts,
  };
}

function makeTurn(
  sessionId: string,
  seq: number,
  role: TraceTurn["role"],
  opts: {
    textContent?: string;
    model?: string;
    tsOffsetMs?: number;
    burnInput?: number;
    burnOutput?: number;
    cacheRead?: number;
    cacheWrite?: number;
  } = {},
): TraceTurn {
  return {
    turnId: `${sessionId}:t${seq}`,
    sessionId,
    seq,
    role,
    timestamp: T0 + (opts.tsOffsetMs ?? seq * 1_000),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.textContent !== undefined ? { textContent: opts.textContent } : {}),
    tokens: {
      burn: {
        input: opts.burnInput ?? 0,
        output: opts.burnOutput ?? 0,
      },
      cache: {
        read: opts.cacheRead ?? 0,
        write: opts.cacheWrite ?? 0,
      },
    },
  };
}

function makeInv(
  sessionId: string,
  seq: number,
  turnId: string,
  opts: Partial<ToolInvocation> = {},
): ToolInvocation {
  return {
    invocationId: `${sessionId}:inv${seq}`,
    sessionId,
    turnId,
    seq,
    timestamp: T0 + seq * 1_000,
    toolName: "read",
    rawToolName: "read",
    actionKind: "file_read",
    isError: 0,
    ...opts,
  };
}

test("1. Anti-double-counting: child sessions & Pi SubagentRuns merge into parent episodes without duplicating totals", () => {
  const parent = makeSession("pi:parent_1", {
    agent: "pi",
    startedAt: T0,
    lastActiveAt: T0 + 900_000,
  });

  // Episode 1: T0 .. T0 + 30_000
  const pU1 = makeTurn(parent.sessionId, 1, "user", {
    textContent: "实现任务成本分析模块",
    tsOffsetMs: 0,
  });
  const pA1 = makeTurn(parent.sessionId, 2, "assistant", {
    tsOffsetMs: 10_000,
    burnInput: 2_000,
    burnOutput: 800,
    cacheRead: 10_000,
  });
  const pInv1 = makeInv(parent.sessionId, 1, pA1.turnId, {
    actionKind: "file_mutate",
    toolName: "edit",
    rawToolName: "edit",
    primaryTarget: "/repo/a.ts",
    timestamp: T0 + 11_000,
  });
  const pInv2 = makeInv(parent.sessionId, 2, pA1.turnId, {
    actionKind: "file_mutate",
    toolName: "edit",
    rawToolName: "edit",
    primaryTarget: "/repo/b.ts",
    timestamp: T0 + 12_000,
  });
  const pInv3 = makeInv(parent.sessionId, 3, pA1.turnId, {
    actionKind: "file_mutate",
    toolName: "edit",
    rawToolName: "edit",
    primaryTarget: "/repo/c.ts",
    timestamp: T0 + 13_000,
  });

  // Episode 2: T0 + 600_000 .. T0 + 620_000
  const pU2 = makeTurn(parent.sessionId, 3, "user", {
    textContent: "补充导出并校验类型",
    tsOffsetMs: 600_000,
  });
  const pA2 = makeTurn(parent.sessionId, 4, "assistant", {
    tsOffsetMs: 620_000,
    burnInput: 1_500,
    burnOutput: 500,
    cacheRead: 12_000,
  });
  const pInv4 = makeInv(parent.sessionId, 4, pA2.turnId, {
    actionKind: "file_mutate",
    toolName: "edit",
    rawToolName: "edit",
    primaryTarget: "/repo/index.ts",
    timestamp: T0 + 621_000,
  });

  // Child session with unprefixed parentSessionId ("parent_1") during Episode 1
  const child = makeSession("pi:run_dup_1", {
    agent: "pi",
    parentSessionId: "parent_1",
    subagentType: "worker",
    startedAt: T0 + 15_000,
    lastActiveAt: T0 + 25_000,
  });
  const cA1 = makeTurn(child.sessionId, 1, "assistant", {
    tsOffsetMs: 20_000,
    burnInput: 4_000,
    burnOutput: 1_200,
    cacheRead: 5_000,
    cacheWrite: 1_000,
  });

  // Same-source Pi SubagentRun (runId matches child rawId + identical tokens) -> must be deduplicated
  const dupRun: SubagentRun = {
    runId: "run_dup_1",
    parentSessionId: "pi:parent_1",
    agent: "worker",
    model: "claude-sonnet-4",
    tokens: {
      burn: { input: 4_000, output: 1_200 },
      cache: { read: 5_000, write: 1_000 },
    },
    turns: 1,
    exitCode: 0,
    timestamp: T0 + 15_500,
  };

  // Distinct Pi SubagentRun during Episode 2 (unprefixed parentSessionId)
  const metaRun2: SubagentRun = {
    runId: "run_meta_2",
    parentSessionId: "parent_1",
    agent: "reviewer",
    model: "claude-sonnet-4",
    tokens: {
      burn: { input: 3_000, output: 600 },
      cache: { read: 8_000, write: 0 },
    },
    turns: 2,
    exitCode: 0,
    timestamp: T0 + 615_000,
  };

  const report = analyzeTaskCosts({
    sessions: [
      {
        session: parent,
        turns: [pU1, pA1, pU2, pA2],
        invocations: [pInv1, pInv2, pInv3, pInv4],
      },
      {
        session: child,
        turns: [cA1],
        invocations: [],
      },
    ],
    subagentRuns: [dupRun, metaRun2],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 1_000_000,
  });

  assert.equal(report.totals.taskCount, 2);
  assert.equal(report.totals.sessionCount, 1);
  assert.equal(report.totals.subagentCallCount, 2);
  // Exact sums: main(2000+1500) + child(4000) + meta2(3000) = 10500
  assert.equal(report.totals.burnInput, 10_500);
  // main(800+500) + child(1200) + meta2(600) = 3100
  assert.equal(report.totals.burnOutput, 3_100);
  // main(10000+12000) + child(5000) + meta2(8000) = 35000
  assert.equal(report.totals.cacheRead, 35_000);
  assert.equal(report.totals.cacheWrite, 1_000);
  assert.equal(report.totals.subagentBurnTokens, 5_200 + 3_600);
  // Never fabricate dollar prices when cost data is absent
  assert.equal(report.totals.costUsd, undefined);
});

test("2. Fallback session unit when extractSessionEpisodes returns 0 episodes but assistant turns exist", () => {
  const s = makeSession("codex:no_user", {
    agent: "codex",
    title: "后台自检会话",
  });
  const a1 = makeTurn(s.sessionId, 1, "assistant", {
    burnInput: 1_200,
    burnOutput: 400,
    cacheRead: 3_000,
  });

  const report = analyzeTaskCosts({
    sessions: [{ session: s, turns: [a1], invocations: [] }],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 100_000,
  });

  assert.equal(report.totals.taskCount, 1);
  assert.equal(report.topTasks[0]!.intentTitle, "后台自检会话");
  assert.equal(report.topTasks[0]!.totalBurnInput, 1_200);
  assert.equal(report.topTasks[0]!.totalBurnOutput, 400);
});

test("3. High-cache-hit giant tool output & sustained >120k context stay silent (0 noise findings)", () => {
  const s1 = makeSession("claude:high_cache_tool", { agent: "claude" });
  const u1 = makeTurn(s1.sessionId, 1, "user", { textContent: "排查线上日志错误" });
  const a1 = makeTurn(s1.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 3_000,
    burnOutput: 400,
    cacheRead: 4_000,
  });
  const a2 = makeTurn(s1.sessionId, 3, "assistant", {
    tsOffsetMs: 4_000,
    burnInput: 18_000,
    burnOutput: 600,
    cacheRead: 7_000,
  });
  const a3 = makeTurn(s1.sessionId, 4, "assistant", {
    tsOffsetMs: 6_000,
    burnInput: 1_000,
    burnOutput: 300,
    cacheRead: 25_000,
  });
  const a4 = makeTurn(s1.sessionId, 5, "assistant", {
    tsOffsetMs: 8_000,
    burnInput: 1_000,
    burnOutput: 300,
    cacheRead: 26_000,
  });
  const giantRead = makeInv(s1.sessionId, 1, a1.turnId, {
    toolName: "read",
    rawToolName: "read",
    actionKind: "file_read",
    primaryTarget: "/var/log/huge-app.log",
    resultBytes: 64_000,
  });

  // Sustained >120k context with >90% cache hit rate
  const s2 = makeSession("claude:high_cache_ctx", { agent: "claude" });
  const u2 = makeTurn(s2.sessionId, 1, "user", { textContent: "高缓存命中长上下文重构" });
  const highCtxTurns: TraceTurn[] = [];
  for (let i = 1; i <= 6; i++) {
    highCtxTurns.push(
      makeTurn(s2.sessionId, i + 1, "assistant", {
        model: "claude-sonnet-4",
        tsOffsetMs: i * 5_000,
        burnInput: 10_000,
        burnOutput: 1_000,
        cacheRead: 140_000,
      }),
    );
  }

  const report = analyzeTaskCosts({
    sessions: [
      { session: s1, turns: [u1, a1, a2, a3, a4], invocations: [giantRead] },
      { session: s2, turns: [u2, ...highCtxTurns], invocations: [] },
    ],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 100_000,
  });

  assert.equal(report.topTasks.length, 2);
  for (const task of report.topTasks) {
    assert.equal(task.findings.length, 0);
    assert.equal(task.estimatedWastedBurnTokens, 0);
    assert.equal(task.wasteRatio, 0);
    assert.equal(
      task.turnTimeline.some((p) =>
        p.flags.some((f) => f === "giant_tool_snowball" || f === "long_context_drag"),
      ),
      false,
    );
  }
  assert.equal(report.behaviorInsights.length, 0);
});

test("4. rework_trap_tax attributes trial-and-error trap loops above 15k gate and keeps tiny slips silent", () => {
  const s = makeSession("pi:trap_tax", { agent: "pi" });
  const u1 = makeTurn(s.sessionId, 1, "user", { textContent: "修复认证测试失败" });
  const a1 = makeTurn(s.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 6_000,
    burnOutput: 800,
  });
  const a2 = makeTurn(s.sessionId, 3, "assistant", {
    tsOffsetMs: 4_000,
    burnInput: 8_000,
    burnOutput: 1_200,
  });
  const a3 = makeTurn(s.sessionId, 4, "assistant", {
    tsOffsetMs: 6_000,
    burnInput: 5_000,
    burnOutput: 600,
  });

  const invs: ToolInvocation[] = [
    makeInv(s.sessionId, 1, a1.turnId, {
      toolName: "bash",
      rawToolName: "bash",
      actionKind: "exec",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 1,
      errorFingerprint: "err_ts_2304",
      timestamp: T0 + 2_100,
    }),
    makeInv(s.sessionId, 2, a2.turnId, {
      toolName: "edit",
      rawToolName: "edit",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/auth.ts",
      isError: 0,
      timestamp: T0 + 4_100,
    }),
    makeInv(s.sessionId, 3, a3.turnId, {
      toolName: "bash",
      rawToolName: "bash",
      actionKind: "exec",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 0,
      timestamp: T0 + 6_100,
    }),
  ];

  // Small rework below 15k gate -> must stay silent
  const smallS = makeSession("pi:small_trap", { agent: "pi" });
  const su1 = makeTurn(smallS.sessionId, 1, "user", { textContent: "小修测试" });
  const sa1 = makeTurn(smallS.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 2_000,
    burnOutput: 300,
  });
  const sa2 = makeTurn(smallS.sessionId, 3, "assistant", {
    tsOffsetMs: 4_000,
    burnInput: 2_000,
    burnOutput: 300,
  });
  const sa3 = makeTurn(smallS.sessionId, 4, "assistant", {
    tsOffsetMs: 6_000,
    burnInput: 1_500,
    burnOutput: 200,
  });
  const smallInvs: ToolInvocation[] = [
    makeInv(smallS.sessionId, 1, sa1.turnId, {
      toolName: "bash",
      rawToolName: "bash",
      actionKind: "exec",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 1,
      errorFingerprint: "err_minor",
      timestamp: T0 + 2_100,
    }),
    makeInv(smallS.sessionId, 2, sa2.turnId, {
      toolName: "edit",
      rawToolName: "edit",
      actionKind: "file_mutate",
      primaryTarget: "/repo/src/minor.ts",
      timestamp: T0 + 4_100,
    }),
    makeInv(smallS.sessionId, 3, sa3.turnId, {
      toolName: "bash",
      rawToolName: "bash",
      actionKind: "exec",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 0,
      timestamp: T0 + 6_100,
    }),
  ];

  const report = analyzeTaskCosts({
    sessions: [
      { session: s, turns: [u1, a1, a2, a3], invocations: invs },
      { session: smallS, turns: [su1, sa1, sa2, sa3], invocations: smallInvs },
    ],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 100_000,
  });

  const task = report.topTasks.find((t) => t.sessionId === s.sessionId)!;
  const finding = task.findings.find((f) => f.kind === "rework_trap_tax");
  assert.ok(finding);
  assert.equal(finding.title, "同一报错反复重试空转");
  assert.equal(finding.actionKind, "distill_asset");
  assert.ok(finding.habitTip?.includes("在「安全与防浪费拦截 → 自动护栏」开启防卡死与慢搜拦截"));
  assert.equal(finding.wastedBurnTokens, 21_600);
  assert.equal(finding.amplifiedCacheTokens, 0);
  assert.equal(/\bburn\b/i.test(finding.summary), false);
  assert.ok(finding.evidenceTurnSeqs.length >= 2);

  const smallTask = report.topTasks.find((t) => t.sessionId === smallS.sessionId)!;
  assert.equal(smallTask.findings.length, 0);
});

test("5. subagent_redundancy detects duplicate file reads (<=30% non-failed burn) and failed subagents without double-counting", () => {
  const parent = makeSession("claude:sub_red", {
    agent: "claude",
    startedAt: T0,
    lastActiveAt: T0 + 60_000,
  });
  const u1 = makeTurn(parent.sessionId, 1, "user", { textContent: "并行重构 3 个模块" });
  const a1 = makeTurn(parent.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 4_000,
    burnOutput: 800,
  });

  const parentInvs: ToolInvocation[] = [
    makeInv(parent.sessionId, 1, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/src/schema.ts",
    }),
    makeInv(parent.sessionId, 2, a1.turnId, {
      actionKind: "file_mutate",
      toolName: "edit",
      rawToolName: "edit",
      primaryTarget: "/repo/src/mod1.ts",
    }),
    makeInv(parent.sessionId, 3, a1.turnId, {
      actionKind: "file_mutate",
      toolName: "edit",
      rawToolName: "edit",
      primaryTarget: "/repo/src/mod2.ts",
    }),
    makeInv(parent.sessionId, 4, a1.turnId, {
      actionKind: "file_mutate",
      toolName: "edit",
      rawToolName: "edit",
      primaryTarget: "/repo/src/mod3.ts",
    }),
  ];

  // Child 1 (non-failed, burn = 5_400) reads schema.ts & config.ts (both duplicated)
  const c1 = makeSession("claude:c1", {
    agent: "claude",
    parentSessionId: parent.sessionId,
    subagentType: "scout-1",
    startedAt: T0 + 5_000,
    lastActiveAt: T0 + 15_000,
  });
  const c1a = makeTurn(c1.sessionId, 1, "assistant", {
    tsOffsetMs: 6_000,
    burnInput: 5_000,
    burnOutput: 400,
  });
  const c1Invs: ToolInvocation[] = [
    makeInv(c1.sessionId, 1, c1a.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/src/schema.ts",
    }),
    makeInv(c1.sessionId, 2, c1a.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/src/config.ts",
    }),
  ];

  // Child 2 also reads config.ts and fails with empty output in 1 turn (burn = 3_550)
  const c2 = makeSession("claude:c2", {
    agent: "claude",
    parentSessionId: parent.sessionId,
    subagentType: "scout-2",
    startedAt: T0 + 7_000,
    lastActiveAt: T0 + 12_000,
  });
  const c2a = makeTurn(c2.sessionId, 1, "assistant", {
    tsOffsetMs: 8_000,
    burnInput: 3_500,
    burnOutput: 50,
  });
  const c2Invs: ToolInvocation[] = [
    makeInv(c2.sessionId, 1, c2a.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/src/config.ts",
    }),
  ];

  const report = analyzeTaskCosts({
    sessions: [
      { session: parent, turns: [u1, a1], invocations: parentInvs },
      { session: c1, turns: [c1a], invocations: c1Invs },
      { session: c2, turns: [c2a], invocations: c2Invs },
    ],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 100_000,
  });

  const task = report.topTasks[0]!;
  assert.equal(task.scale, "M");
  assert.equal(task.duplicateReadCount, 2);
  assert.equal(task.failedSubagentCount, 1);
  // Anti-double-counting check across parent + children
  assert.equal(task.subagentBurnTokens, 5_400 + 3_550);
  assert.equal(task.totalBurnInput, 4_000 + 5_000 + 3_500);
  assert.equal(task.totalBurnOutput, 800 + 400 + 50);

  const finding = task.findings.find((f) => f.kind === "subagent_redundancy");
  assert.ok(finding);
  assert.equal(finding.title, "多任务重复读取同一批文件");
  assert.equal(finding.actionKind, "enable_playbook");
  assert.equal(finding.recommendedPlaybookId, "disjoint-parallel-subagents");
  assert.equal(finding.habitTip?.includes("拦截重复通读大文件"), false);
  assert.equal(/\bburn\b/i.test(finding.summary), false);
  // Failed burn (3550) + <=30% of non-failed burn (1620) = 5170
  assert.equal(finding.wastedBurnTokens, 3_550 + Math.round(5_400 * 0.3));
  assert.ok(task.subagents[0]!.duplicateReadFiles.includes("/repo/src/schema.ts"));
  assert.ok(task.subagents[1]!.duplicateReadFiles.includes("/repo/src/config.ts"));
});

test("6. small_task_overkill triggers only with subagents (>=5k) and stays silent on multi-turn read-only Q&A without subagents", () => {
  const parent = makeSession("pi:small_overkill", { agent: "pi" });
  const u1 = makeTurn(parent.sessionId, 1, "user", { textContent: "修改一个按钮文案" });
  const a1 = makeTurn(parent.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 2_000,
    burnOutput: 300,
  });
  const editInv = makeInv(parent.sessionId, 1, a1.turnId, {
    toolName: "edit",
    rawToolName: "edit",
    actionKind: "file_mutate",
    primaryTarget: "/repo/src/Button.tsx",
  });

  const subRun: SubagentRun = {
    runId: "r_small_1",
    parentSessionId: parent.sessionId,
    agent: "scout",
    model: "glm-5",
    tokens: { burn: { input: 6_000, output: 1_000 }, cache: { read: 0, write: 0 } },
    turns: 2,
    exitCode: 0,
    timestamp: T0 + 3_000,
  };

  // Multi-turn read-only Q&A without subagents -> must NOT trigger small_task_overkill
  const qaSession = makeSession("pi:read_only_qa", { agent: "pi" });
  const qaU = makeTurn(qaSession.sessionId, 1, "user", { textContent: "解释整个架构设计与数据流" });
  const qaTurns: TraceTurn[] = [qaU];
  for (let i = 1; i <= 10; i++) {
    qaTurns.push(
      makeTurn(qaSession.sessionId, i + 1, "assistant", {
        tsOffsetMs: i * 5_000,
        burnInput: 3_000,
        burnOutput: 800,
        cacheRead: 25_000,
      }),
    );
  }

  const report = analyzeTaskCosts({
    sessions: [
      { session: parent, turns: [u1, a1], invocations: [editInv] },
      { session: qaSession, turns: qaTurns, invocations: [] },
    ],
    subagentRuns: [subRun],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 100_000,
  });

  const task = report.topTasks.find((t) => t.sessionId === parent.sessionId)!;
  assert.equal(task.scale, "S");
  const finding = task.findings.find((f) => f.kind === "small_task_overkill");
  assert.ok(finding);
  assert.equal(finding.title, "简单小改动开了多余的子任务");
  assert.equal(finding.actionKind, "enable_playbook");
  assert.equal(finding.recommendedPlaybookId, "small-task-fast-path");
  assert.equal(finding.wastedBurnTokens, 7_000);
  assert.equal(/\bburn\b/i.test(finding.summary), false);

  const qaTask = report.topTasks.find((t) => t.sessionId === qaSession.sessionId)!;
  assert.equal(qaTask.scale, "read_only");
  assert.equal(qaTask.findings.length, 0);
});

test("7. cache_cliff catches 350K TTL-expired recomputation across episodes, traditional cliffs, and respects compaction & new-session gates", () => {
  // Case A: 350K long session resumed in a new episode after 42 minutes (0% cache hit, burnInput=368K, burnOutput=23)
  const sTtl = makeSession("claude:ttl_expired", { agent: "claude" });
  const tu1 = makeTurn(sTtl.sessionId, 1, "user", {
    textContent: "第一阶段：梳理核心模块",
    tsOffsetMs: 0,
  });
  const ta1 = makeTurn(sTtl.sessionId, 2, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 10_000,
    burnInput: 5_000,
    burnOutput: 1_200,
    cacheRead: 345_000,
  });
  const tu2 = makeTurn(sTtl.sessionId, 3, "user", {
    textContent: "继续修改第二个模块",
    tsOffsetMs: 10_000 + 42 * 60_000,
  });
  const ta2 = makeTurn(sTtl.sessionId, 4, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 10_000 + 42 * 60_000 + 2_000,
    burnInput: 368_000,
    burnOutput: 23,
    cacheRead: 0,
    cacheWrite: 0,
  });

  // Case B: Traditional cliff within same episode (drop > 40pp, prevContext >= 40k, curBurnInput >= 40k)
  const sDrop = makeSession("claude:trad_cliff", { agent: "claude" });
  const du1 = makeTurn(sDrop.sessionId, 1, "user", { textContent: "长会话重构" });
  const da1 = makeTurn(sDrop.sessionId, 2, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 5_000,
    burnInput: 4_000,
    burnOutput: 800,
    cacheRead: 50_000,
  });
  const da2 = makeTurn(sDrop.sessionId, 3, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 10_000,
    burnInput: 48_000,
    burnOutput: 600,
    cacheRead: 0,
    cacheWrite: 10_000,
  });

  // Case C: Brand-new session first assistant turn with <120k input -> excluded
  const sNew = makeSession("claude:fresh_session", { agent: "claude" });
  const nu1 = makeTurn(sNew.sessionId, 1, "user", { textContent: "新建会话" });
  const na1 = makeTurn(sNew.sessionId, 2, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 2_000,
    burnInput: 95_000,
    burnOutput: 500,
    cacheRead: 0,
  });

  // Case D: Compaction turn suppresses cache_cliff
  const sComp = makeSession("claude:with_comp", { agent: "claude" });
  const cu1 = makeTurn(sComp.sessionId, 1, "user", { textContent: "带压缩的长会话" });
  const ca1 = makeTurn(sComp.sessionId, 2, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 2_000,
    burnInput: 2_000,
    burnOutput: 500,
    cacheRead: 45_000,
  });
  const comp = makeTurn(sComp.sessionId, 3, "compaction", { tsOffsetMs: 4_000 });
  const ca2 = makeTurn(sComp.sessionId, 4, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 6_000,
    burnInput: 45_000,
    burnOutput: 500,
    cacheRead: 0,
  });

  const report = analyzeTaskCosts({
    sessions: [
      { session: sTtl, turns: [tu1, ta1, tu2, ta2], invocations: [] },
      { session: sDrop, turns: [du1, da1, da2], invocations: [] },
      { session: sNew, turns: [nu1, na1], invocations: [] },
      { session: sComp, turns: [cu1, ca1, comp, ca2], invocations: [] },
    ],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 3_000_000,
  });

  const ttlEp2 = report.topTasks.find(
    (t) => t.sessionId === sTtl.sessionId && t.intentTitle.includes("继续修改第二个模块"),
  )!;
  assert.ok(ttlEp2);
  const ttlCliff = ttlEp2.findings.find((f) => f.kind === "cache_cliff");
  assert.ok(ttlCliff);
  assert.equal(ttlCliff.title, "长对话停顿后续聊变慢");
  assert.equal(ttlCliff.actionKind, "habit_tip");
  assert.equal(ttlCliff.wastedBurnTokens, 363_000);
  assert.equal(ttlCliff.amplifiedCacheTokens, 0);
  assert.deepEqual(ttlCliff.evidenceTurnSeqs, [4]);
  assert.ok(ttlCliff.summary.includes("42 分钟"));
  assert.ok(ttlCliff.summary.includes("368k"));
  assert.equal(/\bburn\b/i.test(ttlCliff.summary), false);
  assert.ok(ttlEp2.turnTimeline.some((p) => p.flags.includes("cache_cliff")));

  const dropTask = report.topTasks.find((t) => t.sessionId === sDrop.sessionId)!;
  const dropCliff = dropTask.findings.find((f) => f.kind === "cache_cliff");
  assert.ok(dropCliff);
  assert.equal(dropCliff.wastedBurnTokens, 43_000);
  assert.equal(dropCliff.amplifiedCacheTokens, 0);
  assert.deepEqual(dropCliff.evidenceTurnSeqs, [3]);

  const newTask = report.topTasks.find((t) => t.sessionId === sNew.sessionId)!;
  assert.equal(newTask.findings.length, 0);

  const compTask = report.topTasks.find((t) => t.sessionId === sComp.sessionId)!;
  assert.equal(
    compTask.findings.some((f) => f.kind === "cache_cliff"),
    false,
  );
});

test("8. Anti-Anxiety Gate keeps clean tasks silent, compacts >40-turn timelines, and removes 'burn' from Chinese insights", () => {
  // Clean small task -> 0 findings
  const clean = makeSession("pi:clean", { agent: "pi" });
  const cu = makeTurn(clean.sessionId, 1, "user", { textContent: "修复 README 拼写" });
  const ca1 = makeTurn(clean.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 1_500,
    burnOutput: 300,
    cacheRead: 8_000,
  });
  const ca2 = makeTurn(clean.sessionId, 3, "assistant", {
    tsOffsetMs: 4_000,
    burnInput: 500,
    burnOutput: 200,
    cacheRead: 9_000,
  });
  const cleanEdit = makeInv(clean.sessionId, 1, ca1.turnId, {
    toolName: "edit",
    rawToolName: "edit",
    actionKind: "file_mutate",
    primaryTarget: "/repo/README.md",
  });
  const cleanTest = makeInv(clean.sessionId, 2, ca2.turnId, {
    toolName: "bash",
    rawToolName: "bash",
    actionKind: "exec",
    rawCommand: "npm test",
    isError: 0,
  });

  // 55-turn session with a cache_cliff on turn 10 -> timeline compacted <= 40 keeping flagged point
  const longCliff = makeSession("codex:many_turns", { agent: "codex" });
  const lu = makeTurn(longCliff.sessionId, 1, "user", { textContent: "多轮逐步迁移接口" });
  const longTurns: TraceTurn[] = [lu];
  for (let i = 1; i <= 55; i++) {
    const isCliff = i === 10;
    longTurns.push(
      makeTurn(longCliff.sessionId, i + 1, "assistant", {
        model: "gpt-5",
        tsOffsetMs: i * 1_000 + (i >= 10 ? 20 * 60_000 : 0),
        burnInput: isCliff ? 105_000 : 1_000,
        burnOutput: 200,
        cacheRead: isCliff ? 0 : 90_000,
      }),
    );
  }

  let capturedSinceMs: number | undefined;
  const mockStore = {
    listSessionsWithData(opts?: { projectKey?: string; sinceMs?: number }) {
      capturedSinceMs = opts?.sinceMs;
      return [
        { session: clean, turns: [cu, ca1, ca2], invocations: [cleanEdit, cleanTest] },
        { session: longCliff, turns: longTurns, invocations: [] },
      ];
    },
    listSubagentRuns() {
      return [];
    },
    upsertSubagentRuns() {},
    recordPolicyHit() {},
    listPolicyHitStats() {
      return [];
    },
  } as unknown as TraceStore;

  const report = auditTaskCost(mockStore, {
    days: 7,
    nowMs: T0 + 2_000_000,
    maxTopTasks: 10,
  });

  assert.equal(capturedSinceMs, T0 + 2_000_000 - 7 * 86_400_000);
  const cleanTask = report.topTasks.find((t) => t.sessionId === "pi:clean");
  assert.ok(cleanTask);
  assert.equal(cleanTask.findings.length, 0);
  assert.equal(cleanTask.estimatedWastedBurnTokens, 0);
  assert.equal(cleanTask.wasteRatio, 0);
  assert.equal(cleanTask.verifiedPass, true);

  const longTask = report.topTasks.find((t) => t.sessionId === "codex:many_turns");
  assert.ok(longTask);
  assert.ok(longTask.turnTimeline.length <= 40);
  assert.ok(longTask.turnTimeline.some((p) => p.flags.includes("cache_cliff")));
  assert.equal(
    longTask.turnTimeline.some((p) =>
      p.flags.some((f) => f === "giant_tool_snowball" || f === "long_context_drag"),
    ),
    false,
  );
  assert.ok(report.behaviorInsights.length === 1);
  assert.equal(report.behaviorInsights[0]!.kind, "cache_cliff");
  assert.equal(/\bburn\b/i.test(report.behaviorInsights[0]!.evidence), false);
  assert.equal(/\bburn\b/i.test(report.behaviorInsights[0]!.suggestion), false);
  assert.ok(report.behaviorInsights[0]!.evidence.includes("未缓存消耗"));
  assert.ok(report.byAgent.length === 2);
});

test("9. small_task_overkill stays silent for broad read-only code audit while still catching tiny read-only Q&A with subagents", () => {
  // Case A: 5 parallel read-only subagents auditing 6+ files -> must NOT trigger small_task_overkill
  const auditParent = makeSession("claude:broad_audit", { agent: "claude" });
  const au1 = makeTurn(auditParent.sessionId, 1, "user", { textContent: "全 App 代码安全审计" });
  const aa1 = makeTurn(auditParent.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 4_000,
    burnOutput: 600,
  });
  const auditSessions = [{ session: auditParent, turns: [au1, aa1], invocations: [] as ToolInvocation[] }];
  for (let i = 1; i <= 5; i++) {
    const sub = makeSession(`claude:audit_w${i}`, {
      agent: "claude",
      parentSessionId: auditParent.sessionId,
      subagentType: `auditor-${i}`,
      startedAt: T0 + i * 1_000,
      lastActiveAt: T0 + i * 1_000 + 8_000,
    });
    const sa = makeTurn(sub.sessionId, 1, "assistant", {
      tsOffsetMs: i * 1_000 + 2_000,
      burnInput: 100_000,
      burnOutput: 3_000,
    });
    const invs = [
      makeInv(sub.sessionId, 1, sa.turnId, {
        actionKind: "file_read",
        primaryTarget: `/repo/src/mod_${i}_a.ts`,
      }),
      makeInv(sub.sessionId, 2, sa.turnId, {
        actionKind: "file_read",
        primaryTarget: `/repo/src/mod_${i}_b.ts`,
      }),
    ];
    auditSessions.push({ session: sub, turns: [sa], invocations: invs });
  }

  // Case B: 3+ subagents with >= 4 unique files -> also silent
  const midAuditParent = makeSession("claude:mid_audit", { agent: "claude" });
  const mu1 = makeTurn(midAuditParent.sessionId, 1, "user", { textContent: "跨模块只读排查" });
  const ma1 = makeTurn(midAuditParent.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 3_000,
    burnOutput: 500,
  });
  const midSessions = [{ session: midAuditParent, turns: [mu1, ma1], invocations: [] as ToolInvocation[] }];
  for (let i = 1; i <= 3; i++) {
    const sub = makeSession(`claude:mid_w${i}`, {
      agent: "claude",
      parentSessionId: midAuditParent.sessionId,
      subagentType: `scout-${i}`,
      startedAt: T0 + i * 1_000,
      lastActiveAt: T0 + i * 1_000 + 5_000,
    });
    const sa = makeTurn(sub.sessionId, 1, "assistant", {
      tsOffsetMs: i * 1_000 + 2_000,
      burnInput: 10_000,
      burnOutput: 500,
    });
    const invs = [
      makeInv(sub.sessionId, 1, sa.turnId, {
        actionKind: "file_read",
        primaryTarget: `/repo/src/shared_${i}.ts`,
      }),
      ...(i === 1
        ? [
            makeInv(sub.sessionId, 2, sa.turnId, {
              actionKind: "file_read",
              primaryTarget: "/repo/src/shared_4.ts",
            }),
          ]
        : []),
    ];
    midSessions.push({ session: sub, turns: [sa], invocations: invs });
  }

  // Case C: 1 subagent with >= 15 tool calls (via meta_run turns) -> also silent
  const toolHeavyParent = makeSession("pi:tool_heavy_ro", { agent: "pi" });
  const thu1 = makeTurn(toolHeavyParent.sessionId, 1, "user", { textContent: "全面梳理构建流程" });
  const tha1 = makeTurn(toolHeavyParent.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 3_000,
    burnOutput: 400,
  });
  const heavyRun: SubagentRun = {
    runId: "r_heavy_ro",
    parentSessionId: toolHeavyParent.sessionId,
    agent: "researcher",
    model: "claude-sonnet-4",
    tokens: { burn: { input: 20_000, output: 2_000 }, cache: { read: 0, write: 0 } },
    turns: 16,
    exitCode: 0,
    timestamp: T0 + 3_000,
  };

  // Case D: Small read-only Q&A reading <= 3 files with subagent -> MUST still trigger small_task_overkill
  const tinyRoParent = makeSession("pi:tiny_ro_qa", { agent: "pi" });
  const tru1 = makeTurn(tinyRoParent.sessionId, 1, "user", { textContent: "看下 Button.tsx 接收什么 props" });
  const tra1 = makeTurn(tinyRoParent.sessionId, 2, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 2_000,
    burnOutput: 300,
  });
  const tinySub = makeSession("pi:tiny_sub", {
    agent: "pi",
    parentSessionId: tinyRoParent.sessionId,
    subagentType: "scout",
    startedAt: T0 + 3_000,
    lastActiveAt: T0 + 8_000,
  });
  const tsa = makeTurn(tinySub.sessionId, 1, "assistant", {
    tsOffsetMs: 4_000,
    burnInput: 7_000,
    burnOutput: 800,
  });
  const tsInv = makeInv(tinySub.sessionId, 1, tsa.turnId, {
    actionKind: "file_read",
    primaryTarget: "/repo/src/Button.tsx",
  });

  const report = analyzeTaskCosts({
    sessions: [
      ...auditSessions,
      ...midSessions,
      { session: toolHeavyParent, turns: [thu1, tha1], invocations: [] },
      { session: tinyRoParent, turns: [tru1, tra1], invocations: [] },
      { session: tinySub, turns: [tsa], invocations: [tsInv] },
    ],
    subagentRuns: [heavyRun],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 100_000,
  });

  const auditTask = report.topTasks.find((t) => t.sessionId === auditParent.sessionId)!;
  assert.equal(auditTask.scale, "read_only");
  assert.equal(auditTask.findings.some((f) => f.kind === "small_task_overkill"), false);

  const midTask = report.topTasks.find((t) => t.sessionId === midAuditParent.sessionId)!;
  assert.equal(midTask.findings.some((f) => f.kind === "small_task_overkill"), false);

  const heavyTask = report.topTasks.find((t) => t.sessionId === toolHeavyParent.sessionId)!;
  assert.equal(heavyTask.findings.some((f) => f.kind === "small_task_overkill"), false);

  const tinyTask = report.topTasks.find((t) => t.sessionId === tinyRoParent.sessionId)!;
  assert.equal(tinyTask.scale, "read_only");
  assert.equal(tinyTask.findings.some((f) => f.kind === "small_task_overkill"), true);
});

test("10. buildGuardrailScorecard aggregates all 4 efficiency_guard rules, filters decisions, and caps recentHits at 8", () => {
  const hits: PolicyHitRecord[] = [
    {
      hitId: "h_read_bytes",
      timestamp: T0 + 10_000,
      agent: "claude",
      projectKey: "vigil",
      ruleId: "efficiency_repeat_large_read",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: "PulseStore.swift|186368",
    },
    {
      hitId: "h_read_plain",
      timestamp: T0 + 20_000,
      agent: "pi",
      ruleId: "efficiency_repeat_large_read",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: "AppView.swift",
    },
    {
      hitId: "h_runaway_cat",
      timestamp: T0 + 30_000,
      agent: "claude",
      ruleId: "efficiency_runaway_search",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: "cat|huge.log|70000",
    },
    {
      hitId: "h_runaway_grep",
      timestamp: T0 + 40_000,
      agent: "codex",
      ruleId: "efficiency_runaway_search",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: "grep|grep -rn foo .",
    },
    {
      hitId: "h_brake",
      timestamp: T0 + 50_000,
      agent: "claude",
      ruleId: "efficiency_error_loop_brake",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: "npm test",
    },
    {
      hitId: "h_handoff_allow",
      timestamp: T0 + 60_000,
      agent: "claude",
      ruleId: "efficiency_cold_cache_handoff",
      ruleKind: "efficiency_guard",
      decision: "allow",
      target: "240000|15",
    },
    // Ignored: non-efficiency_guard
    {
      hitId: "h_ignored_kind",
      timestamp: T0 + 70_000,
      agent: "claude",
      ruleId: "efficiency_repeat_large_read",
      ruleKind: "code_rule",
      decision: "deny",
      target: "foo.ts|50000",
    },
    // Ignored: allow on non-handoff rule
    {
      hitId: "h_ignored_allow",
      timestamp: T0 + 80_000,
      agent: "claude",
      ruleId: "efficiency_repeat_large_read",
      ruleKind: "efficiency_guard",
      decision: "allow",
      target: "bar.ts|50000",
    },
  ];

  // Add 4 more brake hits so total > 8 to verify recentHits cap
  for (let i = 1; i <= 4; i++) {
    hits.push({
      hitId: `h_extra_${i}`,
      timestamp: T0 + 80_000 + i * 1_000,
      agent: "pi",
      ruleId: "efficiency_error_loop_brake",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: `cargo test #${i}`,
    });
  }

  const scorecard = buildGuardrailScorecard(hits);
  assert.equal(scorecard.repeatLargeReadIntercepts, 2);
  assert.equal(scorecard.runawayCommandIntercepts, 2);
  assert.equal(scorecard.errorLoopBrakeIntercepts, 5);
  assert.equal(scorecard.coldCacheHandoffCount, 1);
  assert.equal(scorecard.interactiveHangIntercepts, 0);
  assert.equal(scorecard.secretGuardIntercepts, 0);
  assert.equal(scorecard.worktreeClobberIntercepts, 0);
  assert.equal(scorecard.totalIntercepts, 10);
  assert.equal(scorecard.savedReadBytes, 186_368 + 24_000 + 70_000);

  const expectedTokens =
    Math.round(186_368 / 3.5) +
    Math.round(24_000 / 3.5) +
    Math.round(70_000 / 3.5) +
    4_000 +
    5 * 12_000 +
    Math.round(240_000 * 0.85);
  assert.equal(scorecard.estimatedSavedTokens, expectedTokens);

  const expectedMinutes = Number((0.25 * 2 + 0.4 + 2.5 + 0.8 * 5 + 0.7).toFixed(1));
  assert.equal(scorecard.estimatedSavedMinutes, expectedMinutes);
  assert.equal(scorecard.recentHits.length, 8);
  assert.equal(scorecard.recentHits[0]!.hitId, "h_extra_4");

  const pulseHit = scorecard.recentHits.find((h) => h.hitId === "h_read_bytes");
  // h_read_bytes is oldest so outside top 8; verify with 6-item slice
  assert.equal(pulseHit, undefined);
  const smallCard = buildGuardrailScorecard(hits.slice(0, 6));
  const foundPulse = smallCard.recentHits.find((h) => h.hitId === "h_read_bytes")!;
  assert.equal(foundPulse.targetLabel, "PulseStore.swift (182 KB)");
  assert.equal(foundPulse.actionLabel, "拦停重复通读大文件");
  assert.equal(foundPulse.savedBytes, 186_368);

  const foundPlain = smallCard.recentHits.find((h) => h.hitId === "h_read_plain")!;
  assert.equal(foundPlain.targetLabel, "AppView.swift");

  const foundCat = smallCard.recentHits.find((h) => h.hitId === "h_runaway_cat")!;
  assert.equal(foundCat.actionLabel, "拦停整份打印大文件");

  const foundGrep = smallCard.recentHits.find((h) => h.hitId === "h_runaway_grep")!;
  assert.equal(foundGrep.actionLabel, "拦停易卡死的慢搜索");
  assert.equal(foundGrep.targetLabel, "grep -rn foo .");

  const foundHandoff = smallCard.recentHits.find((h) => h.hitId === "h_handoff_allow")!;
  assert.equal(foundHandoff.actionLabel, "冷对话一键开新窗");
  assert.equal(foundHandoff.targetLabel, "约 240K 对话 · 闲置 15 分钟");
});

test("11. buildGuardrailOpportunities mines repeat_large_read, runaway_command, and cold_cache_alert in fixed 3-item order", () => {
  // Empty input still returns fixed 3-item array
  const emptyOpps = buildGuardrailOpportunities([], []);
  assert.deepEqual(
    emptyOpps.map((o) => o.guardId),
    ["repeat_large_read", "runaway_command", "cold_cache_alert"],
  );
  assert.equal(emptyOpps[0]!.historicalCount, 0);

  // Session 1: repeat reads on PulseStore.swift (3 consecutive reads, then edit resets, then 2 reads -> 2+1 = 3 repeats; streak max 3)
  // plus small read (<8000 bytes) ignored, plus runaway grep & find & consecutive failed npm test
  const s1 = makeSession("claude:opp_1", { agent: "claude" });
  const u1 = makeTurn(s1.sessionId, 1, "user", { textContent: "排查状态同步与缓存问题" });
  const a1 = makeTurn(s1.sessionId, 2, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 5_000,
    burnInput: 4_000,
    burnOutput: 600,
    cacheRead: 310_000,
  });
  const a2 = makeTurn(s1.sessionId, 3, "assistant", {
    model: "claude-sonnet-4",
    tsOffsetMs: 25 * 60_000,
    burnInput: 320_000,
    burnOutput: 200,
    cacheRead: 0,
  });

  const invs: ToolInvocation[] = [
    makeInv(s1.sessionId, 1, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/macos/PulseStore.swift",
      resultBytes: 35_000,
    }),
    makeInv(s1.sessionId, 2, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/macos/PulseStore.swift",
      resultBytes: 35_000,
    }),
    makeInv(s1.sessionId, 3, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/macos/PulseStore.swift",
      resultBytes: 35_000,
    }),
    // Write resets streak
    makeInv(s1.sessionId, 4, a1.turnId, {
      actionKind: "file_mutate",
      toolName: "edit",
      rawToolName: "edit",
      primaryTarget: "/repo/macos/PulseStore.swift",
    }),
    // Read after write (not counted as repeat), followed by another read (counted)
    makeInv(s1.sessionId, 5, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/macos/PulseStore.swift",
      resultBytes: undefined,
    }),
    makeInv(s1.sessionId, 6, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/macos/PulseStore.swift",
      resultBytes: undefined,
    }),
    // Sliced read (with StartLine/EndLine) must NOT be counted as repeat full read
    makeInv(s1.sessionId, 7, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/macos/PulseStore.swift",
      argsJson: '{"path":"/repo/macos/PulseStore.swift","StartLine":1,"EndLine":200}',
      resultBytes: 15_000,
    }),
    // Small snippet reads (<12KB) must be ignored
    makeInv(s1.sessionId, 8, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/README.md",
      resultBytes: 1_200,
    }),
    makeInv(s1.sessionId, 9, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/README.md",
      resultBytes: 1_200,
    }),
    // Runaway grep -rn without excludes (counted), grep on scoped src subdir (ignored), grep with --exclude-dir (ignored), find . without maxdepth (counted)
    makeInv(s1.sessionId, 10, a1.turnId, {
      actionKind: "exec",
      toolName: "bash",
      rawToolName: "bash",
      rawCommand: "grep -rn 'foo' .",
      isError: 0,
    }),
    makeInv(s1.sessionId, 11, a1.turnId, {
      actionKind: "exec",
      toolName: "bash",
      rawToolName: "bash",
      rawCommand: "grep -rn 'interface Foo' src/main/java --include='*.java'",
      isError: 0,
    }),
    makeInv(s1.sessionId, 12, a1.turnId, {
      actionKind: "exec",
      toolName: "bash",
      rawToolName: "bash",
      rawCommand: "grep -rn --exclude-dir=.git --exclude-dir=node_modules 'foo' .",
      isError: 0,
    }),
    makeInv(s1.sessionId, 13, a1.turnId, {
      actionKind: "exec",
      toolName: "bash",
      rawToolName: "bash",
      rawCommand: "find . -name '*.swift'",
      isError: 0,
    }),
    // 3rd consecutive identical shell command after 2 failures (counted once)
    makeInv(s1.sessionId, 14, a1.turnId, {
      actionKind: "exec",
      toolName: "bash",
      rawToolName: "bash",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 1,
      exitCode: 1,
    }),
    makeInv(s1.sessionId, 15, a1.turnId, {
      actionKind: "exec",
      toolName: "bash",
      rawToolName: "bash",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 1,
      exitCode: 1,
    }),
    makeInv(s1.sessionId, 16, a1.turnId, {
      actionKind: "exec",
      toolName: "bash",
      rawToolName: "bash",
      rawCommand: "npm test",
      cmdSkeleton: "npm test",
      isError: 1,
      exitCode: 1,
    }),
  ];

  const report = analyzeTaskCosts({
    sessions: [{ session: s1, turns: [u1, a1, a2], invocations: invs }],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 2_000_000,
  });

  const opps = report.guardrailOpportunities!;
  assert.equal(opps.length, 3);
  assert.equal(opps[0]!.guardId, "repeat_large_read");
  assert.equal(opps[0]!.historicalCount, 3);
  assert.equal(opps[0]!.affectedTaskCount, 1);
  assert.equal(opps[0]!.estimatedSaveableTokens, 10_000 + 10_000 + 3_000);
  assert.ok(opps[0]!.sampleDetail?.includes("PulseStore.swift"));
  assert.ok(opps[0]!.sampleDetail?.includes("3 次"));

  assert.equal(opps[1]!.guardId, "runaway_command");
  assert.equal(opps[1]!.historicalCount, 3);
  assert.equal(opps[1]!.affectedTaskCount, 1);
  assert.equal(opps[1]!.estimatedSaveableTokens, 4_000 * 2 + 12_000);
  assert.ok(opps[1]!.sampleDetail?.includes("2 次未排除大目录的递归搜索"));
  assert.ok(opps[1]!.sampleDetail?.includes("1 次同命令连错后盲目重试"));

  assert.equal(opps[2]!.guardId, "cold_cache_alert");
  assert.equal(opps[2]!.historicalCount, 1);
  assert.equal(opps[2]!.affectedTaskCount, 1);
  assert.equal(opps[2]!.estimatedSaveableTokens, 315_000);
  assert.ok(opps[2]!.sampleDetail?.includes("320K"));
});

test("12. auditTaskCost loads efficiency_guard & security_guard policy_hits via listRecentPolicyHits into guardrailScorecard", () => {
  const queriedRuleKinds: Array<string | undefined> = [];
  let queriedLimit: number | undefined;
  const mockStore = {
    listSessionsWithData() {
      return [];
    },
    listSubagentRuns() {
      return [];
    },
    upsertSubagentRuns() {},
    recordPolicyHit() {},
    listPolicyHitStats() {
      return [];
    },
    listRecentPolicyHits(opts?: { sinceMs?: number; ruleKind?: string; limit?: number }) {
      queriedRuleKinds.push(opts?.ruleKind);
      queriedLimit = opts?.limit;
      if (opts?.ruleKind === "security_guard") {
        return [
          {
            hitId: "hit_audit_sec_1",
            timestamp: T0 + 2_000,
            agent: "pi",
            ruleId: "secret_write_guard",
            ruleKind: "security_guard" as const,
            decision: "deny" as const,
            target: "secret_write|config.ts",
          },
        ];
      }
      return [
        {
          hitId: "hit_audit_1",
          timestamp: T0 + 1_000,
          agent: "claude",
          ruleId: "efficiency_error_loop_brake",
          ruleKind: "efficiency_guard" as const,
          decision: "deny" as const,
          target: "vitest run",
        },
      ];
    },
  } as unknown as TraceStore;

  const report = auditTaskCost(mockStore, { days: 7, nowMs: T0 + 10_000 });
  assert.deepEqual(queriedRuleKinds, ["efficiency_guard", "security_guard"]);
  assert.equal(queriedLimit, 200);
  assert.equal(report.guardrailScorecard?.totalIntercepts, 2);
  assert.equal(report.guardrailScorecard?.errorLoopBrakeIntercepts, 1);
  assert.equal(report.guardrailScorecard?.secretGuardIntercepts, 1);
  assert.equal(report.guardrailScorecard?.estimatedSavedTokens, 12_000);
  assert.equal(report.guardrailOpportunities?.length, 3);
});

test("13. buildGuardrailOpportunities excludes Antigravity sessions from repeat_large_read opportunities", () => {
  const agySession = makeSession("antigravity:no_read_hook", { agent: "antigravity" });
  const u1 = makeTurn(agySession.sessionId, 1, "user", { textContent: "读两遍同一个大文件" });
  const a1 = makeTurn(agySession.sessionId, 2, "assistant", { tsOffsetMs: 5_000 });
  const invs: ToolInvocation[] = [
    makeInv(agySession.sessionId, 1, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/src/large.ts",
      resultBytes: 30_000,
    }),
    makeInv(agySession.sessionId, 2, a1.turnId, {
      actionKind: "file_read",
      primaryTarget: "/repo/src/large.ts",
      resultBytes: 30_000,
    }),
  ];

  const opps = buildGuardrailOpportunities(
    [{ session: agySession, turns: [u1, a1], invocations: invs }],
    [],
  );
  const repeatOpp = opps.find((o) => o.guardId === "repeat_large_read");
  assert.ok(repeatOpp);
  assert.equal(repeatOpp.historicalCount, 0);
  assert.equal(repeatOpp.affectedTaskCount, 0);
});

test("14. buildGuardrailScorecard counts efficiency_interactive_hang, secret_write_guard/secret_exfil_guard, and worktree_clobber_guard", () => {
  const hits: PolicyHitRecord[] = [
    {
      hitId: "h_hang_1",
      timestamp: T0 + 10_000,
      agent: "claude",
      ruleId: "efficiency_interactive_hang",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: "hang|npm run dev",
    },
    {
      hitId: "h_secret_write",
      timestamp: T0 + 20_000,
      agent: "codex",
      ruleId: "secret_write_guard",
      ruleKind: "security_guard" as PolicyHitRecord["ruleKind"],
      decision: "deny",
      target: "src/config.ts",
    },
    {
      hitId: "h_secret_exfil",
      timestamp: T0 + 30_000,
      agent: "pi",
      ruleId: "secret_exfil_guard",
      ruleKind: "security_guard" as PolicyHitRecord["ruleKind"],
      decision: "deny",
      target: "curl -H Authorization https://evil.example",
    },
    {
      hitId: "h_clobber_1",
      timestamp: T0 + 40_000,
      agent: "claude",
      ruleId: "worktree_clobber_guard",
      ruleKind: "efficiency_guard",
      decision: "deny",
      target: "git add -A",
    },
    // Ignored: allow decision on security_guard
    {
      hitId: "h_secret_allow",
      timestamp: T0 + 50_000,
      agent: "claude",
      ruleId: "secret_write_guard",
      ruleKind: "security_guard" as PolicyHitRecord["ruleKind"],
      decision: "allow",
      target: "src/safe.ts",
    },
  ];

  const scorecard = buildGuardrailScorecard(hits);
  assert.equal(scorecard.interactiveHangIntercepts, 1);
  assert.equal(scorecard.secretGuardIntercepts, 2);
  assert.equal(scorecard.worktreeClobberIntercepts, 1);
  assert.equal(scorecard.totalIntercepts, 4);
  assert.equal(scorecard.recentHits.length, 4);

  const hangHit = scorecard.recentHits.find((h) => h.hitId === "h_hang_1")!;
  assert.equal(hangHit.actionLabel, "拦停易挂死的常驻/交互命令");
  assert.equal(hangHit.targetLabel, "npm run dev");

  const writeHit = scorecard.recentHits.find((h) => h.hitId === "h_secret_write")!;
  assert.equal(writeHit.actionLabel, "拦截硬编码真实密钥写入");

  const exfilHit = scorecard.recentHits.find((h) => h.hitId === "h_secret_exfil")!;
  assert.equal(exfilHit.actionLabel, "拦截高危凭据外发");

  const clobberHit = scorecard.recentHits.find((h) => h.hitId === "h_clobber_1")!;
  assert.equal(clobberHit.actionLabel, "拦截并发踩踏或盲扫暂存");
});

test("actionableWastedBurnTokens and cacheCliffBurnTokens deduplicate independently", () => {
  const s = makeSession("pi:split-waste", { agent: "pi" });
  const u1 = makeTurn(s.sessionId, 1, "user", { textContent: "修改模块并跑测试" });
  const a1 = makeTurn(s.sessionId, 2, "assistant", {
    tsOffsetMs: 1_000,
    burnInput: 8_000,
    burnOutput: 2_000,
    cacheRead: 350_000,
  });
  // Huge tool output triggers giant_tool_snowball
  const a2 = makeTurn(s.sessionId, 3, "assistant", {
    tsOffsetMs: 2_000,
    burnInput: 60_000,
    burnOutput: 1_000,
    cacheRead: 350_000,
  });
  const bigRead = makeInv(s.sessionId, 1, a1.turnId, {
    toolName: "read_file",
    rawToolName: "read_file",
    actionKind: "file_read",
    primaryTarget: "/repo/huge.log",
    resultBytes: 120_000,
  });
  // Long gap triggers cache_cliff in episode 2
  const u2 = makeTurn(s.sessionId, 4, "user", {
    tsOffsetMs: 40 * 60_000,
    textContent: "继续修第二个问题",
  });
  const a3 = makeTurn(s.sessionId, 5, "assistant", {
    tsOffsetMs: 40 * 60_000 + 2_000,
    burnInput: 360_000,
    burnOutput: 2_000,
    cacheRead: 5_000,
  });

  const report = analyzeTaskCosts({
    sessions: [{ session: s, turns: [u1, a1, a2, u2, a3], invocations: [bigRead] }],
    days: 7,
    sinceMs: T0 - 1_000,
    nowMs: T0 + 60 * 60_000,
  });

  const ep2 = report.topTasks.find((t) => t.intentTitle.includes("继续修第二个问题"))!;
  assert.ok(ep2);
  assert.ok((ep2.cacheCliffBurnTokens ?? 0) > 0);
  assert.equal(ep2.actionableWastedBurnTokens, 0);

  // Totals match sum of task-level split fields
  assert.equal(
    report.totals.actionableWastedBurnTokens,
    report.topTasks.reduce((s0, t) => s0 + (t.actionableWastedBurnTokens ?? 0), 0),
  );
  assert.equal(
    report.totals.cacheCliffBurnTokens,
    report.topTasks.reduce((s0, t) => s0 + (t.cacheCliffBurnTokens ?? 0), 0),
  );
  assert.ok((report.totals.cacheCliffBurnTokens ?? 0) > 0);
});
