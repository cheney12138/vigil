/**
 * Driven Adapter · OpenAI-compatible 受控语义标注器（Node 22 原生 fetch，零新依赖）
 *
 * 安全红线：严禁在日志、CLI 输出、异常或数据库中打印/落盘任何 apiKey！
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AnnotateBatchInput,
  AssetTier,
  ExportTarget,
  InteractionCategory,
  InteractionEpisode,
  InteractionVerdict,
  LlmAnnotator,
} from "@smartflow/core";
import { loadSmartFlowConfig, type SmartFlowConfig } from "../storage/config.js";

export interface ResolvedLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  source: "env" | "smartflow_config" | "pi_models";
}

export interface PiModelsJson {
  providers?: Record<
    string,
    {
      api?: string;
      baseUrl?: string;
      apiKey?: string;
      models?: Array<{ id?: string }>;
    }
  >;
}

const PREFERRED_FLASH_MODELS = [
  "glm-5.3-flash",
  "catpaw-cli/glm-5.3-flash",
  "deepseek-v4-flash",
  "deepseek-v4.1-flash",
  "catpaw-cli/deepseek-v4.1-flash",
  "gemini-3.8-flash",
];

function rankFlashModel(
  modelId: string,
  preferred: readonly string[] = PREFERRED_FLASH_MODELS,
): number {
  const exactIdx = preferred.indexOf(modelId);
  if (exactIdx !== -1) return exactIdx;

  const suffixIdx = preferred.findIndex((target) =>
    modelId.endsWith(`/${target}`),
  );
  if (suffixIdx !== -1) return 100 + suffixIdx;

  return /flash/i.test(modelId) ? 200 : 300;
}

export function resolveLlmConfigFromObjects(params: {
  env?: Record<string, string | undefined>;
  smartFlowConfig?: SmartFlowConfig;
  piModels?: PiModelsJson | null;
  preferredModels?: readonly string[];
}): ResolvedLlmConfig | null {
  const env = params.env ?? {};
  const envBase = env.SMARTFLOW_LLM_BASE_URL?.trim();
  const envKey = env.SMARTFLOW_LLM_API_KEY?.trim();
  const envModel = env.SMARTFLOW_LLM_MODEL?.trim();

  if (envBase && envKey) {
    return {
      baseUrl: envBase.replace(/\/+$/, ""),
      apiKey: envKey,
      model: envModel || "glm-5.3-flash",
      source: "env",
    };
  }

  const cfgLlm = params.smartFlowConfig?.llm;
  if (cfgLlm?.baseUrl?.trim() && cfgLlm?.apiKey?.trim()) {
    return {
      baseUrl: cfgLlm.baseUrl.trim().replace(/\/+$/, ""),
      apiKey: cfgLlm.apiKey.trim(),
      model: cfgLlm.model?.trim() || "glm-5.3-flash",
      source: "smartflow_config",
    };
  }

  const preferred = params.preferredModels ?? PREFERRED_FLASH_MODELS;
  const providers = params.piModels?.providers;
  if (providers && typeof providers === "object") {
    let best: { rank: number; cfg: ResolvedLlmConfig } | null = null;
    for (const p of Object.values(providers)) {
      if (
        p &&
        p.api === "openai-completions" &&
        typeof p.baseUrl === "string" &&
        p.baseUrl.trim() &&
        typeof p.apiKey === "string" &&
        p.apiKey.trim()
      ) {
        const ids = (p.models ?? [])
          .map((m) => m?.id)
          .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
        for (const id of ids) {
          const rank = rankFlashModel(id, preferred);
          if (!best || rank < best.rank) {
            best = {
              rank,
              cfg: {
                baseUrl: p.baseUrl.trim().replace(/\/+$/, ""),
                apiKey: p.apiKey.trim(),
                model: id,
                source: "pi_models",
              },
            };
          }
        }
      }
    }
    if (best) return best.cfg;
  }

  return null;
}

export function resolveLlmConfig(options?: {
  configPath?: string;
  piModelsPath?: string;
  preferredModels?: readonly string[];
}): ResolvedLlmConfig | null {
  const smartFlowConfig = loadSmartFlowConfig(options?.configPath);
  const piPath =
    options?.piModelsPath ?? join(homedir(), ".pi", "agent", "models.json");
  let piModels: PiModelsJson | null = null;
  if (existsSync(piPath)) {
    try {
      piModels = JSON.parse(readFileSync(piPath, "utf-8")) as PiModelsJson;
    } catch {
      piModels = null;
    }
  }
  return resolveLlmConfigFromObjects({
    env: process.env,
    smartFlowConfig,
    piModels,
    preferredModels: options?.preferredModels,
  });
}

const VALID_CATEGORIES = new Set<InteractionCategory>([
  "boundary",
  "domain_context",
  "human_sop",
  "tool_routing",
  "one_off",
  "chatter",
]);

const VALID_TARGETS = new Set<ExportTarget>([
  "L1_RULE",
  "L2_SKILL",
  "L3_HOOK",
  "FEATURE_BRIEF",
  "NONE",
]);

const VALID_TIERS = new Set<AssetTier>([
  "feature_brief",
  "repo_rule",
  "global_stage",
  "none",
]);

export interface RawAnnotatorItem {
  episode_id?: unknown;
  tier?: unknown;
  feature_key?: unknown;
  category?: unknown;
  scope?: unknown;
  canonical_topic?: unknown;
  human_summary?: unknown;
  export_target?: unknown;
  draft_rule_or_spec?: unknown;
  draft_content?: unknown;
  confidence?: unknown;
}

export function stripMarkdownCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const m = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (m) return m[1].trim();
  const loose = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (loose) return loose[1].trim();
  return trimmed;
}

export function parseAnnotatorJson(rawText: string): RawAnnotatorItem[] {
  const cleaned = stripMarkdownCodeFence(rawText);
  const parsed = JSON.parse(cleaned) as unknown;
  if (Array.isArray(parsed)) {
    return parsed as RawAnnotatorItem[];
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const arr = obj.items ?? obj.verdicts ?? obj.results ?? obj.episodes;
    if (Array.isArray(arr)) return arr as RawAnnotatorItem[];
  }
  throw new Error("LLM response JSON is neither an array nor { items: [...] }");
}

export function buildAnnotatorMessages(
  input: AnnotateBatchInput,
): Array<{ role: "system" | "user"; content: string }> {
  const knownTopicsLine =
    input.knownTopics.length > 0
      ? input.knownTopics.slice(0, 80).join(", ")
      : "(暂无已有 topic，请使用简洁英文 kebab-case 命名)";

  const system = `你是 SmartFlow 的工程轨迹提炼分析师（v0.3）。你的任务是把“人类工程师在编程会话中对 AI Agent 说的话”按**二维模型（生命周期归宿 \`tier\` × 内容语义 \`category\`）**精准分类并提炼，严格区分短期需求对齐手册、仓库长期规范、个人通用 Stage 与一次性票面修改。

### 一、生命周期归宿（tier —— 决定产物的寿命与存放位置）
1. "feature_brief"（Tier 1 · 需求活手册，短期几天~2周，需求上线即过期）：
   - 绑定当前某个具体需求/迭代的对齐事实、新旧配置切换、前后端版控/联调约定、临时 mock 方案等。
   - 判例：“代支付走新配置 security_and_refund，别改老安心退改”“待支付页发版 version 必须匹配 holdseat 上线版本”“本地验证需 mock mrn_bundle_version”。
2. "repo_rule"（Tier 2 · 仓库长期规范，数月~永久，默认优先）：
   - 凡是在具体项目开发会话中提出的规矩、避坑、架构边界或工作流习惯，**默认归属当前项目 "repo_rule" + scope: "project"**，避免不同项目规则混入全局污染上下文。
   - 不随单个需求消亡的仓库长期架构事实、命名规矩、模块归属、仓库专属脚本/CLI 约束。
   - 判例：“禁止直接修改 Thrift 生成的 Java”“honour 新增模块字段禁止后端 JSON 映射成蛇形命名”“cross 收入目前只有一个 dashboard 没有 nocode”。
3. "global_stage"（Tier 3 · 个人通用 Stage，永久 · 跨所有项目，严格克制）：
   - **仅当用户显式声明跨所有项目生效**（如明确说出“全局规矩”“以后所有项目都…”“通用原则”）且不依赖具体项目上下文时才标为 "global_stage" + scope: "global"；否则一律优先标为 "repo_rule" + scope: "project"。
   - 跨项目通用的个人研发方法论、协作红线、通用 SOP/Skill 与工具路由。
   - 判例：“以后所有项目都禁止未经人 review 擅自 commit”“全局规矩：并行开发新需求必须用 git worktree”“通用原则：改动先本地预览再动用户脚本”。
4. "none"：一次性需求（one_off）或口水话（chatter），不进入任何产出物。

### 二、内容语义（category）
1. "boundary"（协作红线与越界边界）：明确禁止或强制要求的约束。
2. "domain_context"（隐性项目/需求上下文与避坑事实）：架构归属、配置切换、字段口径、版控依赖等事实。
3. "human_sop"（人的标准化作业流程）：SOP、review 模板、打包签名流、联调/交付清单。
4. "tool_routing"（工具与 Skill 路由偏好）：明确指定某类任务用哪款 skill / mcp / CLI。
5. "one_off"（一次性需求/票面修改——必须标为 one_off + tier="none"）：单次具体 UI/功能/文案修改，如“把按钮高度改为 285”“把菜单改成左右布局”“修一下这个编译报错”。
6. "chatter"（无沉淀价值的口水话/情绪发泄/纯催促——标为 chatter + tier="none"）。

### 三、输出 JSON 格式要求
- 严格输出 JSON 对象：{"items": [ ... ]}（不要附加任何解释文字）。
- 每个 item 必须包含字段：
  - "episode_id": 原样返回输入的 episode_id
  - "tier": "feature_brief" | "repo_rule" | "global_stage" | "none"
  - "feature_key": 仅当 tier="feature_brief" 时填写简洁英文 kebab-case 需求标识（可优先从输入 branch 提取，如 "secure-refund-tobepay" 或 "multi-insurance-tier"）；非 feature_brief 填 ""
  - "category": "boundary" | "domain_context" | "human_sop" | "tool_routing" | "one_off" | "chatter"
  - "scope": "project" | "global"（仅当显式跨所有项目生效且 tier="global_stage" 时为 "global"，其余默认一律为 "project"）
  - "canonical_topic": 简洁英文 kebab-case 标识符（如 "use-new-refund-config"、"no-auto-commit"）。**必须优先复用以下已有 topic 避免发散**：${knownTopicsLine}
  - "human_summary": 给资深工程师看的一句话精炼人话（≤45字），说清“对齐了什么事实 / 立了什么规矩”
  - "export_target": tier="feature_brief" 时填 "FEATURE_BRIEF"；one_off/chatter/none 填 "NONE"；其他按实际推荐 "L1_RULE" | "L2_SKILL" | "L3_HOOK"
  - "draft_rule_or_spec": 精炼可落盘的中文规范条目、对齐事实或 SOP 草案（1~3 句；one_off/chatter 填 ""）
  - "confidence": 0~1 小数`;

  const compactEpisodes = input.episodes.map((ep) => ({
    episode_id: ep.episodeId,
    project: ep.projectKey ?? "unknown",
    ...(ep.gitBranch ? { branch: ep.gitBranch } : {}),
    tags: ep.heuristicTags,
    prev_assistant_summary: (ep.prevContext.assistantSummary ?? "").slice(0, 200),
    prev_touched_files: ep.prevContext.touchedFiles.slice(0, 5),
    prev_exec_commands: ep.prevContext.execCommands.slice(0, 3),
    user_text: ep.userText.slice(0, 500),
    followup_reworked_files: ep.nextResponse.reworkedFiles.slice(0, 5),
    followup_turns: ep.nextResponse.followupTurnCount,
    followup_burn_tokens: ep.nextResponse.followupBurnTokens,
  }));

  const user = `请标注以下 ${compactEpisodes.length} 条人机交互回合，严格按 {"items": [...]} 返回 JSON：\n${JSON.stringify(compactEpisodes, null, 2)}`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export interface OpenAiAnnotatorOptions {
  config: ResolvedLlmConfig;
  timeoutMs?: number;
}

export class OpenAiAnnotator implements LlmAnnotator {
  readonly modelId: string;
  private readonly config: ResolvedLlmConfig;
  private readonly timeoutMs: number;

  constructor(options: OpenAiAnnotatorOptions) {
    this.config = options.config;
    this.modelId = options.config.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  async annotateBatch(input: AnnotateBatchInput): Promise<InteractionVerdict[]> {
    if (input.episodes.length === 0) return [];
    const messages = buildAnnotatorMessages(input);
    const url = `${this.config.baseUrl}/chat/completions`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model,
          temperature: 0,
          stream: false,
          messages,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Retry once on transient network/timeout error
      if (err instanceof Error && err.name === "TimeoutError") {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify({
            model: this.config.model,
            temperature: 0,
            stream: false,
            messages,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } else {
        throw err;
      }
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `LLM request failed (${res.status} ${res.statusText}) at ${this.config.baseUrl} [model=${this.modelId}]: ${errBody.slice(0, 200)}`,
      );
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error(`Empty LLM response content from model=${this.modelId}`);
    }

    const rawItems = parseAnnotatorJson(content);
    const epById = new Map(input.episodes.map((e) => [e.episodeId, e]));
    const now = Date.now();
    const out: InteractionVerdict[] = [];
    const seenEpisodeIds = new Set<string>();

    for (const item of rawItems) {
      const epId = typeof item.episode_id === "string" ? item.episode_id.trim() : "";
      const ep = epById.get(epId);
      if (!ep || seenEpisodeIds.has(epId)) continue;
      seenEpisodeIds.add(epId);

      const catRaw =
        typeof item.category === "string" ? item.category.trim() : "one_off";
      const category: InteractionCategory = VALID_CATEGORIES.has(
        catRaw as InteractionCategory,
      )
        ? (catRaw as InteractionCategory)
        : "one_off";

      const isDiscarded = category === "one_off" || category === "chatter";
      const rawTier = typeof item.tier === "string" ? item.tier.trim() : "";
      let tier: AssetTier;
      if (isDiscarded) {
        tier = "none";
      } else if (VALID_TIERS.has(rawTier as AssetTier) && rawTier !== "none") {
        tier = rawTier as AssetTier;
      } else {
        tier = item.scope === "global" ? "global_stage" : "repo_rule";
      }

      const scope: "project" | "global" =
        tier === "global_stage" ? "global" : item.scope === "global" ? "global" : "project";

      const rawFeatureKey =
        typeof item.feature_key === "string" ? item.feature_key.trim() : "";
      const featureKey =
        tier === "feature_brief" && rawFeatureKey
          ? rawFeatureKey
              .toLowerCase()
              .replace(/[^a-z0-9_-]+/g, "-")
              .replace(/^-+|-+$/g, "")
          : undefined;

      const rawTopic =
        typeof item.canonical_topic === "string" ? item.canonical_topic.trim() : "";
      const canonicalTopic =
        rawTopic
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "") || (category === "one_off" ? "one-off" : "misc");

      const humanSummary =
        typeof item.human_summary === "string" && item.human_summary.trim()
          ? item.human_summary.trim()
          : ep.userText.slice(0, 60);

      const rawTarget =
        typeof item.export_target === "string" ? item.export_target.trim() : "NONE";
      const exportTarget: ExportTarget =
        isDiscarded || tier === "none"
          ? "NONE"
          : tier === "feature_brief"
            ? "FEATURE_BRIEF"
            : VALID_TARGETS.has(rawTarget as ExportTarget) &&
                rawTarget !== "NONE" &&
                rawTarget !== "FEATURE_BRIEF"
              ? (rawTarget as ExportTarget)
              : category === "human_sop"
                ? "L2_SKILL"
                : "L1_RULE";

      const draftRaw =
        typeof item.draft_rule_or_spec === "string"
          ? item.draft_rule_or_spec
          : typeof item.draft_content === "string"
            ? item.draft_content
            : "";
      const draftContent = isDiscarded || tier === "none" ? "" : draftRaw.trim();

      const confNum = Number(item.confidence);
      const confidence = Number.isFinite(confNum)
        ? Math.max(0, Math.min(1, confNum))
        : 0.5;

      out.push({
        episodeId: ep.episodeId,
        sessionId: ep.sessionId,
        projectKey: ep.projectKey,
        userTurnId: ep.userTurnId,
        promptVersion: input.promptVersion,
        modelId: this.modelId,
        tier,
        featureKey,
        category,
        scope,
        canonicalTopic,
        humanSummary,
        exportTarget,
        draftContent,
        confidence,
        evidence: {
          userText: ep.userText,
          prevContext: ep.prevContext,
          followupBurnTokens: ep.nextResponse.followupBurnTokens,
          followupTurnCount: ep.nextResponse.followupTurnCount,
          reworkedFiles: ep.nextResponse.reworkedFiles,
          heuristicTags: ep.heuristicTags,
          timestamp: ep.timestamp,
          ...(ep.gitBranch ? { gitBranch: ep.gitBranch } : {}),
        },
        createdAt: now,
      });
    }

    return out;
  }
}
