import { isSyntheticKeepaliveFact } from './cache-warmth.js';
import type {
  ActionStartedFact,
  AssistantNoteFact,
  DeliveryReceipt,
  FactEvent,
  StopAttribution,
} from './types.js';

export interface StopAttributionInput {
  readonly facts: readonly FactEvent[];
  readonly isRunning: boolean;
  readonly deliveryReceipt?: DeliveryReceipt;
}

const MAX_ERROR_MESSAGE_CHARS = 120;
const MIN_MEANINGFUL_THINKING_CHARS = 5;

const NON_RETRYABLE_ERROR_PATTERN =
  /\b(?:401|403|unauthenticated|authentication\s+expired|invalid\s+api\s+key|permission[_ ]denied|invalid[_ ]argument|context[ _-]length|prompt\s+is\s+too\s+long|maximum\s+context|billing|insufficient[ _](?:quota|balance|funds)|quota\s+exceeded\s+for\s+quota)\b/iu;

const TRANSIENT_RETRYABLE_ERROR_PATTERN =
  /\b(?:eof|unexpected\s+eof|connection\s+reset|broken\s+pipe|econnreset|etimedout|econnrefused|ehostunreach|enetunreach|enotfound|socket\s+hang\s+up|network\s+error|fetch\s+failed|stream\s+(?:reading\s+)?error|rst_stream|goaway|deadline[_ ]exceeded|unavailable|internal\s+error|overloaded|temporarily\s+unavailable|remote\s+agents\s+are\s+busy|rate\s+limit|too\s+many\s+requests|429|500|502|503|504|api\s+error\s*\(attempt)\b/iu;

const NETWORK_DISCONNECT_ERROR_PATTERN =
  /\b(?:eof|unexpected\s+eof|connection\s+reset|broken\s+pipe|econnreset|etimedout|econnrefused|ehostunreach|enetunreach|enotfound|socket\s+hang\s+up|network|fetch\s+failed|stream\s+(?:reading\s+)?error|rst_stream|goaway|deadline[_ ]exceeded|unavailable|502|503|504)\b/iu;

const MAX_IRREVERSIBLE_CMD_CHARS = 80;

const IRREVERSIBLE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bgit\s+push\b/iu,
  /\bmcak\s+release\b/iu,
  /\bgh\s+release\s+create\b/iu,
  /\b(?:npm|pnpm|yarn|bun)\s+publish\b/iu,
  /\bcargo\s+publish\b/iu,
  /\bdocker\s+push\b/iu,
  /\bkubectl\s+(?:apply|delete|rollout)\b/iu,
  /\bterraform\s+(?:apply|destroy)\b/iu,
  /\bvercel\s+--prod\b/iu,
];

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

function matchIrreversibleSegment(command: string): string | undefined {
  const segments = command.split(/\s*(?:&&|;|\|\||\n)\s*/u);
  let matched: string | undefined;
  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (segment.length === 0) {
      continue;
    }
    if (/(?:^|\s)--dry-run(?:=|\s|$)/iu.test(segment)) {
      continue;
    }
    if (/\bgit\s+push\b/iu.test(segment) && /(?:^|\s)-n(?:\s|$)/u.test(segment)) {
      continue;
    }
    if (IRREVERSIBLE_COMMAND_PATTERNS.some((pattern) => pattern.test(segment))) {
      matched = collapseAndClip(segment, MAX_IRREVERSIBLE_CMD_CHARS);
    }
  }
  return matched;
}

function isShellCommandStarted(fact: ActionStartedFact): boolean {
  if (
    fact.subagentName !== undefined ||
    fact.subagentTask !== undefined ||
    fact.tool.trim().toLowerCase() === 'subagent'
  ) {
    return false;
  }
  if (fact.category === 'inspect') {
    return false;
  }
  return fact.command !== undefined && fact.command.trim().length > 0;
}

/**
 * Find the last succeeded irreversible release/publish/push/deploy command
 * strictly before `beforeIndex` in the turn fact ledger.
 */
export function findLastSucceededIrreversibleCommand(
  facts: readonly FactEvent[],
  beforeIndex: number,
): string | undefined {
  const limit = Math.min(beforeIndex, facts.length);
  if (limit <= 0) {
    return undefined;
  }
  const startedByCallId = new Map<string, ActionStartedFact>();
  let lastSucceeded: string | undefined;
  for (let index = 0; index < limit; index += 1) {
    const fact = facts[index];
    if (fact === undefined) {
      continue;
    }
    if (fact.kind === 'action_started') {
      if (isShellCommandStarted(fact)) {
        startedByCallId.set(fact.callId, fact);
      }
      continue;
    }
    if (fact.kind === 'action_finished') {
      const started = startedByCallId.get(fact.callId);
      if (started === undefined || fact.isError) {
        continue;
      }
      const exitCode = (fact as { readonly exitCode?: unknown }).exitCode;
      if (typeof exitCode === 'number' && exitCode !== 0) {
        continue;
      }
      const matched = matchIrreversibleSegment(started.command ?? '');
      if (matched !== undefined) {
        lastSucceeded = matched;
      }
    }
  }
  return lastSucceeded;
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
    if (fact !== undefined && fact.kind === 'assistant_note' && !isSyntheticKeepaliveFact(fact)) {
      lastNoteIndex = index;
      lastNote = fact;
      break;
    }
  }
  if (lastNote === undefined) {
    return undefined;
  }

  for (let index = lastNoteIndex + 1; index < input.facts.length; index += 1) {
    const fact = input.facts[index];
    if (fact === undefined || isSyntheticKeepaliveFact(fact)) {
      continue;
    }
    const kind = fact.kind;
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

    if (isNet) {
      const irreversibleCommand = findLastSucceededIrreversibleCommand(
        input.facts,
        lastNoteIndex,
      );
      const verifiedPass = input.deliveryReceipt?.verdict === 'verified_pass';
      const completedBeforeStop = irreversibleCommand !== undefined || verifiedPass;
      if (completedBeforeStop) {
        const label =
          irreversibleCommand !== undefined
            ? '输出提前中断（改动已保存）'
            : '网络波动（改动已通过校验）';
        const errSuffix = cleanErr !== undefined ? `：${cleanErr}` : '';
        const reason =
          irreversibleCommand !== undefined
            ? `已执行完成 \`${irreversibleCommand}\`，仅收尾回复时网络中断${modelParen}${errSuffix}`
            : `本轮改动已实测通过，仅收尾回复时网络中断${modelParen}${errSuffix}`;
        const errDetail = cleanErr ?? '连接断开';
        const resumePrompt =
          irreversibleCommand !== undefined
            ? `刚才收尾时网络波动中断（${errDetail}），但 \`${irreversibleCommand}\` 已执行完成。请先核对当前结果并补全总结，切勿重复执行已完成的推送/发版等不可逆操作。`
            : `刚才收尾时网络波动中断（${errDetail}），但本轮改动已通过校验。请先核对结果并补全最终总结，无需从头重做。`;
        return {
          kind: 'llm_api_error',
          blame: 'llm',
          severity: 'amber',
          label,
          reason,
          resumePrompt,
          retryable: false,
          completedBeforeStop: true,
          ...(irreversibleCommand !== undefined ? { irreversibleCommand } : {}),
          ...baseAttributionFields(lastNote, cleanErr),
        };
      }
    }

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
    if (lastNote.contentRedacted === true) {
      return undefined;
    }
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
        label: '模型未执行动作提前结束',
        reason: `LLM 思考 ${thinkingLength} 字后未输出正文或工具调用即早停${metaParen}，非 Agent 故障`,
        resumePrompt: afterTool
          ? '刚才模型在工具返回后只思考未输出就提前停机，请直接基于上一步工具结果继续执行。'
          : '刚才模型只思考未输出正文就提前停机，请继续完成当前任务。',
        ...baseAttributionFields(lastNote),
      };
    }

    const outPart =
      lastNote.outputTokens !== undefined ? `${lastNote.outputTokens} tokens ` : '';
    const reason =
      lastNote.outputTokens !== undefined
        ? `LLM 仅吐 ${outPart}空响应便提前停机${metaParen}，非 Agent 故障`
        : `LLM 返回空响应便提前停机${metaParen}，非 Agent 故障`;
    return {
      kind: 'llm_empty_stop',
      blame: 'llm',
      severity: 'amber',
      label: '模型未执行动作提前结束',
      reason,
      resumePrompt: afterTool
        ? '刚才模型在工具返回后返回空响应提前停机，请基于上一步工具结果继续执行。'
        : '刚才模型返回空响应提前停机，请继续完成当前任务。',
      ...baseAttributionFields(lastNote),
    };
  }

  return undefined;
}
