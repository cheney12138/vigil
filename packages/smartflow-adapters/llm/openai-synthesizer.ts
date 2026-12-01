/**
 * Driven Adapter · 三层横向合成器（OpenAI-compatible，零第三方依赖，严禁泄露 apiKey）
 */
import type {
  AssetSynthesisResult,
  AssetSynthesizer,
  ExportableCategory,
  SynthesizeAssetsInput,
  SynthesizedFeatureBriefSection,
  SynthesizedGlobalCoverageItem,
  SynthesizedGlobalRulePatch,
  SynthesizedHookCandidate,
  SynthesizedRepoGap,
  SynthesizedSkillBlueprint,
} from "@smartflow/core";
import {
  stripMarkdownCodeFence,
  type ResolvedLlmConfig,
} from "./openai-annotator.js";

function fmtDate(ts: number): string {
  const d = new Date(ts);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const PREFERRED_SYNTHESIS_MODELS = [
  "catpaw-cli/deepseek-v4.1-flash",
  "deepseek-v4.1-flash",
  "deepseek-v4-flash",
  "glm-5.3-flash",
  "catpaw-cli/glm-5.3-flash",
  "gemini-3.8-flash",
];

type ChatMsg = { role: "system" | "user"; content: string };

function filterActiveVerdicts(input: SynthesizeAssetsInput) {
  return input.verdicts
    .filter(
      (v) =>
        v.category !== "one_off" &&
        v.category !== "chatter" &&
        v.tier !== "none" &&
        v.confidence >= 0.72,
    )
    .sort((a, b) => a.evidence.timestamp - b.evidence.timestamp);
}

export function buildTier1SynthesizerMessages(
  input: SynthesizeAssetsInput,
): ChatMsg[] {
  const tier1Items = filterActiveVerdicts(input)
    .filter((v) => v.tier === "feature_brief")
    .map((v) => ({
      episode_id: v.episodeId,
      date: fmtDate(v.evidence.timestamp),
      project: v.projectKey ?? "unknown",
      feature_key: v.featureKey ?? v.canonicalTopic,
      category: v.category,
      summary: v.humanSummary,
      draft: v.draftContent.slice(0, 140),
    }));

  const system = `你是 SmartFlow 的高级工程知识架构师。请基于过去 30 天的 Tier 1 活跃需求交互标注，横向归并输出 **tier1_feature_briefs**（选 Top 3~4 个最活跃需求/项目主题）：
- 将同需求/同分支的对齐事实按**时间顺序**归并；若前后出现拍板变更（如“之前说A，后来改拍板B”），必须在 \`decisions_resolved\` 中点明冲突消解结论，并在 \`markdown\` 中以**最新拍板**为准。
- 每份 \`markdown\` 包含简洁的三段（红线 / 已对齐事实 / 联调约定），附带 \`evidence_ids\`。
严格输出 JSON：
{ "tier1_feature_briefs": [{ "feature_key": string, "project_key": string, "title": string, "decisions_resolved": string[], "markdown": string, "evidence_ids": string[] }] }
只输出合法 JSON，不要附带任何解释文字；字符串值内部如需引号请用「」或单引号，严禁出现未转义的双引号 "。`;

  return [
    { role: "system", content: system },
    {
      role: "user",
      content: `请基于以下 ${tier1Items.length} 条 Tier 1 交互标注生成活跃需求活手册：\n${JSON.stringify({ tier1_feature_brief_candidates: tier1Items })}`,
    },
  ];
}

export function buildTier2SynthesizerMessages(
  input: SynthesizeAssetsInput,
): ChatMsg[] {
  const tier2Items = filterActiveVerdicts(input)
    .filter((v) => v.tier === "repo_rule")
    .map((v) => ({
      episode_id: v.episodeId,
      date: fmtDate(v.evidence.timestamp),
      project: v.projectKey ?? "unknown",
      category: v.category,
      topic: v.canonicalTopic,
      summary: v.humanSummary,
      draft: v.draftContent.slice(0, 140),
    }));

  const projectRules = input.existingAssets.projectRules.map((r) => ({
    project: r.projectKey,
    file: r.filePath,
    content: r.content.slice(0, 1200),
  }));

  const system = `你是 SmartFlow 的高级工程知识架构师。请基于过去 30 天的 Tier 2 仓库规范交互标注，对照各仓库现有的 \`project_rules\`（AGENTS.md/CLAUDE.md），完成去重归并与缺口识别：
- 按仓库横向去重归并，**对比该项目现有的 \`project_rules\`**，剔除已覆盖条文，只输出**净新增**的高价值仓库铁律（4~10 条）。
严格输出 JSON：
{ "tier2_repo_gaps": [{ "project_key": string, "title": string, "category": "boundary"|"domain_context"|"human_sop"|"tool_routing", "rule_draft": string, "reason": string, "evidence_ids": string[] }] }
只输出合法 JSON，不要附带任何解释文字；字符串值内部如需引号请用「」或单引号，严禁出现未转义的双引号 "。`;

  return [
    { role: "system", content: system },
    {
      role: "user",
      content: `请基于现有仓库规范与 ${tier2Items.length} 条 Tier 2 交互标注识别净新增仓库规则缺口：\n${JSON.stringify({ project_rules: projectRules, tier2_repo_rule_candidates: tier2Items })}`,
    },
  ];
}

export function buildTier3SynthesizerMessages(
  input: SynthesizeAssetsInput,
): ChatMsg[] {
  const tier3Items = filterActiveVerdicts(input)
    .filter((v) => v.tier === "global_stage")
    .map((v) => ({
      episode_id: v.episodeId,
      date: fmtDate(v.evidence.timestamp),
      project: v.projectKey ?? "unknown",
      category: v.category,
      topic: v.canonicalTopic,
      summary: v.humanSummary,
      draft: v.draftContent.slice(0, 140),
    }));

  const { existingAssets } = input;
  const payload = {
    global_agents_md: (existingAssets.globalAgentsMd ?? "(无)").slice(0, 4000),
    global_claude_md: (existingAssets.globalClaudeMd ?? "(无)").slice(0, 2000),
    existing_skills: existingAssets.skills.map((s) => ({
      name: s.name,
      description: s.description.slice(0, 120),
    })),
    tier3_global_stage_candidates: tier3Items,
  };

  const system = `你是 SmartFlow 的高级工程知识架构师。请基于过去 30 天的 Tier 3 个人通用规范交互标注，**严格对照 \`global_agents_md\`、\`global_claude_md\` 和 \`existing_skills\`（现有全部 Skills）**，输出严格增量去重包：
- \`tier3_already_covered\`：列出在历史交互中反复出现、但**已经被现有全局 AGENTS.md 或某个 Skill 覆盖**的条目（写明 \`covered_by\` 是哪个章节或哪个 skill 名），证明系统不做重复建议！
- \`tier3_global_rule_patches\`：仅输出现有全局规范**尚未覆盖**的净新增规则补丁（3~8 条，给出可合并的 \`section\` 和 \`patch_markdown\`）。
- \`tier3_skill_blueprints\`：仅输出现有 Skills **尚未覆盖**的新增 L2 Skill/工具包蓝图（2~5 个，绝不重复造轮子）。
- \`tier3_hook_candidates\`：值得升格为 100% 确定性机械校验的 L3 Hook 候选项（1~4 个）。
严格输出 JSON：
{
  "tier3_already_covered": [{ "topic": string, "covered_by": string, "evidence_ids": string[] }],
  "tier3_global_rule_patches": [{ "title": string, "section": string, "patch_markdown": string, "evidence_ids": string[] }],
  "tier3_skill_blueprints": [{ "name": string, "purpose": string, "trigger": string, "steps": string[], "evidence_ids": string[] }],
  "tier3_hook_candidates": [{ "title": string, "hook_point": string, "condition": string, "action": string, "evidence_ids": string[] }]
}
只输出合法 JSON，不要附带任何解释文字；字符串值内部如需引号请用「」或单引号，严禁出现未转义的双引号 "。`;

  return [
    { role: "system", content: system },
    {
      role: "user",
      content: `请对照现有全局资产与 ${tier3Items.length} 条 Tier 3 交互标注输出严格增量去重结果：\n${JSON.stringify(payload)}`,
    },
  ];
}

export function buildSynthesizerMessages(
  input: SynthesizeAssetsInput,
): ChatMsg[] {
  const { verdicts, existingAssets } = input;

  // Keep only high-confidence exportable verdicts, sorted chronologically for conflict resolution
  const active = verdicts
    .filter(
      (v) =>
        v.category !== "one_off" &&
        v.category !== "chatter" &&
        v.tier !== "none" &&
        v.confidence >= 0.72,
    )
    .sort((a, b) => a.evidence.timestamp - b.evidence.timestamp);

  const tier1Items = active
    .filter((v) => v.tier === "feature_brief")
    .map((v) => ({
      episode_id: v.episodeId,
      date: fmtDate(v.evidence.timestamp),
      project: v.projectKey ?? "unknown",
      feature_key: v.featureKey ?? v.canonicalTopic,
      category: v.category,
      summary: v.humanSummary,
      draft: v.draftContent.slice(0, 140),
    }));

  const tier2Items = active
    .filter((v) => v.tier === "repo_rule")
    .map((v) => ({
      episode_id: v.episodeId,
      date: fmtDate(v.evidence.timestamp),
      project: v.projectKey ?? "unknown",
      category: v.category,
      topic: v.canonicalTopic,
      summary: v.humanSummary,
      draft: v.draftContent.slice(0, 140),
    }));

  const tier3Items = active
    .filter((v) => v.tier === "global_stage")
    .map((v) => ({
      episode_id: v.episodeId,
      date: fmtDate(v.evidence.timestamp),
      project: v.projectKey ?? "unknown",
      category: v.category,
      topic: v.canonicalTopic,
      summary: v.humanSummary,
      draft: v.draftContent.slice(0, 140),
    }));

  const system = `你是 SmartFlow 的高级工程知识架构师。请基于过去 30 天跨全部项目的结构化交互标注（verdicts），对照用户本机【现有已沉淀资产快照】，完成**三层横向归并、决策冲突消解、与严格增量去重**，输出一份精炼可落盘的 JSON 合成结果。

### 核心任务要求
1. **tier1_feature_briefs（活跃需求活手册，选 Top 3~4 个最活跃需求/项目主题）**：
   - 将同需求/同分支的对齐事实按**时间顺序**归并；若前后出现拍板变更（如“之前说A，后来改拍板B”），必须在 \`decisions_resolved\` 中点明冲突消解结论，并在 \`markdown\` 中以**最新拍板**为准。
   - 每份 \`markdown\` 包含简洁的三段（红线 / 已对齐事实 / 联调约定），附带 \`evidence_ids\`。
2. **tier2_repo_gaps（仓库长期规范增量缺口）**：
   - 按仓库横向去重归并，**对比该项目现有的 \`project_rules\`（AGENTS.md/CLAUDE.md）**，剔除已覆盖条文，只输出**净新增**的高价值仓库铁律（4~10 条）。
3. **tier3_already_covered + tier3_global_rule_patches + tier3_skill_blueprints + tier3_hook_candidates（个人通用 Stage 增量包）**：
   - **必须严格对照 \`global_agents_md\`、\`global_claude_md\` 和 \`existing_skills\`（32+ 个现有 Skills）**：
   - \`tier3_already_covered\`：列出在历史交互中反复出现、但**已经被现有全局 AGENTS.md 或某个 Skill 覆盖**的条目（写明 \`covered_by\` 是哪个章节或哪个 skill 名），证明系统不做重复建议！
   - \`tier3_global_rule_patches\`：仅输出现有全局规范**尚未覆盖**的净新增规则补丁（3~8 条，给出可合并的 \`section\` 和 \`patch_markdown\`）。
   - \`tier3_skill_blueprints\`：仅输出现有 Skills **尚未覆盖**的新增 L2 Skill/工具包蓝图（2~5 个，绝不重复造轮子）。
   - \`tier3_hook_candidates\`：值得升格为 100% 确定性机械校验的 L3 Hook 候选项（1~4 个）。

### 严格 JSON 输出 Schema
{
  "tier1_feature_briefs": [{ "feature_key": string, "project_key": string, "title": string, "decisions_resolved": string[], "markdown": string, "evidence_ids": string[] }],
  "tier2_repo_gaps": [{ "project_key": string, "title": string, "category": "boundary"|"domain_context"|"human_sop"|"tool_routing", "rule_draft": string, "reason": string, "evidence_ids": string[] }],
  "tier3_already_covered": [{ "topic": string, "covered_by": string, "evidence_ids": string[] }],
  "tier3_global_rule_patches": [{ "title": string, "section": string, "patch_markdown": string, "evidence_ids": string[] }],
  "tier3_skill_blueprints": [{ "name": string, "purpose": string, "trigger": string, "steps": string[], "evidence_ids": string[] }],
  "tier3_hook_candidates": [{ "title": string, "hook_point": string, "condition": string, "action": string, "evidence_ids": string[] }]
}
只输出合法 JSON，不要附带任何解释文字；字符串值内部如需引号请用「」或单引号，严禁出现未转义的双引号 "。`;

  const payload = {
    existing_assets: {
      global_agents_md: (existingAssets.globalAgentsMd ?? "(无)").slice(0, 4000),
      global_claude_md: (existingAssets.globalClaudeMd ?? "(无)").slice(0, 2000),
      existing_skills: existingAssets.skills.map((s) => ({
        name: s.name,
        description: s.description.slice(0, 120),
      })),
      project_rules: existingAssets.projectRules.map((r) => ({
        project: r.projectKey,
        file: r.filePath,
        content: r.content.slice(0, 1200),
      })),
    },
    verdicts_by_tier: {
      tier1_feature_brief_candidates: tier1Items,
      tier2_repo_rule_candidates: tier2Items,
      tier3_global_stage_candidates: tier3Items,
    },
  };

  return [
    { role: "system", content: system },
    {
      role: "user",
      content: `请基于以下现有资产与 ${active.length} 条有效交互标注进行横向增量合成：\n${JSON.stringify(payload)}`,
    },
  ];
}

const VALID_CATS = new Set<ExportableCategory>([
  "boundary",
  "domain_context",
  "human_sop",
  "tool_routing",
]);

function asStrArray(v: unknown): string[] {
  return Array.isArray(v)
    ? v.map((x) => String(x)).filter((s) => s.trim().length > 0)
    : [];
}

export function parseSynthesisJson(
  rawText: string,
  modelId: string,
  generatedAt = Date.now(),
): AssetSynthesisResult {
  const cleaned = stripMarkdownCodeFence(rawText);
  const obj = JSON.parse(cleaned) as Record<string, unknown>;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Synthesizer JSON root must be an object");
  }

  const tier1FeatureBriefs: SynthesizedFeatureBriefSection[] = Array.isArray(
    obj.tier1_feature_briefs,
  )
    ? obj.tier1_feature_briefs.map((x: Record<string, unknown>) => ({
        featureKey: String(x.feature_key ?? "feature"),
        projectKey: String(x.project_key ?? "unknown"),
        title: String(x.title ?? "Untitled Brief"),
        decisionsResolved: asStrArray(x.decisions_resolved),
        markdown: String(x.markdown ?? ""),
        evidenceIds: asStrArray(x.evidence_ids),
      }))
    : [];

  const tier2RepoGaps: SynthesizedRepoGap[] = Array.isArray(obj.tier2_repo_gaps)
    ? obj.tier2_repo_gaps.map((x: Record<string, unknown>) => {
        const rawCat = String(x.category ?? "domain_context");
        const category: ExportableCategory = VALID_CATS.has(rawCat as ExportableCategory)
          ? (rawCat as ExportableCategory)
          : "domain_context";
        return {
          projectKey: String(x.project_key ?? "unknown"),
          title: String(x.title ?? "Repo Rule"),
          category,
          ruleDraft: String(x.rule_draft ?? ""),
          reason: String(x.reason ?? ""),
          evidenceIds: asStrArray(x.evidence_ids),
        };
      })
    : [];

  const tier3AlreadyCovered: SynthesizedGlobalCoverageItem[] = Array.isArray(
    obj.tier3_already_covered,
  )
    ? obj.tier3_already_covered.map((x: Record<string, unknown>) => ({
        topic: String(x.topic ?? ""),
        coveredBy: String(x.covered_by ?? ""),
        evidenceIds: asStrArray(x.evidence_ids),
      }))
    : [];

  const tier3GlobalRulePatches: SynthesizedGlobalRulePatch[] = Array.isArray(
    obj.tier3_global_rule_patches,
  )
    ? obj.tier3_global_rule_patches.map((x: Record<string, unknown>) => ({
        title: String(x.title ?? ""),
        section: String(x.section ?? "全局约定"),
        patchMarkdown: String(x.patch_markdown ?? ""),
        evidenceIds: asStrArray(x.evidence_ids),
      }))
    : [];

  const tier3SkillBlueprints: SynthesizedSkillBlueprint[] = Array.isArray(
    obj.tier3_skill_blueprints,
  )
    ? obj.tier3_skill_blueprints.map((x: Record<string, unknown>) => ({
        name: String(x.name ?? "unnamed-skill"),
        purpose: String(x.purpose ?? ""),
        trigger: String(x.trigger ?? ""),
        steps: asStrArray(x.steps),
        evidenceIds: asStrArray(x.evidence_ids),
      }))
    : [];

  const tier3HookCandidates: SynthesizedHookCandidate[] = Array.isArray(
    obj.tier3_hook_candidates,
  )
    ? obj.tier3_hook_candidates.map((x: Record<string, unknown>) => ({
        title: String(x.title ?? ""),
        hookPoint: String(x.hook_point ?? "PreToolUse"),
        condition: String(x.condition ?? ""),
        action: String(x.action ?? ""),
        evidenceIds: asStrArray(x.evidence_ids),
      }))
    : [];

  return {
    modelId,
    generatedAt,
    tier1FeatureBriefs,
    tier2RepoGaps,
    tier3AlreadyCovered,
    tier3GlobalRulePatches,
    tier3SkillBlueprints,
    tier3HookCandidates,
  };
}

export class OpenAiSynthesizer implements AssetSynthesizer {
  readonly modelId: string;
  private readonly config: ResolvedLlmConfig;
  private readonly timeoutMs: number;

  constructor(options: { config: ResolvedLlmConfig; timeoutMs?: number }) {
    this.config = options.config;
    this.modelId = options.config.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  private async invokeRawJson(
    messages: ChatMsg[],
  ): Promise<Record<string, unknown>> {
    const url = `${this.config.baseUrl}/chat/completions`;
    const post = (useJsonMode: boolean) =>
      fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          temperature: 0,
          max_tokens: 8192,
          stream: false,
          ...(useJsonMode ? { response_format: { type: "json_object" } } : {}),
          messages,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

    const attempt = async (): Promise<Record<string, unknown>> => {
      let res: Response;
      try {
        res = await post(true);
      } catch (err) {
        if (err instanceof Error && err.name === "TimeoutError") {
          res = await post(true);
        } else {
          throw err;
        }
      }

      if (res.status === 400) {
        res = await post(false);
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(
          `Synthesizer request failed (${res.status} ${res.statusText}) [model=${this.modelId}]: ${errBody.slice(0, 200)}`,
        );
      }

      const data = (await res.json()) as {
        choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
      };
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        const fr = data?.choices?.[0]?.finish_reason ?? "unknown";
        throw new Error(
          `Empty synthesizer response from model=${this.modelId} (finish_reason=${fr})`,
        );
      }

      const obj = JSON.parse(stripMarkdownCodeFence(content)) as Record<
        string,
        unknown
      >;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        throw new Error("Synthesizer JSON root must be an object");
      }
      return obj;
    };

    try {
      return await attempt();
    } catch (err) {
      if (err instanceof SyntaxError) {
        try {
          return await attempt();
        } catch (err2) {
          if (err2 instanceof SyntaxError) {
            return await attempt();
          }
          throw err2;
        }
      }
      throw err;
    }
  }

  async synthesize(input: SynthesizeAssetsInput): Promise<AssetSynthesisResult> {
    const active = filterActiveVerdicts(input);
    const hasT1 = active.some((v) => v.tier === "feature_brief");
    const hasT2 = active.some((v) => v.tier === "repo_rule");
    const hasT3 = active.some((v) => v.tier === "global_stage");

    const [t1Obj, t2Obj, t3Obj] = await Promise.all([
      hasT1
        ? this.invokeRawJson(buildTier1SynthesizerMessages(input))
        : Promise.resolve({ tier1_feature_briefs: [] }),
      hasT2
        ? this.invokeRawJson(buildTier2SynthesizerMessages(input))
        : Promise.resolve({ tier2_repo_gaps: [] }),
      hasT3
        ? this.invokeRawJson(buildTier3SynthesizerMessages(input))
        : Promise.resolve({
            tier3_already_covered: [],
            tier3_global_rule_patches: [],
            tier3_skill_blueprints: [],
            tier3_hook_candidates: [],
          }),
    ]);

    const merged = {
      tier1_feature_briefs: t1Obj.tier1_feature_briefs ?? [],
      tier2_repo_gaps: t2Obj.tier2_repo_gaps ?? [],
      tier3_already_covered: t3Obj.tier3_already_covered ?? [],
      tier3_global_rule_patches: t3Obj.tier3_global_rule_patches ?? [],
      tier3_skill_blueprints: t3Obj.tier3_skill_blueprints ?? [],
      tier3_hook_candidates: t3Obj.tier3_hook_candidates ?? [],
    };
    return parseSynthesisJson(JSON.stringify(merged), this.modelId, Date.now());
  }
}
