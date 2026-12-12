// ============================================================================
// OpenAISemanticJudgeAdapter — 闲时轻量模型语义精判器（Layer 3）
//
// 隐私与成本红线：
//   1. 仅接收脱敏后的结构化 SignalAtom 摘要（quote 截断 ≤ 260 字，剥离本地用户路径、
//      Bearer / API Key 等敏感片段）。
//   2. 严格受 DistillPolicyStore 日预算上限（idleSemanticBudgetPerDay，默认 0 = 仅手动）约束，
//      非手动触发在预算 <= 0 或耗尽时立即静默跳过；manual: true 走手动提炼通道。
//   3. 封闭式 JSON 输出：{ reusable, confidence, suggestedLayer, normalizedTitle,
//      normalizedConstraint, rationale }，并缓存至 DistillPolicyStore 避免重复调用。
// ============================================================================

import {
  defaultAuthHeaderMode,
  scrubSecretFromText,
  type LlmApiFormat,
  type LlmAuthHeaderMode,
} from '../../domain/llm-config.js';
import type {
  AtomTargetLayer,
  SemanticVerdictInput,
  SignalAtom,
} from '../../domain/types.js';
import type {
  LlmCacheOutcome,
  LlmUsageRecord,
  SemanticJudgePort,
  UsageLedgerPort,
} from '../../ports/index.js';
import type { DistillPolicyStore } from '../smartflow/distill-policy-store.js';
import { callLlmCompletion, LlmHttpError, type LlmTokenUsage } from './llm-http-client.js';

export interface OpenAISemanticJudgeOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat;
  readonly authHeaderMode?: LlmAuthHeaderMode;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly fetchImpl?: typeof fetch;
  readonly usageLedger?: UsageLedgerPort;
  readonly providerName?: string;
  readonly policyStore?: DistillPolicyStore;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_TEMPERATURE = 0.1;
const MAX_SANITIZED_QUOTE_CHARS = 260;

const EMPTY_USAGE: LlmTokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  promptCacheHitTokens: 0,
};

const JUDGE_SYSTEM_PROMPT = `你是 Vigil 规则沉淀引擎的语义精判器。请根据脱敏后的用户纠偏信号摘要，判断它是否属于“跨会话可复用、边界清晰、值得长期沉淀为工程规范或命令门禁”的规则。

必须严格输出单个纯 JSON 对象，禁止输出 markdown 代码块外的任何说明文字：
{
  "reusable": true | false,
  "confidence": 0.0 ~ 1.0,
  "suggestedLayer": "L1" | "L3",
  "normalizedTitle": "简明中文规则标题（≤ 40 字）",
  "normalizedConstraint": "一句可执行规范约束（必须包含具体边界与动作）",
  "rationale": "简短判定依据（≤ 80 字）"
}

判定准则：
- 一次性 Bug 现象汇报、纯疑问句、口语寒暄、无边界建议 → reusable: false。
- 明确要求遵守的代码/流程规范 → reusable: true, suggestedLayer: "L1"。
- 明确禁止或需强确认的高危命令/代码红线 → reusable: true, suggestedLayer: "L3"。`;

export function sanitizeTextForSemanticJudge(
  raw: string,
  apiKey = '',
  maxChars = MAX_SANITIZED_QUOTE_CHARS,
): string {
  const secretScrubbed = scrubSecretFromText(raw, apiKey)
    .replace(/\/Users\/[A-Za-z0-9._-]+/gu, '<USER_HOME>')
    .replace(/\/home\/[A-Za-z0-9._-]+/gu, '<USER_HOME>')
    .replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/gu, '<USER_HOME>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/giu, 'Bearer <REDACTED>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, '<REDACTED_KEY>')
    .replace(/\s+/gu, ' ')
    .trim();

  if (secretScrubbed.length <= maxChars) {
    return secretScrubbed;
  }
  return `${secretScrubbed.slice(0, maxChars - 1)}…`;
}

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

function extractJsonPayload(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/u.exec(trimmed);
  const fromFence = fenced?.[1]?.trim();
  if (fromFence !== undefined && fromFence.length > 0) {
    return JSON.parse(fromFence) as unknown;
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
  }
  return JSON.parse(trimmed) as unknown;
}

function buildSanitizedJudgePrompt(atom: SignalAtom, apiKey: string): string {
  const summary = sanitizeTextForSemanticJudge(atom.summary, apiKey, MAX_SANITIZED_QUOTE_CHARS);
  const userReason = atom.userReason
    ? sanitizeTextForSemanticJudge(atom.userReason, apiKey, MAX_SANITIZED_QUOTE_CHARS)
    : undefined;
  const rawCommand = atom.rawCommand
    ? sanitizeTextForSemanticJudge(atom.rawCommand, apiKey, MAX_SANITIZED_QUOTE_CHARS)
    : undefined;
  const evidenceLines = atom.evidence
    .slice(0, 3)
    .map((ev, idx) => {
      const quote = sanitizeTextForSemanticJudge(ev.quote, apiKey, MAX_SANITIZED_QUOTE_CHARS);
      return `${idx + 1}. ${quote}`;
    })
    .join('\n');

  return [
    `作用域: ${atom.scope}`,
    `项目: ${sanitizeTextForSemanticJudge(atom.projectName, apiKey, 60)}`,
    `独立会话数: ${atom.distinctSessions}, 总出现次数: ${atom.totalOccurrences}`,
    `信号摘要: ${summary}`,
    ...(userReason ? [`用户纠偏原文: ${userReason}`] : []),
    ...(rawCommand ? [`关联命令: ${rawCommand}`] : []),
    `证据摘录:\n${evidenceLines || '（无）'}`,
    '',
    '请严格按 System Prompt 的 JSON Schema 返回精判结果（纯 JSON）。',
  ].join('\n');
}

function parseSemanticVerdictPayload(
  payload: unknown,
  modelId: string,
): SemanticVerdictInput | undefined {
  const rec = asRecord(payload);
  if (rec === undefined || typeof rec.reusable !== 'boolean') {
    return undefined;
  }
  const confidenceRaw = rec.confidence;
  const confidence =
    typeof confidenceRaw === 'number' && Number.isFinite(confidenceRaw)
      ? Math.max(0, Math.min(1, confidenceRaw))
      : 0;
  const suggestedLayer: AtomTargetLayer = rec.suggestedLayer === 'L3' ? 'L3' : 'L1';
  const normalizedTitle = readText(rec.normalizedTitle);
  const normalizedConstraint = readText(rec.normalizedConstraint);
  const rationale = readText(rec.rationale) ?? '语义模型完成判定';

  if (normalizedTitle === undefined || normalizedConstraint === undefined) {
    return undefined;
  }

  return {
    reusable: rec.reusable,
    confidence,
    suggestedLayer,
    normalizedTitle,
    normalizedConstraint,
    rationale,
    modelId,
  };
}

export class OpenAISemanticJudgeAdapter implements SemanticJudgePort {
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
  private readonly policyStore?: DistillPolicyStore;

  constructor(options: OpenAISemanticJudgeOptions) {
    const baseUrl = options.baseUrl?.trim() ?? '';
    const model = options.model?.trim() ?? '';
    if (baseUrl.length === 0) throw new TypeError('OpenAISemanticJudgeAdapter 需要 baseUrl');
    if (model.length === 0) throw new TypeError('OpenAISemanticJudgeAdapter 需要 model');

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
    this.policyStore = options.policyStore;
  }

  async judgeAtom(
    atom: SignalAtom,
    options?: { readonly manual?: boolean },
  ): Promise<SemanticVerdictInput | undefined> {
    const cached = this.policyStore?.getCachedSemanticVerdict(atom.fingerprint);
    if (cached !== undefined) {
      this.recordUsage({
        atom,
        outcome: 'local_hit',
        usage: EMPTY_USAGE,
        latencyMs: 0,
      });
      return cached;
    }

    if (
      this.policyStore !== undefined &&
      options?.manual !== true &&
      (this.policyStore.getPolicy().idleSemanticBudgetPerDay <= 0 ||
        this.policyStore.getRemainingIdleBudget() <= 0)
    ) {
      return undefined;
    }

    const startedAt = Date.now();
    let spentUsage: LlmTokenUsage | undefined;
    try {
      const completion = await callLlmCompletion({
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        model: this.modelId,
        apiFormat: this.apiFormat,
        authHeaderMode: this.authHeaderMode,
        systemPrompt: JUDGE_SYSTEM_PROMPT,
        userPrompt: buildSanitizedJudgePrompt(atom, this.apiKey),
        temperature: this.temperature,
        jsonMode: true,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      spentUsage = completion.usage;

      const parsed = extractJsonPayload(completion.text);
      const verdict = parseSemanticVerdictPayload(parsed, this.modelId);
      if (verdict === undefined) {
        this.recordUsage({
          atom,
          outcome: 'degraded',
          usage: completion.usage,
          latencyMs: Date.now() - startedAt,
        });
        return undefined;
      }

      this.recordUsage({
        atom,
        outcome: 'remote_call',
        usage: completion.usage,
        latencyMs: Date.now() - startedAt,
      });

      if (this.policyStore !== undefined) {
        if (options?.manual !== true) {
          this.policyStore.consumeIdleBudget(1);
        }
        this.policyStore.recordSemanticJudgeRun(this.modelId);
        this.policyStore.setCachedSemanticVerdict(atom.fingerprint, verdict);
      }

      return verdict;
    } catch (error) {
      const usage =
        spentUsage ?? (error instanceof LlmHttpError ? error.usage : undefined) ?? EMPTY_USAGE;
      this.recordUsage({
        atom,
        outcome: 'degraded',
        usage,
        latencyMs: Date.now() - startedAt,
      });
      return undefined;
    }
  }

  async judgeBatch(
    atoms: readonly SignalAtom[],
    options?: {
      readonly maxItems?: number;
      readonly manual?: boolean;
      readonly concurrency?: number;
    },
  ): Promise<ReadonlyMap<string, SemanticVerdictInput>> {
    const results = new Map<string, SemanticVerdictInput>();
    if (atoms.length === 0) {
      return results;
    }

    const isManual = options?.manual === true;
    const requestedMax =
      options?.maxItems !== undefined && Number.isFinite(options.maxItems) && options.maxItems >= 0
        ? Math.floor(options.maxItems)
        : undefined;
    const cap = Math.min(atoms.length, requestedMax ?? (isManual ? 10 : atoms.length));
    if (cap <= 0) {
      return results;
    }

    const budgetLimit = isManual
      ? cap
      : this.policyStore !== undefined
        ? this.policyStore.getPolicy().idleSemanticBudgetPerDay <= 0
          ? 0
          : this.policyStore.getRemainingIdleBudget()
        : atoms.length;

    const selected: SignalAtom[] = [];
    let remoteCallsLeft = budgetLimit;
    for (const atom of atoms) {
      if (selected.length >= cap) {
        break;
      }
      const isCached =
        this.policyStore?.getCachedSemanticVerdict(atom.fingerprint) !== undefined;
      if (!isCached && remoteCallsLeft <= 0) {
        continue;
      }
      selected.push(atom);
      if (!isCached) {
        remoteCallsLeft = Math.max(0, remoteCallsLeft - 1);
      }
    }

    if (selected.length === 0) {
      return results;
    }

    const requestedConcurrency = options?.concurrency;
    const defaultConcurrency = isManual ? 4 : 2;
    const rawConcurrency =
      typeof requestedConcurrency === 'number' && Number.isFinite(requestedConcurrency)
        ? requestedConcurrency
        : defaultConcurrency;
    const workerCount = Math.min(
      selected.length,
      Math.max(1, Math.min(6, Math.floor(rawConcurrency))),
    );

    const verdictsByIndex: Array<SemanticVerdictInput | undefined> = new Array(selected.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= selected.length) {
          return;
        }
        const atom = selected[index]!;
        verdictsByIndex[index] = await this.judgeAtom(atom, { manual: isManual });
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    for (let i = 0; i < selected.length; i += 1) {
      const verdict = verdictsByIndex[i];
      if (verdict !== undefined) {
        results.set(selected[i]!.fingerprint, verdict);
      }
    }

    return results;
  }

  private recordUsage(params: {
    readonly atom: SignalAtom;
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
      sessionId: 'distill-semantic-judge',
      targetId: params.atom.atomId,
      contentHash: params.atom.fingerprint,
      reason: 'distill_semantic_judge',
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
      // Fail-open: ledger write failure must not abort semantic judge
    }
  }
}
