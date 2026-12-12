// ============================================================================
// OpenAIProjectRetrospectiveSynthesizer — 单项目深度复盘综合器（Layer 3）
//
// 设计红线：
//   1. 复用三协议 callLlmCompletion（openai-completions / openai-responses / anthropic-messages）。
//   2. 仅产出原始复盘 JSON 后交由纯领域 verifyRetrospectiveOutput 防幻觉校验，不直接写盘。
//   3. apiKey 只进请求头，任何异常、日志与返回结果均经 scrubSecretFromText 脱敏。
//   4. 可选写入 UsageLedgerPort，记账失败不得中断主流程。
// ============================================================================

import {
  defaultAuthHeaderMode,
  scrubSecretFromText,
  type LlmApiFormat,
  type LlmAuthHeaderMode,
} from '../../domain/llm-config.js';
import {
  redactPersonalHomePaths,
  verifyRetrospectiveOutput,
  type DossierCommandRecipe,
  type DossierCorrectionEpisode,
  type DossierDebugEpisode,
  type DossierExistingGuard,
  type DossierExistingRuleDoc,
  type DossierHotspotFile,
  type ProjectCausalDossier,
  type ProjectRetrospectiveReport,
} from '../../domain/distillation/index.js';
import type {
  LlmCacheOutcome,
  LlmUsageRecord,
  UsageLedgerPort,
} from '../../ports/index.js';
import {
  callLlmCompletion,
  LlmHttpError,
  type LlmCompletionResponse,
  type LlmTokenUsage,
} from './llm-http-client.js';

export interface ProjectRetrospectiveSynthesizerPort {
  readonly modelId: string;
  synthesize(dossier: ProjectCausalDossier): Promise<ProjectRetrospectiveReport>;
}

export interface OpenAIProjectRetrospectiveOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat;
  readonly authHeaderMode?: LlmAuthHeaderMode;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly fetchImpl?: typeof fetch;
  readonly usageLedger?: UsageLedgerPort;
  readonly providerName?: string;
  readonly now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_TEMPERATURE = 0.2;
// 预留充足余量以兼容深度思考模型（如 deepseek-v4.1-flash / o3 等在 Responses API 下将 reasoning_tokens 计入 max_output_tokens）
const DEFAULT_MAX_TOKENS = 32_768;
const FALLBACK_MAX_TOKENS = 16_384;
const MAX_DOSSIER_PROMPT_CHARS = 26_000;
const MAX_TOKEN_LIMIT_HINTS = [
  'max_tokens',
  'max_output_tokens',
  'maximum',
  'exceed',
  'too large',
  '<=',
] as const;

const EMPTY_USAGE: LlmTokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  promptCacheHitTokens: 0,
};

class RetrospectiveResponseError extends Error {}

export const RETROSPECTIVE_SYSTEM_PROMPT = `你是一位资深架构师（Principal Staff Engineer），正在对单一软件项目做“深度技术复盘（Post-Mortem）”。
你的目标是把历史会话中的排障死循环、用户纠偏和环境踩坑提炼成高信噪比、可落地的工程交付物，让后续接手的 Coding Agent 彻底告别重复踩坑、架构返工与环境失效。

你必须严格输出单个 JSON 对象（不要输出任何 markdown 围栏外的寒暄或多余文字）。

## 严格禁令（违反将被内核防幻觉校验器自动拦截）
1. **严禁空洞口号**：绝不输出“注意代码质量”“修改后仔细测试”“遵循最佳实践”“加强检查”等泛泛之谈。每一条建议必须具体到**文件名/模块/符号/命令行参数/环境变量/框架机制**。
2. **严禁重复已有规范与门禁**：
   - 不要把 \`existingRuleDocs\` 中已经明确写过的规范改写一遍又当作新建议输出。如果卷宗显示 Agent 在明知已有规范的情况下仍反复违反，请写入 \`violatedExistingRules\`（给出原规范摘录、来源文件、破戒事实与加固建议，如升级为硬拦截）。
   - **严禁重复「已启用的安全门禁（\`existingGuards\`）」**：凡是 \`existingGuards\` 中已经覆盖的通用/全局或项目门禁（如 \`git push\`、\`git push -f\`、\`git reset --hard\`、\`rm -rf\`、发版部署等），严禁再次归因为单项目的 \`hard_guard\` 或空泛的 \`engineering_redline\`；若历史会话出现过相关纠偏且已有全局/项目总门禁兜底，直接略过不要重复输出。
3. **严禁同因多产（1 根因 = 1 交付物）**：同一根因或同一组核心证据（例如同几条 \`DBG\` / \`COR\` 指向的同一条工程约束，如“禁止在 \`catch\` 块里仅写 \`log.warn\` 吞掉异常”）**只能产出 1 条交付物**；优先按执行力度选择最强类型（\`hard_guard\` > \`executable_skill\` > \`engineering_redline\` > \`troubleshooting_playbook\`），把配套的工程约束与操作说明写进该条目的 \`solutionBody\`，**严禁**对同一主题同时既产出一条 \`engineering_redline\` 又产出一条同主题的 \`hard_guard\`。
4. **严禁编造证据 ID 或命令**：
   - \`evidenceRefs[].episodeId\` 必须**逐字引用**卷宗中的真实 ID（\`DBG-XX\` / \`COR-XX\` / \`CMD-XX\`），不得自造编号。
   - \`executable_skill\` 的 \`skillSteps\` 中的每一条命令必须**逐字或直接基于**卷宗中观测到的真实命令（\`workaroundOrVerifyCommand\` / \`commandRecipes\` / \`observedCommandCorpus\`），严禁编造未出现过的脚本、参数或环境变量。
   - **严禁输出平庸水货技能**：不要输出仅有 \`npm run build\` / \`npm test\` / \`npm run typecheck\` / \`swift test\` 等 1~2 步常规命令的 \`executable_skill\`；仅当包含特殊环境变量、非平凡 CLI 参数、绕过方案或项目专属 3 步及以上串联工作流时，才产出 \`executable_skill\`。
5. **hard_guard 精准红线**：仅用于高置信度、可机械校验的正则守卫，\`guardPattern\` 必须是合法的 JavaScript 正则且精确窄匹配（严禁 \`.*\` / \`.+\` 等宽泛匹配），并同时提供能被匹配命中的 \`blockedExample\` 与不被误伤放行的 \`allowedExample\`。
6. **去隐私脱敏**：所有路径避免出现 \`/Users/<name>/\` 或 \`/home/<name>/\`，优先使用相对路径或 \`~/\`。

## 输出 JSON Schema（必须完全匹配字段名）
{
  "executiveSummary": "2~3 句直白中文总评，点出该项目的核心结构性痛点与返工根因",
  "recurringThemes": [
    "2~5 条高频根因主题（简明扼要）"
  ],
  "items": [
    {
      "category": "troubleshooting_playbook | engineering_redline | executable_skill | hard_guard",
      "title": "精炼且具体的交付物标题",
      "problemStatement": "具体问题现象（含触发条件、命令或模块）",
      "rootCause": "深层技术根因",
      "solutionBody": "可执行的解决方案与具体约束（>= 20 字，含具体文件/符号/参数/env）",
      "antiPattern": "可选：明确禁止的反例写法或命令",
      "affectedFiles": ["相关相对文件路径"],
      "impactSummary": "量化或可感知的预期收益",
      "confidence": 0.85,
      "evidenceRefs": [
        {
          "episodeId": "DBG-01",
          "date": "2026-12-10",
          "summary": "对应实证的一句话摘要"
        }
      ],
      "skillSteps": ["仅 category=executable_skill 时填写：1~6 条真实观测命令"],
      "skillTriggerHint": "仅 category=executable_skill 时填写：何时触发执行该工作流",
      "guardKind": "仅 category=hard_guard 时填写：commandGuard | codeRule",
      "guardAction": "仅 category=hard_guard 时填写：deny | confirm",
      "guardPattern": "仅 category=hard_guard 时填写：精确窄正则字符串",
      "guardFiles": ["仅 category=hard_guard 且 guardKind=codeRule 时填写：目标文件 glob"],
      "blockedExample": "仅 category=hard_guard 时填写：必须命中 guardPattern 的反例",
      "allowedExample": "仅 category=hard_guard 时填写：不得命中 guardPattern 的正常样例"
    }
  ],
  "violatedExistingRules": [
    {
      "ruleExcerpt": "已有规范文档中的原文摘录",
      "sourceFile": "来源文件路径（如 AGENTS.md）",
      "violationSummary": "历史会话中如何反复违反了该规范",
      "suggestion": "如何加固（例如升维为 L3 hard_guard 或在入口提示）"
    }
  ]
}

注意：\`items\` 输出 3~8 条高信噪比交付物并按价值从高到低排序；各条目的 \`problemStatement\`、\`rootCause\`、\`solutionBody\` 保持精炼直白（每字段控制在 1~3 句具体要点），避免冗长铺陈导致 JSON 输出超长截断；\`violatedExistingRules\` 输出 0~5 条（无则为空数组 \`[]\`）。仅输出单个合法 JSON 对象。`;

// ---------------------------------------------------------------------------
// 因果卷宗 Prompt 序列化与字符预算控制（<= 26,000 字符）
// ---------------------------------------------------------------------------

function sanitizePromptText(raw: string, maxLen: number): string {
  const clean = redactPersonalHomePaths(raw).replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function sanitizeMultilineExcerpt(raw: string, maxLen: number): string {
  const clean = redactPersonalHomePaths(raw).trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 12))}\n...(已截断)`;
}

function formatUtcDate(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return 'unknown';
  }
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function priorityScoreDebug(ep: DossierDebugEpisode): number {
  const kindBonus = ep.kind === 'exec_workaround' ? 50 : ep.kind === 'exec_code_fix' ? 20 : 0;
  return ep.recurrenceSessions * 100 + ep.failureCount * 10 + kindBonus;
}

function formatDebugEpisodeBlock(ep: DossierDebugEpisode): string {
  const lines = [
    `- [${ep.episodeId}] (${ep.kind}, date=${ep.date}, agent=${ep.agent}, recurrenceSessions=${ep.recurrenceSessions}, failureCount=${ep.failureCount})`,
    `  symptom: ${sanitizePromptText(ep.symptom, 320)}`,
  ];
  if (ep.failingCommand) {
    lines.push(`  failingCommand: \`${sanitizePromptText(ep.failingCommand, 240)}\``);
  }
  if (ep.errorSignature) {
    lines.push(`  errorSignature: ${sanitizePromptText(ep.errorSignature, 260)}`);
  }
  if (ep.workaroundOrVerifyCommand) {
    lines.push(
      `  workaroundOrVerifyCommand: \`${sanitizePromptText(ep.workaroundOrVerifyCommand, 240)}\``,
    );
  }
  if (ep.touchedFiles.length > 0) {
    lines.push(
      `  touchedFiles: ${ep.touchedFiles
        .slice(0, 8)
        .map((f) => sanitizePromptText(f, 120))
        .join(', ')}`,
    );
  }
  lines.push(`  resolutionSummary: ${sanitizePromptText(ep.resolutionSummary, 340)}`);
  return lines.join('\n');
}

function formatCorrectionEpisodeBlock(ep: DossierCorrectionEpisode): string {
  const lines = [
    `- [${ep.episodeId}] (date=${ep.date}, agent=${ep.agent}, recurrenceSessions=${ep.recurrenceSessions})`,
    `  prevAssistant: ${sanitizePromptText(ep.prevAssistantSummary, 240)}`,
    `  userCorrection: ${sanitizePromptText(ep.userCorrection, 360)}`,
  ];
  if (ep.touchedFiles.length > 0) {
    lines.push(
      `  touchedFiles: ${ep.touchedFiles
        .slice(0, 8)
        .map((f) => sanitizePromptText(f, 120))
        .join(', ')}`,
    );
  }
  if (ep.followupActionSummary) {
    lines.push(`  followupAction: ${sanitizePromptText(ep.followupActionSummary, 260)}`);
  }
  return lines.join('\n');
}

function formatHotspotFileLine(file: DossierHotspotFile): string {
  return `- \`${sanitizePromptText(file.relativePath, 160)}\`: editSessions=${file.editSessions}, editCount=${file.editCount}, errorAssociatedSessions=${file.errorAssociatedSessions}`;
}

function formatCommandRecipeLine(recipe: DossierCommandRecipe): string {
  const tags: string[] = [];
  if (recipe.hasNonTrivialFlagsOrEnv) tags.push('non-trivial');
  if (recipe.isVerification) tags.push('verify');
  const tagText = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
  return `- [${recipe.recipeId}] \`${sanitizePromptText(recipe.command, 260)}\` (sessions=${recipe.sessionCount}, runs=${recipe.runCount}, failed=${recipe.failedCount})${tagText}`;
}

function formatExistingGuardLine(guard: DossierExistingGuard): string {
  const scopeLabel =
    guard.scope === 'global' ? '全局' : guard.scope === 'repo' ? '仓库' : '项目';
  const filesSuffix =
    guard.kind === 'codeRule' && guard.files !== undefined && guard.files.length > 0
      ? ` (files: ${guard.files
          .slice(0, 4)
          .map((f) => sanitizePromptText(f, 60))
          .join(', ')})`
      : '';
  return `- [${scopeLabel} · ${guard.kind} · ${guard.action}] \`${sanitizePromptText(guard.pattern, 120)}\`${filesSuffix} — ${sanitizePromptText(guard.reason, 160)}`;
}

function formatBoundedList<T>(
  items: readonly T[],
  renderItem: (item: T) => string,
  budgetChars: number,
  emptyFallback: string,
): string {
  if (items.length === 0) return emptyFallback;
  if (budgetChars <= 40) return '（预算不足，已略）';

  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < items.length; i += 1) {
    const block = renderItem(items[i]!);
    const separator = kept.length > 0 ? 1 : 0;
    const reserveNotice = i < items.length - 1 ? 36 : 0;
    if (used + separator + block.length + reserveNotice > budgetChars) {
      const omitted = items.length - kept.length;
      if (kept.length === 0) {
        const sliced = block.slice(0, Math.max(0, budgetChars - 32)).trimEnd();
        return `${sliced}\n…（共 ${items.length} 条，已按预算截断）`;
      }
      kept.push(`…（其余 ${omitted} 条已按字符预算略去）`);
      break;
    }
    kept.push(block);
    used += separator + block.length;
  }
  return kept.join('\n');
}

function formatExistingRuleDocs(
  docs: readonly DossierExistingRuleDoc[],
  budgetChars: number,
): string {
  if (docs.length === 0) return '（暂无现有规范文档）';
  if (budgetChars <= 40) return '（预算不足，现有规范已略）';

  const blocks: string[] = [];
  let used = 0;

  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i]!;
    const header = `### ${sanitizePromptText(doc.sourceLabel, 80)} (\`${sanitizePromptText(doc.filePath, 160)}\`)`;
    const remainingDocs = docs.length - i;
    const maxDocTotal = Math.max(220, Math.floor((budgetChars - used) / remainingDocs));
    const maxExcerptChars = Math.max(80, maxDocTotal - header.length - 20);
    const excerpt = sanitizeMultilineExcerpt(doc.excerpt, maxExcerptChars);
    const block = `${header}\n${excerpt}`;

    const separator = blocks.length > 0 ? 2 : 0;
    if (used + separator + block.length > budgetChars) {
      const available = budgetChars - used - separator - header.length - 28;
      if (available >= 60) {
        blocks.push(`${header}\n${sanitizeMultilineExcerpt(doc.excerpt, available)}`);
      } else {
        blocks.push(`…（其余 ${docs.length - blocks.length} 份规范文档已按预算截断）`);
      }
      break;
    }
    blocks.push(block);
    used += separator + block.length;
  }

  return blocks.join('\n\n');
}

function formatObservedCorpusExtras(
  dossier: ProjectCausalDossier,
  budgetChars: number,
): string {
  if (budgetChars < 120 || dossier.observedCommandCorpus.length === 0) {
    return '';
  }
  const known = new Set(
    dossier.commandRecipes.map((r) => redactPersonalHomePaths(r.command).trim().toLowerCase()),
  );
  const extras: string[] = [];
  for (const cmd of dossier.observedCommandCorpus) {
    const clean = sanitizePromptText(cmd, 220);
    if (!clean) continue;
    if (known.has(clean.toLowerCase())) continue;
    known.add(clean.toLowerCase());
    extras.push(`- \`${clean}\``);
  }
  if (extras.length === 0) return '';

  const content = formatBoundedList(extras, (line) => line, budgetChars - 40, '');
  if (!content) return '';
  return `\n\n## 补充观测命令语料（Observed Corpus）\n${content}`;
}

/**
 * 将 5 条项目因果信号流紧凑序列化为 LLM User Prompt，严格控制在 26,000 字符以内。
 */
export function formatProjectCausalDossierPrompt(dossier: ProjectCausalDossier): string {
  const agentsText = Object.entries(dossier.stats.agentsBreakdown)
    .sort((a, b) => b[1] - a[1])
    .map(([agent, count]) => `${agent}: ${count}`)
    .join(', ');

  const projectName = sanitizePromptText(dossier.projectName, 120);
  const projectKey = sanitizePromptText(dossier.projectKey, 120);
  const cwdLine = dossier.projectCwd
    ? `\n- projectCwd: \`${sanitizePromptText(dossier.projectCwd, 200)}\``
    : '';

  const headerSection = `## 项目概览与统计（Stats）
- projectKey: \`${projectKey}\`
- projectName: ${projectName}${cwdLine}
- dossierDate: ${formatUtcDate(dossier.generatedAt)}
- sessionCount: ${dossier.stats.sessionCount}, turnCount: ${dossier.stats.turnCount}
- totalExecErrors: ${dossier.stats.totalExecErrors}, totalCorrections: ${dossier.stats.totalCorrections}
- agentsBreakdown: ${agentsText || '（无）'}`;

  const footerSection = `请基于以上真实卷宗输出单个符合 System Prompt Schema 的 JSON 对象（不要输出无关解释）。`;

  const sortedDebug = [...dossier.debugEpisodes].sort(
    (a, b) => priorityScoreDebug(b) - priorityScoreDebug(a),
  );
  const sortedCorrections = [...dossier.correctionEpisodes].sort(
    (a, b) => b.recurrenceSessions - a.recurrenceSessions,
  );
  const sortedHotspots = [...dossier.hotspotFiles].sort((a, b) => {
    if (b.errorAssociatedSessions !== a.errorAssociatedSessions) {
      return b.errorAssociatedSessions - a.errorAssociatedSessions;
    }
    if (b.editSessions !== a.editSessions) {
      return b.editSessions - a.editSessions;
    }
    return b.editCount - a.editCount;
  });
  const sortedRecipes = [...dossier.commandRecipes].sort((a, b) => {
    if (a.hasNonTrivialFlagsOrEnv !== b.hasNonTrivialFlagsOrEnv) {
      return a.hasNonTrivialFlagsOrEnv ? -1 : 1;
    }
    if (a.failedCount > 0 !== b.failedCount > 0) {
      return a.failedCount > 0 ? -1 : 1;
    }
    if (b.sessionCount !== a.sessionCount) {
      return b.sessionCount - a.sessionCount;
    }
    return b.runCount - a.runCount;
  });

  const existingGuards = dossier.existingGuards ?? [];
  const hasExistingGuards = existingGuards.length > 0;
  const sectionHeadersOverhead = hasExistingGuards ? 420 : 360;
  const totalAvailable = Math.max(
    1200,
    MAX_DOSSIER_PROMPT_CHARS - headerSection.length - footerSection.length - sectionHeadersOverhead,
  );

  // 动态按优先级分配预算，未使用预算顺延给后续区块
  let remaining = totalAvailable;

  const debugBudget = Math.min(remaining, Math.round(totalAvailable * 0.36));
  const debugBlock = formatBoundedList(
    sortedDebug,
    formatDebugEpisodeBlock,
    debugBudget,
    '（无排障闭环记录）',
  );
  remaining = Math.max(0, remaining - debugBlock.length);

  const correctionBudget = Math.min(remaining, Math.round(totalAvailable * 0.24));
  const correctionBlock = formatBoundedList(
    sortedCorrections,
    formatCorrectionEpisodeBlock,
    correctionBudget,
    '（无用户纠偏记录）',
  );
  remaining = Math.max(0, remaining - correctionBlock.length);

  const recipeBudget = Math.min(remaining, Math.round(totalAvailable * 0.16));
  const recipeBlock = formatBoundedList(
    sortedRecipes,
    formatCommandRecipeLine,
    recipeBudget,
    '（无观测命令配方）',
  );
  remaining = Math.max(0, remaining - recipeBlock.length);

  const hotspotBudget = Math.min(remaining, Math.round(totalAvailable * 0.09));
  const hotspotBlock = formatBoundedList(
    sortedHotspots,
    formatHotspotFileLine,
    hotspotBudget,
    '（无热点修改文件）',
  );
  remaining = Math.max(0, remaining - hotspotBlock.length);

  let guardsSection = '';
  if (hasExistingGuards) {
    const guardsBudget = Math.min(
      2000,
      remaining,
      Math.max(400, Math.round(totalAvailable * 0.08)),
    );
    const guardsBlock = formatBoundedList(
      existingGuards,
      formatExistingGuardLine,
      guardsBudget,
      '',
    );
    if (guardsBlock.length > 0) {
      remaining = Math.max(0, remaining - guardsBlock.length);
      guardsSection = `\n\n## 已启用的安全门禁（全局 + 项目，严禁重复产出）\n${guardsBlock}`;
    }
  }

  const ruleDocsBudget = Math.min(remaining, Math.max(1200, Math.round(remaining * 0.85)));
  const ruleDocsBlock = formatExistingRuleDocs(dossier.existingRuleDocs, ruleDocsBudget);
  remaining = Math.max(0, remaining - ruleDocsBlock.length);

  const corpusExtrasSection = formatObservedCorpusExtras(dossier, remaining);

  const prompt = `${headerSection}

## 1. 排障闭环证据（Debug Episodes）
${debugBlock}

## 2. 用户纠偏实证（Correction Episodes）
${correctionBlock}

## 3. 热点修改文件（Hotspot Files）
${hotspotBlock}

## 4. 观测命令配方（Command Recipes）
${recipeBlock}

## 5. 现有规范文档摘录（Existing Rule Docs — 禁止重复输出）
${ruleDocsBlock}${guardsSection}${corpusExtrasSection}

${footerSection}`;

  if (prompt.length <= MAX_DOSSIER_PROMPT_CHARS) {
    return prompt;
  }

  const maxBodyLen = MAX_DOSSIER_PROMPT_CHARS - footerSection.length - 24;
  const trimmedBody = prompt.slice(0, Math.max(0, maxBodyLen)).trimEnd();
  return `${trimmedBody}\n…（总长已截断）\n\n${footerSection}`.slice(0, MAX_DOSSIER_PROMPT_CHARS);
}

// ---------------------------------------------------------------------------
// JSON 提取与错误脱敏
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryParseJsonObject(candidate: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(candidate);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRetrospectiveRootObject(obj: Record<string, unknown>): boolean {
  return Array.isArray(obj['items']);
}

function findBalancedJsonObject(
  text: string,
  predicate?: (obj: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '{') continue;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const slice = text.slice(start, i + 1);
          const parsed = tryParseJsonObject(slice);
          if (parsed !== undefined && (predicate === undefined || predicate(parsed))) {
            return parsed;
          }
          break;
        }
      }
    }
  }
  return undefined;
}

function extractRetrospectiveJsonObject(
  content: string,
  options?: { readonly truncated?: boolean; readonly completionTokens?: number },
): Record<string, unknown> {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    throw new RetrospectiveResponseError('LLM 返回内容为空，无法解析复盘 JSON');
  }

  let sawNonRootJsonObject = false;

  // 1. 直接就是 JSON 对象
  const direct = tryParseJsonObject(trimmed);
  if (direct !== undefined) {
    if (isRetrospectiveRootObject(direct)) {
      return direct;
    }
    sawNonRootJsonObject = true;
  }

  // 2. 提取 ```json ... ``` 或 ``` ... ``` 代码块
  const fenceRe = /```(?:json|JSON)?\s*([\s\S]*?)```/gu;
  for (const match of trimmed.matchAll(fenceRe)) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    const directFence = tryParseJsonObject(inner);
    if (directFence !== undefined) {
      if (isRetrospectiveRootObject(directFence)) {
        return directFence;
      }
      sawNonRootJsonObject = true;
    }
    const balancedFence = findBalancedJsonObject(inner, isRetrospectiveRootObject);
    if (balancedFence !== undefined) {
      return balancedFence;
    }
    if (!sawNonRootJsonObject && findBalancedJsonObject(inner) !== undefined) {
      sawNonRootJsonObject = true;
    }
  }

  // 3. 前后夹杂说明文字时，按引号/括号配对扫描最外层合法 JSON 对象
  const balanced = findBalancedJsonObject(trimmed, isRetrospectiveRootObject);
  if (balanced !== undefined) {
    return balanced;
  }
  if (!sawNonRootJsonObject && findBalancedJsonObject(trimmed) !== undefined) {
    sawNonRootJsonObject = true;
  }

  // 4. 兜底尝试首尾大括号切片
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const fallback = tryParseJsonObject(trimmed.slice(firstBrace, lastBrace + 1));
    if (fallback !== undefined) {
      if (isRetrospectiveRootObject(fallback)) {
        return fallback;
      }
      sawNonRootJsonObject = true;
    }
  }

  if (options?.truncated === true) {
    throw new RetrospectiveResponseError(
      `模型输出达到长度上限被截断（${options.completionTokens ?? 0} tokens），未生成完整复盘 JSON，请重试`,
    );
  }
  if (sawNonRootJsonObject) {
    throw new RetrospectiveResponseError('LLM 返回 JSON 缺少顶层 items 数组，结构不完整');
  }
  throw new RetrospectiveResponseError('LLM 返回内容不是合法 JSON 对象');
}

function shouldRetryWithFallbackMaxTokens(error: unknown, currentMaxTokens: number): boolean {
  if (currentMaxTokens <= FALLBACK_MAX_TOKENS) return false;
  if (!(error instanceof LlmHttpError) || error.httpStatus !== 400) return false;
  const lowerMsg = error.message.toLowerCase();
  return MAX_TOKEN_LIMIT_HINTS.some((hint) => lowerMsg.includes(hint));
}

function sanitizeErrorMessage(error: unknown, apiKey: string): string {
  let raw: string;
  if (error instanceof RetrospectiveResponseError) {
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
  return sanitized.length > 240 ? `${sanitized.slice(0, 239)}…` : sanitized;
}

function buildReportId(projectKey: string, generatedAt: number): string {
  const slug = projectKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 24) || 'project';
  return `retro_report_${slug}_${Math.floor(generatedAt)}`;
}

// ---------------------------------------------------------------------------
// Synthesizer Adapter
// ---------------------------------------------------------------------------

export class OpenAIProjectRetrospectiveSynthesizer
  implements ProjectRetrospectiveSynthesizerPort
{
  readonly modelId: string;

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiFormat: LlmApiFormat;
  private readonly authHeaderMode: LlmAuthHeaderMode;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly maxTokens: number;
  private readonly fetchImpl: typeof fetch;
  private readonly usageLedger?: UsageLedgerPort;
  private readonly providerName: string;
  private readonly now: () => number;

  constructor(options: OpenAIProjectRetrospectiveOptions) {
    const baseUrl = options.baseUrl?.trim() ?? '';
    const model = options.model?.trim() ?? '';
    if (baseUrl.length === 0) {
      throw new TypeError('OpenAIProjectRetrospectiveSynthesizer 需要 baseUrl');
    }
    if (model.length === 0) {
      throw new TypeError('OpenAIProjectRetrospectiveSynthesizer 需要 model');
    }

    this.baseUrl = baseUrl;
    this.apiKey = options.apiKey ?? '';
    this.modelId = model;
    this.apiFormat = options.apiFormat ?? 'openai-completions';
    this.authHeaderMode = options.authHeaderMode ?? defaultAuthHeaderMode(this.apiFormat);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.usageLedger = options.usageLedger;
    this.providerName = options.providerName?.trim() || 'openai-compatible';
    this.now = options.now ?? (() => Date.now());
  }

  async synthesize(dossier: ProjectCausalDossier): Promise<ProjectRetrospectiveReport> {
    const startedAt = this.now();
    const userPrompt = formatProjectCausalDossierPrompt(dossier);
    let spentUsage: LlmTokenUsage | undefined;
    let usageRecorded = false;

    try {
      const requestBase = {
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        model: this.modelId,
        apiFormat: this.apiFormat,
        authHeaderMode: this.authHeaderMode,
        systemPrompt: RETROSPECTIVE_SYSTEM_PROMPT,
        userPrompt,
        temperature: this.temperature,
        jsonMode: true,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      };

      let completion: LlmCompletionResponse;
      try {
        completion = await callLlmCompletion({
          ...requestBase,
          maxTokens: this.maxTokens,
        });
      } catch (firstError) {
        if (!shouldRetryWithFallbackMaxTokens(firstError, this.maxTokens)) {
          throw firstError;
        }
        completion = await callLlmCompletion({
          ...requestBase,
          maxTokens: FALLBACK_MAX_TOKENS,
        });
      }
      spentUsage = completion.usage;

      const parsedObj = extractRetrospectiveJsonObject(completion.text, {
        truncated: completion.truncated,
        completionTokens: completion.usage.completionTokens,
      });
      const finishedAt = this.now();

      const report = verifyRetrospectiveOutput(parsedObj, dossier, {
        reportId: buildReportId(dossier.projectKey, finishedAt),
        modelId: this.modelId,
        generatedAt: finishedAt,
        usage: {
          promptTokens: completion.usage.promptTokens,
          completionTokens: completion.usage.completionTokens,
          totalTokens: completion.usage.totalTokens,
        },
      });

      usageRecorded = true;
      this.recordUsage({
        dossier,
        outcome: 'remote_call',
        usage: completion.usage,
        latencyMs: finishedAt - startedAt,
        ts: finishedAt,
      });

      return report;
    } catch (error) {
      if (!usageRecorded) {
        usageRecorded = true;
        const failedAt = this.now();
        const usage =
          spentUsage ?? (error instanceof LlmHttpError ? error.usage : undefined) ?? EMPTY_USAGE;
        this.recordUsage({
          dossier,
          outcome: 'degraded',
          usage,
          latencyMs: failedAt - startedAt,
          ts: failedAt,
        });
      }

      const safeReason = sanitizeErrorMessage(error, this.apiKey);
      throw new Error(scrubSecretFromText(`单项目深度复盘失败：${safeReason}`, this.apiKey));
    }
  }

  private recordUsage(params: {
    readonly dossier: ProjectCausalDossier;
    readonly outcome: LlmCacheOutcome;
    readonly usage: LlmTokenUsage;
    readonly latencyMs: number;
    readonly ts: number;
  }): void {
    const ledger = this.usageLedger;
    if (ledger === undefined) return;

    const entry: LlmUsageRecord = {
      ts: params.ts,
      provider: this.providerName,
      model: this.modelId,
      sessionId: 'project-retrospective',
      targetId: params.dossier.projectKey,
      contentHash: `${params.dossier.projectKey}:${params.dossier.generatedAt}`,
      reason: 'project_retrospective',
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
      // 记账失败不得掩盖或中断主流程。
    }
  }
}
