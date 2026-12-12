// ============================================================================
// Pure Domain Model — 统一外部模型接入、多协议路由与脱敏视图（Zero Node I/O）
//
// 协议覆盖业界 3 套标准线协议：
//   1. openai-completions  → POST <baseUrl>/chat/completions (Bearer)
//   2. openai-responses    → POST <baseUrl>/responses (Bearer)
//   3. anthropic-messages  → POST <baseUrl>/v1/messages (x-api-key + anthropic-version)
//
// 安全红线：
//   - 所有对外视图（LlmProviderProfileView / LlmConfigSnapshot）严禁包含明文 apiKey；
//   - 仅透出 hasApiKey 与脱敏 maskedApiKey（如 sk-a***9f2c）。
// ============================================================================

export type LlmApiFormat =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages';

export type LlmAuthHeaderMode = 'bearer' | 'x-api-key' | 'none';

export type LlmProviderPresetId =
  | 'deepseek'
  | 'deepseek-anthropic'
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'moonshot'
  | 'minimax'
  | 'volcengine'
  | 'longcat'
  | 'openrouter'
  | 'zhipu'
  | 'ollama'
  | 'custom';

export type LlmProfileSource =
  | 'vigil-config'
  | 'pi-models-json'
  | 'claude-settings'
  | 'codex-config'
  | 'cc-switch'
  | 'env';

export interface LlmModelOption {
  readonly id: string;
  readonly name?: string;
  readonly apiFormat?: LlmApiFormat;
}

export interface LlmProviderPresetSpec {
  readonly id: LlmProviderPresetId;
  readonly label: string;
  readonly description: string;
  readonly apiFormat: LlmApiFormat;
  readonly authHeaderMode: LlmAuthHeaderMode;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly suggestedModels: readonly string[];
  readonly envVarHint?: string;
  readonly docsHint?: string;
}

export interface LlmProviderProfileView {
  readonly id: string;
  readonly name: string;
  readonly presetId?: LlmProviderPresetId;
  readonly source: LlmProfileSource;
  readonly sourceDetail: string;
  readonly apiFormat: LlmApiFormat;
  readonly authHeaderMode: LlmAuthHeaderMode;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly models: readonly LlmModelOption[];
  readonly hasApiKey: boolean;
  readonly maskedApiKey?: string;
  readonly readOnly: boolean;
  readonly timeoutMs?: number;
}

export interface LlmRoleBinding {
  readonly profileId: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat;
}

export interface LlmActiveRoleView {
  readonly profileId: string;
  readonly providerName: string;
  readonly model: string;
  readonly apiFormat: LlmApiFormat;
  readonly authHeaderMode: LlmAuthHeaderMode;
  readonly baseUrl: string;
  readonly source: LlmProfileSource;
  readonly sourceDetail: string;
  readonly hasApiKey: boolean;
  readonly maskedApiKey?: string;
  readonly inheritsDiagnosis?: boolean;
}

export const DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT = 40;
export const MAX_DAILY_AUTO_DIAGNOSE_LIMIT = 500;

export function clampDailyAutoDiagnoseLimit(
  value: unknown,
  fallback = DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(MAX_DAILY_AUTO_DIAGNOSE_LIMIT, Math.max(0, Math.floor(value)));
}

export interface LlmConfigSnapshot {
  readonly enabled: boolean;
  readonly dailyAutoDiagnoseLimit?: number;
  readonly diagnosis?: LlmRoleBinding;
  readonly assetReview?: LlmRoleBinding;
  readonly activeDiagnosis?: LlmActiveRoleView;
  readonly activeAssetReview?: LlmActiveRoleView;
  readonly profiles: readonly LlmProviderProfileView[];
  readonly presets: readonly LlmProviderPresetSpec[];
  readonly configPath: string;
  readonly updatedAt: number;
}

export interface LlmProfileUpsertInput {
  readonly id?: string;
  readonly name: string;
  readonly presetId?: LlmProviderPresetId;
  readonly apiFormat: LlmApiFormat;
  readonly authHeaderMode?: LlmAuthHeaderMode;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly models?: readonly LlmModelOption[];
  /** 留空/undefined 时保留已有密钥；传入非空字符串覆盖写入 ~/.vigil/secrets.json (0600) */
  readonly apiKey?: string;
  readonly clearApiKey?: boolean;
  /** 从自动发现渠道复制/接管时可继承原渠道密钥 */
  readonly copyKeyFromProfileId?: string;
  readonly timeoutMs?: number;
}

export interface LlmConfigSaveRequest {
  readonly enabled?: boolean;
  readonly dailyAutoDiagnoseLimit?: number;
  /** 传 null 表示清空显式绑定、恢复自动选择 */
  readonly diagnosis?: LlmRoleBinding | null;
  /** 传 null 表示复用 diagnosis 模型 */
  readonly assetReview?: LlmRoleBinding | null;
  readonly upsertProfile?: LlmProfileUpsertInput;
  readonly deleteProfileId?: string;
}

export interface LlmConfigSaveResult {
  readonly ok: boolean;
  readonly message: string;
  readonly savedProfileId?: string;
  readonly snapshot?: LlmConfigSnapshot;
}

export interface LlmConfigTestRequest {
  /** 测试已存在渠道（含 catboss 等自动发现渠道） */
  readonly profileId?: string;
  /** 测试未保存表单草稿或覆盖模型 */
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly apiFormat?: LlmApiFormat;
  readonly authHeaderMode?: LlmAuthHeaderMode;
  /** 编辑已有渠道且未重填 apiKey 时，沿用该 profileId 已存储密钥 */
  readonly fallbackProfileId?: string;
  readonly timeoutMs?: number;
}

export interface LlmConnectivityTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly resolvedEndpoint?: string;
  readonly apiFormat?: LlmApiFormat;
  readonly model?: string;
  readonly httpStatus?: number;
  readonly replyPreview?: string;
  readonly errorMessage?: string;
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
    readonly promptCacheHitTokens: number;
  };
}

export const LLM_PROVIDER_PRESETS: readonly LlmProviderPresetSpec[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek（OpenAI 兼容）',
    description: 'DeepSeek 官方标准 Chat Completions 端点，适合绝大多数场景',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    envVarHint: 'DEEPSEEK_API_KEY',
    docsHint: 'Authorization: Bearer <DEEPSEEK_API_KEY> → /v1/chat/completions',
  },
  {
    id: 'deepseek-anthropic',
    label: 'DeepSeek（Anthropic 协议）',
    description: 'DeepSeek 官方 Claude Code 兼容端点（Messages API）',
    apiFormat: 'anthropic-messages',
    authHeaderMode: 'x-api-key',
    defaultBaseUrl: 'https://api.deepseek.com/anthropic',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    envVarHint: 'ANTHROPIC_AUTH_TOKEN / DEEPSEEK_API_KEY',
    docsHint: 'x-api-key + anthropic-version → /anthropic/v1/messages',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    description: 'Anthropic 官方 Messages API，支持 Claude Sonnet / Haiku',
    apiFormat: 'anthropic-messages',
    authHeaderMode: 'x-api-key',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-haiku-4-5',
    suggestedModels: ['claude-haiku-4-5', 'claude-sonnet-4-5'],
    envVarHint: 'ANTHROPIC_API_KEY',
    docsHint: 'x-api-key + anthropic-version: 2023-06-01 → /v1/messages',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    description: 'OpenAI 官方接口，支持 Chat Completions 与 Responses API',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    suggestedModels: ['gpt-4.1-mini', 'gpt-5-mini', 'gpt-4o-mini'],
    envVarHint: 'OPENAI_API_KEY',
    docsHint: 'Authorization: Bearer <OPENAI_API_KEY> → /v1/chat/completions',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    description: 'Gemini Developer API（OpenAI 兼容端点）',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    envVarHint: 'GEMINI_API_KEY',
    docsHint: 'Authorization: Bearer <GEMINI_API_KEY> → /v1beta/openai/chat/completions',
  },
  {
    id: 'moonshot',
    label: 'Kimi（Moonshot）',
    description: '月之暗面国内开放平台（同时提供 /anthropic 端点）',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2.5',
    suggestedModels: ['kimi-k2.5', 'moonshot-v1-auto'],
    envVarHint: 'MOONSHOT_API_KEY',
    docsHint: 'Authorization: Bearer <API_KEY> → /v1/chat/completions',
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    description: 'MiniMax 国内开放平台（同时提供 /anthropic 端点）',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-M2.5',
    suggestedModels: ['MiniMax-M2.5', 'MiniMax-Text-01'],
    envVarHint: 'MINIMAX_API_KEY',
    docsHint: 'Authorization: Bearer <API_KEY> → /v1/chat/completions',
  },
  {
    id: 'volcengine',
    label: '火山方舟 Ark',
    description: '字节火山方舟（按量 /api/v3；Coding Plan 请改填 /api/coding/v3）',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'deepseek-v3-250324',
    suggestedModels: ['deepseek-v3-250324', 'doubao-seed-1-6-flash'],
    envVarHint: 'ARK_API_KEY',
    docsHint: '自带版本号路径 /api/v3，不额外追加 /v1',
  },
  {
    id: 'longcat',
    label: 'LongCat（美团）',
    description: '美团 LongCat API 平台（Chat 与 Anthropic 端点均使用 Bearer 鉴权）',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://api.longcat.chat/openai/v1',
    defaultModel: 'LongCat-Flash-Chat',
    suggestedModels: ['LongCat-Flash-Chat', 'LongCat-Flash-Thinking'],
    envVarHint: 'LONGCAT_API_KEY',
    docsHint: 'Authorization: Bearer <API_KEY>（Anthropic 端点 https://api.longcat.chat/anthropic 亦用 Bearer）',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    description: '多模型统一聚合路由（OpenAI 兼容格式）',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-chat',
    suggestedModels: ['deepseek/deepseek-chat', 'anthropic/claude-haiku-4.5', 'openai/gpt-4.1-mini'],
    envVarHint: 'OPENROUTER_API_KEY',
    docsHint: 'Authorization: Bearer <OPENROUTER_API_KEY>',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    description: '智谱开放平台 OpenAI 兼容端点',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5-flash',
    suggestedModels: ['glm-4.5-flash', 'glm-4.5-air', 'glm-4.5'],
    envVarHint: 'ZHIPU_API_KEY',
    docsHint: 'Authorization: Bearer <API_KEY> → /api/paas/v4/chat/completions',
  },
  {
    id: 'ollama',
    label: 'Ollama 本地模型',
    description: '本机 Ollama 零外网推理，默认免 API Key',
    apiFormat: 'openai-completions',
    authHeaderMode: 'none',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:7b',
    suggestedModels: ['qwen2.5-coder:7b', 'deepseek-r1:8b', 'llama3.2:3b'],
    docsHint: '本地无鉴权 → http://127.0.0.1:11434/v1/chat/completions',
  },
  {
    id: 'custom',
    label: '自定义网关 / 中转',
    description: '任意内部代理、OneAPI、LiteLLM 或私有兼容网关',
    apiFormat: 'openai-completions',
    authHeaderMode: 'bearer',
    defaultBaseUrl: 'http://127.0.0.1:3000/v1',
    defaultModel: '',
    suggestedModels: [],
    docsHint: '自由指定 Base URL、协议格式（Chat / Responses / Anthropic）与鉴权头',
  },
];

export function defaultAuthHeaderMode(apiFormat: LlmApiFormat): LlmAuthHeaderMode {
  return apiFormat === 'anthropic-messages' ? 'x-api-key' : 'bearer';
}

export function normalizeLlmApiFormat(raw: string | undefined): LlmApiFormat {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === 'anthropic-messages' || s === 'anthropic') {
    return 'anthropic-messages';
  }
  if (s === 'openai-responses' || s === 'responses') {
    return 'openai-responses';
  }
  return 'openai-completions';
}

export function maskSecretApiKey(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= 4) {
    return `${trimmed.slice(0, 1)}***`;
  }
  if (trimmed.length <= 10) {
    return `${trimmed.slice(0, 4)}***`;
  }
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

/**
 * 将用户填写的 baseUrl 与协议格式规范化为最终请求 URL，避免出现重复路径段。
 */
export function resolveLlmEndpointUrl(baseUrl: string, apiFormat: LlmApiFormat): string {
  const cleaned = baseUrl.trim().replace(/\/+$/u, '');
  if (cleaned.length === 0) return '';

  switch (apiFormat) {
    case 'openai-completions': {
      if (cleaned.endsWith('/chat/completions')) {
        return cleaned;
      }
      return `${cleaned}/chat/completions`;
    }
    case 'openai-responses': {
      if (cleaned.endsWith('/responses')) {
        return cleaned;
      }
      return `${cleaned}/responses`;
    }
    case 'anthropic-messages': {
      if (cleaned.endsWith('/messages')) {
        return cleaned;
      }
      if (cleaned.endsWith('/v1')) {
        return `${cleaned}/messages`;
      }
      return `${cleaned}/v1/messages`;
    }
  }
}

export function scrubSecretFromText(text: string, secret: string | undefined): string {
  if (typeof secret !== 'string') return text;
  const trimmed = secret.trim();
  if (trimmed.length < 4) return text;
  return text.split(trimmed).join('***');
}
