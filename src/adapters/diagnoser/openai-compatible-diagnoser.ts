// ============================================================================
// OpenAI-Compatible Diagnoser — DeepSeek / 本地代理 等 chat/completions 兼容实现
//
// 设计红线：
//   1. 模型输出永远只是 Layer 3 批注：成功时 verificationStatus = 'pending'，
//      交给内核 verifyAnnotation 反查（本适配器不自我认证）。
//   2. 任何网络错误 / 超时 / 非 2xx / JSON 损坏 / 字段不合法 → 无缝降级到
//      NoOp 确定性诊断器，标记 degraded_offline，绝不中断主链路、绝不抛异常。
//   3. apiKey 只进 Authorization 头，绝不进入日志、异常信息或批注文本。
// ============================================================================

import type {
  L2DiagnosisRequest,
  SemanticAnnotation,
  SemanticVerdict,
} from '../../domain/types.js';
import type {
  LlmCacheOutcome,
  LlmUsageRecord,
  LlmUsageSummary,
  SemanticCachePort,
  SemanticDiagnoserPort,
  UsageLedgerPort,
} from '../../ports/index.js';
import { packDiagnosisPrompt } from './context-packer.js';
import { buildTurnCacheKey } from './file-semantic-cache.js';
import { NoOpDiagnoserAdapter } from './noop-diagnoser.js';

export interface OpenAICompatibleDiagnoserOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs?: number; // default 25000
  readonly temperature?: number; // default 0.1
  readonly fetchImpl?: typeof fetch;
  readonly fallback?: SemanticDiagnoserPort;
  /** 本地语义批注缓存（按 contentHash 去重，重启后仍然生效）。 */
  readonly cache?: SemanticCachePort;
  /** LLM token / 缓存命中审计账本。 */
  readonly usageLedger?: UsageLedgerPort;
  /** 审计账本里记录的 provider 名（与 Pi 的 models.json provider 对齐）。 */
  readonly providerName?: string;
}

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_TEMPERATURE = 0.1;
const MAX_CITED_FACT_IDS = 8;

const VERDICTS: readonly SemanticVerdict[] = [
  'grounded_progress',
  'speculative_guessing',
  'stuck_loop',
  'scope_drift',
  'uncertain',
];

const CONFIDENCES: readonly ('high' | 'medium' | 'low')[] = ['high', 'medium', 'low'];

const SHARED_NOOP = new NoOpDiagnoserAdapter();

/** 模型响应不满足契约时抛它，由外层统一降级。 */
class LlmResponseError extends Error {}

interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
}

const EMPTY_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  promptCacheHitTokens: 0,
};

// ---------------------------------------------------------------------------
// 响应解析
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.toLowerCase() === 'null') return undefined;
  return trimmed;
}

/**
 * 从 `choices[0].message.content` 里取出 JSON 文本：
 * 兼容纯 JSON、```json ... ``` 代码块包裹、以及带前后说明的 `{...}` 片段。
 */
function extractMessageContent(body: unknown): string {
  const root = asRecord(body);
  if (root === undefined) throw new LlmResponseError('响应体不是 JSON 对象');

  const choices = root['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new LlmResponseError('响应缺少 choices[0]');
  }

  const choice = asRecord(choices[0]);
  const message = asRecord(choice?.['message']);
  const content = message?.['content'];

  if (typeof content === 'string') {
    if (content.trim().length === 0) throw new LlmResponseError('模型返回内容为空');
    return content;
  }

  // 少数网关把 content 返回成 [{ type: 'text', text: '...' }] 形态。
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => asRecord(part)?.['text'])
      .filter((text): text is string => typeof text === 'string')
      .join('\n')
      .trim();
    if (joined.length > 0) return joined;
  }

  throw new LlmResponseError('响应缺少 choices[0].message.content');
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new LlmResponseError('模型返回的不是合法 JSON');
  }
}

function readTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

/**
 * 从 `body.usage` 里提取 token 统计：
 * 兼容 OpenAI 标准的 prompt_tokens / completion_tokens / total_tokens /
 * `prompt_tokens_details.cached_tokens`，以及 DeepSeek 的 `prompt_cache_hit_tokens`。
 */
function extractUsage(body: unknown): TokenUsage {
  const usage = asRecord(asRecord(body)?.['usage']);
  if (usage === undefined) return EMPTY_USAGE;

  const promptTokens = readTokenCount(usage['prompt_tokens']) ?? 0;
  const completionTokens = readTokenCount(usage['completion_tokens']) ?? 0;
  const totalTokens = readTokenCount(usage['total_tokens']) ?? promptTokens + completionTokens;
  const details = asRecord(usage['prompt_tokens_details']);
  const promptCacheHitTokens =
    readTokenCount(usage['prompt_cache_hit_tokens']) ??
    readTokenCount(details?.['cached_tokens']) ??
    0;

  return { promptTokens, completionTokens, totalTokens, promptCacheHitTokens };
}

function parseCitedFactIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new LlmResponseError('citedFactIds 必须是字符串数组');
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') throw new LlmResponseError('citedFactIds 必须是字符串数组');
    const id = raw.trim();
    if (id.length === 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    if (ids.length >= MAX_CITED_FACT_IDS) continue;
    ids.push(id);
  }
  if (ids.length === 0) throw new LlmResponseError('citedFactIds 不能为空');
  return ids;
}

function parseVerdict(value: unknown): SemanticVerdict {
  const verdict = readText(value);
  if (verdict === undefined || !VERDICTS.includes(verdict as SemanticVerdict)) {
    throw new LlmResponseError('verdict 枚举非法');
  }
  return verdict as SemanticVerdict;
}

function parseConfidence(value: unknown): 'high' | 'medium' | 'low' {
  const confidence = readText(value);
  if (confidence === undefined || !CONFIDENCES.includes(confidence as 'high' | 'medium' | 'low')) {
    throw new LlmResponseError('confidence 枚举非法');
  }
  return confidence as 'high' | 'medium' | 'low';
}

/**
 * 严格校验模型返回，产出 `verificationStatus: 'pending'` 的 Layer 3 批注。
 * 任何字段不合法都会抛 LlmResponseError，由调用方降级。
 */
function buildAnnotation(
  payload: unknown,
  request: L2DiagnosisRequest,
  targetId: string,
  contentHash: string | undefined,
): SemanticAnnotation {
  const record = asRecord(payload);
  if (record === undefined) throw new LlmResponseError('模型返回的 JSON 不是对象');

  const verdict = parseVerdict(record['verdict']);
  const confidence = parseConfidence(record['confidence']);
  const citedFactIds = parseCitedFactIds(record['citedFactIds']);

  const oneLineSummary = readText(record['oneLineSummary']);
  if (oneLineSummary === undefined) throw new LlmResponseError('oneLineSummary 不能为空');

  const stageTitle = readText(record['stageTitle']);
  const whatChanged = readText(record['whatChanged']);
  const decisionNote = readText(record['decisionNote']);
  const steeringPrompt = readText(record['steeringPrompt']);

  return {
    id: `llm:${request.sessionId}:${targetId}`,
    targetEpisodeId: request.episode.id,
    ...(request.turn !== undefined ? { targetTurnId: request.turn.id } : {}),
    ...(contentHash !== undefined ? { contentHash } : {}),
    cacheHit: false,
    verdict,
    confidence,
    citedFactIds,
    verificationStatus: 'pending',
    ...(stageTitle !== undefined ? { stageTitle } : {}),
    ...(whatChanged !== undefined ? { whatChanged } : {}),
    ...(decisionNote !== undefined ? { decisionNote } : {}),
    ...(steeringPrompt !== undefined ? { steeringPrompt } : {}),
    oneLineSummary,
    createdAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class OpenAICompatibleDiagnoserAdapter implements SemanticDiagnoserPort {
  readonly name: string;

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly fetchImpl: typeof fetch;
  private readonly fallback: SemanticDiagnoserPort;
  private readonly cache?: SemanticCachePort;
  private readonly usageLedger?: UsageLedgerPort;
  private readonly providerName: string;

  constructor(options: OpenAICompatibleDiagnoserOptions) {
    const baseUrl = options.baseUrl?.trim() ?? '';
    const model = options.model?.trim() ?? '';
    if (baseUrl.length === 0) throw new TypeError('OpenAICompatibleDiagnoserAdapter 需要 baseUrl');
    if (model.length === 0) throw new TypeError('OpenAICompatibleDiagnoserAdapter 需要 model');

    this.baseUrl = baseUrl;
    this.apiKey = options.apiKey ?? '';
    this.model = model;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fallback = options.fallback ?? SHARED_NOOP;
    this.cache = options.cache;
    this.usageLedger = options.usageLedger;
    this.providerName = options.providerName?.trim() || 'openai-compatible';
    this.name = `openai-compatible:${model}`;
  }

  /** 当前 LLM 用量汇总（未注入账本时返回 undefined）。 */
  getUsageSummary(): LlmUsageSummary | undefined {
    return this.usageLedger?.getSummary();
  }

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    const targetId = request.turn?.id ?? request.episode.id;
    const rawContentHash = request.turn?.contentHash;
    const contentHash =
      rawContentHash !== undefined && rawContentHash.length > 0 ? rawContentHash : undefined;
    const cacheKey =
      contentHash !== undefined
        ? buildTurnCacheKey(request.sessionId, targetId, contentHash)
        : undefined;

    // 1) 本地缓存命中：零 token、零延迟，manual_request 强制跳过以拿到最新叙事。
    if (this.cache !== undefined && cacheKey !== undefined && request.reason !== 'manual_request') {
      const cached = this.cache.get(cacheKey);
      if (cached !== undefined) {
        this.recordUsage({
          request,
          targetId,
          contentHash,
          outcome: 'local_hit',
          usage: EMPTY_USAGE,
          latencyMs: 0,
        });
        return {
          ...cached,
          id: `llm:${request.sessionId}:${targetId}`,
          targetEpisodeId: request.episode.id,
          ...(request.turn !== undefined ? { targetTurnId: request.turn.id } : {}),
          ...(contentHash !== undefined ? { contentHash } : {}),
          cacheHit: true,
        };
      }
    }

    // 2) 远程调用：成功后写入缓存 + 账本；任何失败走降级且绝不污染缓存。
    const startedAt = Date.now();
    try {
      const remote = await this.requestAnnotation(request, targetId, contentHash);
      this.recordUsage({
        request,
        targetId,
        contentHash,
        outcome: 'remote_call',
        usage: remote.usage,
        latencyMs: Date.now() - startedAt,
      });
      if (this.cache !== undefined && cacheKey !== undefined) {
        this.cache.set(cacheKey, remote.annotation);
      }
      return remote.annotation;
    } catch (error) {
      return this.degrade(request, error, startedAt, targetId, contentHash);
    }
  }

  // --- internals -----------------------------------------------------------

  private get endpoint(): string {
    return `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  }

  private async requestAnnotation(
    request: L2DiagnosisRequest,
    targetId: string,
    contentHash: string | undefined,
  ): Promise<{ annotation: SemanticAnnotation; usage: TokenUsage }> {
    const { systemPrompt, userPrompt } = packDiagnosisPrompt(request);

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (this.apiKey.length > 0) {
      headers['authorization'] = `Bearer ${this.apiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let body: unknown;
    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model,
          temperature: this.temperature,
          stream: false,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new LlmResponseError(`LLM 服务返回 HTTP ${response.status}`);
      }

      const raw = await response.text();
      try {
        body = JSON.parse(raw);
      } catch {
        throw new LlmResponseError('LLM 响应体不是合法 JSON');
      }
    } catch (error) {
      if (isAbortError(error)) {
        throw new LlmResponseError(`LLM 请求超过 ${this.timeoutMs}ms 超时`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    const content = extractMessageContent(body);
    const payload = extractJsonPayload(content);
    return {
      annotation: buildAnnotation(payload, request, targetId, contentHash),
      usage: extractUsage(body),
    };
  }

  /** 任何失败都回落到确定性诊断器，并标记 degraded_offline（不写缓存）。 */
  private async degrade(
    request: L2DiagnosisRequest,
    error: unknown,
    startedAt: number,
    targetId: string,
    contentHash: string | undefined,
  ): Promise<SemanticAnnotation> {
    this.recordUsage({
      request,
      targetId,
      contentHash,
      outcome: 'degraded',
      usage: EMPTY_USAGE,
      latencyMs: Date.now() - startedAt,
    });

    let base: SemanticAnnotation;
    try {
      base = await this.fallback.diagnose(request);
    } catch {
      base = await SHARED_NOOP.diagnose(request);
    }

    // 只保留经过清洗的原因描述：绝不把 apiKey / 请求头写进批注。
    const reason = sanitizeReason(error);
    return {
      ...base,
      verificationStatus: 'degraded_offline',
      rejectionReason: `L2 模型不可用，已离线降级：${reason}`,
    };
  }

  /** 单条审计记录：本地命中 / 远程调用 / 降级都必须写账本（失败不影响主链路）。 */
  private recordUsage(params: {
    readonly request: L2DiagnosisRequest;
    readonly targetId: string;
    readonly contentHash?: string;
    readonly outcome: LlmCacheOutcome;
    readonly usage: TokenUsage;
    readonly latencyMs: number;
  }): void {
    const ledger = this.usageLedger;
    if (ledger === undefined) return;

    const { request, targetId, contentHash, outcome, usage, latencyMs } = params;
    const entry: LlmUsageRecord = {
      ts: Date.now(),
      provider: this.providerName,
      model: this.model,
      sessionId: request.sessionId,
      targetId,
      ...(contentHash !== undefined ? { contentHash } : {}),
      reason: request.reason,
      outcome,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      promptCacheHitTokens: usage.promptCacheHitTokens,
      latencyMs: Math.max(0, Math.round(latencyMs)),
    };

    try {
      ledger.record(entry);
    } catch {
      // 审计账本写盘失败不得中断诊断主链路。
    }
  }
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

/** 把任意错误压成一行短描述（不含 apiKey、不含请求头）。 */
function sanitizeReason(error: unknown): string {
  if (error instanceof LlmResponseError) return error.message;
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length === 0) return error.name;
    return message.length > 160 ? `${message.slice(0, 159)}…` : message;
  }
  return '未知错误';
}
