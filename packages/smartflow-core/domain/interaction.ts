/**
 * 领域模型 · 人机交互回合（InteractionEpisode）与受控提炼聚类（v0.2）
 *
 * 100% 纯 TypeScript，零 IO import。
 */
import { sha1Hex } from "./hash.js";
import { isExplorationOnlyCommand } from "./normalizer.js";
import { burnOf } from "./attribution.js";
import type { AgentKind, ToolInvocation, TraceSession, TraceTurn } from "./trace.js";

export type InteractionCategory =
  | "boundary"
  | "domain_context"
  | "human_sop"
  | "tool_routing"
  | "one_off"
  | "chatter";

export type ExportableCategory = Exclude<InteractionCategory, "one_off" | "chatter">;

export type AssetTier = "feature_brief" | "repo_rule" | "global_stage" | "none";

export type ActiveAssetTier = Exclude<AssetTier, "none">;

export type HeuristicTag =
  | "friction"
  | "rework"
  | "boundary_cue"
  | "sop_cue"
  | "tool_cue"
  | "domain_cue";

export type ExportTarget = "L1_RULE" | "L2_SKILL" | "L3_HOOK" | "FEATURE_BRIEF" | "NONE";

export interface InteractionEpisode {
  episodeId: string; // `ep:${sha1(sessionId|userTurnId).slice(0,12)}`
  sessionId: string;
  agent: AgentKind;
  projectKey: string | null;
  gitBranch?: string;
  timestamp: number;
  userTurnId: string;
  userText: string;
  prevContext: {
    assistantTurnId?: string;
    assistantSummary?: string;
    touchedFiles: string[];
    execCommands: string[];
  };
  nextResponse: {
    assistantTurnIds: string[];
    reworkedFiles: string[];
    followupTurnCount: number;
    followupBurnTokens: number;
  };
  heuristicTags: HeuristicTag[];
  priorityScore: number; // 0~100
}

export interface InteractionVerdictEvidence {
  userText: string;
  prevContext: InteractionEpisode["prevContext"];
  followupBurnTokens: number;
  followupTurnCount: number;
  reworkedFiles: string[];
  heuristicTags: HeuristicTag[];
  timestamp: number;
  gitBranch?: string;
}

export interface InteractionVerdict {
  episodeId: string;
  sessionId: string;
  projectKey: string | null;
  userTurnId: string;
  promptVersion: string;
  modelId: string;
  tier: AssetTier;
  featureKey?: string;
  category: InteractionCategory;
  scope: "project" | "global";
  canonicalTopic: string;
  humanSummary: string;
  exportTarget: ExportTarget;
  draftContent: string;
  confidence: number;
  evidence: InteractionVerdictEvidence;
  createdAt: number;
}

export interface DistilledCluster {
  clusterKey: string;
  tier: ActiveAssetTier;
  featureKey?: string;
  scopeKey: string;
  category: ExportableCategory;
  canonicalTopic: string;
  humanSummary: string;
  recommendedTarget: ExportTarget;
  draftContent: string;
  hitCount: number;
  distinctSessionCount: number;
  totalFollowupBurnTokens: number;
  avgConfidence: number;
  latestTimestamp: number;
  episodeIds: string[];
  evidences: Array<{
    episodeId: string;
    sessionId: string;
    projectKey: string | null;
    featureKey?: string;
    timestamp: number;
    userText: string;
    followupBurnTokens: number;
    confidence: number;
  }>;
}

export interface DistillReport {
  totalVerdicts: number;
  keptVerdicts: number;
  filteredOneOffOrChatter: number;
  filteredLowConfidence: number;
  clusters: DistilledCluster[];
  byTier: Record<ActiveAssetTier, DistilledCluster[]>;
  byCategory: Record<ExportableCategory, DistilledCluster[]>;
}

export interface ProjectInteractionSummary {
  projectKey: string;
  sessionCount: number;
  episodeCount: number;
  annotatedCount: number;
  tagCounts: Record<HeuristicTag, number>;
}

export interface InteractionCoverageSummary {
  totalSessions: number;
  totalEpisodes: number;
  totalAnnotated: number;
  projects: ProjectInteractionSummary[];
}

const SYSTEM_USER_PREFIX_RE =
  /^(?:<|you (?:are|'re|\u2019re)\b|system:|\[(?:your previous response|system|assistant|tool|error|request interrupted)\b|\[@[^\]]+\]|base directory for this skill:|this session is being continued from a previous conversation\b|another claude session sent a message:|caveat:\s+the messages below were generated\b|task:\s|\*\*回执[:：]|\*\*本次结果[：:]|mid-run steering from\b|根因已定位[。.]?\s*按规约\s*NEED_HUMAN)/i;

const PURE_CHATTER_RE =
  /^(?:继续|好的|好|好呀|行|可以|是的|对|对的|嗯|嗯嗯|收到|明白|了解|知道了|谢谢|感谢|多谢|辛苦了|确认|没问题|ok|okay|yes|no|yep|nope|sure|thanks|thank you|got it|lgtm|continue|go|go ahead|done|retry|ship it|提交|提交一下|改完再看|改完再说|怎么停了|怎么中断了|继续吧|继续做|再试一次|试一下|跑一下|看看|看下|开始吧|开始)$/i;

const TAG_RULES: ReadonlyArray<{ tag: HeuristicTag; re: RegExp; weight: number }> = [
  {
    tag: "friction",
    re: /(?:我都服了|怎么直接|你还是没懂|不对|别推|吓人|错了|还是不行|怎么又|为什么还是|没生效|还是有|不是说了)/i,
    weight: 16,
  },
  {
    tag: "boundary_cue",
    re: /(?:别|不要|禁止|不应该|必须|一律|不要直接|严禁|千万别|绝对不要|切忌|不得|don't|do not|never|must not|forbidden|avoid)/i,
    weight: 22,
  },
  {
    tag: "sop_cue",
    re: /(?:sop|流程|模板|每次|以后|worktree|review|脚本|打包|自动更新|截图|规范|发布|上线|发版|签名|checklist|约定)/i,
    weight: 20,
  },
  {
    tag: "tool_cue",
    re: /(?:skill|mtskills|mcp|装到全局|用这个|装一下|插件|extension)/i,
    weight: 18,
  },
  {
    tag: "domain_cue",
    re: /(?:不是.*是|老配置|新配置|mock|版控|thrift|归属|依赖|仓库|分支|模块|字段|表名|接口|域名|环境)/i,
    weight: 18,
  },
];

export function isChatterOrNoiseUserMessage(rawText: string): boolean {
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  if (cleaned.length < 3) return true;
  if (SYSTEM_USER_PREFIX_RE.test(cleaned)) return true;
  if (cleaned.startsWith("/")) return true;
  const withoutPunct = cleaned.replace(/[.。!！?？,，、~…\s]+$/g, "");
  if (!withoutPunct || withoutPunct.length < 2) return true;
  return PURE_CHATTER_RE.test(withoutPunct);
}

function summarizeAssistantText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > 300 ? `${oneLine.slice(0, 299)}…` : oneLine;
}

function summarizeExecCommand(rawCmd: string | undefined): string | undefined {
  if (!rawCmd) return undefined;
  const oneLine = rawCmd.replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > 140 ? `${oneLine.slice(0, 139)}…` : oneLine;
}

export interface ExtractEpisodesOptions {
  projectKey?: string;
  sinceMs?: number;
  tag?: HeuristicTag;
  /** 默认 true：仅保留至少命中 1 个 heuristicTag 的高价值回合 */
  onlyTagged?: boolean;
}

export interface SessionTraceInput {
  session: TraceSession;
  turns: readonly TraceTurn[];
  invocations: readonly ToolInvocation[];
}

/**
 * Stage 0：纯确定性切分并构建结构化人机交互回合（InteractionEpisode）。
 * 自动排除 multica 托管 bot 会话、系统注入与纯进度口水话。
 */
export function extractInteractionEpisodes(
  sessionsData: readonly SessionTraceInput[],
  options: ExtractEpisodesOptions = {},
): InteractionEpisode[] {
  const onlyTagged = options.onlyTagged ?? true;
  const episodes: InteractionEpisode[] = [];

  for (const { session, turns, invocations } of sessionsData) {
    if (session.agent === "multica") continue;
    if (options.projectKey && session.projectKey !== options.projectKey) continue;

    const sortedTurns = [...turns].sort((a, b) => a.seq - b.seq);
    const invByTurn = new Map<string, ToolInvocation[]>();
    for (const inv of invocations) {
      const arr = invByTurn.get(inv.turnId) ?? [];
      arr.push(inv);
      invByTurn.set(inv.turnId, arr);
    }

    for (let i = 0; i < sortedTurns.length; i++) {
      const cur = sortedTurns[i];
      if (cur.role !== "user") continue;
      if (options.sinceMs != null && cur.timestamp < options.sinceMs) continue;

      const userText = (cur.textContent ?? "").trim();
      if (isChatterOrNoiseUserMessage(userText)) continue;

      // Prev context: assistant turns after previous user turn up to cur
      const prevAssistantTurns: TraceTurn[] = [];
      for (let p = i - 1; p >= 0; p--) {
        if (sortedTurns[p].role === "user") break;
        if (sortedTurns[p].role === "assistant") {
          prevAssistantTurns.unshift(sortedTurns[p]);
        }
      }

      const prevTouchedSet = new Set<string>();
      const prevExecs: string[] = [];
      for (const pt of prevAssistantTurns) {
        for (const inv of invByTurn.get(pt.turnId) ?? []) {
          if (inv.actionKind === "file_mutate" && inv.primaryTarget) {
            prevTouchedSet.add(inv.primaryTarget);
          } else if (
            inv.actionKind === "exec" &&
            inv.rawCommand &&
            !isExplorationOnlyCommand(inv.rawCommand) &&
            prevExecs.length < 3
          ) {
            const sum = summarizeExecCommand(inv.rawCommand);
            if (sum) prevExecs.push(sum);
          }
        }
      }
      const lastPrevAssistant =
        prevAssistantTurns.length > 0
          ? prevAssistantTurns[prevAssistantTurns.length - 1]
          : undefined;

      // Next response: assistant turns after cur before next user turn
      const nextAssistantIds: string[] = [];
      const reworkedSet = new Set<string>();
      let followupBurnTokens = 0;
      for (let n = i + 1; n < sortedTurns.length; n++) {
        if (sortedTurns[n].role === "user") break;
        const nt = sortedTurns[n];
        if (nt.role === "assistant") {
          nextAssistantIds.push(nt.turnId);
          followupBurnTokens += burnOf(nt.tokens);
          for (const inv of invByTurn.get(nt.turnId) ?? []) {
            if (
              inv.actionKind === "file_mutate" &&
              inv.primaryTarget &&
              prevTouchedSet.has(inv.primaryTarget)
            ) {
              reworkedSet.add(inv.primaryTarget);
            }
          }
        } else if (nt.role === "usage") {
          followupBurnTokens += burnOf(nt.tokens);
        }
      }

      // Heuristic tags & score
      const tags: HeuristicTag[] = [];
      let score = 0;
      for (const rule of TAG_RULES) {
        if (rule.re.test(userText)) {
          tags.push(rule.tag);
          score += rule.weight;
        }
      }
      if (reworkedSet.size > 0) {
        tags.push("rework");
        score += 15;
      }

      if (onlyTagged && tags.length === 0) continue;
      if (options.tag && !tags.includes(options.tag)) continue;

      if (followupBurnTokens >= 100_000) score += 12;
      else if (followupBurnTokens >= 20_000) score += 7;
      else if (followupBurnTokens >= 5_000) score += 3;

      // Mid-session human interventions (after agent already responded/acted) carry highest rule signal
      if (lastPrevAssistant != null) score += 12;
      if (userText.length >= 15 && userText.length <= 400) score += 8;
      else if (userText.length > 1000) score = Math.max(10, score - 15);

      const episodeId = `ep:${sha1Hex(`${session.sessionId}|${cur.turnId}`).slice(0, 12)}`;
      episodes.push({
        episodeId,
        sessionId: session.sessionId,
        agent: session.agent,
        projectKey: session.projectKey ?? null,
        gitBranch: session.gitBranch,
        timestamp: cur.timestamp,
        userTurnId: cur.turnId,
        userText,
        prevContext: {
          assistantTurnId: lastPrevAssistant?.turnId,
          assistantSummary: summarizeAssistantText(lastPrevAssistant?.textContent),
          touchedFiles: [...prevTouchedSet],
          execCommands: prevExecs,
        },
        nextResponse: {
          assistantTurnIds: nextAssistantIds,
          reworkedFiles: [...reworkedSet],
          followupTurnCount: nextAssistantIds.length,
          followupBurnTokens,
        },
        heuristicTags: tags,
        priorityScore: Math.min(100, score),
      });
    }
  }

  return episodes.sort(
    (a, b) => b.priorityScore - a.priorityScore || b.timestamp - a.timestamp,
  );
}

const TARGET_SEVERITY: Record<ExportTarget, number> = {
  L3_HOOK: 4,
  L2_SKILL: 3,
  L1_RULE: 2,
  FEATURE_BRIEF: 1,
  NONE: 0,
};

function defaultExportTarget(tier: ActiveAssetTier, cat: ExportableCategory): ExportTarget {
  if (tier === "feature_brief") return "FEATURE_BRIEF";
  return cat === "human_sop" ? "L2_SKILL" : "L1_RULE";
}

function normalizeTier(v: InteractionVerdict): AssetTier {
  if (
    v.tier === "feature_brief" ||
    v.tier === "repo_rule" ||
    v.tier === "global_stage" ||
    v.tier === "none"
  ) {
    return v.tier;
  }
  if (v.category === "one_off" || v.category === "chatter") return "none";
  return v.scope === "global" ? "global_stage" : "repo_rule";
}

/**
 * Stage 2：纯确定性跨会话聚类，按三层归宿（feature_brief / repo_rule / global_stage）与主题聚合。
 */
export function clusterInteractionVerdicts(
  verdicts: readonly InteractionVerdict[],
  minConfidence = 0.72,
): DistillReport {
  let filteredOneOffOrChatter = 0;
  let filteredLowConfidence = 0;

  const groups = new Map<string, InteractionVerdict[]>();

  for (const v of verdicts) {
    const tier = normalizeTier(v);
    if (v.category === "one_off" || v.category === "chatter" || tier === "none") {
      filteredOneOffOrChatter++;
      continue;
    }
    if (v.confidence < minConfidence) {
      filteredLowConfidence++;
      continue;
    }
    const scopeKey = tier === "global_stage" ? "global" : (v.projectKey ?? "unknown");
    const topic = v.canonicalTopic.trim().toLowerCase() || "misc";
    const key = `${tier}|${scopeKey}|${v.category}|${topic}`;
    const arr = groups.get(key) ?? [];
    arr.push({ ...v, tier });
    groups.set(key, arr);
  }

  const clusters: DistilledCluster[] = [];
  let keptVerdicts = 0;

  for (const [clusterKey, items] of groups) {
    keptVerdicts += items.length;
    const sorted = [...items].sort(
      (a, b) => b.confidence - a.confidence || b.evidence.timestamp - a.evidence.timestamp,
    );
    const rep = sorted[0];
    const cat = rep.category as ExportableCategory;
    const tier = rep.tier as ActiveAssetTier;
    const scopeKey = tier === "global_stage" ? "global" : (rep.projectKey ?? "unknown");
    const featureKey =
      tier === "feature_brief"
        ? sorted.find((x) => x.featureKey && x.featureKey.trim())?.featureKey?.trim()
        : undefined;

    let bestTarget: ExportTarget = defaultExportTarget(tier, cat);
    if (tier !== "feature_brief") {
      for (const item of items) {
        if (TARGET_SEVERITY[item.exportTarget] > TARGET_SEVERITY[bestTarget]) {
          bestTarget = item.exportTarget;
        }
      }
    }

    const totalFollowupBurnTokens = items.reduce(
      (sum, x) => sum + (x.evidence.followupBurnTokens ?? 0),
      0,
    );
    const avgConfidence =
      items.reduce((sum, x) => sum + x.confidence, 0) / items.length;
    const latestTimestamp = Math.max(...items.map((x) => x.evidence.timestamp));
    const distinctSessionCount = new Set(items.map((x) => x.sessionId)).size;

    const evidences = [...items]
      .sort((a, b) => b.evidence.timestamp - a.evidence.timestamp)
      .map((x) => ({
        episodeId: x.episodeId,
        sessionId: x.sessionId,
        projectKey: x.projectKey,
        featureKey: x.featureKey,
        timestamp: x.evidence.timestamp,
        userText: x.evidence.userText,
        followupBurnTokens: x.evidence.followupBurnTokens,
        confidence: x.confidence,
      }));

    clusters.push({
      clusterKey,
      tier,
      featureKey,
      scopeKey,
      category: cat,
      canonicalTopic: rep.canonicalTopic.trim().toLowerCase() || "misc",
      humanSummary: rep.humanSummary,
      recommendedTarget: bestTarget,
      draftContent: rep.draftContent,
      hitCount: items.length,
      distinctSessionCount,
      totalFollowupBurnTokens,
      avgConfidence,
      latestTimestamp,
      episodeIds: evidences.map((e) => e.episodeId),
      evidences,
    });
  }

  clusters.sort((a, b) => {
    const scoreA =
      a.distinctSessionCount * 25 +
      a.hitCount * 10 +
      (a.totalFollowupBurnTokens >= 50_000 ? 10 : 0) +
      a.avgConfidence * 5;
    const scoreB =
      b.distinctSessionCount * 25 +
      b.hitCount * 10 +
      (b.totalFollowupBurnTokens >= 50_000 ? 10 : 0) +
      b.avgConfidence * 5;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.latestTimestamp - a.latestTimestamp;
  });

  const byTier: Record<ActiveAssetTier, DistilledCluster[]> = {
    feature_brief: [],
    repo_rule: [],
    global_stage: [],
  };
  const byCategory: Record<ExportableCategory, DistilledCluster[]> = {
    boundary: [],
    domain_context: [],
    human_sop: [],
    tool_routing: [],
  };
  for (const c of clusters) {
    byTier[c.tier].push(c);
    byCategory[c.category].push(c);
  }

  return {
    totalVerdicts: verdicts.length,
    keptVerdicts,
    filteredOneOffOrChatter,
    filteredLowConfidence,
    clusters,
    byTier,
    byCategory,
  };
}

/**
 * 汇总 Stage 0 交互覆盖全景：按 projectKey 统计会话数、候选回合数、6 类标签分布及已标注覆盖数。
 */
export function summarizeInteractionCoverage(
  episodes: readonly InteractionEpisode[],
  annotatedEpisodeIds?: ReadonlySet<string>,
): InteractionCoverageSummary {
  const projMap = new Map<
    string,
    {
      sessions: Set<string>;
      episodeCount: number;
      annotatedCount: number;
      tagCounts: Record<HeuristicTag, number>;
    }
  >();
  const allSessions = new Set<string>();
  let totalAnnotated = 0;

  for (const ep of episodes) {
    allSessions.add(ep.sessionId);
    const key = ep.projectKey ?? "unknown";
    let entry = projMap.get(key);
    if (!entry) {
      entry = {
        sessions: new Set(),
        episodeCount: 0,
        annotatedCount: 0,
        tagCounts: {
          friction: 0,
          rework: 0,
          boundary_cue: 0,
          sop_cue: 0,
          tool_cue: 0,
          domain_cue: 0,
        },
      };
      projMap.set(key, entry);
    }
    entry.sessions.add(ep.sessionId);
    entry.episodeCount += 1;
    if (annotatedEpisodeIds?.has(ep.episodeId)) {
      entry.annotatedCount += 1;
      totalAnnotated += 1;
    }
    for (const t of ep.heuristicTags) {
      entry.tagCounts[t] += 1;
    }
  }

  const projects: ProjectInteractionSummary[] = [...projMap.entries()]
    .map(([projectKey, e]) => ({
      projectKey,
      sessionCount: e.sessions.size,
      episodeCount: e.episodeCount,
      annotatedCount: e.annotatedCount,
      tagCounts: e.tagCounts,
    }))
    .sort((a, b) => b.episodeCount - a.episodeCount || b.sessionCount - a.sessionCount);

  return {
    totalSessions: allSessions.size,
    totalEpisodes: episodes.length,
    totalAnnotated,
    projects,
  };
}

/**
 * 分层轮询均衡采样（Stratified Round-Robin）：
 * 1. 按 projectKey 分桶，保证所有活跃项目拿到公平配额；
 * 2. 每个项目内部交替排列「正向信号（sop/tool/domain/boundary）」与「friction/rework」，防止单一情绪摩擦霸占高分池。
 */
export function selectBalancedEpisodes(
  episodes: readonly InteractionEpisode[],
  maxEpisodes: number,
): InteractionEpisode[] {
  if (maxEpisodes <= 0 || episodes.length === 0) return [];
  if (episodes.length <= maxEpisodes) return [...episodes];

  const byProj = new Map<string, InteractionEpisode[]>();
  for (const ep of episodes) {
    const key = ep.projectKey ?? "unknown";
    const arr = byProj.get(key) ?? [];
    arr.push(ep);
    byProj.set(key, arr);
  }

  // Within each project, interleave positive-cue episodes and friction-heavy episodes
  const projectQueues: InteractionEpisode[][] = [];
  const sortedProjs = [...byProj.entries()].sort((a, b) => b[1].length - a[1].length);

  for (const [, list] of sortedProjs) {
    const sorted = [...list].sort(
      (a, b) => b.priorityScore - a.priorityScore || b.timestamp - a.timestamp,
    );
    const positive: InteractionEpisode[] = [];
    const friction: InteractionEpisode[] = [];
    for (const ep of sorted) {
      const hasPositive = ep.heuristicTags.some(
        (t) => t === "sop_cue" || t === "tool_cue" || t === "domain_cue" || t === "boundary_cue",
      );
      const isFrictionOnlyOrDominant =
        ep.heuristicTags.includes("friction") &&
        !ep.heuristicTags.some((t) => t === "sop_cue" || t === "tool_cue" || t === "domain_cue");
      if (isFrictionOnlyOrDominant || (!hasPositive && ep.heuristicTags.includes("rework"))) {
        friction.push(ep);
      } else {
        positive.push(ep);
      }
    }

    const interleaved: InteractionEpisode[] = [];
    const maxLen = Math.max(positive.length, friction.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < positive.length) interleaved.push(positive[i]);
      if (i < friction.length) interleaved.push(friction[i]);
    }
    if (interleaved.length > 0) {
      projectQueues.push(interleaved);
    }
  }

  const selected: InteractionEpisode[] = [];
  const cursors = new Array<number>(projectQueues.length).fill(0);

  while (selected.length < maxEpisodes) {
    let progressed = false;
    for (let p = 0; p < projectQueues.length && selected.length < maxEpisodes; p++) {
      const q = projectQueues[p];
      if (cursors[p] < q.length) {
        selected.push(q[cursors[p]++]);
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return selected;
}
