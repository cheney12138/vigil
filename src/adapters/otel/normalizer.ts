import type {
  NormalizedAgentAttributeValue,
  NormalizedAgentEvent,
  NormalizedAgentEventName,
} from '../../ports/live.js';

type UnknownRecord = Record<string, unknown>;

const SESSION_ID_KEYS = [
  'session.id',
  'gen_ai.conversation.id',
  'conversation.id',
  'thread.id',
  'codex.session.id',
  'claude.session_id',
  'gemini.session.id',
  'antigravity.session.id',
  'qwen.session.id',
  'copilot.session.id',
] as const;

const CWD_KEYS = [
  'vigil.cwd',
  'cwd',
  'workspace.path',
  'working_directory',
  'process.working_directory',
  'repo.root',
] as const;

const KNOWN_AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'gemini-cli': 'Gemini CLI',
  copilot: 'Copilot',
  opencode: 'OpenCode',
  goose: 'Goose',
  cline: 'Cline',
  openhands: 'OpenHands',
  antigravity: 'Antigravity',
  'qwen-code': 'Qwen Code',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  'kilo-code': 'Kilo Code',
  'factory-droid': 'Factory Droid',
  'kimi-cli': 'Kimi CLI',
  kiro: 'Kiro',
  'pi-coding-agent': 'Pi',
  'otel-agent': 'OTel Agent',
};

function asRecord(value: unknown): UnknownRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as UnknownRecord;
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function pickProp(obj: UnknownRecord | undefined, ...keys: readonly string[]): unknown {
  if (obj === undefined) {
    return undefined;
  }
  for (const key of keys) {
    if (key in obj && obj[key] !== undefined) {
      return obj[key];
    }
  }
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === '0') {
      return false;
    }
  }
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  return undefined;
}

function kvListToObject(raw: unknown): UnknownRecord {
  const result: UnknownRecord = {};
  const list = asArray(raw);
  if (list === undefined) {
    return result;
  }
  for (const item of list) {
    const entry = asRecord(item);
    const key = nonEmptyString(entry?.key);
    if (key === undefined) {
      continue;
    }
    const val = decodeAnyValueToUnknown(entry?.value);
    if (val !== undefined) {
      result[key] = val;
    }
  }
  return result;
}

function decodeAnyValueToUnknown(raw: unknown): unknown {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return raw;
  }
  if (raw instanceof Uint8Array) {
    return new TextDecoder('utf-8', { fatal: false }).decode(raw);
  }
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }

  const strVal = pickProp(obj, 'stringValue', 'string_value');
  if (typeof strVal === 'string') {
    return strVal;
  }

  const boolVal = pickProp(obj, 'boolValue', 'bool_value');
  if (typeof boolVal === 'boolean') {
    return boolVal;
  }

  const intVal = pickProp(obj, 'intValue', 'int_value');
  if (intVal !== undefined) {
    const num = toFiniteNumber(intVal);
    if (num !== undefined && Number.isSafeInteger(num)) {
      return num;
    }
    if (typeof intVal === 'string' || typeof intVal === 'number') {
      return String(intVal);
    }
  }

  const doubleVal = pickProp(obj, 'doubleValue', 'double_value');
  if (doubleVal !== undefined) {
    const num = toFiniteNumber(doubleVal);
    if (num !== undefined) {
      return num;
    }
  }

  const arrayWrap = asRecord(pickProp(obj, 'arrayValue', 'array_value'));
  if (arrayWrap !== undefined) {
    const values = asArray(arrayWrap.values) ?? [];
    return values
      .map((item) => decodeAnyValueToUnknown(item))
      .filter((item) => item !== undefined);
  }

  const kvWrap = asRecord(pickProp(obj, 'kvlistValue', 'kvlist_value'));
  if (kvWrap !== undefined) {
    return kvListToObject(kvWrap.values);
  }

  const bytesVal = pickProp(obj, 'bytesValue', 'bytes_value');
  if (bytesVal instanceof Uint8Array) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytesVal);
  }
  if (typeof bytesVal === 'string') {
    return bytesVal;
  }

  return undefined;
}

function toAttributeValue(raw: unknown): NormalizedAgentAttributeValue | undefined {
  const decoded = decodeAnyValueToUnknown(raw);
  if (decoded === undefined || decoded === null) {
    return undefined;
  }
  if (typeof decoded === 'string' || typeof decoded === 'number' || typeof decoded === 'boolean') {
    return decoded;
  }
  if (Array.isArray(decoded)) {
    return decoded.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
  }
  if (typeof decoded === 'object') {
    try {
      return JSON.stringify(decoded);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractAttributes(raw: unknown): Record<string, NormalizedAgentAttributeValue> {
  const out: Record<string, NormalizedAgentAttributeValue> = {};
  const list = asArray(raw);
  if (list !== undefined) {
    for (const item of list) {
      const kv = asRecord(item);
      const key = nonEmptyString(kv?.key);
      if (key === undefined) {
        continue;
      }
      const val = toAttributeValue(kv?.value);
      if (val !== undefined) {
        out[key] = val;
      }
    }
    return out;
  }

  const obj = asRecord(raw);
  if (obj !== undefined) {
    for (const [key, value] of Object.entries(obj)) {
      const trimmedKey = key.trim();
      if (trimmedKey.length === 0) {
        continue;
      }
      const val = toAttributeValue(value);
      if (val !== undefined) {
        out[trimmedKey] = val;
      }
    }
  }
  return out;
}

function parseOtlpTimestampMs(rawNano: unknown): number | undefined {
  if (typeof rawNano === 'string') {
    const trimmed = rawNano.trim();
    if (/^\d+$/.test(trimmed)) {
      const val = BigInt(trimmed);
      if (val <= 0n) {
        return undefined;
      }
      if (val >= 10_000_000_000_000_000n) {
        return Number(val / 1_000_000n);
      }
      if (val >= 10_000_000_000_000n) {
        return Number(val / 1_000n);
      }
      if (val >= 10_000_000_000n) {
        return Number(val);
      }
      return Number(val) * 1000;
    }
    const parsedNum = Number(trimmed);
    if (Number.isFinite(parsedNum) && parsedNum > 0) {
      return parseOtlpTimestampMs(parsedNum);
    }
    return undefined;
  }

  if (typeof rawNano === 'number' && Number.isFinite(rawNano) && rawNano > 0) {
    if (rawNano >= 1e16) {
      return Math.floor(rawNano / 1_000_000);
    }
    if (rawNano >= 1e13) {
      return Math.floor(rawNano / 1_000);
    }
    if (rawNano >= 1e10) {
      return Math.floor(rawNano);
    }
    return Math.floor(rawNano * 1000);
  }

  return undefined;
}

function normalizeTraceOrSpanId(raw: unknown): string | undefined {
  const str = nonEmptyString(raw);
  if (str === undefined) {
    return undefined;
  }
  if (/^[0-9a-fA-F]+$/.test(str)) {
    const lower = str.toLowerCase();
    return /^0+$/.test(lower) ? undefined : lower;
  }
  return str;
}

function matchKnownAgent(candidate: string | undefined): string | undefined {
  if (candidate === undefined) {
    return undefined;
  }
  const lower = candidate.trim().toLowerCase();
  if (lower.length === 0) {
    return undefined;
  }

  if (
    lower === 'claude-code' ||
    lower === 'claude_code' ||
    lower === 'anthropic.claude' ||
    lower.startsWith('claude_code.') ||
    lower.startsWith('claude-code.') ||
    lower.includes('claude_code') ||
    lower.includes('claude-code')
  ) {
    return 'claude-code';
  }
  if (
    lower === 'codex' ||
    lower === 'codex_cli_rs' ||
    lower === 'codex-cli' ||
    lower === 'openai.codex' ||
    lower.startsWith('codex.') ||
    lower.includes('codex')
  ) {
    return 'codex';
  }
  if (
    lower === 'gemini-cli' ||
    lower === 'gemini_cli' ||
    lower.startsWith('gemini_cli.') ||
    lower.startsWith('gemini-cli.') ||
    lower.includes('gemini_cli') ||
    lower.includes('gemini-cli')
  ) {
    return 'gemini-cli';
  }
  if (
    lower === 'copilot' ||
    lower === 'github-copilot' ||
    lower === 'github_copilot' ||
    lower === 'copilot-cli' ||
    lower.includes('copilot')
  ) {
    return 'copilot';
  }
  if (lower === 'opencode' || lower.startsWith('opencode.') || lower.includes('opencode')) {
    return 'opencode';
  }
  if (lower === 'goose' || lower.startsWith('goose.') || lower.includes('goose')) {
    return 'goose';
  }
  if (lower === 'cline' || lower.startsWith('cline.') || lower.includes('cline')) {
    return 'cline';
  }
  if (lower === 'openhands' || lower.startsWith('openhands.') || lower.includes('openhands')) {
    return 'openhands';
  }
  if (
    lower === 'antigravity' ||
    lower === 'antigravity-cli' ||
    lower === 'antigravity_cli' ||
    lower === 'agy' ||
    lower.startsWith('antigravity.') ||
    lower.includes('antigravity')
  ) {
    return 'antigravity';
  }
  if (
    lower === 'qwen-code' ||
    lower === 'qwen_code' ||
    lower.startsWith('qwen-code.') ||
    lower.startsWith('qwen_code.') ||
    lower.includes('qwen-code') ||
    lower.includes('qwen_code')
  ) {
    return 'qwen-code';
  }
  if (lower === 'workbuddy' || lower.includes('workbuddy')) {
    return 'workbuddy';
  }
  if (lower === 'codebuddy' || lower.includes('codebuddy')) {
    return 'codebuddy';
  }
  if (
    lower === 'kilo-code' ||
    lower === 'kilocode' ||
    lower === 'kilo_code' ||
    lower.includes('kilo-code') ||
    lower.includes('kilocode')
  ) {
    return 'kilo-code';
  }
  if (
    lower === 'factory-droid' ||
    lower === 'droid' ||
    lower.startsWith('droid.') ||
    lower.includes('factory-droid')
  ) {
    return 'factory-droid';
  }
  if (
    lower === 'kimi-cli' ||
    lower === 'kimi_cli' ||
    lower === 'kimi-code' ||
    lower.startsWith('kimi.') ||
    lower.includes('kimi-cli') ||
    lower.includes('kimi_cli')
  ) {
    return 'kimi-cli';
  }
  if (
    lower === 'kiro' ||
    lower === 'kiro-cli' ||
    lower === 'kiro-crew' ||
    lower.startsWith('kiro.') ||
    lower.includes('kiro-cli') ||
    lower.includes('kirocrew')
  ) {
    return 'kiro';
  }
  if (
    lower === 'pi-coding-agent' ||
    lower === 'pi-agent' ||
    lower.includes('pi-coding-agent')
  ) {
    return 'pi-coding-agent';
  }
  return undefined;
}

function sanitizeAgentSlug(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug.length > 0 ? slug : undefined;
}

function attrString(
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  ...keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const val = attrs[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function attrNumber(
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  ...keys: readonly string[]
): number | undefined {
  for (const key of keys) {
    const num = toFiniteNumber(attrs[key]);
    if (num !== undefined) {
      return num;
    }
  }
  return undefined;
}

function attrBoolean(
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  ...keys: readonly string[]
): boolean | undefined {
  for (const key of keys) {
    const boolVal = toBoolean(attrs[key]);
    if (boolVal !== undefined) {
      return boolVal;
    }
  }
  return undefined;
}

export function resolveOtelAgentId(
  resourceAttrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  scopeName?: string,
  rawEventName?: string,
): string {
  const rawServiceName = attrString(resourceAttrs, 'service.name');
  const serviceName =
    rawServiceName !== undefined && !rawServiceName.toLowerCase().startsWith('unknown_service')
      ? rawServiceName
      : undefined;
  const genAiSystem = attrString(resourceAttrs, 'gen_ai.system', 'gen_ai.provider.name');
  const sdkName = attrString(resourceAttrs, 'telemetry.sdk.name');

  const candidates = [serviceName, genAiSystem, scopeName, rawEventName, sdkName];
  for (const candidate of candidates) {
    const matched = matchKnownAgent(candidate);
    if (matched !== undefined) {
      return matched;
    }
  }

  return (
    sanitizeAgentSlug(serviceName) ??
    sanitizeAgentSlug(genAiSystem) ??
    sanitizeAgentSlug(scopeName) ??
    'otel-agent'
  );
}

export function displayNameForOtelAgent(agentId: string): string {
  const known = KNOWN_AGENT_DISPLAY_NAMES[agentId];
  if (known !== undefined) {
    return known;
  }
  const parts = agentId
    .split(/[-_.]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return parts.length > 0 ? parts.join(' ') : 'OTel Agent';
}

function resolveSessionId(
  mergedAttrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  agentId: string,
  traceId?: string,
): string {
  for (const key of SESSION_ID_KEYS) {
    const val = attrString(mergedAttrs, key);
    if (val !== undefined) {
      return val;
    }
  }
  if (traceId !== undefined && traceId.length > 0) {
    return traceId;
  }
  return `otlp-${agentId}-default`;
}

function resolveCwd(
  mergedAttrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
): string | undefined {
  return attrString(mergedAttrs, ...CWD_KEYS);
}

function normalizeTokenAndModelAttributes(
  attrs: Record<string, NormalizedAgentAttributeValue>,
): void {
  const inputTokens = attrNumber(
    attrs,
    'gen_ai.usage.input_tokens',
    'input_tokens',
    'input_token_count',
    'prompt_tokens',
    'llm.token_count.prompt',
  );
  if (inputTokens !== undefined && attrs['gen_ai.usage.input_tokens'] === undefined) {
    attrs['gen_ai.usage.input_tokens'] = inputTokens;
  }

  const outputTokens = attrNumber(
    attrs,
    'gen_ai.usage.output_tokens',
    'output_tokens',
    'output_token_count',
    'completion_tokens',
    'llm.token_count.completion',
  );
  if (outputTokens !== undefined && attrs['gen_ai.usage.output_tokens'] === undefined) {
    attrs['gen_ai.usage.output_tokens'] = outputTokens;
  }

  const cacheReadTokens = attrNumber(
    attrs,
    'gen_ai.usage.cache_read.input_tokens',
    'cache_read_tokens',
    'cache_read_input_tokens',
    'cached_token_count',
    'cached_content_token_count',
    'cached_tokens',
    'llm.token_count.prompt_details.cache_read',
  );
  if (cacheReadTokens !== undefined && attrs['gen_ai.usage.cache_read.input_tokens'] === undefined) {
    attrs['gen_ai.usage.cache_read.input_tokens'] = cacheReadTokens;
  }

  const cacheCreationTokens = attrNumber(
    attrs,
    'gen_ai.usage.cache_creation.input_tokens',
    'cache_creation_tokens',
    'cache_creation_input_tokens',
    'llm.token_count.prompt_details.cache_write',
  );
  if (
    cacheCreationTokens !== undefined &&
    attrs['gen_ai.usage.cache_creation.input_tokens'] === undefined
  ) {
    attrs['gen_ai.usage.cache_creation.input_tokens'] = cacheCreationTokens;
  }

  const totalTokens = attrNumber(
    attrs,
    'gen_ai.usage.total_tokens',
    'total_tokens',
    'total_token_count',
    'llm.token_count.total',
  );
  if (totalTokens !== undefined && attrs['gen_ai.usage.total_tokens'] === undefined) {
    attrs['gen_ai.usage.total_tokens'] = totalTokens;
  }

  const model = attrString(
    attrs,
    'gen_ai.response.model',
    'gen_ai.request.model',
    'model',
    'model_name',
    'llm.model_name',
  );
  if (model !== undefined && attrs['gen_ai.response.model'] === undefined) {
    attrs['gen_ai.response.model'] = model;
  }

  const durationMs = attrNumber(attrs, 'duration_ms', 'gen_ai.turn.duration_ms');
  if (durationMs !== undefined && attrs['duration_ms'] === undefined) {
    attrs['duration_ms'] = durationMs;
  }
}

function normalizeErrorAttribute(attrs: Record<string, NormalizedAgentAttributeValue>): string | undefined {
  const errMsg = attrString(
    attrs,
    'error.message',
    'error',
    'exception.message',
    'error_message',
    'error_type',
    'error.type',
  );
  if (errMsg !== undefined && attrs['error.message'] === undefined) {
    attrs['error.message'] = errMsg;
  }
  return errMsg;
}

function normalizeToolAttributes(
  attrs: Record<string, NormalizedAgentAttributeValue>,
  fallbackToolName?: string,
  fallbackCallId?: string,
): void {
  const toolName =
    attrString(
      attrs,
      'gen_ai.tool.name',
      'tool_name',
      'function_name',
      'tool',
      'tool.name',
      'skill_name',
    ) ?? fallbackToolName;
  if (toolName !== undefined) {
    attrs['gen_ai.tool.name'] = toolName;
  }

  const callId =
    attrString(attrs, 'gen_ai.tool.call.id', 'call_id', 'tool_call_id') ?? fallbackCallId;
  if (callId !== undefined) {
    attrs['gen_ai.tool.call.id'] = callId;
  }

  const success = attrBoolean(attrs, 'gen_ai.tool.success', 'success', 'ok');
  if (success !== undefined) {
    attrs['gen_ai.tool.success'] = success;
  }

  const argsAttr = attrs['gen_ai.tool.arguments'];
  if (argsAttr === undefined) {
    const rawArgs =
      attrs['tool_parameters'] ??
      attrs['tool.parameters'] ??
      attrs['function_args'] ??
      attrs['arguments'] ??
      attrs['args'] ??
      attrs['input'] ??
      attrs['input.value'];
    if (rawArgs !== undefined) {
      attrs['gen_ai.tool.arguments'] = rawArgs;
    }
  }
}

function extractTextFromJsonOutput(parsed: unknown): string | undefined {
  if (typeof parsed === 'string') {
    return nonEmptyString(parsed);
  }
  if (Array.isArray(parsed)) {
    // Prefer explicit assistant messages first, then fall back to any readable text part.
    for (const item of parsed) {
      const rec = asRecord(item);
      if (rec !== undefined) {
        const role = nonEmptyString(rec.role)?.toLowerCase();
        if (role !== undefined && role !== 'assistant') {
          continue;
        }
        const extracted = extractTextFromJsonOutput(rec.content ?? rec.parts ?? rec.text);
        if (extracted !== undefined) {
          return extracted;
        }
      } else {
        const extracted = extractTextFromJsonOutput(item);
        if (extracted !== undefined) {
          return extracted;
        }
      }
    }
    return undefined;
  }
  const obj = asRecord(parsed);
  if (obj !== undefined) {
    const direct = nonEmptyString(obj.content ?? obj.text);
    if (direct !== undefined) {
      return direct;
    }
    const nested = obj.parts ?? obj.content ?? obj.message ?? obj.output;
    if (nested !== undefined) {
      return extractTextFromJsonOutput(nested);
    }
  }
  return undefined;
}

function extractReadableOutputText(raw: NormalizedAgentAttributeValue | undefined): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return extractTextFromJsonOutput(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
    return trimmed;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const extracted = extractReadableOutputText(item);
      if (extracted !== undefined) {
        return extracted;
      }
    }
  }
  return undefined;
}

function mapLogDialectEvent(
  rawEventName: string,
  attrs: Record<string, NormalizedAgentAttributeValue>,
  bodyText: string | undefined,
  spanId: string | undefined,
): NormalizedAgentEventName {
  const lower = rawEventName.trim().toLowerCase();

  // --- Session start ---
  if (
    lower === 'gen_ai.session.start' ||
    lower === 'session.start' ||
    lower === 'codex.conversation_starts' ||
    lower === 'gemini_cli.config' ||
    lower === 'antigravity.session.start' ||
    lower === 'qwen-code.config' ||
    lower === 'qwen_code.config'
  ) {
    normalizeTokenAndModelAttributes(attrs);
    return 'gen_ai.session.start';
  }

  // --- User prompt ---
  if (
    lower === 'gen_ai.user.prompt' ||
    lower === 'gen_ai.user.message' ||
    lower === 'claude_code.user_prompt' ||
    lower === 'codex.user_prompt' ||
    lower === 'gemini_cli.user_prompt' ||
    lower === 'antigravity.user_prompt' ||
    lower === 'qwen-code.user_prompt' ||
    lower === 'qwen_code.user_prompt'
  ) {
    const prompt =
      attrString(attrs, 'gen_ai.prompt', 'prompt', 'user_prompt', 'content', 'text') ??
      (bodyText !== undefined && bodyText !== rawEventName ? bodyText : undefined);
    if (prompt !== undefined) {
      attrs['gen_ai.prompt'] = prompt;
    } else {
      const promptLength = attrNumber(attrs, 'prompt_length');
      if (promptLength !== undefined) {
        attrs['gen_ai.prompt'] = `User prompt (${promptLength} chars)`;
      }
    }
    return 'gen_ai.user.prompt';
  }

  // --- Tool call (start/decision) ---
  if (
    lower === 'gen_ai.tool.call' ||
    lower === 'gen_ai.tool.start' ||
    lower === 'claude_code.tool_decision' ||
    lower === 'codex.tool_decision' ||
    lower === 'antigravity.tool_call' ||
    lower === 'qwen-code.tool_start' ||
    lower === 'qwen_code.tool_start'
  ) {
    normalizeToolAttributes(attrs, undefined, spanId);
    return 'gen_ai.tool.call';
  }

  // --- Tool result (finished / post-hoc) ---
  if (
    lower === 'gen_ai.tool.result' ||
    lower === 'gen_ai.tool.message' ||
    lower === 'claude_code.tool_result' ||
    lower === 'codex.tool_result' ||
    lower === 'gemini_cli.tool_call' ||
    lower === 'antigravity.tool_result' ||
    lower === 'qwen-code.tool' ||
    lower === 'qwen_code.tool' ||
    lower === 'kiro.tool.call' ||
    lower === 'droid.tool_call' ||
    lower === 'droid.command' ||
    lower === 'droid.file_edit' ||
    lower === 'github.copilot.skill.invoked'
  ) {
    const fallbackToolName =
      lower === 'github.copilot.skill.invoked'
        ? 'skill'
        : lower === 'droid.command'
          ? 'bash'
          : lower === 'droid.file_edit'
            ? 'edit'
            : undefined;
    normalizeToolAttributes(attrs, fallbackToolName, spanId);
    normalizeErrorAttribute(attrs);
    const durationMs = attrNumber(attrs, 'duration_ms');
    if (durationMs !== undefined) {
      attrs['duration_ms'] = durationMs;
    }
    return 'gen_ai.tool.result';
  }

  // --- Turn finish / API request / response / error ---
  if (
    lower === 'gen_ai.turn.finish' ||
    lower === 'gen_ai.choice' ||
    lower === 'gen_ai.assistant.message' ||
    lower === 'gen_ai.client.inference.operation.details' ||
    lower === 'claude_code.api_request' ||
    lower === 'claude_code.api_error' ||
    lower === 'codex.api_request' ||
    lower === 'codex.sse_event' ||
    lower === 'gemini_cli.api_request' ||
    lower === 'gemini_cli.api_response' ||
    lower === 'gemini_cli.api_error' ||
    lower === 'antigravity.api_request' ||
    lower === 'antigravity.api_response' ||
    lower === 'antigravity.api_error' ||
    lower === 'qwen-code.llm_request' ||
    lower === 'qwen_code.llm_request' ||
    lower === 'kiro.chat.message' ||
    lower === 'droid.llm_request'
  ) {
    normalizeTokenAndModelAttributes(attrs);
    const errMsg = normalizeErrorAttribute(attrs);
    const isApiError =
      lower === 'claude_code.api_error' ||
      lower === 'gemini_cli.api_error' ||
      lower === 'antigravity.api_error' ||
      errMsg !== undefined ||
      attrString(attrs, 'event.kind') === 'response.failed';

    if (isApiError && attrs['gen_ai.response.finish_reasons'] === undefined) {
      attrs['gen_ai.response.finish_reasons'] = ['error'];
    }
    if (attrs['gen_ai.assistant.text'] === undefined) {
      const assistantText =
        attrString(attrs, 'gen_ai.completion', 'text', 'message') ??
        extractReadableOutputText(attrs['gen_ai.output.messages']) ??
        extractReadableOutputText(attrs['output.value']) ??
        (bodyText !== undefined && bodyText !== rawEventName && !isApiError ? bodyText : undefined);
      if (assistantText !== undefined) {
        attrs['gen_ai.assistant.text'] = assistantText;
      }
    }
    return 'gen_ai.turn.finish';
  }

  // --- Compaction ---
  if (lower === 'gen_ai.compaction' || lower === 'session.compaction_start') {
    return 'gen_ai.compaction';
  }

  return rawEventName;
}

export function normalizeOtlpLogsPayload(
  payload: unknown,
  fallbackTsMs = Date.now(),
): readonly NormalizedAgentEvent[] {
  const root = asRecord(payload);
  if (root === undefined) {
    return [];
  }

  const resourceLogsList = asArray(pickProp(root, 'resourceLogs', 'resource_logs')) ?? [];
  const events: NormalizedAgentEvent[] = [];

  for (const rawResourceLogs of resourceLogsList) {
    const resourceLogs = asRecord(rawResourceLogs);
    if (resourceLogs === undefined) {
      continue;
    }

    const resourceObj = asRecord(resourceLogs.resource);
    const resourceAttrs = extractAttributes(resourceObj?.attributes);
    const scopeLogsList = asArray(pickProp(resourceLogs, 'scopeLogs', 'scope_logs')) ?? [];

    for (const rawScopeLogs of scopeLogsList) {
      const scopeLogs = asRecord(rawScopeLogs);
      if (scopeLogs === undefined) {
        continue;
      }

      const scopeObj = asRecord(scopeLogs.scope);
      const scopeName = nonEmptyString(scopeObj?.name);
      const scopeAttrs = extractAttributes(scopeObj?.attributes);
      const logRecords = asArray(pickProp(scopeLogs, 'logRecords', 'log_records')) ?? [];

      for (const rawRecord of logRecords) {
        const record = asRecord(rawRecord);
        if (record === undefined) {
          continue;
        }

        const recordAttrs = extractAttributes(record.attributes);
        const bodyRaw = decodeAnyValueToUnknown(record.body);
        const bodyObj = asRecord(bodyRaw);
        const bodyText = nonEmptyString(bodyRaw);

        const explicitEventName =
          nonEmptyString(pickProp(record, 'eventName', 'event_name')) ??
          attrString(recordAttrs, 'event.name');

        const rawEventName =
          explicitEventName ??
          (bodyText !== undefined && /^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/i.test(bodyText)
            ? bodyText
            : undefined);

        if (rawEventName === undefined) {
          continue;
        }

        const mergedAttrs: Record<string, NormalizedAgentAttributeValue> = {
          ...resourceAttrs,
          ...scopeAttrs,
          ...recordAttrs,
        };

        if (bodyObj !== undefined) {
          for (const [k, v] of Object.entries(bodyObj)) {
            if (mergedAttrs[k] === undefined) {
              const attrVal = toAttributeValue(v);
              if (attrVal !== undefined) {
                mergedAttrs[k] = attrVal;
              }
            }
          }
        }

        const agentId = resolveOtelAgentId(resourceAttrs, scopeName, rawEventName);
        const traceId = normalizeTraceOrSpanId(pickProp(record, 'traceId', 'trace_id'));
        const spanId = normalizeTraceOrSpanId(pickProp(record, 'spanId', 'span_id'));
        const sessionId = resolveSessionId(mergedAttrs, agentId, traceId);
        const cwd = resolveCwd(mergedAttrs);
        if (cwd !== undefined) {
          mergedAttrs['vigil.cwd'] = cwd;
        }

        const timestampMs =
          parseOtlpTimestampMs(pickProp(record, 'timeUnixNano', 'time_unix_nano')) ??
          parseOtlpTimestampMs(
            pickProp(record, 'observedTimeUnixNano', 'observed_time_unix_nano'),
          ) ??
          fallbackTsMs;

        const normalizedEventName = mapLogDialectEvent(
          rawEventName,
          mergedAttrs,
          bodyText,
          spanId,
        );

        events.push({
          schemaVersion: '1.0',
          eventName: normalizedEventName,
          agentId,
          sessionId,
          timestampMs,
          ...(traceId !== undefined ? { traceId } : {}),
          ...(spanId !== undefined ? { spanId } : {}),
          attributes: mergedAttrs,
        });
      }
    }
  }

  return events;
}

const CANONICAL_GEN_AI_EVENTS: ReadonlySet<NormalizedAgentEventName> = new Set([
  'gen_ai.session.start',
  'gen_ai.user.prompt',
  'gen_ai.tool.call',
  'gen_ai.tool.result',
  'gen_ai.turn.finish',
  'gen_ai.compaction',
]);

function extractToolNameFromSpan(
  spanName: string,
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
): string {
  const fromAttr = attrString(
    attrs,
    'gen_ai.tool.name',
    'tool_name',
    'function_name',
    'tool',
    'tool.name',
  );
  if (fromAttr !== undefined) {
    return fromAttr;
  }

  const stripped = spanName
    .replace(
      /^(?:execute_tool|tool\.|claude_code\.tool\.?|codex\.tool\.?|gemini_cli\.tool\.?|qwen-code\.tool\.?|qwen_code\.tool\.?|droid\.tool\.?|kiro\.tool\.?|antigravity\.tool\.?)[:\s.]*/i,
      '',
    )
    .trim();
  return stripped.length > 0 ? stripped : spanName || 'unknown_tool';
}

function extractExceptionFromSpanEvents(rawEvents: unknown): string | undefined {
  const list = asArray(rawEvents);
  if (list === undefined) {
    return undefined;
  }
  for (const rawEv of list) {
    const ev = asRecord(rawEv);
    if (ev === undefined) {
      continue;
    }
    const name = nonEmptyString(ev.name)?.toLowerCase();
    const evAttrs = extractAttributes(ev.attributes);
    const excMsg = attrString(evAttrs, 'exception.message', 'error.message', 'exception.type');
    if (name === 'exception' && excMsg !== undefined) {
      return excMsg;
    }
    if (excMsg !== undefined) {
      return excMsg;
    }
  }
  return undefined;
}

export function normalizeOtlpTracesPayload(
  payload: unknown,
  fallbackTsMs = Date.now(),
): readonly NormalizedAgentEvent[] {
  const root = asRecord(payload);
  if (root === undefined) {
    return [];
  }

  const resourceSpansList = asArray(pickProp(root, 'resourceSpans', 'resource_spans')) ?? [];
  const events: NormalizedAgentEvent[] = [];

  for (const rawResourceSpans of resourceSpansList) {
    const resourceSpans = asRecord(rawResourceSpans);
    if (resourceSpans === undefined) {
      continue;
    }

    const resourceObj = asRecord(resourceSpans.resource);
    const resourceAttrs = extractAttributes(resourceObj?.attributes);
    const scopeSpansList = asArray(pickProp(resourceSpans, 'scopeSpans', 'scope_spans')) ?? [];

    for (const rawScopeSpans of scopeSpansList) {
      const scopeSpans = asRecord(rawScopeSpans);
      if (scopeSpans === undefined) {
        continue;
      }

      const scopeObj = asRecord(scopeSpans.scope);
      const scopeName = nonEmptyString(scopeObj?.name);
      const scopeAttrs = extractAttributes(scopeObj?.attributes);
      const spans = asArray(scopeSpans.spans) ?? [];

      for (const rawSpan of spans) {
        const span = asRecord(rawSpan);
        if (span === undefined) {
          continue;
        }

        const spanName = nonEmptyString(span.name) ?? '';
        const spanAttrs = extractAttributes(span.attributes);
        const mergedBaseAttrs: Record<string, NormalizedAgentAttributeValue> = {
          ...resourceAttrs,
          ...scopeAttrs,
          ...spanAttrs,
        };

        const agentId = resolveOtelAgentId(resourceAttrs, scopeName, spanName);
        const traceId = normalizeTraceOrSpanId(pickProp(span, 'traceId', 'trace_id'));
        const spanId = normalizeTraceOrSpanId(pickProp(span, 'spanId', 'span_id'));
        const parentSpanId = normalizeTraceOrSpanId(
          pickProp(span, 'parentSpanId', 'parent_span_id'),
        );
        const sessionId = resolveSessionId(mergedBaseAttrs, agentId, traceId);
        const cwd = resolveCwd(mergedBaseAttrs);
        if (cwd !== undefined) {
          mergedBaseAttrs['vigil.cwd'] = cwd;
        }

        const startTimeMs =
          parseOtlpTimestampMs(pickProp(span, 'startTimeUnixNano', 'start_time_unix_nano')) ??
          fallbackTsMs;
        const endTimeMs =
          parseOtlpTimestampMs(pickProp(span, 'endTimeUnixNano', 'end_time_unix_nano')) ??
          startTimeMs;
        const spanDurationMs = Math.max(0, endTimeMs - startTimeMs);

        const statusObj = asRecord(span.status);
        const statusCode = toFiniteNumber(statusObj?.code);
        const statusMessage = nonEmptyString(statusObj?.message);
        const eventException = extractExceptionFromSpanEvents(span.events);
        const opName = attrString(mergedBaseAttrs, 'gen_ai.operation.name')?.toLowerCase();
        const openInferenceKind = attrString(
          mergedBaseAttrs,
          'openinference.span.kind',
        )?.toLowerCase();

        const isToolSpan =
          openInferenceKind === 'tool' ||
          (openInferenceKind !== 'llm' &&
            openInferenceKind !== 'agent' &&
            (opName === 'execute_tool' ||
              attrString(mergedBaseAttrs, 'gen_ai.tool.name', 'tool_name', 'tool.name') !==
                undefined ||
              /^(?:execute_tool\b|tool\.|claude_code\.tool|codex\.tool|gemini_cli\.tool|qwen-code\.tool|qwen_code\.tool|droid\.tool|kiro\.tool|antigravity\.tool)/i.test(
                spanName,
              )));

        const isLlmOrAgentSpan =
          !isToolSpan &&
          (openInferenceKind === 'llm' ||
            openInferenceKind === 'agent' ||
            opName === 'chat' ||
            opName === 'text_completion' ||
            opName === 'generate_content' ||
            opName === 'invoke_agent' ||
            opName === 'invoke_workflow' ||
            attrString(
              mergedBaseAttrs,
              'gen_ai.request.model',
              'gen_ai.response.model',
              'llm.model_name',
            ) !== undefined ||
            attrNumber(
              mergedBaseAttrs,
              'gen_ai.usage.input_tokens',
              'gen_ai.usage.output_tokens',
              'llm.token_count.prompt',
              'llm.token_count.completion',
            ) !== undefined);

        const traceCtx = {
          ...(traceId !== undefined ? { traceId } : {}),
          ...(spanId !== undefined ? { spanId } : {}),
          ...(parentSpanId !== undefined ? { parentSpanId } : {}),
        };

        const spanEventItems: NormalizedAgentEvent[] = [];
        let spanEventsEmittedTurnFinish = false;
        const rawSpanEvents = asArray(span.events);
        if (rawSpanEvents !== undefined) {
          for (const rawEv of rawSpanEvents) {
            const ev = asRecord(rawEv);
            if (ev === undefined) {
              continue;
            }
            const evName = nonEmptyString(ev.name);
            if (evName === undefined || evName.toLowerCase() === 'exception') {
              continue;
            }
            const evAttrs: Record<string, NormalizedAgentAttributeValue> = {
              ...mergedBaseAttrs,
              ...extractAttributes(ev.attributes),
            };
            const evCwd = resolveCwd(evAttrs);
            if (evCwd !== undefined) {
              evAttrs['vigil.cwd'] = evCwd;
            }
            const evTs =
              parseOtlpTimestampMs(pickProp(ev, 'timeUnixNano', 'time_unix_nano')) ?? startTimeMs;
            const mappedName = mapLogDialectEvent(evName, evAttrs, undefined, spanId);
            if (!CANONICAL_GEN_AI_EVENTS.has(mappedName)) {
              continue;
            }
            const evAgentId =
              agentId === 'otel-agent'
                ? resolveOtelAgentId(resourceAttrs, scopeName, evName)
                : agentId;
            const evSessionId = resolveSessionId(evAttrs, evAgentId, traceId);
            if (
              isToolSpan &&
              (mappedName === 'gen_ai.tool.call' || mappedName === 'gen_ai.tool.result')
            ) {
              continue;
            }
            if (
              isLlmOrAgentSpan &&
              opName === 'invoke_agent' &&
              parentSpanId === undefined &&
              (mappedName === 'gen_ai.session.start' ||
                (mappedName === 'gen_ai.user.prompt' &&
                  attrString(
                    mergedBaseAttrs,
                    'gen_ai.prompt',
                    'gen_ai.user.prompt',
                    'prompt',
                    'input',
                  ) !== undefined))
            ) {
              continue;
            }
            if (mappedName === 'gen_ai.turn.finish') {
              spanEventsEmittedTurnFinish = true;
            }
            spanEventItems.push({
              schemaVersion: '1.0',
              eventName: mappedName,
              agentId: evAgentId,
              sessionId: evSessionId,
              timestampMs: evTs,
              ...traceCtx,
              attributes: evAttrs,
            });
          }
        }

        if (isToolSpan) {
          const toolName = extractToolNameFromSpan(spanName, mergedBaseAttrs);
          const callId =
            attrString(mergedBaseAttrs, 'gen_ai.tool.call.id', 'call_id', 'tool_call_id') ??
            spanId ??
            `span-call-${startTimeMs}`;

          const startAttrs: Record<string, NormalizedAgentAttributeValue> = {
            ...mergedBaseAttrs,
            'gen_ai.tool.name': toolName,
            'gen_ai.tool.call.id': callId,
          };
          normalizeToolAttributes(startAttrs, toolName, callId);

          events.push({
            schemaVersion: '1.0',
            eventName: 'gen_ai.tool.call',
            agentId,
            sessionId,
            timestampMs: startTimeMs,
            ...traceCtx,
            attributes: startAttrs,
          });

          for (const item of spanEventItems) {
            events.push(item);
          }

          const endAttrs: Record<string, NormalizedAgentAttributeValue> = {
            ...startAttrs,
            duration_ms: attrNumber(mergedBaseAttrs, 'duration_ms') ?? spanDurationMs,
          };
          const errorText =
            statusMessage ??
            attrString(mergedBaseAttrs, 'error.message', 'error', 'error.type') ??
            eventException;
          const explicitSuccess = attrBoolean(mergedBaseAttrs, 'gen_ai.tool.success', 'success', 'ok');
          const ok = statusCode !== 2 && explicitSuccess !== false && errorText === undefined;
          endAttrs['gen_ai.tool.success'] = ok;
          if (!ok && errorText !== undefined) {
            endAttrs['error.message'] = errorText;
          }

          events.push({
            schemaVersion: '1.0',
            eventName: 'gen_ai.tool.result',
            agentId,
            sessionId,
            timestampMs: endTimeMs,
            ...traceCtx,
            attributes: endAttrs,
          });
          continue;
        }

        if (!isLlmOrAgentSpan) {
          for (const item of spanEventItems) {
            events.push(item);
          }
          continue;
        }

        if (opName === 'invoke_agent' && parentSpanId === undefined) {
          events.push({
            schemaVersion: '1.0',
            eventName: 'gen_ai.session.start',
            agentId,
            sessionId,
            timestampMs: startTimeMs,
            ...traceCtx,
            attributes: { ...mergedBaseAttrs },
          });

          const prompt = attrString(
            mergedBaseAttrs,
            'gen_ai.prompt',
            'gen_ai.user.prompt',
            'prompt',
            'input',
          );
          if (prompt !== undefined) {
            events.push({
              schemaVersion: '1.0',
              eventName: 'gen_ai.user.prompt',
              agentId,
              sessionId,
              timestampMs: startTimeMs,
              ...traceCtx,
              attributes: {
                ...mergedBaseAttrs,
                'gen_ai.prompt': prompt,
              },
            });
          }
        }

        for (const item of spanEventItems) {
          events.push(item);
        }

        if (spanEventsEmittedTurnFinish) {
          continue;
        }

        const finishAttrs: Record<string, NormalizedAgentAttributeValue> = {
          ...mergedBaseAttrs,
          duration_ms: attrNumber(mergedBaseAttrs, 'duration_ms') ?? spanDurationMs,
        };
        normalizeTokenAndModelAttributes(finishAttrs);
        const errorText =
          statusMessage ??
          attrString(mergedBaseAttrs, 'error.message', 'error', 'error.type') ??
          eventException;
        if (statusCode === 2 || errorText !== undefined) {
          finishAttrs['error.message'] = errorText ?? 'Span failed';
          if (finishAttrs['gen_ai.response.finish_reasons'] === undefined) {
            finishAttrs['gen_ai.response.finish_reasons'] = ['error'];
          }
        }

        events.push({
          schemaVersion: '1.0',
          eventName: 'gen_ai.turn.finish',
          agentId,
          sessionId,
          timestampMs: endTimeMs,
          ...traceCtx,
          attributes: finishAttrs,
        });
      }
    }
  }

  return events;
}
