// ============================================================================
// OpenAIAssetReviewerAdapter — 按需 AI 资产复核与精修适配器（Layer 3）
//
// 设计红线：
//   1. 仅负责按需审查与用户指令精修候选规范，返回结构化 AssetAiReview，不直接写盘。
//   2. apiKey 只进 Authorization 请求头，严禁进入日志、异常信息或返回字段。
//   3. 严格通过 AbortController 控制请求超时，usage 写入可选的 UsageLedgerPort。
// ============================================================================

import type {
  AssetAiReview,
  AssetExportKind,
  AssetReviewCoveredBy,
  AssetReviewPreviewExample,
  AssetReviewProposal,
  AssetReviewVerdict,
} from '../../domain/types.js';
import {
  defaultAuthHeaderMode,
  scrubSecretFromText,
  type LlmApiFormat,
  type LlmAuthHeaderMode,
} from '../../domain/llm-config.js';
import type {
  AssetAiRefineInput,
  AssetAiReviewInput,
  AssetReviewContext,
  AssetReviewerPort,
  LlmCacheOutcome,
  LlmUsageRecord,
  UsageLedgerPort,
} from '../../ports/index.js';
import { callLlmCompletion, LlmHttpError, type LlmTokenUsage } from './llm-http-client.js';

export interface OpenAIAssetReviewerOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat;
  readonly authHeaderMode?: LlmAuthHeaderMode;
  readonly timeoutMs?: number; // 默认 35000
  readonly temperature?: number; // 默认 0.15
  readonly fetchImpl?: typeof fetch;
  readonly usageLedger?: UsageLedgerPort;
  readonly providerName?: string;
}

const DEFAULT_TIMEOUT_MS = 35_000;
const DEFAULT_TEMPERATURE = 0.15;

const REVIEW_VERDICTS: readonly AssetReviewVerdict[] = [
  'promote',
  'narrow_scope',
  'redundant',
  'low_value',
];

const EXPORT_KINDS: readonly AssetExportKind[] = [
  'l1_rule',
  'l2_skill',
  'l3_hook',
  'feature_brief',
];

const EMPTY_USAGE: LlmTokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  promptCacheHitTokens: 0,
};

class ReviewerResponseError extends Error {}

const REVIEW_SYSTEM_PROMPT = `你是 Vigil 的规则解读与审查顾问。你的首要任务是用直白、客观的语言帮用户看懂：这条规则为什么会被沉淀出来、适用范围与不该拦的边界在哪里、存在哪些误伤或覆盖风险，以及到底值不值得开启；修订草案 "proposals" 为可选项（0~2 条），仅当改写文案、收窄范围或升维为 L3 硬门禁能明显改善规则质量时再提供（在精修模式下则按用户指令必须返回修订方案）。

你必须严格输出单个纯 JSON 对象，不要输出任何 markdown 围栏外的解释、寒暄或杂文本。

## 四种 verdict 判定标准
- "promote"：高价值，建议直接沉淀（如需要可附 0~2 个更精炼版或 L3 硬门禁升维版）。
- "narrow_scope"：核心有效但作用域太宽或缺少前置条件，建议说明边界风险并给出收窄建议（proposals 可附 0~2 个修订版）。
- "redundant"：已被现有规则同义覆盖，必须填写 "coveredBy": { "filePath": "...", "excerpt": "..." }。
- "low_value"：一次性调试噪音或过度拟合，建议忽略（若用户后续点「微调」或「重写」仍可改写）。

## L3 硬门禁（exportKind = "l3_hook"）格式要求
当某条 proposal 的 exportKind 为 "l3_hook" 时：
1. "draftContent" 必须是合法的 JSON 字符串（内容为 CommandGuardRule \`{ "id": string, "pattern": string, "action": "deny"|"confirm", "reason": string }\` 或包装对象 \`{ "kind": "commandGuard"|"codeRule", "rule": {...} }\`），pattern/forbidPattern 严禁为空或 ".*" / ".+" 等全匹配。
2. 必须附带 2 条 "previewExamples"：1 条 \`outcome: "block"\`（预期命中拦截的输入）与 1 条 \`outcome: "allow"\`（预期放行的正常输入）。

## L2 可执行技能（exportKind = "l2_skill"）润色要求
当候选规范或某条 proposal 的 exportKind 为 "l2_skill" 时：
1. 审查与润色重点：触发描述是否清晰且写明「仅限当前仓库」、适用场景是否精准、步骤说明与失败排查是否实用；
2. 严格安全红线：若给出 exportKind = "l2_skill" 的 proposal，**必须原样保留** \`<!-- vigil-executable-skill slug=... -->\` 注释以及 \`\`\`bash 代码块中的每一条命令行（**严禁篡改、增删或改写命令本体**），仅允许润色标题、\`触发描述：...\`、\`## 适用场景\`、\`## 失败排查\` 与步骤中文说明。

## 输出 JSON Schema
{
  "verdict": "promote" | "narrow_scope" | "redundant" | "low_value",
  "summary": "1~2 句客观审查结论（中文）",
  "whyDistilled": "1~2 句大白话说明起因与历史表现：为什么会沉淀出这条规则",
  "applicability": "说明适用范围与不该拦的边界：什么时候生效、哪些正常情况不该误伤",
  "adoptionAdvice": "直白给出是否值得开启/沉淀的建议与理由",
  "risks": ["潜在误伤、覆盖冲突或边界风险（可为空数组）"],
  "coveredBy": { "filePath": "已覆盖该规范的现有文件路径", "excerpt": "对应规则原文片段" },
  "proposals": [
    {
      "id": "proposal-1",
      "label": "方案短标签，例如：收窄范围版 / L3 硬门禁版",
      "exportKind": "l1_rule" | "l2_skill" | "l3_hook" | "feature_brief",
      "title": "精炼规范标题",
      "draftContent": "可直接落盘的规范正文（l3_hook 时为合法 JSON 字符串）",
      "targetOptionId": "可选，推荐目标 ID",
      "previewExamples": [
        { "input": "示例命令或代码片段", "outcome": "block" },
        { "input": "正常命令或代码片段", "outcome": "allow" }
      ]
    }
  ]
}`;

// ---------------------------------------------------------------------------
// Prompt 构造
// ---------------------------------------------------------------------------

function formatContextBlock(context: AssetReviewContext): string {
  const { candidate } = context;
  const evidencesText =
    candidate.evidences.length === 0
      ? '（无）'
      : candidate.evidences
          .map(
            (ev, idx) =>
              `${idx + 1}. [${ev.id}] ${ev.quote}${ev.contextNote ? ` (${ev.contextNote})` : ''}`,
          )
          .join('\n');

  const optionsText =
    candidate.targetOptions === undefined || candidate.targetOptions.length === 0
      ? `- ${candidate.exportKind} -> ${candidate.displayTargetPath}`
      : candidate.targetOptions
          .map((opt) => `- ${opt.id} (${opt.exportKind}): ${opt.displayTargetPath}`)
          .join('\n');

  const dismissedText =
    context.recentDismissedHints !== undefined && context.recentDismissedHints.length > 0
      ? context.recentDismissedHints.map((hint) => `- ${hint}`).join('\n')
      : '（无）';

  const existingExcerpt =
    context.existingRulesExcerpt.trim().length > 0
      ? context.existingRulesExcerpt.trim()
      : '（暂无现有规则摘录）';

  const detectorLine =
    candidate.detectorLabel !== undefined || candidate.detectorId !== undefined
      ? `\n- detector: ${candidate.detectorLabel ?? candidate.detectorId}${
          candidate.detectorLabel !== undefined && candidate.detectorId !== undefined
            ? ` (${candidate.detectorId})`
            : ''
        }`
      : '';

  const downgradedLine =
    candidate.downgradedFromL3Reason !== undefined &&
    candidate.downgradedFromL3Reason.trim().length > 0
      ? `\n- downgradedFromL3Reason: ${candidate.downgradedFromL3Reason.trim()}`
      : '';

  const shadowReplay = candidate.shadowReplay;
  const shadowReplayBlock =
    shadowReplay !== undefined
      ? `\n\n## 历史影子回放（Shadow Replay）
- windowDays: ${shadowReplay.windowDays}
- matchedFailureCount: ${shadowReplay.matchedFailureCount}
- falsePositiveCount: ${shadowReplay.potentialFalsePositiveCount}${
          shadowReplay.overBroadWarning !== undefined
            ? `\n- overBroadWarning: ${shadowReplay.overBroadWarning}`
            : ''
        }${
          shadowReplay.sampleMatches !== undefined && shadowReplay.sampleMatches.length > 0
            ? `\n- sampleMatchedCommands:\n${shadowReplay.sampleMatches
                .slice(0, 5)
                .map((cmd) => `  - ${cmd}`)
                .join('\n')}`
            : ''
        }${
          shadowReplay.sampleFalsePositives !== undefined &&
          shadowReplay.sampleFalsePositives.length > 0
            ? `\n- sampleFalsePositives:\n${shadowReplay.sampleFalsePositives
                .slice(0, 5)
                .map((cmd) => `  - ${cmd}`)
                .join('\n')}`
            : ''
        }`
      : '';

  const l2SkillGuidanceBlock =
    candidate.exportKind === 'l2_skill'
      ? `\n\n## L2 可执行技能专项润色提示
- 这是一条与当前仓库（${candidate.projectName}）绑定的可执行技能工作流（exportKind = "l2_skill"）。
- 你必须严格遵守命令不可篡改红线：proposal 的 draftContent 中必须原样保留 \`<!-- vigil-executable-skill slug=... -->\` 注释以及 \`\`\`bash 代码块中的每一条命令行（严禁篡改、增删或改写命令本体），仅允许润色标题、\`触发描述：...\`、\`## 适用场景\`、\`## 失败排查\` 与步骤中文说明。
- 请优先给出 1 条润色版 \`l2_skill\` proposal，确保触发描述明确写明「仅限当前仓库 ${candidate.projectName}」，方便用户一键预览并点击「启用修订版 Skill」。`
      : '';

  return `## 候选规范信息
- candidateId: ${candidate.id}
- sourceDigest: ${context.sourceDigest}
- scope: ${candidate.scope}
- projectName: ${candidate.projectName}
- categoryLabel: ${candidate.categoryLabel}
- exportKind: ${candidate.exportKind}${detectorLine}${downgradedLine}
- hitCount: ${candidate.hitCount}, distinctSessionCount: ${candidate.distinctSessionCount}, confidence: ${candidate.confidence.toFixed(2)}
- title: ${candidate.title}
- draftContent:
${candidate.draftContent}

## 可用沉淀目标
${optionsText}

## 证据片段
${evidencesText}${shadowReplayBlock}${l2SkillGuidanceBlock}

## 目标仓与托管手册现有规则摘录
${existingExcerpt}

## 近期被忽略/归档的反例参考
${dismissedText}`;
}

function buildReviewUserPrompt(input: AssetAiReviewInput): string {
  const l2Hint =
    input.context.candidate.exportKind === 'l2_skill'
      ? '\n注意：本候选为 L2 可执行技能，请优先给出 1 条润色版 l2_skill proposal（严禁改动 bash 代码块中的任何命令），方便用户一键预览并点击「启用修订版 Skill」。'
      : '';
  return `${formatContextBlock(input.context)}

请严格按照 System Prompt 的 JSON Schema 返回本次审查结果（纯 JSON）。${l2Hint}`;
}

function buildRefineUserPrompt(input: AssetAiRefineInput): string {
  const currentTitle = input.currentTitle?.trim() || input.context.candidate.title;
  const currentDraft = input.currentDraft?.trim() || input.context.candidate.draftContent;
  const currentExportKind = input.currentExportKind ?? input.context.candidate.exportKind;
  const previousBlock =
    input.previousReview !== undefined
      ? `\n## 上一次 AI 审查结论\n${JSON.stringify(
          {
            verdict: input.previousReview.verdict,
            summary: input.previousReview.summary,
            ...(input.previousReview.whyDistilled !== undefined
              ? { whyDistilled: input.previousReview.whyDistilled }
              : {}),
            ...(input.previousReview.applicability !== undefined
              ? { applicability: input.previousReview.applicability }
              : {}),
            ...(input.previousReview.adoptionAdvice !== undefined
              ? { adoptionAdvice: input.previousReview.adoptionAdvice }
              : {}),
            risks: input.previousReview.risks,
            coveredBy: input.previousReview.coveredBy,
            proposals: input.previousReview.proposals,
          },
          null,
          2,
        )}`
      : '';

  return `${formatContextBlock(input.context)}

## 当前正在编辑的草案
- exportKind: ${currentExportKind}
- title: ${currentTitle}
- draftContent:
${currentDraft}${previousBlock}

## 用户微调指令
${input.instruction.trim()}

请根据「用户微调指令」重写并输出更新后的 JSON：
1. proposals 必须非空，且 proposals[0] 必须直接体现用户的微调意图；
2. 若用户要求升维为硬门禁（l3_hook），proposals[0].exportKind 必须为 "l3_hook"，draftContent 必须是合法 JSON 字符串，且必须包含 2 条 previewExamples（1 条 block，1 条 allow）。
只输出纯 JSON 对象。`;
}

// ---------------------------------------------------------------------------
// 响应解析与校验
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') return undefined;
  return trimmed;
}

function readBoundedText(value: unknown, maxChars = 400): string | undefined {
  const text = readText(value);
  if (text === undefined) return undefined;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ReviewerResponseError('AI 返回的不是合法 JSON');
  }
}

function extractJsonPayload(content: string): unknown {
  const trimmed = content.trim();

  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(trimmed);
  const fromFence = fenced?.[1]?.trim();
  if (fromFence !== undefined && fromFence.length > 0) {
    return parseJson(fromFence);
  }

  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return parseJson(trimmed.slice(start, end + 1));
  }

  return parseJson(trimmed);
}

function parseVerdict(value: unknown): AssetReviewVerdict {
  const verdict = readText(value);
  if (verdict === undefined || !REVIEW_VERDICTS.includes(verdict as AssetReviewVerdict)) {
    throw new ReviewerResponseError('AI 返回的 verdict 枚举非法');
  }
  return verdict as AssetReviewVerdict;
}

function parseExportKind(value: unknown, fallback: AssetExportKind): AssetExportKind {
  const kind = readText(value);
  if (kind === undefined) return fallback;
  if (!EXPORT_KINDS.includes(kind as AssetExportKind)) {
    throw new ReviewerResponseError(`AI 返回的 exportKind 非法: ${kind}`);
  }
  return kind as AssetExportKind;
}

function parseCoveredBy(value: unknown): AssetReviewCoveredBy | undefined {
  const obj = asRecord(value);
  if (obj === undefined) return undefined;
  const filePath = readText(obj['filePath']);
  const excerpt = readText(obj['excerpt']);
  if (filePath === undefined || excerpt === undefined) return undefined;
  return { filePath, excerpt };
}

function parsePreviewExamples(value: unknown): AssetReviewPreviewExample[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const examples: AssetReviewPreviewExample[] = [];
  for (const item of value) {
    const obj = asRecord(item);
    if (obj === undefined) continue;
    const input = readText(obj['input']);
    const outcome = readText(obj['outcome']);
    if (input !== undefined && (outcome === 'block' || outcome === 'allow')) {
      examples.push({ input, outcome });
    }
  }
  return examples.length > 0 ? examples : undefined;
}

function parseProposals(
  value: unknown,
  fallbackExportKind: AssetExportKind,
): AssetReviewProposal[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ReviewerResponseError('AI 返回的 proposals 必须是数组');
  }

  const proposals: AssetReviewProposal[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const obj = asRecord(value[i]);
    if (obj === undefined) {
      throw new ReviewerResponseError('AI 返回的 proposal 条目不是对象');
    }

    const id = readText(obj['id']) ?? `proposal-${i + 1}`;
    const label = readText(obj['label']) ?? `修订方案 ${i + 1}`;
    const exportKind = parseExportKind(obj['exportKind'], fallbackExportKind);
    const title = readText(obj['title']);
    if (title === undefined) {
      throw new ReviewerResponseError('AI 返回的 proposal 缺少 title');
    }

    let draftContent: string | undefined;
    const rawDraft = obj['draftContent'];
    if (typeof rawDraft === 'string') {
      draftContent = rawDraft.trim();
    } else if (typeof rawDraft === 'object' && rawDraft !== null && exportKind === 'l3_hook') {
      draftContent = JSON.stringify(rawDraft, null, 2);
    }

    if (draftContent === undefined || draftContent.length === 0) {
      throw new ReviewerResponseError('AI 返回的 proposal 缺少 draftContent');
    }

    if (exportKind === 'l3_hook') {
      try {
        const parsed = JSON.parse(draftContent) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new ReviewerResponseError('AI 返回的 l3_hook draftContent 必须是 JSON 对象');
        }
      } catch (err) {
        if (err instanceof ReviewerResponseError) throw err;
        throw new ReviewerResponseError('AI 返回的 l3_hook draftContent 不是合法 JSON 字符串');
      }
    }

    const targetOptionId = readText(obj['targetOptionId']);
    const previewExamples = parsePreviewExamples(obj['previewExamples']);

    proposals.push({
      id,
      label,
      exportKind,
      title,
      draftContent,
      ...(targetOptionId !== undefined ? { targetOptionId } : {}),
      ...(previewExamples !== undefined ? { previewExamples } : {}),
    });
  }

  return proposals;
}

function buildAssetAiReview(params: {
  readonly payload: unknown;
  readonly context: AssetReviewContext;
  readonly modelId: string;
  readonly requireProposals: boolean;
}): AssetAiReview {
  const { payload, context, modelId, requireProposals } = params;
  const record = asRecord(payload);
  if (record === undefined) throw new ReviewerResponseError('AI 返回的 JSON 不是对象');

  const verdict = parseVerdict(record['verdict']);
  const summary = readText(record['summary']);
  if (summary === undefined) throw new ReviewerResponseError('AI 返回的 summary 不能为空');

  const whyDistilled = readBoundedText(record['whyDistilled']);
  const applicability = readBoundedText(record['applicability']);
  const adoptionAdvice = readBoundedText(record['adoptionAdvice']);

  const rawRisks = record['risks'];
  const risks: string[] = Array.isArray(rawRisks)
    ? rawRisks.map((r) => readText(r)).filter((r): r is string => r !== undefined)
    : [];

  const coveredBy = parseCoveredBy(record['coveredBy']);
  if (verdict === 'redundant' && coveredBy === undefined) {
    throw new ReviewerResponseError('verdict 为 redundant 时必须填写 coveredBy');
  }

  const proposals = parseProposals(record['proposals'], context.candidate.exportKind);
  if (requireProposals && proposals.length === 0) {
    throw new ReviewerResponseError('AI 精修未返回可用的修订方案 proposals');
  }

  return {
    candidateId: context.candidate.id,
    sourceDigest: context.sourceDigest,
    modelId,
    verdict,
    summary,
    ...(whyDistilled !== undefined ? { whyDistilled } : {}),
    ...(applicability !== undefined ? { applicability } : {}),
    ...(adoptionAdvice !== undefined ? { adoptionAdvice } : {}),
    risks,
    ...(coveredBy !== undefined ? { coveredBy } : {}),
    proposals,
    reviewedAt: Date.now(),
  };
}

function sanitizeErrorMessage(error: unknown, apiKey: string): string {
  let raw: string;
  if (error instanceof ReviewerResponseError) {
    raw = error.message;
  } else if (error instanceof Error) {
    const msg = error.message.trim();
    raw = msg.length > 0 ? msg : error.name;
  } else {
    raw = '未知错误';
  }

  let sanitized = raw.replace(/Bearer\s+(?:\*{3}|[A-Za-z0-9._-]+)/giu, 'Bearer [REDACTED]');
  if (apiKey.length > 0) {
    sanitized = sanitized.split(apiKey).join('[REDACTED]');
  }
  sanitized = scrubSecretFromText(sanitized, apiKey);
  return sanitized.length > 200 ? `${sanitized.slice(0, 199)}…` : sanitized;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class OpenAIAssetReviewerAdapter implements AssetReviewerPort {
  readonly modelId: string;

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiFormat: LlmApiFormat;
  private readonly authHeaderMode: LlmAuthHeaderMode;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly fetchImpl: typeof fetch;
  private readonly usageLedger?: UsageLedgerPort;
  private readonly providerName: string;

  constructor(options: OpenAIAssetReviewerOptions) {
    const baseUrl = options.baseUrl?.trim() ?? '';
    const model = options.model?.trim() ?? '';
    if (baseUrl.length === 0) throw new TypeError('OpenAIAssetReviewerAdapter 需要 baseUrl');
    if (model.length === 0) throw new TypeError('OpenAIAssetReviewerAdapter 需要 model');

    this.baseUrl = baseUrl;
    this.apiKey = options.apiKey ?? '';
    this.modelId = model;
    this.apiFormat = options.apiFormat ?? 'openai-completions';
    this.authHeaderMode = options.authHeaderMode ?? defaultAuthHeaderMode(this.apiFormat);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.usageLedger = options.usageLedger;
    this.providerName = options.providerName?.trim() || 'openai-compatible';
  }

  async reviewCandidate(input: AssetAiReviewInput): Promise<AssetAiReview> {
    return this.executeRequest({
      context: input.context,
      userPrompt: buildReviewUserPrompt(input),
      reason: 'asset_review',
      requireProposals: false,
    });
  }

  async refineCandidate(input: AssetAiRefineInput): Promise<AssetAiReview> {
    return this.executeRequest({
      context: input.context,
      userPrompt: buildRefineUserPrompt(input),
      reason: 'asset_refine',
      requireProposals: true,
    });
  }

  private async executeRequest(params: {
    readonly context: AssetReviewContext;
    readonly userPrompt: string;
    readonly reason: 'asset_review' | 'asset_refine';
    readonly requireProposals: boolean;
  }): Promise<AssetAiReview> {
    const { context, userPrompt, reason, requireProposals } = params;
    const startedAt = Date.now();
    let spentUsage: LlmTokenUsage | undefined;

    try {
      const completion = await callLlmCompletion({
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        model: this.modelId,
        apiFormat: this.apiFormat,
        authHeaderMode: this.authHeaderMode,
        systemPrompt: REVIEW_SYSTEM_PROMPT,
        userPrompt,
        temperature: this.temperature,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      spentUsage = completion.usage;

      const payload = extractJsonPayload(completion.text);
      const review = buildAssetAiReview({
        payload,
        context,
        modelId: this.modelId,
        requireProposals,
      });

      this.recordUsage({
        context,
        reason,
        outcome: 'remote_call',
        usage: completion.usage,
        latencyMs: Date.now() - startedAt,
      });

      return review;
    } catch (error) {
      const usage =
        spentUsage ?? (error instanceof LlmHttpError ? error.usage : undefined) ?? EMPTY_USAGE;
      this.recordUsage({
        context,
        reason,
        outcome: 'degraded',
        usage,
        latencyMs: Date.now() - startedAt,
      });

      const safeReason = sanitizeErrorMessage(error, this.apiKey);
      throw new Error(`AI 资产复核失败：${safeReason}`);
    }
  }

  private recordUsage(params: {
    readonly context: AssetReviewContext;
    readonly reason: string;
    readonly outcome: LlmCacheOutcome;
    readonly usage: LlmTokenUsage;
    readonly latencyMs: number;
  }): void {
    const ledger = this.usageLedger;
    if (ledger === undefined) return;

    const entry: LlmUsageRecord = {
      ts: Date.now(),
      provider: this.providerName,
      model: this.modelId,
      sessionId: 'asset-workbench',
      targetId: params.context.candidate.id,
      contentHash: params.context.sourceDigest,
      reason: params.reason,
      outcome: params.outcome,
      promptTokens: params.usage.promptTokens,
      completionTokens: params.usage.completionTokens,
      totalTokens: params.usage.totalTokens,
      promptCacheHitTokens: params.usage.promptCacheHitTokens,
      latencyMs: Math.max(0, Math.round(params.latencyMs)),
    };

    try {
      ledger.record(entry);
    } catch {
      // 账本写盘失败不得掩盖或中断主错误。
    }
  }
}
