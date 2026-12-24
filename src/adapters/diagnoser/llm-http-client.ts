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
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

export interface LlmStreamRequest extends LlmCompletionRequest {
  readonly onDelta?: (delta: string) => void;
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

export interface LlmHttpErrorFlags {
  readonly isCancelled?: boolean;
  readonly isTimeout?: boolean;
}

export class LlmHttpError extends Error {
  readonly httpStatus?: number;
  readonly resolvedEndpoint: string;
  readonly usage?: LlmTokenUsage;
  readonly isCancelled?: boolean;
  readonly isTimeout?: boolean;

  constructor(
    message: string,
    resolvedEndpoint: string,
    httpStatus?: number,
    usage?: LlmTokenUsage,
    flags?: LlmHttpErrorFlags,
  ) {
    super(message);
    this.name = 'LlmHttpError';
    this.resolvedEndpoint = resolvedEndpoint;
    this.httpStatus = httpStatus;
    this.usage = usage;
    if (flags?.isCancelled !== undefined) {
      this.isCancelled = flags.isCancelled;
    }
    if (flags?.isTimeout !== undefined) {
      this.isTimeout = flags.isTimeout;
    }
  }
}

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_STREAM_TIMEOUT_MS = 20_000;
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

interface CombinedAbortControl {
  readonly controller: AbortController;
  readonly didTimeout: () => boolean;
  readonly didCancel: () => boolean;
  readonly cleanup: () => void;
}

function createCombinedAbortControl(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): CombinedAbortControl {
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = (): void => {
    if (!controller.signal.aborted) {
      cancelled = true;
      controller.abort(externalSignal?.reason);
    }
  };

  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      cancelled = true;
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (!cancelled) {
    timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        timedOut = true;
        controller.abort(new DOMException(`Timeout after ${timeoutMs}ms`, 'TimeoutError'));
      }
    }, timeoutMs);
  }

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    controller,
    didTimeout: () => timedOut,
    didCancel: () => cancelled,
    cleanup,
  };
}

function toAbortLlmError(
  error: unknown,
  resolvedEndpoint: string,
  timeoutMs: number,
  apiKey: string,
  combined: CombinedAbortControl,
  externalSignal?: AbortSignal,
): LlmHttpError | undefined {
  if (combined.didCancel()) {
    return new LlmHttpError('LLM 请求已取消', resolvedEndpoint, undefined, undefined, {
      isCancelled: true,
    });
  }
  if (combined.didTimeout()) {
    return new LlmHttpError(
      scrubSecretFromText(`LLM 请求超过 ${timeoutMs}ms 超时`, apiKey),
      resolvedEndpoint,
      undefined,
      undefined,
      { isTimeout: true },
    );
  }
  if (isAbortError(error)) {
    if (externalSignal?.aborted) {
      return new LlmHttpError('LLM 请求已取消', resolvedEndpoint, undefined, undefined, {
        isCancelled: true,
      });
    }
    return new LlmHttpError(
      scrubSecretFromText(`LLM 请求超过 ${timeoutMs}ms 超时`, apiKey),
      resolvedEndpoint,
      undefined,
      undefined,
      { isTimeout: true },
    );
  }
  return undefined;
}

function buildHeaders(
  apiKey: string,
  apiFormat: LlmApiFormat,
  authHeaderMode: LlmAuthHeaderMode,
  accept = 'application/json',
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept,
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

function buildRequestBody(
  req: LlmCompletionRequest,
  apiFormat: LlmApiFormat,
  stream = false,
): Record<string, unknown> {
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
        ...(stream ? { stream: true } : {}),
      };
    }
    case 'openai-responses': {
      return {
        model,
        instructions: req.systemPrompt,
        input: req.userPrompt,
        ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
        ...(stream ? { stream: true } : {}),
      };
    }
    case 'anthropic-messages': {
      return {
        model,
        max_tokens: req.maxTokens ?? 2048,
        system: req.systemPrompt,
        messages: [{ role: 'user', content: req.userPrompt }],
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(stream ? { stream: true } : {}),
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

  const combined = createCombinedAbortControl(req.signal, timeoutMs);
  if (combined.didCancel()) {
    combined.cleanup();
    throw new LlmHttpError('LLM 请求已取消', resolvedEndpoint, undefined, undefined, {
      isCancelled: true,
    });
  }

  let httpStatus = 0;
  let parsedBody: unknown;
  try {
    const response = await fetchImpl(resolvedEndpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: combined.controller.signal,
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
    const abortErr = toAbortLlmError(
      error,
      resolvedEndpoint,
      timeoutMs,
      req.apiKey,
      combined,
      req.signal,
    );
    if (abortErr !== undefined) {
      throw abortErr;
    }
    const rawMsg = error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : error instanceof Error
        ? error.name
        : '未知网络错误';
    throw new LlmHttpError(scrubSecretFromText(rawMsg, req.apiKey), resolvedEndpoint);
  } finally {
    combined.cleanup();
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

interface MutableStreamState {
  text: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptCacheHitTokens: number;
  hasUsage: boolean;
  finishReason?: string;
  truncated: boolean;
  done: boolean;
}

function buildUsageFromState(state: MutableStreamState, apiFormat: LlmApiFormat): LlmTokenUsage {
  if (!state.hasUsage) return EMPTY_USAGE;
  const totalTokens =
    apiFormat === 'anthropic-messages'
      ? state.promptTokens + state.completionTokens
      : state.totalTokens > 0
        ? state.totalTokens
        : state.promptTokens + state.completionTokens;
  return {
    promptTokens: state.promptTokens,
    completionTokens: state.completionTokens,
    totalTokens,
    promptCacheHitTokens: state.promptCacheHitTokens,
  };
}

function extractTextContent(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content.length > 0 ? content : undefined;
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
      .filter((part): part is string => typeof part === 'string')
      .join('');
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

function extractStreamErrorMessage(root: Record<string, unknown>): string | undefined {
  const nestedError = asRecord(root['error']);
  const respError = asRecord(asRecord(root['response'])?.['error']);
  const candidate = nestedError?.['message'] ?? respError?.['message'] ?? root['message'];
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim().slice(0, 140);
  }
  if (typeof root['error'] === 'string' && root['error'].trim().length > 0) {
    return root['error'].trim().slice(0, 140);
  }
  return undefined;
}

function isCompleteSseDataBlock(data: string): boolean {
  const trimmed = data.trim();
  if (trimmed === '[DONE]') return true;
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function looksLikeSseStart(text: string): 'sse' | 'json' | 'pending' {
  const trimmed = text.trimStart();
  if (trimmed.length === 0) return 'pending';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
  if (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('event:') ||
    trimmed.startsWith('id:') ||
    trimmed.startsWith('retry:') ||
    trimmed.startsWith(':')
  ) {
    return 'sse';
  }
  if (trimmed.includes('\n')) return 'sse';
  if (trimmed.length < 6 && ('data:'.startsWith(trimmed) || 'event:'.startsWith(trimmed))) {
    return 'pending';
  }
  return 'sse';
}

function applySseEvent(
  eventName: string | undefined,
  rawData: string,
  apiFormat: LlmApiFormat,
  state: MutableStreamState,
  emitDelta: (delta: string) => void,
  resolvedEndpoint: string,
  httpStatus: number,
  apiKey: string,
): void {
  const trimmed = rawData.trim();
  if (trimmed.length === 0) return;
  if (trimmed === '[DONE]') {
    state.done = true;
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const root = asRecord(parsed);
  if (root === undefined) return;

  const eventType = typeof root['type'] === 'string' ? root['type'] : eventName;

  if (eventType === 'error' || eventName === 'error') {
    const errMsg = extractStreamErrorMessage(root) ?? '流式响应返回错误';
    throw new LlmHttpError(
      scrubSecretFromText(`LLM 流式错误: ${errMsg}`, apiKey),
      resolvedEndpoint,
      httpStatus,
      state.hasUsage ? buildUsageFromState(state, apiFormat) : undefined,
    );
  }

  switch (apiFormat) {
    case 'openai-completions': {
      if (asRecord(root['usage']) !== undefined) {
        const usage = extractUsageFromResponse(root, 'openai-completions');
        state.promptTokens = usage.promptTokens;
        state.completionTokens = usage.completionTokens;
        state.totalTokens = usage.totalTokens;
        state.promptCacheHitTokens = usage.promptCacheHitTokens;
        state.hasUsage = true;
      }

      const errMsg =
        root['error'] !== undefined ? extractStreamErrorMessage(root) : undefined;
      if (errMsg !== undefined) {
        throw new LlmHttpError(
          scrubSecretFromText(`LLM 流式错误: ${errMsg}`, apiKey),
          resolvedEndpoint,
          httpStatus,
          state.hasUsage ? buildUsageFromState(state, apiFormat) : undefined,
        );
      }

      const choices = root['choices'];
      if (Array.isArray(choices) && choices.length > 0) {
        const choice = asRecord(choices[0]);
        const deltaObj = asRecord(choice?.['delta']);
        const messageObj = asRecord(choice?.['message']);
        const deltaText =
          extractTextContent(deltaObj?.['content']) ??
          extractTextContent(messageObj?.['content']);
        if (deltaText !== undefined) {
          emitDelta(deltaText);
        }

        const rawReason = choice?.['finish_reason'];
        if (typeof rawReason === 'string' && rawReason.trim().length > 0) {
          state.finishReason = rawReason.trim();
          state.truncated = state.finishReason === 'length';
        }
      }
      break;
    }

    case 'openai-responses': {
      if (eventType === 'response.output_text.delta') {
        const delta = root['delta'];
        if (typeof delta === 'string' && delta.length > 0) {
          emitDelta(delta);
        }
        return;
      }

      if (eventType === 'response.output_text.done') {
        if (state.text.length === 0 && typeof root['text'] === 'string' && root['text'].length > 0) {
          emitDelta(root['text']);
        }
        return;
      }

      if (eventType === 'response.failed') {
        const errMsg = extractStreamErrorMessage(root) ?? 'response.failed';
        throw new LlmHttpError(
          scrubSecretFromText(`LLM 流式错误: ${errMsg}`, apiKey),
          resolvedEndpoint,
          httpStatus,
          state.hasUsage ? buildUsageFromState(state, apiFormat) : undefined,
        );
      }

      if (eventType === 'response.completed' || eventType === 'response.incomplete') {
        const respObj = asRecord(root['response']) ?? root;
        if (asRecord(respObj['usage']) !== undefined) {
          const usage = extractUsageFromResponse(respObj, 'openai-responses');
          state.promptTokens = usage.promptTokens;
          state.completionTokens = usage.completionTokens;
          state.totalTokens = usage.totalTokens;
          state.promptCacheHitTokens = usage.promptCacheHitTokens;
          state.hasUsage = true;
        }
        const finishInfo = extractFinishInfoFromResponse(respObj, 'openai-responses');
        if (finishInfo.finishReason !== undefined) {
          state.finishReason = finishInfo.finishReason;
        }
        state.truncated = finishInfo.truncated;
        if (state.text.length === 0) {
          try {
            const fallbackText = extractTextFromResponse(
              respObj,
              'openai-responses',
              resolvedEndpoint,
              httpStatus,
            );
            if (fallbackText.length > 0) {
              emitDelta(fallbackText);
            }
          } catch {
            // 若最终确实无文本，统一在流结束后抛错。
          }
        }
        state.done = true;
      }
      break;
    }

    case 'anthropic-messages': {
      if (eventType === 'message_start') {
        const msgUsage = asRecord(asRecord(root['message'])?.['usage']);
        if (msgUsage !== undefined) {
          const inputTokens = readTokenCount(msgUsage['input_tokens']);
          const cacheRead = readTokenCount(msgUsage['cache_read_input_tokens']);
          const outputTokens = readTokenCount(msgUsage['output_tokens']);
          if (inputTokens !== undefined) state.promptTokens = inputTokens;
          if (cacheRead !== undefined) state.promptCacheHitTokens = cacheRead;
          if (outputTokens !== undefined) state.completionTokens = outputTokens;
          state.hasUsage = true;
        }
        return;
      }

      if (eventType === 'content_block_delta') {
        const deltaObj = asRecord(root['delta']);
        const deltaType = deltaObj?.['type'];
        if (
          (deltaType === 'text_delta' || deltaType === undefined) &&
          typeof deltaObj?.['text'] === 'string' &&
          deltaObj['text'].length > 0
        ) {
          emitDelta(deltaObj['text']);
        }
        return;
      }

      if (eventType === 'message_delta') {
        const deltaObj = asRecord(root['delta']);
        const stopReason = deltaObj?.['stop_reason'];
        if (typeof stopReason === 'string' && stopReason.trim().length > 0) {
          state.finishReason = stopReason.trim();
          state.truncated = state.finishReason === 'max_tokens';
        }
        const deltaUsage = asRecord(root['usage']);
        if (deltaUsage !== undefined) {
          const outputTokens = readTokenCount(deltaUsage['output_tokens']);
          const inputTokens = readTokenCount(deltaUsage['input_tokens']);
          const cacheRead = readTokenCount(deltaUsage['cache_read_input_tokens']);
          if (outputTokens !== undefined) state.completionTokens = outputTokens;
          if (inputTokens !== undefined) state.promptTokens = inputTokens;
          if (cacheRead !== undefined) state.promptCacheHitTokens = cacheRead;
          state.hasUsage = true;
        }
        return;
      }

      if (eventType === 'message_stop') {
        state.done = true;
      }
      break;
    }
  }
}

function finalizeJsonFallback(
  rawText: string,
  apiFormat: LlmApiFormat,
  resolvedEndpoint: string,
  httpStatus: number,
  onDelta?: (delta: string) => void,
): LlmCompletionResponse {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    throw new LlmHttpError('LLM 响应体不是合法 JSON', resolvedEndpoint, httpStatus);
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

  onDelta?.(text);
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
 * 统一向 OpenAI Chat Completions / OpenAI Responses / Anthropic Messages 发起流式请求（stream: true）。
 * 支持 SSE 增量回调，也兼容忽略 stream: true 直接返回 application/json 的服务端。
 */
export async function callLlmCompletionStream(
  req: LlmStreamRequest,
): Promise<LlmCompletionResponse> {
  const apiFormat = req.apiFormat ?? 'openai-completions';
  const authHeaderMode = req.authHeaderMode ?? defaultAuthHeaderMode(apiFormat);
  const resolvedEndpoint = resolveLlmEndpointUrl(req.baseUrl, apiFormat);
  if (resolvedEndpoint.length === 0) {
    throw new LlmHttpError('baseUrl 不能为空', '');
  }
  if (req.model.trim().length === 0) {
    throw new LlmHttpError('model 不能为空', resolvedEndpoint);
  }

  const timeoutMs = req.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
  const fetchImpl = req.fetchImpl ?? globalThis.fetch;
  const headers = buildHeaders(
    req.apiKey,
    apiFormat,
    authHeaderMode,
    'text/event-stream, application/json',
  );
  const requestBody = buildRequestBody(req, apiFormat, true);

  const combined = createCombinedAbortControl(req.signal, timeoutMs);
  if (combined.didCancel()) {
    combined.cleanup();
    throw new LlmHttpError('LLM 请求已取消', resolvedEndpoint, undefined, undefined, {
      isCancelled: true,
    });
  }

  let httpStatus = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let onAbortCancelReader: (() => void) | undefined;

  try {
    const response = await fetchImpl(resolvedEndpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: combined.controller.signal,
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

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const explicitlySse = contentType.includes('text/event-stream');
    const explicitlyJson = contentType.includes('application/json');

    if (explicitlyJson || response.body === null) {
      const raw = await response.text();
      return finalizeJsonFallback(raw, apiFormat, resolvedEndpoint, httpStatus, req.onDelta);
    }

    reader = response.body.getReader();
    const activeReader = reader;
    onAbortCancelReader = (): void => {
      void activeReader.cancel().catch(() => undefined);
    };
    if (combined.controller.signal.aborted) {
      onAbortCancelReader();
    } else {
      combined.controller.signal.addEventListener('abort', onAbortCancelReader, { once: true });
    }

    const decoder = new TextDecoder('utf-8');
    const state: MutableStreamState = {
      text: '',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptCacheHitTokens: 0,
      hasUsage: false,
      truncated: false,
      done: false,
    };

    const emitDelta = (delta: string): void => {
      state.text += delta;
      req.onDelta?.(delta);
    };

    let mode: 'sse' | 'json' | 'pending' = explicitlySse ? 'sse' : 'pending';
    let rawBuffer = '';
    let lineBuffer = '';
    let currentEvent: string | undefined;
    let dataLines: string[] = [];

    const dispatchEvent = (): void => {
      if (dataLines.length === 0) {
        currentEvent = undefined;
        return;
      }
      const data = dataLines.join('\n');
      const eventName = currentEvent;
      currentEvent = undefined;
      dataLines = [];
      applySseEvent(
        eventName,
        data,
        apiFormat,
        state,
        emitDelta,
        resolvedEndpoint,
        httpStatus,
        req.apiKey,
      );
    };

    const processLine = (rawLine: string): void => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '') {
        dispatchEvent();
        return;
      }
      if (line.startsWith(':')) return;
      if (line.startsWith('event:')) {
        if (dataLines.length > 0 && isCompleteSseDataBlock(dataLines.join('\n'))) {
          dispatchEvent();
        }
        const value = line.slice(6);
        currentEvent = (value.startsWith(' ') ? value.slice(1) : value).trim();
        return;
      }
      if (line.startsWith('data:')) {
        if (dataLines.length > 0 && isCompleteSseDataBlock(dataLines.join('\n'))) {
          dispatchEvent();
        }
        const value = line.slice(5);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    };

    const feedSseText = (chunk: string): void => {
      lineBuffer += chunk;
      let newlineIdx = lineBuffer.indexOf('\n');
      while (newlineIdx >= 0 && !state.done) {
        const line = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = lineBuffer.indexOf('\n');
      }
    };

    while (!state.done) {
      if (combined.controller.signal.aborted) {
        const abortErr = toAbortLlmError(
          combined.controller.signal.reason,
          resolvedEndpoint,
          timeoutMs,
          req.apiKey,
          combined,
          req.signal,
        );
        throw abortErr ?? new LlmHttpError('LLM 请求已取消', resolvedEndpoint, undefined, undefined, { isCancelled: true });
      }

      const { value, done } = await activeReader.read();
      if (combined.controller.signal.aborted) {
        const abortErr = toAbortLlmError(
          combined.controller.signal.reason,
          resolvedEndpoint,
          timeoutMs,
          req.apiKey,
          combined,
          req.signal,
        );
        throw abortErr ?? new LlmHttpError('LLM 请求已取消', resolvedEndpoint, undefined, undefined, { isCancelled: true });
      }

      const decoded = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (decoded.length > 0) {
        if (mode === 'pending') {
          rawBuffer += decoded;
          const detected = looksLikeSseStart(rawBuffer);
          if (detected === 'sse') {
            mode = 'sse';
            feedSseText(rawBuffer);
            rawBuffer = '';
          } else if (detected === 'json') {
            mode = 'json';
          }
        } else if (mode === 'json') {
          rawBuffer += decoded;
        } else {
          feedSseText(decoded);
        }
      }

      if (done) break;
    }

    if (mode === 'json') {
      return finalizeJsonFallback(rawBuffer, apiFormat, resolvedEndpoint, httpStatus, req.onDelta);
    }

    if (mode === 'pending') {
      const trimmed = rawBuffer.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return finalizeJsonFallback(rawBuffer, apiFormat, resolvedEndpoint, httpStatus, req.onDelta);
      }
      if (rawBuffer.length > 0) {
        feedSseText(rawBuffer);
        rawBuffer = '';
      }
    }

    if (!state.done) {
      if (lineBuffer.length > 0) {
        const tail = lineBuffer;
        lineBuffer = '';
        processLine(tail);
      }
      if (!state.done && dataLines.length > 0) {
        dispatchEvent();
      }
    }

    const usage = buildUsageFromState(state, apiFormat);
    if (state.text.length === 0) {
      throw new LlmHttpError(
        '模型流式返回内容为空',
        resolvedEndpoint,
        httpStatus,
        state.hasUsage ? usage : undefined,
      );
    }

    return {
      text: state.text,
      resolvedEndpoint,
      httpStatus,
      usage,
      ...(state.finishReason !== undefined ? { finishReason: state.finishReason } : {}),
      truncated: state.truncated,
    };
  } catch (error) {
    if (error instanceof LlmHttpError) {
      throw error;
    }
    const abortErr = toAbortLlmError(
      error,
      resolvedEndpoint,
      timeoutMs,
      req.apiKey,
      combined,
      req.signal,
    );
    if (abortErr !== undefined) {
      throw abortErr;
    }
    const rawMsg = error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : error instanceof Error
        ? error.name
        : '未知网络错误';
    throw new LlmHttpError(scrubSecretFromText(rawMsg, req.apiKey), resolvedEndpoint);
  } finally {
    if (onAbortCancelReader !== undefined) {
      combined.controller.signal.removeEventListener('abort', onAbortCancelReader);
    }
    if (reader !== undefined) {
      try {
        reader.releaseLock();
      } catch {
        // ignore release errors after cancellation
      }
    }
    combined.cleanup();
  }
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
