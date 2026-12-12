// ============================================================================
// Multi-Protocol LLM HTTP Client — 三协议标准请求装配与响应解析
//
// 支持协议：
//   1. openai-completions  → POST <baseUrl>/chat/completions
//   2. openai-responses    → POST <baseUrl>/responses
//   3. anthropic-messages  → POST <baseUrl>/v1/messages (+ anthropic-version)
//
// 安全红线：
//   - 任何异常、HTTP 错误或超时信息均经过 scrubSecretFromText 脱敏，绝不泄露 apiKey。
// ============================================================================

import {
  defaultAuthHeaderMode,
  resolveLlmEndpointUrl,
  scrubSecretFromText,
  type LlmApiFormat,
  type LlmAuthHeaderMode,
  type LlmConnectivityTestResult,
} from '../../domain/llm-config.js';

export interface LlmTokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
}

export interface LlmCompletionRequest {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat;
  readonly authHeaderMode?: LlmAuthHeaderMode;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly jsonMode?: boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface LlmCompletionResponse {
  readonly text: string;
  readonly resolvedEndpoint: string;
  readonly httpStatus: number;
  readonly usage: LlmTokenUsage;
  readonly finishReason?: string;
  readonly truncated?: boolean;
}

export interface TestLlmEndpointRequest {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat;
  readonly authHeaderMode?: LlmAuthHeaderMode;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class LlmHttpError extends Error {
  readonly httpStatus?: number;
  readonly resolvedEndpoint: string;
  readonly usage?: LlmTokenUsage;

  constructor(
    message: string,
    resolvedEndpoint: string,
    httpStatus?: number,
    usage?: LlmTokenUsage,
  ) {
    super(message);
    this.name = 'LlmHttpError';
    this.resolvedEndpoint = resolvedEndpoint;
    this.httpStatus = httpStatus;
    this.usage = usage;
  }
}

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_TEST_TIMEOUT_MS = 12_000;
const ANTHROPIC_VERSION = '2023-06-01';

const EMPTY_USAGE: LlmTokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  promptCacheHitTokens: 0,
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function buildHeaders(
  apiKey: string,
  apiFormat: LlmApiFormat,
  authHeaderMode: LlmAuthHeaderMode,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };

  const trimmedKey = apiKey.trim();
  if (trimmedKey.length > 0) {
    if (authHeaderMode === 'bearer') {
      headers['authorization'] = `Bearer ${trimmedKey}`;
    } else if (authHeaderMode === 'x-api-key') {
      headers['x-api-key'] = trimmedKey;
    }
  }

  if (apiFormat === 'anthropic-messages') {
    headers['anthropic-version'] = ANTHROPIC_VERSION;
  }

  return headers;
}

function buildRequestBody(req: LlmCompletionRequest, apiFormat: LlmApiFormat): Record<string, unknown> {
  const model = req.model.trim();

  switch (apiFormat) {
    case 'openai-completions': {
      return {
        model,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt },
        ],
        ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      };
    }
    case 'openai-responses': {
      return {
        model,
        instructions: req.systemPrompt,
        input: req.userPrompt,
        ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
      };
    }
    case 'anthropic-messages': {
      return {
        model,
        max_tokens: req.maxTokens ?? 2048,
        system: req.systemPrompt,
        messages: [{ role: 'user', content: req.userPrompt }],
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      };
    }
  }
}

function extractTextFromResponse(
  body: unknown,
  apiFormat: LlmApiFormat,
  resolvedEndpoint: string,
  httpStatus: number,
): string {
  const root = asRecord(body);
  if (root === undefined) {
    throw new LlmHttpError('LLM 响应体不是 JSON 对象', resolvedEndpoint, httpStatus);
  }

  switch (apiFormat) {
    case 'openai-completions': {
      const choices = root['choices'];
      if (!Array.isArray(choices) || choices.length === 0) {
        throw new LlmHttpError('响应缺少 choices[0]', resolvedEndpoint, httpStatus);
      }
      const choice = asRecord(choices[0]);
      const message = asRecord(choice?.['message']);
      const content = message?.['content'];

      if (typeof content === 'string') {
        if (content.trim().length === 0) {
          throw new LlmHttpError('模型返回内容为空', resolvedEndpoint, httpStatus);
        }
        return content;
      }

      if (Array.isArray(content)) {
        const joined = content
          .map((part) => {
            const partObj = asRecord(part);
            if (partObj === undefined) return undefined;
            const partType = partObj['type'];
            if (partType !== undefined && partType !== 'text') return undefined;
            return partObj['text'];
          })
          .filter((text): text is string => typeof text === 'string')
          .join('\n')
          .trim();
        if (joined.length > 0) return joined;
      }

      throw new LlmHttpError('响应缺少 choices[0].message.content', resolvedEndpoint, httpStatus);
    }

    case 'openai-responses': {
      const outputText = root['output_text'];
      if (typeof outputText === 'string' && outputText.trim().length > 0) {
        return outputText;
      }

      const output = root['output'];
      if (Array.isArray(output)) {
        const texts: string[] = [];
        for (const item of output) {
          const itemRecord = asRecord(item);
          const contentRaw = itemRecord?.['content'];
          if (typeof contentRaw === 'string' && contentRaw.trim().length > 0) {
            texts.push(contentRaw);
            continue;
          }
          if (!Array.isArray(contentRaw)) continue;
          for (const part of contentRaw) {
            const partRecord = asRecord(part);
            if (partRecord === undefined) continue;
            const partType = partRecord['type'];
            if (partType === 'output_text' || partType === 'text') {
              const text = partRecord['text'];
              if (typeof text === 'string' && text.length > 0) {
                texts.push(text);
              }
            }
          }
        }
        const joined = texts.join('\n').trim();
        if (joined.length > 0) return joined;
      }

      if (root['status'] === 'incomplete') {
        const reason = asRecord(root['incomplete_details'])?.['reason'];
        const detail = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : 'incomplete';
        throw new LlmHttpError(
          `模型输出未完成（${detail}），未生成最终正文（若为深度思考模型请增大输出上限或换用轻量模型）`,
          resolvedEndpoint,
          httpStatus,
        );
      }

      throw new LlmHttpError('响应缺少 output_text 或 output[].content[].text', resolvedEndpoint, httpStatus);
    }

    case 'anthropic-messages': {
      const content = root['content'];
      if (Array.isArray(content)) {
        const joined = content
          .map((block) => asRecord(block))
          .filter((block): block is Record<string, unknown> => block !== undefined && block['type'] === 'text')
          .map((block) => block['text'])
          .filter((text): text is string => typeof text === 'string')
          .join('\n')
          .trim();
        if (joined.length > 0) return joined;
      }

      throw new LlmHttpError('响应缺少 content[].text', resolvedEndpoint, httpStatus);
    }
  }
}

function extractUsageFromResponse(body: unknown, apiFormat: LlmApiFormat): LlmTokenUsage {
  const usage = asRecord(asRecord(body)?.['usage']);
  if (usage === undefined) return EMPTY_USAGE;

  switch (apiFormat) {
    case 'openai-completions': {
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
    case 'openai-responses': {
      const promptTokens = readTokenCount(usage['input_tokens']) ?? 0;
      const completionTokens = readTokenCount(usage['output_tokens']) ?? 0;
      const totalTokens = readTokenCount(usage['total_tokens']) ?? promptTokens + completionTokens;
      const details = asRecord(usage['input_tokens_details']);
      const promptCacheHitTokens = readTokenCount(details?.['cached_tokens']) ?? 0;
      return { promptTokens, completionTokens, totalTokens, promptCacheHitTokens };
    }
    case 'anthropic-messages': {
      const promptTokens = readTokenCount(usage['input_tokens']) ?? 0;
      const completionTokens = readTokenCount(usage['output_tokens']) ?? 0;
      const totalTokens = promptTokens + completionTokens;
      const promptCacheHitTokens = readTokenCount(usage['cache_read_input_tokens']) ?? 0;
      return { promptTokens, completionTokens, totalTokens, promptCacheHitTokens };
    }
  }
}

export function extractFinishInfoFromResponse(
  body: unknown,
  apiFormat: LlmApiFormat,
): { readonly finishReason?: string; readonly truncated: boolean } {
  const root = asRecord(body);
  if (root === undefined) return { truncated: false };

  switch (apiFormat) {
    case 'openai-completions': {
      const choices = root['choices'];
      const firstChoice = Array.isArray(choices) && choices.length > 0 ? asRecord(choices[0]) : undefined;
      const rawReason = firstChoice?.['finish_reason'];
      const finishReason = typeof rawReason === 'string' && rawReason.trim().length > 0
        ? rawReason.trim()
        : undefined;
      return {
        ...(finishReason !== undefined ? { finishReason } : {}),
        truncated: finishReason === 'length',
      };
    }
    case 'openai-responses': {
      const status = root['status'];
      if (status === 'incomplete') {
        const rawReason = asRecord(root['incomplete_details'])?.['reason'];
        const finishReason = typeof rawReason === 'string' && rawReason.trim().length > 0
          ? rawReason.trim()
          : 'incomplete';
        return { finishReason, truncated: true };
      }
      if (typeof status === 'string' && status.trim().length > 0) {
        return { finishReason: status.trim(), truncated: false };
      }
      return { truncated: false };
    }
    case 'anthropic-messages': {
      const rawReason = root['stop_reason'];
      const finishReason = typeof rawReason === 'string' && rawReason.trim().length > 0
        ? rawReason.trim()
        : undefined;
      return {
        ...(finishReason !== undefined ? { finishReason } : {}),
        truncated: finishReason === 'max_tokens',
      };
    }
  }
}

function extractErrorDetail(rawText: string): string | undefined {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const root = asRecord(parsed);
    const errObj = asRecord(root?.['error']);
    const msg = errObj?.['message'] ?? root?.['message'];
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg.trim().slice(0, 140);
    }
  } catch {
    // 非 JSON 错误体直接取短文本。
  }
  return trimmed.slice(0, 140);
}

/**
 * 统一向 OpenAI Chat Completions / OpenAI Responses / Anthropic Messages 发起请求并解析文本与 Usage。
 */
export async function callLlmCompletion(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
  const apiFormat = req.apiFormat ?? 'openai-completions';
  const authHeaderMode = req.authHeaderMode ?? defaultAuthHeaderMode(apiFormat);
  const resolvedEndpoint = resolveLlmEndpointUrl(req.baseUrl, apiFormat);
  if (resolvedEndpoint.length === 0) {
    throw new LlmHttpError('baseUrl 不能为空', '');
  }
  if (req.model.trim().length === 0) {
    throw new LlmHttpError('model 不能为空', resolvedEndpoint);
  }

  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = req.fetchImpl ?? globalThis.fetch;
  const headers = buildHeaders(req.apiKey, apiFormat, authHeaderMode);
  const requestBody = buildRequestBody(req, apiFormat);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let httpStatus = 0;
  let parsedBody: unknown;
  try {
    const response = await fetchImpl(resolvedEndpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    httpStatus = response.status;

    if (!response.ok) {
      const rawErr = await response.text().catch(() => '');
      const detail = extractErrorDetail(rawErr);
      const message = detail !== undefined
        ? `LLM 服务返回 HTTP ${response.status}: ${detail}`
        : `LLM 服务返回 HTTP ${response.status}`;
      throw new LlmHttpError(scrubSecretFromText(message, req.apiKey), resolvedEndpoint, response.status);
    }

    const raw = await response.text();
    try {
      parsedBody = JSON.parse(raw);
    } catch {
      throw new LlmHttpError('LLM 响应体不是合法 JSON', resolvedEndpoint, response.status);
    }
  } catch (error) {
    if (error instanceof LlmHttpError) {
      throw error;
    }
    if (isAbortError(error)) {
      throw new LlmHttpError(`LLM 请求超过 ${timeoutMs}ms 超时`, resolvedEndpoint);
    }
    const rawMsg = error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : error instanceof Error
        ? error.name
        : '未知网络错误';
    throw new LlmHttpError(scrubSecretFromText(rawMsg, req.apiKey), resolvedEndpoint);
  } finally {
    clearTimeout(timer);
  }

  const usage = extractUsageFromResponse(parsedBody, apiFormat);
  let text: string;
  try {
    text = extractTextFromResponse(parsedBody, apiFormat, resolvedEndpoint, httpStatus);
  } catch (error) {
    if (
      error instanceof LlmHttpError &&
      error.usage === undefined &&
      (usage.totalTokens > 0 || usage.promptTokens > 0 || usage.completionTokens > 0)
    ) {
      throw new LlmHttpError(error.message, error.resolvedEndpoint, error.httpStatus, usage);
    }
    throw error;
  }
  const finishInfo = extractFinishInfoFromResponse(parsedBody, apiFormat);

  return {
    text,
    resolvedEndpoint,
    httpStatus,
    usage,
    ...(finishInfo.finishReason !== undefined ? { finishReason: finishInfo.finishReason } : {}),
    truncated: finishInfo.truncated,
  };
}

/**
 * 极轻连通性测试：永不抛异常，返回延迟、解析端点、预览或脱敏错误。
 */
export async function testLlmEndpoint(req: TestLlmEndpointRequest): Promise<LlmConnectivityTestResult> {
  const apiFormat = req.apiFormat ?? 'openai-completions';
  const resolvedEndpoint = resolveLlmEndpointUrl(req.baseUrl, apiFormat);
  const model = req.model.trim();
  const startedAt = Date.now();

  try {
    const result = await callLlmCompletion({
      baseUrl: req.baseUrl,
      apiKey: req.apiKey,
      model,
      apiFormat,
      authHeaderMode: req.authHeaderMode,
      systemPrompt: 'You are a connectivity test.',
      userPrompt: 'Reply with OK',
      maxTokens: 256,
      jsonMode: false,
      timeoutMs: req.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
      fetchImpl: req.fetchImpl,
    });

    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      resolvedEndpoint: result.resolvedEndpoint,
      apiFormat,
      model,
      httpStatus: result.httpStatus,
      replyPreview: result.text.trim().slice(0, 120),
      usage: result.usage,
    };
  } catch (error) {
    const httpStatus = error instanceof LlmHttpError ? error.httpStatus : undefined;
    const usage = error instanceof LlmHttpError ? error.usage : undefined;
    const rawMessage = error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : '未知错误';
    const errorMessage = scrubSecretFromText(rawMessage, req.apiKey);

    return {
      ok: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      resolvedEndpoint,
      apiFormat,
      model,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(usage !== undefined ? { usage } : {}),
      errorMessage,
    };
  }
}
