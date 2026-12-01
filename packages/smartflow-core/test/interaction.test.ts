import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clusterInteractionVerdicts,
  compileFeatureBrief,
  emptyTokenAmount,
  extractInteractionEpisodes,
  isChatterOrNoiseUserMessage,
  renderValidationReportMarkdown,
  selectBalancedEpisodes,
  summarizeInteractionCoverage,
  type InteractionEpisode,
  type InteractionVerdict,
  type ToolInvocation,
  type TraceSession,
  type TraceTurn,
} from "../index.js";

const makeSession = (id: string, agent: TraceSession["agent"] = "pi", projectKey = "honour"): TraceSession => ({
  sessionId: id,
  agent,
  filePath: `/tmp/${id}.jsonl`,
  projectKey,
  startedAt: 1_700_000_000_000,
  lastActiveAt: 1_700_000_100_000,
  turnCount: 0,
  tokens: emptyTokenAmount(),
});

const makeTurn = (
  sessionId: string,
  seq: number,
  role: TraceTurn["role"],
  textContent: string,
  burnIn = 0,
  burnOut = 0,
): TraceTurn => ({
  turnId: `${sessionId}:t_${seq}`,
  sessionId,
  seq,
  role,
  timestamp: 1_700_000_000_000 + seq * 1_000,
  textContent,
  tokens: { burn: { input: burnIn, output: burnOut }, cache: { read: 0, write: 0 } },
});

const makeInv = (
  sessionId: string,
  turnId: string,
  seq: number,
  overrides: Partial<ToolInvocation>,
): ToolInvocation => ({
  invocationId: `${sessionId}:inv_${seq}`,
  sessionId,
  turnId,
  seq,
  timestamp: 1_700_000_000_000 + seq * 1_000,
  toolName: "bash",
  rawToolName: "bash",
  actionKind: "exec",
  isError: 0,
  ...overrides,
});

test("isChatterOrNoiseUserMessage: filters chatter, slash cmds, and system tags", () => {
  for (const s of [
    "继续",
    "好的。",
    "ok!",
    "提交一下",
    "改完再看",
    "怎么停了？",
    "怎么中断了.",
    "可以",
    "是的",
    "确认",
    "/reload",
    "<system-reminder>x</system-reminder>",
    "[Your previous response had no visible output]",
    "Base directory for this skill: /Users/test/.claude/skills/foo",
    "This session is being continued from a previous conversation that ran out of context.",
    "Another Claude session sent a message: <agent-message>...</agent-message>",
    "Task: 你是 reviewer，不要修改任何文件",
    "Mid-run steering from the parent orchestrator: 请继续执行下一步",
    "[@钱宇琛:3714160742] 本轮未做取数身份降级",
    "**本次结果：VERIFY_FAIL → NEED_HUMAN，已按规程停下",
    "根因已定位。按规约 NEED_HUMAN 停下，向触发人发回执。",
  ]) {
    assert.equal(isChatterOrNoiseUserMessage(s), true, `Expected chatter/noise: ${s}`);
  }
  assert.equal(
    isChatterOrNoiseUserMessage("别直接改 thrift 生成的 java 文件，以后一律改 IDL"),
    false,
  );
});

test("extractInteractionEpisodes: excludes multica, builds prevContext/nextResponse, tags & scores", () => {
  const sMultica = makeSession("multica:m1", "multica", "multica-workdir");
  const sPi = makeSession("pi:p1", "pi", "honour");

  const turns: TraceTurn[] = [
    makeTurn(sPi.sessionId, 1, "assistant", "我先改了 OrderService.java 并执行了构建。", 100, 50),
    makeTurn(sPi.sessionId, 2, "user", "不对！不要直接改 Thrift 生成产物，改完先本地预览再推。"),
    makeTurn(sPi.sessionId, 3, "assistant", "收到，我撤回修改并按 IDL 重新生成。", 20000, 5000),
    makeTurn(sPi.sessionId, 4, "assistant", "本地预览已通过。", 10000, 2000),
    makeTurn(sPi.sessionId, 5, "user", "好的"),
  ];

  const invs: ToolInvocation[] = [
    makeInv(sPi.sessionId, turns[0].turnId, 1, {
      toolName: "edit",
      actionKind: "file_mutate",
      primaryTarget: "/repo/OrderService.java",
    }),
    makeInv(sPi.sessionId, turns[0].turnId, 2, {
      toolName: "bash",
      actionKind: "exec",
      rawCommand: "ls -la", // exploration -> excluded from prevContext.execCommands
    }),
    makeInv(sPi.sessionId, turns[0].turnId, 3, {
      toolName: "bash",
      actionKind: "exec",
      rawCommand: "mvn compile -DskipTests",
    }),
    makeInv(sPi.sessionId, turns[2].turnId, 4, {
      toolName: "edit",
      actionKind: "file_mutate",
      primaryTarget: "/repo/OrderService.java",
    }),
  ];

  const eps = extractInteractionEpisodes([
    {
      session: sMultica,
      turns: [makeTurn(sMultica.sessionId, 1, "user", "不要直接 push")],
      invocations: [],
    },
    { session: sPi, turns, invocations: invs },
  ]);

  assert.equal(eps.length, 1);
  const ep = eps[0];
  assert.equal(ep.sessionId, "pi:p1");
  assert.deepEqual(ep.prevContext.touchedFiles, ["/repo/OrderService.java"]);
  assert.deepEqual(ep.prevContext.execCommands, ["mvn compile -DskipTests"]);
  assert.deepEqual(ep.nextResponse.reworkedFiles, ["/repo/OrderService.java"]);
  assert.equal(ep.nextResponse.followupTurnCount, 2);
  assert.equal(ep.nextResponse.followupBurnTokens, 37000);
  assert.ok(ep.heuristicTags.includes("friction"));
  assert.ok(ep.heuristicTags.includes("boundary_cue"));
  assert.ok(ep.heuristicTags.includes("rework"));
  assert.ok(ep.priorityScore > 50);
});

test("clusterInteractionVerdicts: drops one_off/chatter/low-conf and clusters by scope+category+topic", () => {
  const baseEv = {
    userText: "不要改生成的 thrift 文件",
    prevContext: { touchedFiles: [], execCommands: [] },
    followupBurnTokens: 12000,
    followupTurnCount: 2,
    reworkedFiles: [],
    heuristicTags: ["boundary_cue" as const],
    timestamp: 1_700_000_000_000,
  };

  const verdicts: InteractionVerdict[] = [
    {
      episodeId: "ep:1",
      sessionId: "pi:s1",
      projectKey: "honour",
      userTurnId: "pi:s1:t1",
      promptVersion: "v0.3.0",
      modelId: "glm-5.3-flash",
      tier: "repo_rule",
      category: "boundary",
      scope: "project",
      canonicalTopic: "thrift-no-edit-generated",
      humanSummary: "禁止直接修改 Thrift 生成的代码文件",
      exportTarget: "L1_RULE",
      draftContent: "禁止手改 Thrift 生成文件，必须通过 IDL 重新生成。",
      confidence: 0.92,
      evidence: baseEv,
      createdAt: 1,
    },
    {
      episodeId: "ep:2",
      sessionId: "claude:s2",
      projectKey: "honour",
      userTurnId: "claude:s2:t1",
      promptVersion: "v0.3.0",
      modelId: "glm-5.3-flash",
      tier: "repo_rule",
      category: "boundary",
      scope: "project",
      canonicalTopic: "thrift-no-edit-generated",
      humanSummary: "禁止手改 Thrift 生成产物",
      exportTarget: "L3_HOOK",
      draftContent: "禁止手改 Thrift 生成文件。",
      confidence: 0.88,
      evidence: { ...baseEv, followupBurnTokens: 8000, timestamp: 1_700_000_050_000 },
      createdAt: 2,
    },
    {
      episodeId: "ep:2b",
      sessionId: "pi:s5",
      projectKey: "honour",
      userTurnId: "pi:s5:t1",
      promptVersion: "v0.3.0",
      modelId: "glm-5.3-flash",
      tier: "feature_brief",
      featureKey: "secure-refund",
      category: "domain_context",
      scope: "project",
      canonicalTopic: "use-new-refund-config",
      humanSummary: "代支付走新配置 security_and_refund，别改老配置",
      exportTarget: "FEATURE_BRIEF",
      draftContent: "代支付退改使用 security_and_refund 新配置，勿动老安心退改。",
      confidence: 0.95,
      evidence: { ...baseEv, userText: "走新配置 security_and_refund", timestamp: 1_700_000_060_000 },
      createdAt: 2,
    },
    {
      episodeId: "ep:3",
      sessionId: "pi:s3",
      projectKey: "screenshot",
      userTurnId: "pi:s3:t1",
      promptVersion: "v0.3.0",
      modelId: "glm-5.3-flash",
      tier: "none",
      category: "one_off",
      scope: "project",
      canonicalTopic: "one-off",
      humanSummary: "把按钮高度改为 285",
      exportTarget: "NONE",
      draftContent: "",
      confidence: 0.95,
      evidence: baseEv,
      createdAt: 3,
    },
    {
      episodeId: "ep:4",
      sessionId: "pi:s4",
      projectKey: "honour",
      userTurnId: "pi:s4:t1",
      promptVersion: "v0.3.0",
      modelId: "glm-5.3-flash",
      tier: "repo_rule",
      category: "domain_context",
      scope: "project",
      canonicalTopic: "low-conf",
      humanSummary: "不确定",
      exportTarget: "L1_RULE",
      draftContent: "...",
      confidence: 0.5,
      evidence: baseEv,
      createdAt: 4,
    },
  ];

  const report = clusterInteractionVerdicts(verdicts, 0.72);
  assert.equal(report.totalVerdicts, 5);
  assert.equal(report.filteredOneOffOrChatter, 1);
  assert.equal(report.filteredLowConfidence, 1);
  assert.equal(report.keptVerdicts, 3);
  assert.equal(report.clusters.length, 2);
  assert.equal(report.byTier.repo_rule.length, 1);
  assert.equal(report.byTier.feature_brief.length, 1);

  const repoC = report.byTier.repo_rule[0];
  assert.equal(repoC.scopeKey, "honour");
  assert.equal(repoC.category, "boundary");
  assert.equal(repoC.hitCount, 2);
  assert.equal(repoC.distinctSessionCount, 2);
  assert.equal(repoC.totalFollowupBurnTokens, 20000);
  assert.equal(repoC.recommendedTarget, "L3_HOOK");

  const brief = compileFeatureBrief({
    projectKey: "honour",
    featureFilter: "secure-refund",
    days: 14,
    generatedAt: 1_700_000_100_000,
    clusters: report.clusters,
    episodes: [],
  });
  assert.equal(brief.briefClusterCount, 1);
  assert.equal(brief.repoRedlineCount, 1);
  assert.match(brief.markdown, /## 1\. 🚫 本需求红线与禁止触碰/);
  assert.match(brief.markdown, /\[仓库红线\]/);
  assert.match(brief.markdown, /## 2\. 🧭 已对齐的业务与配置事实/);
  assert.match(brief.markdown, /security_and_refund/);
  assert.match(brief.markdown, /## 3\. 🔗 联调、调试与交付约定/);
  assert.match(brief.markdown, /## 4\. 📎 原话证据溯源/);
  assert.match(brief.markdown, /`ep:2b`/);
});

test("summarizeInteractionCoverage & selectBalancedEpisodes: fair cross-project & positive/friction quota", () => {
  const mkEp = (
    id: string,
    projectKey: string,
    sessionId: string,
    tags: InteractionEpisode["heuristicTags"],
    score: number,
  ): InteractionEpisode => ({
    episodeId: id,
    sessionId,
    agent: "pi",
    projectKey,
    timestamp: 1_700_000_000_000,
    userTurnId: `${sessionId}:${id}`,
    userText: "test text",
    prevContext: { touchedFiles: [], execCommands: [] },
    nextResponse: {
      assistantTurnIds: [],
      reworkedFiles: [],
      followupTurnCount: 1,
      followupBurnTokens: 1000,
    },
    heuristicTags: tags,
    priorityScore: score,
  });

  // Project A has 6 friction-heavy high-score episodes + 2 positive sop episodes;
  // Project B and C each have 2 episodes.
  const eps: InteractionEpisode[] = [
    mkEp("a1", "projA", "pi:a1", ["friction"], 95),
    mkEp("a2", "projA", "pi:a1", ["friction"], 94),
    mkEp("a3", "projA", "pi:a2", ["friction"], 93),
    mkEp("a4", "projA", "pi:a2", ["friction"], 92),
    mkEp("a5", "projA", "pi:a3", ["sop_cue"], 70),
    mkEp("a6", "projA", "pi:a3", ["tool_cue"], 68),
    mkEp("b1", "projB", "pi:b1", ["domain_cue"], 60),
    mkEp("b2", "projB", "pi:b2", ["boundary_cue"], 55),
    mkEp("c1", "projC", "claude:c1", ["sop_cue"], 50),
    mkEp("c2", "projC", "claude:c2", ["friction"], 48),
  ];

  const cov = summarizeInteractionCoverage(eps, new Set(["a1", "b1"]));
  assert.equal(cov.totalSessions, 7);
  assert.equal(cov.totalEpisodes, 10);
  assert.equal(cov.totalAnnotated, 2);
  assert.equal(cov.projects[0].projectKey, "projA");
  assert.equal(cov.projects[0].tagCounts.friction, 4);

  const sampled = selectBalancedEpisodes(eps, 6);
  assert.equal(sampled.length, 6);
  const byProj = sampled.reduce<Record<string, number>>((acc, e) => {
    const k = e.projectKey ?? "unknown";
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});
  // All 3 projects must get 2 episodes each in 6-item round-robin!
  assert.equal(byProj.projA, 2);
  assert.equal(byProj.projB, 2);
  assert.equal(byProj.projC, 2);
  // Within projA, positive cue (a5) and friction (a1) are balanced 1:1
  const projAIds = sampled.filter((e) => e.projectKey === "projA").map((e) => e.episodeId);
  assert.deepEqual(projAIds, ["a5", "a1"]);

  const md = renderValidationReportMarkdown({
    days: 30,
    maxEpisodes: 240,
    promptVersion: "v0.3.0",
    coverage: cov,
    distillReport: clusterInteractionVerdicts([], 0.72),
    existingAssets: { skills: [{ name: "oil-ui", description: "UI design" }], projectRules: [] },
    synthesis: {
      modelId: "mock",
      generatedAt: 1_700_000_000_000,
      tier1FeatureBriefs: [],
      tier2RepoGaps: [],
      tier3AlreadyCovered: [{ topic: "use oil-ui", coveredBy: "skill:oil-ui", evidenceIds: ["ep:1"] }],
      tier3GlobalRulePatches: [],
      tier3SkillBlueprints: [],
      tier3HookCandidates: [],
    },
  });
  assert.match(md, /Stage 0 全景覆盖表/);
  assert.match(md, /已覆盖，跳过/);
});
