import type { AssistantNoteFact, FactEvent, StopAttribution } from './types.js';

export interface StopAttributionInput {
  readonly facts: readonly FactEvent[];
  readonly isRunning: boolean;
}

const MAX_ERROR_MESSAGE_CHARS = 120;
const MIN_MEANINGFUL_THINKING_CHARS = 5;

const NON_RETRYABLE_ERROR_PATTERN =
  /\b(?:401|403|unauthenticated|authentication\s+expired|invalid\s+api\s+key|permission[_ ]denied|invalid[_ ]argument|context[ _-]length|prompt\s+is\s+too\s+long|maximum\s+context|billing|insufficient[ _](?:quota|balance|funds)|quota\s+exceeded\s+for\s+quota)\b/iu;

const TRANSIENT_RETRYABLE_ERROR_PATTERN =
  /\b(?:eof|unexpected\s+eof|connection\s+reset|broken\s+pipe|econnreset|etimedout|econnrefused|ehostunreach|enetunreach|enotfound|socket\s+hang\s+up|network\s+error|fetch\s+failed|stream\s+(?:reading\s+)?error|rst_stream|goaway|deadline[_ ]exceeded|unavailable|internal\s+error|overloaded|temporarily\s+unavailable|remote\s+agents\s+are\s+busy|rate\s+limit|too\s+many\s+requests|429|500|502|503|504|api\s+error\s*\(attempt)\b/iu;

const NETWORK_DISCONNECT_ERROR_PATTERN =
  /\b(?:eof|unexpected\s+eof|connection\s+reset|broken\s+pipe|econnreset|etimedout|econnrefused|ehostunreach|enetunreach|enotfound|socket\s+hang\s+up|network|fetch\s+failed|stream\s+(?:reading\s+)?error|rst_stream|goaway|deadline[_ ]exceeded|unavailable|502|503|504)\b/iu;

/** Returns true when an error message indicates a transient error suitable for automatic retry. */
export function isTransientRetryableError(rawError: string | undefined): boolean {
  if (rawError === undefined) {
    return false;
  }
  const trimmed = rawError.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (NON_RETRYABLE_ERROR_PATTERN.test(trimmed)) {
    return false;
  }
  return TRANSIENT_RETRYABLE_ERROR_PATTERN.test(trimmed);
}

/** Returns true when an error message indicates a network or stream disconnect rather than a permanent auth/request error. */
export function isNetworkDisconnectError(rawError: string | undefined): boolean {
  if (rawError === undefined) {
    return false;
  }
  const trimmed = rawError.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (NON_RETRYABLE_ERROR_PATTERN.test(trimmed)) {
    return false;
  }
  return NETWORK_DISCONNECT_ERROR_PATTERN.test(trimmed);
}

function shortModelName(model: string | undefined): string | undefined {
  if (model === undefined) {
    return undefined;
  }
  const trimmed = model.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const slashIndex = trimmed.lastIndexOf('/');
  if (slashIndex >= 0 && slashIndex < trimmed.length - 1) {
    return trimmed.slice(slashIndex + 1);
  }
  return trimmed;
}

function formatContextTokens(totalTokens: number | undefined): string | undefined {
  if (totalTokens === undefined || !Number.isFinite(totalTokens) || totalTokens <= 0) {
    return undefined;
  }
  if (totalTokens >= 1000) {
    return `${Math.round(totalTokens / 1000)}K 上下文`;
  }
  return `${Math.round(totalTokens)} 上下文`;
}

function collapseAndClip(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function unwrapErrorMessage(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let extracted = trimmed;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: unknown };
        message?: unknown;
      };
      const nested =
        typeof parsed?.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed?.message === 'string'
            ? parsed.message
            : undefined;
      if (nested !== undefined && nested.trim().length > 0) {
        extracted = nested;
      }
    } catch {
      const match = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(trimmed);
      if (match?.[1] !== undefined && match[1].trim().length > 0) {
        extracted = match[1].replace(/\\"/g, '"').replace(/\\n/g, ' ');
      }
    }
  }
  const cleaned = collapseAndClip(extracted, MAX_ERROR_MESSAGE_CHARS);
  return cleaned.length > 0 ? cleaned : undefined;
}

function buildMetaParen(model: string | undefined, totalTokens: number | undefined): string {
  const parts = [shortModelName(model), formatContextTokens(totalTokens)].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  return parts.length > 0 ? `（${parts.join(' · ')}）` : '';
}

function baseAttributionFields(
  note: AssistantNoteFact,
  errorMessage?: string,
): Pick<
  StopAttribution,
  'model' | 'provider' | 'stopReason' | 'outputTokens' | 'totalTokens' | 'errorMessage'
> {
  const model = note.model?.trim();
  const provider = note.provider?.trim();
  return {
    ...(model !== undefined && model.length > 0 ? { model } : {}),
    ...(provider !== undefined && provider.length > 0 ? { provider } : {}),
    ...(note.stopReason !== undefined ? { stopReason: note.stopReason } : {}),
    ...(note.outputTokens !== undefined ? { outputTokens: note.outputTokens } : {}),
    ...(note.totalTokens !== undefined ? { totalTokens: note.totalTokens } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

/**
 * Pure 0-token deterministic attribution for abnormal or silent agent stops.
 * Distinguishes LLM failures/early-stops from intentional user aborts.
 */
export function evaluateStopAttribution(
  input: StopAttributionInput,
): StopAttribution | undefined {
  if (input.isRunning) {
    return undefined;
  }

  let lastNoteIndex = -1;
  let lastNote: AssistantNoteFact | undefined;
  for (let index = input.facts.length - 1; index >= 0; index -= 1) {
    const fact = input.facts[index];
    if (fact !== undefined && fact.kind === 'assistant_note') {
      lastNoteIndex = index;
      lastNote = fact;
      break;
    }
  }
  if (lastNote === undefined) {
    return undefined;
  }

  for (let index = lastNoteIndex + 1; index < input.facts.length; index += 1) {
    const kind = input.facts[index]?.kind;
    if (
      kind === 'action_started' ||
      kind === 'action_finished' ||
      kind === 'plan_updated' ||
      kind === 'user_prompt'
    ) {
      return undefined;
    }
  }

  const stopReason = lastNote.stopReason?.trim().toLowerCase();
  if (stopReason === undefined || stopReason.length === 0) {
    return undefined;
  }

  if (stopReason === 'error') {
    const cleanErr = unwrapErrorMessage(lastNote.errorMessage);
    const rawErrorForClassify = cleanErr ?? lastNote.errorMessage;
    const retryable = isTransientRetryableError(rawErrorForClassify);
    const isNet = isNetworkDisconnectError(rawErrorForClassify);
    const modelLabel = shortModelName(lastNote.model);
    const modelParen = modelLabel !== undefined ? `（${modelLabel}）` : '';
    const label = isNet ? '网络波动中断' : 'LLM 接口报错';
    const reason = isNet
      ? cleanErr !== undefined
        ? `网络或流连接中断${modelParen}：${cleanErr}`
        : `网络或流连接中断${modelParen}`
      : cleanErr !== undefined
        ? `LLM 接口报错${modelParen}：${cleanErr}`
        : `LLM 接口返回错误导致中断${modelParen}`;
    const resumePrompt = isNet
      ? cleanErr !== undefined
        ? `刚才网络或流连接中断（${cleanErr}），请从刚才停下的位置继续。`
        : '刚才网络或流连接中断，请从刚才停下的位置继续。'
      : cleanErr !== undefined
        ? `刚才 LLM 接口报错（${cleanErr}）导致中断，请从刚才停下的位置继续。`
        : '刚才 LLM 接口报错导致中断，请从刚才停下的位置继续。';
    return {
      kind: 'llm_api_error',
      blame: 'llm',
      severity: 'red',
      label,
      reason,
      resumePrompt,
      retryable,
      ...baseAttributionFields(lastNote, cleanErr),
    };
  }

  if (stopReason === 'length') {
    const metaParen = buildMetaParen(lastNote.model, lastNote.totalTokens);
    return {
      kind: 'llm_max_tokens',
      blame: 'llm',
      severity: 'amber',
      label: 'LLM 输出截断',
      reason: `LLM 触达单次输出上限被截断${metaParen}`,
      resumePrompt: '刚才模型输出触达长度上限被截断，请接着中断处继续完成。',
      ...baseAttributionFields(lastNote),
    };
  }

  if (stopReason === 'aborted') {
    return {
      kind: 'user_aborted',
      blame: 'user',
      severity: 'amber',
      label: '主动中断',
      reason: '任务已手动中止（非 LLM 报错）',
      resumePrompt: '刚才任务被手动中止，请接着上一步未完成的工作继续。',
      ...baseAttributionFields(lastNote),
    };
  }

  if (stopReason === 'stop' || stopReason === 'end_turn') {
    if (lastNote.text.trim().length > 0) {
      return undefined;
    }
    if ((lastNote.toolCallCount ?? 0) !== 0) {
      return undefined;
    }
    const hasTelemetry =
      lastNote.toolCallCount === 0 ||
      lastNote.outputTokens !== undefined ||
      lastNote.thinkingLength !== undefined;
    if (!hasTelemetry) {
      return undefined;
    }

    const afterTool = input.facts
      .slice(0, lastNoteIndex)
      .some((fact) => fact.kind === 'action_finished');
    const metaParen = buildMetaParen(lastNote.model, lastNote.totalTokens);
    const thinkingLength = lastNote.thinkingLength ?? 0;

    if (thinkingLength > MIN_MEANINGFUL_THINKING_CHARS) {
      return {
        kind: 'llm_thinking_only_stop',
        blame: 'llm',
        severity: 'amber',
        label: 'LLM 思考后空回',
        reason: `LLM 思考 ${thinkingLength} 字后未输出正文或工具调用即早停${metaParen}，非 Agent 故障`,
        resumePrompt: afterTool
          ? '刚才模型在工具返回后只思考未输出就提前停机，请直接基于上一步工具结果继续执行。'
          : '刚才模型只思考未输出正文就提前停机，请继续完成当前任务。',
        ...baseAttributionFields(lastNote),
      };
    }

    const outPart =
      lastNote.outputTokens !== undefined ? `${lastNote.outputTokens} tok ` : '';
    const reason =
      lastNote.outputTokens !== undefined
        ? `LLM 仅吐 ${outPart}空响应便提前停机${metaParen}，非 Agent 故障`
        : `LLM 返回空响应便提前停机${metaParen}，非 Agent 故障`;
    return {
      kind: 'llm_empty_stop',
      blame: 'llm',
      severity: 'amber',
      label: 'LLM 空回早停',
      reason,
      resumePrompt: afterTool
        ? '刚才模型在工具返回后返回空响应提前停机，请基于上一步工具结果继续执行。'
        : '刚才模型返回空响应提前停机，请继续完成当前任务。',
      ...baseAttributionFields(lastNote),
    };
  }

  return undefined;
}
