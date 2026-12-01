/**
 * 领域层 · 需求开发对齐手册编译器（Pure TS，零 IO）
 *
 * 将 feature_brief 簇（及可选关联的 repo_rule 核心红线）编译为可直接注入任何 Agent 的 BRIEF.md。
 */
import type { DistilledCluster, InteractionEpisode } from "./interaction.js";
import type { AgentKind } from "./trace.js";

export interface CompileFeatureBriefInput {
  projectKey?: string;
  featureFilter?: string;
  days: number | null;
  generatedAt: number;
  clusters: readonly DistilledCluster[];
  episodes: readonly InteractionEpisode[];
  includeRepoRules?: boolean;
}

export interface BriefEvidenceItem {
  episodeId: string;
  timestamp: number;
  projectKey: string | null;
  featureKey?: string;
  userText: string;
}

export interface FeatureBrief {
  title: string;
  scopeLabel: string;
  featureFilter?: string;
  days: number | null;
  agents: AgentKind[];
  sessionCount: number;
  briefClusterCount: number;
  repoRedlineCount: number;
  boundaries: DistilledCluster[];
  domainFacts: DistilledCluster[];
  integrationConventions: DistilledCluster[];
  evidences: BriefEvidenceItem[];
  markdown: string;
}

function fmtDateShort(ts: number): string {
  const d = new Date(ts);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function matchesFeature(
  cluster: DistilledCluster,
  keyword: string,
  episodeBranches: ReadonlyMap<string, string | undefined>,
): boolean {
  const q = keyword.trim().toLowerCase();
  if (!q) return true;
  if (cluster.featureKey?.toLowerCase().includes(q)) return true;
  if (cluster.canonicalTopic.toLowerCase().includes(q)) return true;
  if (cluster.humanSummary.toLowerCase().includes(q)) return true;
  if (cluster.draftContent.toLowerCase().includes(q)) return true;
  if (cluster.scopeKey.toLowerCase().includes(q)) return true;
  for (const ev of cluster.evidences) {
    if (ev.userText.toLowerCase().includes(q)) return true;
    const br = episodeBranches.get(ev.episodeId);
    if (br && br.toLowerCase().includes(q)) return true;
  }
  return false;
}

function formatClusterLine(c: DistilledCluster, tagPrefix?: string): string {
  const label = c.featureKey ? `[${c.scopeKey}/${c.featureKey}]` : `[${c.scopeKey}]`;
  const badge = tagPrefix ? `${tagPrefix} ` : "";
  const body = c.draftContent.trim() || c.humanSummary.trim();
  const refs = c.episodeIds.slice(0, 3).map((id) => `\`${id}\``).join(", ");
  return `- ${badge}**${c.humanSummary}** ${label}\n  - 约定：${body} *(依据：${refs})*`;
}

/**
 * 编译生成结构化《需求开发对齐手册 (`BRIEF.md`)》。
 */
export function compileFeatureBrief(input: CompileFeatureBriefInput): FeatureBrief {
  const includeRepoRules = input.includeRepoRules ?? true;
  const episodeBranches = new Map<string, string | undefined>();
  const epById = new Map<string, InteractionEpisode>();
  for (const ep of input.episodes) {
    episodeBranches.set(ep.episodeId, ep.gitBranch);
    epById.set(ep.episodeId, ep);
  }

  let featureClusters = input.clusters.filter((c) => c.tier === "feature_brief");
  if (input.featureFilter && input.featureFilter.trim()) {
    featureClusters = featureClusters.filter((c) =>
      matchesFeature(c, input.featureFilter!, episodeBranches),
    );
  }

  const repoRedlines = includeRepoRules
    ? input.clusters
        .filter((c) => c.tier === "repo_rule" && c.category === "boundary")
        .slice(0, 5)
    : [];

  const featureBoundaries = featureClusters.filter((c) => c.category === "boundary");
  const boundaries = [...featureBoundaries, ...repoRedlines];
  const domainFacts = featureClusters.filter((c) => c.category === "domain_context");
  const integrationConventions = featureClusters.filter(
    (c) => c.category === "human_sop" || c.category === "tool_routing",
  );

  // Aggregate evidence index & session/agent coverage from included clusters
  const includedClusters = [...featureClusters, ...repoRedlines];
  const evidenceMap = new Map<string, BriefEvidenceItem>();
  const sessionIds = new Set<string>();
  const agents = new Set<AgentKind>();

  for (const c of includedClusters) {
    for (const ev of c.evidences) {
      sessionIds.add(ev.sessionId);
      const ep = epById.get(ev.episodeId);
      if (ep) agents.add(ep.agent);
      if (!evidenceMap.has(ev.episodeId)) {
        evidenceMap.set(ev.episodeId, {
          episodeId: ev.episodeId,
          timestamp: ev.timestamp,
          projectKey: ev.projectKey,
          featureKey: ev.featureKey ?? c.featureKey,
          userText: ev.userText.replace(/\s+/g, " ").trim(),
        });
      }
    }
  }

  const evidences = [...evidenceMap.values()].sort((a, b) => b.timestamp - a.timestamp);
  const scopeLabel = [input.projectKey, input.featureFilter]
    .filter((x) => x && x.trim())
    .join(" / ") || "全部项目";
  const windowLabel = input.days == null ? "全量历史" : `最近 ${input.days} 天`;
  const agentList = [...agents];
  const title = `需求开发对齐手册 (${scopeLabel})`;

  const lines: string[] = [
    `# ${title}`,
    "",
    `- **适用范围**：${scopeLabel}`,
    `- **同步窗口**：${windowLabel}`,
    `- **来源覆盖**：${sessionIds.size} 个会话 · Agent: ${agentList.length > 0 ? agentList.join(", ") : "(none)"} · ${featureClusters.length} 条需求事实 + ${repoRedlines.length} 条关联仓库红线`,
    `- **生成时间**：${fmtDateShort(input.generatedAt)}`,
    "",
    "> **给 Agent 的使用声明**：以下为本需求已对齐事实与红线，执行前务必遵守，严禁违背。",
    "",
    "## 1. 🚫 本需求红线与禁止触碰",
    "",
  ];

  if (boundaries.length === 0) {
    lines.push("- （当前窗口内暂无高置信度红线条目）");
  } else {
    for (const c of featureBoundaries) {
      lines.push(formatClusterLine(c, "[需求红线]"));
    }
    for (const c of repoRedlines) {
      lines.push(formatClusterLine(c, "[仓库红线]"));
    }
  }

  lines.push("", "## 2. 🧭 已对齐的业务与配置事实", "");
  if (domainFacts.length === 0) {
    lines.push("- （当前窗口内暂无已对齐的业务/配置事实条目）");
  } else {
    for (const c of domainFacts) {
      lines.push(formatClusterLine(c));
    }
  }

  lines.push("", "## 3. 🔗 联调、调试与交付约定", "");
  if (integrationConventions.length === 0) {
    lines.push("- （当前窗口内暂无联调/交付约定条目）");
  } else {
    for (const c of integrationConventions) {
      lines.push(formatClusterLine(c));
    }
  }

  lines.push("", "## 4. 📎 原话证据溯源", "");
  if (evidences.length === 0) {
    lines.push("- （暂无原话证据）");
  } else {
    for (const ev of evidences.slice(0, 25)) {
      const snippet = ev.userText.length > 140 ? `${ev.userText.slice(0, 139)}…` : ev.userText;
      const scope = ev.featureKey
        ? `${ev.projectKey ?? "unknown"}/${ev.featureKey}`
        : `${ev.projectKey ?? "unknown"}`;
      lines.push(`- \`${ev.episodeId}\` (${fmtDateShort(ev.timestamp)}) [${scope}]: "${snippet}"`);
    }
  }
  lines.push("");

  return {
    title,
    scopeLabel,
    featureFilter: input.featureFilter,
    days: input.days,
    agents: agentList,
    sessionCount: sessionIds.size,
    briefClusterCount: featureClusters.length,
    repoRedlineCount: repoRedlines.length,
    boundaries,
    domainFacts,
    integrationConventions,
    evidences,
    markdown: lines.join("\n"),
  };
}
