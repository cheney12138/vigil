/**
 * 领域层 · 三层横向合成模型与验证报告渲染（Pure TS，零 IO）
 */
import type {
  DistillReport,
  ExportableCategory,
  InteractionCoverageSummary,
} from "./interaction.js";

export interface ExistingSkillSummary {
  name: string;
  description: string;
}

export interface ExistingProjectRulesSummary {
  projectKey: string;
  filePath: string;
  content: string;
}

/** 现有已沉淀资产只读快照（用于横向合成增量去重） */
export interface ExistingAssetsSnapshot {
  globalAgentsMdPath?: string;
  globalAgentsMd?: string;
  globalClaudeMdPath?: string;
  globalClaudeMd?: string;
  skills: ExistingSkillSummary[];
  projectRules: ExistingProjectRulesSummary[];
}

export interface SynthesizedFeatureBriefSection {
  featureKey: string;
  projectKey: string;
  title: string;
  decisionsResolved: string[];
  markdown: string;
  evidenceIds: string[];
}

export interface SynthesizedRepoGap {
  projectKey: string;
  title: string;
  category: ExportableCategory;
  ruleDraft: string;
  reason: string;
  evidenceIds: string[];
}

export interface SynthesizedGlobalCoverageItem {
  topic: string;
  coveredBy: string;
  evidenceIds: string[];
}

export interface SynthesizedGlobalRulePatch {
  title: string;
  section: string;
  patchMarkdown: string;
  evidenceIds: string[];
}

export interface SynthesizedSkillBlueprint {
  name: string;
  purpose: string;
  trigger: string;
  steps: string[];
  evidenceIds: string[];
}

export interface SynthesizedHookCandidate {
  title: string;
  hookPoint: string;
  condition: string;
  action: string;
  evidenceIds: string[];
}

export interface AssetSynthesisResult {
  modelId: string;
  generatedAt: number;
  tier1FeatureBriefs: SynthesizedFeatureBriefSection[];
  tier2RepoGaps: SynthesizedRepoGap[];
  tier3AlreadyCovered: SynthesizedGlobalCoverageItem[];
  tier3GlobalRulePatches: SynthesizedGlobalRulePatch[];
  tier3SkillBlueprints: SynthesizedSkillBlueprint[];
  tier3HookCandidates: SynthesizedHookCandidate[];
}

export interface ValidationReportRenderInput {
  days: number | null;
  maxEpisodes: number;
  promptVersion: string;
  coverage: InteractionCoverageSummary;
  distillReport: DistillReport;
  existingAssets: ExistingAssetsSnapshot;
  synthesis: AssetSynthesisResult;
}

function fmtDateTime(ts: number): string {
  const d = new Date(ts);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtEvidenceRefs(ids: readonly string[]): string {
  if (!ids || ids.length === 0) return "(none)";
  return ids.map((id) => `\`${id}\``).join(", ");
}

/**
 * 将 Stage 0 全景覆盖表、Stage 2 三层分布、现有资产基线与三层横向合成成果渲染为完整 Markdown 验收报告。
 */
export function renderValidationReportMarkdown(
  input: ValidationReportRenderInput,
): string {
  const { coverage, distillReport, existingAssets, synthesis } = input;
  const windowLabel = input.days == null ? "全量历史" : `最近 ${input.days} 天`;
  const lines: string[] = [
    `# SmartFlow 30天全广度三层自测验收报告`,
    "",
    `- **同步窗口**：${windowLabel}`,
    `- **均衡采样上限**：${input.maxEpisodes} 条高价值回合（Prompt \`${input.promptVersion}\`）`,
    `- **合成模型**：\`${synthesis.modelId}\``,
    `- **生成时间**：${fmtDateTime(synthesis.generatedAt)}`,
    `- **现有资产基线**：全局 \`AGENTS.md\` (${existingAssets.globalAgentsMd ? "已加载" : "无"}) · \`CLAUDE.md\` (${existingAssets.globalClaudeMd ? "已加载" : "无"}) · 已有 Skills **${existingAssets.skills.length}** 个 · 项目规则文件 **${existingAssets.projectRules.length}** 份`,
    "",
    "---",
    "",
    "## 1. Stage 0 全景覆盖表（项目 × 6 类启发式标签 × 已标注覆盖）",
    "",
    `> 共扫描 **${coverage.totalSessions}** 个交互会话，提取 **${coverage.totalEpisodes}** 条高价值人机交互回合，当前已缓存标注 **${coverage.totalAnnotated}** 条。`,
    "",
    "| 项目 (`project_key`) | 会话数 | 候选回合 | 已标注 | friction | boundary | sop | tool | domain | rework |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const p of coverage.projects) {
    lines.push(
      `| ${p.projectKey} | ${p.sessionCount} | ${p.episodeCount} | ${p.annotatedCount} | ${p.tagCounts.friction} | ${p.tagCounts.boundary_cue} | ${p.tagCounts.sop_cue} | ${p.tagCounts.tool_cue} | ${p.tagCounts.domain_cue} | ${p.tagCounts.rework} |`,
    );
  }

  lines.push(
    "",
    "---",
    "",
    "## 2. 均衡采样三层分布统计",
    "",
    `- **纳入聚类总数**：${distillReport.totalVerdicts} 条全量缓存 verdicts`,
    `- **有效保留**：${distillReport.keptVerdicts} 条（收敛为 **${distillReport.clusters.length}** 个主题簇）`,
    `- **过滤噪声**：\`one_off / chatter / tier=none\` **${distillReport.filteredOneOffOrChatter}** 条，低置信度（< 0.72） **${distillReport.filteredLowConfidence}** 条`,
    `- **Tier 1 · 需求活手册 (\`feature_brief\`)**：**${distillReport.byTier.feature_brief.length}** 簇`,
    `- **Tier 2 · 仓库长期规范 (\`repo_rule\`)**：**${distillReport.byTier.repo_rule.length}** 簇`,
    `- **Tier 3 · 个人通用 Stage (\`global_stage\`)**：**${distillReport.byTier.global_stage.length}** 簇`,
    "",
    "---",
    "",
    "## 3. Tier 1 · 活跃需求活手册（横向归并 + 冲突消解）",
    "",
  );

  if (synthesis.tier1FeatureBriefs.length === 0) {
    lines.push("- （当前窗口内未合成活跃需求活手册）");
  } else {
    for (const fb of synthesis.tier1FeatureBriefs) {
      lines.push(`### [${fb.projectKey}/${fb.featureKey}] ${fb.title}`, "");
      if (fb.decisionsResolved.length > 0) {
        lines.push("**冲突消解与最新拍板：**");
        for (const d of fb.decisionsResolved) {
          lines.push(`- ${d}`);
        }
        lines.push("");
      }
      lines.push(fb.markdown.trim(), "");
      lines.push(`> **证据溯源**：${fmtEvidenceRefs(fb.evidenceIds)}`, "");
    }
  }

  lines.push(
    "---",
    "",
    "## 4. Tier 2 · 仓库长期规范增量缺口（已排除项目现有 AGENTS.md）",
    "",
  );
  if (synthesis.tier2RepoGaps.length === 0) {
    lines.push("- （暂无净新增仓库规范缺口）");
  } else {
    for (const g of synthesis.tier2RepoGaps) {
      lines.push(
        `- **[${g.projectKey}] [${g.category}] ${g.title}**`,
        `  - **净新增铁律草案**：${g.ruleDraft}`,
        `  - **缺口说明**：${g.reason}`,
        `  - **证据**：${fmtEvidenceRefs(g.evidenceIds)}`,
      );
    }
  }

  lines.push(
    "",
    "---",
    "",
    "## 5. Tier 3 · 个人通用 Stage 增量包（严格对照 `~/.pi/agent/AGENTS.md` 与已有 Skills）",
    "",
    "### 5.1 已有规范已覆盖（跳过，不推重复废话）",
    "",
  );
  if (synthesis.tier3AlreadyCovered.length === 0) {
    lines.push("- （无重叠已覆盖项）");
  } else {
    for (const cov of synthesis.tier3AlreadyCovered) {
      lines.push(
        `- **已覆盖，跳过**：${cov.topic} → 已由 \`${cov.coveredBy}\` 覆盖 *(证据：${fmtEvidenceRefs(cov.evidenceIds)})*`,
      );
    }
  }

  lines.push("", "### 5.2 净新增全局 `AGENTS.md` 增量补丁草案", "");
  if (synthesis.tier3GlobalRulePatches.length === 0) {
    lines.push("- （暂无净新增全局规则补丁）");
  } else {
    for (const p of synthesis.tier3GlobalRulePatches) {
      lines.push(
        `- **${p.title}**（建议合入章节：\`${p.section}\`） *(证据：${fmtEvidenceRefs(p.evidenceIds)})*`,
        "",
        "```markdown",
        p.patchMarkdown.trim(),
        "```",
        "",
      );
    }
  }

  lines.push("### 5.3 值得新建的 L2 Skill / 工具包蓝图（排除已有 Skills）", "");
  if (synthesis.tier3SkillBlueprints.length === 0) {
    lines.push("- （暂无净新增 L2 Skill 蓝图）");
  } else {
    for (const sk of synthesis.tier3SkillBlueprints) {
      lines.push(
        `- **\`${sk.name}\`**：${sk.purpose}`,
        `  - **触发时机**：${sk.trigger}`,
        `  - **核心步骤**：${sk.steps.join(" → ")}`,
        `  - **证据**：${fmtEvidenceRefs(sk.evidenceIds)}`,
      );
    }
  }

  lines.push("", "### 5.4 值得升格的 L3 Hook 候选项", "");
  if (synthesis.tier3HookCandidates.length === 0) {
    lines.push("- （暂无 L3 Hook 候选项）");
  } else {
    for (const hk of synthesis.tier3HookCandidates) {
      lines.push(
        `- **${hk.title}** (\`${hk.hookPoint}\`)`,
        `  - **拦截条件**：${hk.condition}`,
        `  - **执行动作**：${hk.action}`,
        `  - **证据**：${fmtEvidenceRefs(hk.evidenceIds)}`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
