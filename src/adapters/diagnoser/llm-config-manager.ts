// ============================================================================
// LlmConfigManager — 统一外部模型配置管理器与多源本机自动发现
//
// 职责：
//   1. 持久化分离：~/.vigil/models.json（明文配置，绝无 key）+ ~/.vigil/secrets.json（0600 密钥）。
//   2. 多源本机自动发现（readOnly: true）：
//      - ~/.pi/agent/models.json（全量 provider + 模型级 apiFormat 覆盖）
//      - ~/.claude/settings.json
//      - ~/.codex/config.toml
//      - ~/.cc-switch/cc-switch.db（本地代理网关 + 已保存 providers）
//      - 环境变量（AGENT_PULSE_LLM_* / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY）
//   3. 双角色路由解析（diagnosis / assetReview 独立绑定或继承），支持开箱打分优选。
//   4. 安全红线：对外快照（LlmConfigSnapshot）严禁透出明文 apiKey。
// ============================================================================

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  clampDailyAutoDiagnoseLimit,
  DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
  defaultAuthHeaderMode,
  LLM_PROVIDER_PRESETS,
  maskSecretApiKey,
  normalizeLlmApiFormat,
  type LlmActiveRoleView,
  type LlmApiFormat,
  type LlmAuthHeaderMode,
  type LlmConfigSaveRequest,
  type LlmConfigSaveResult,
  type LlmConfigSnapshot,
  type LlmConfigTestRequest,
  type LlmConnectivityTestResult,
  type LlmModelOption,
  type LlmProfileSource,
  type LlmProviderPresetId,
  type LlmProviderProfileView,
  type LlmRoleBinding,
} from '../../domain/llm-config.js';
import type { LlmUsageRecord, UsageLedgerPort } from '../../ports/index.js';
import { testLlmEndpoint, type LlmTokenUsage } from './llm-http-client.js';

const EMPTY_USAGE: LlmTokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  promptCacheHitTokens: 0,
};

export interface ResolvedLlmEndpoint {
  readonly profileId: string;
  readonly providerName: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat: LlmApiFormat;
  readonly authHeaderMode: LlmAuthHeaderMode;
  readonly source: LlmProfileSource;
  readonly sourceDetail: string;
  readonly timeoutMs?: number;
}

export interface LlmConfigManagerOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly modelsJsonPath?: string;
  readonly secretsJsonPath?: string;
  readonly piModelsJsonPath?: string;
  readonly claudeSettingsPath?: string;
  readonly codexConfigPath?: string;
  readonly ccSwitchDbPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly defaultEnabled?: boolean;
  readonly usageLedger?: UsageLedgerPort;
  readonly explicitOverride?: {
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly model?: string;
    readonly apiFormat?: LlmApiFormat;
  };
}

interface InternalProfile {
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
  readonly readOnly: boolean;
  readonly timeoutMs?: number;
  readonly discoveryOrder: number;
}

interface PersistedProfile {
  readonly id: string;
  readonly name: string;
  readonly presetId?: LlmProviderPresetId;
  readonly apiFormat: LlmApiFormat;
  readonly authHeaderMode: LlmAuthHeaderMode;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly models: readonly LlmModelOption[];
  readonly timeoutMs?: number;
}

interface PersistedModelsFile {
  readonly version: 1;
  readonly enabled: boolean;
  readonly dailyAutoDiagnoseLimit?: number;
  readonly diagnosis?: LlmRoleBinding;
  readonly assetReview?: LlmRoleBinding;
  readonly profiles: readonly PersistedProfile[];
  readonly updatedAt: number;
}

const LOCAL_HOST_PATTERN = /(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

function readJsonFile(filePath: string): unknown {
  try {
    if (!existsSync(filePath)) return undefined;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

function readTextFile(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function atomicWriteFile(filePath: string, content: string, mode?: number): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
  if (mode !== undefined) {
    chmodSync(tmpPath, mode);
  }
  renameSync(tmpPath, filePath);
  if (mode !== undefined) {
    chmodSync(filePath, mode);
  }
}

function slugifyName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 24);
  return slug.length > 0 ? slug : 'provider';
}

function normalizeModelOptions(
  models: readonly LlmModelOption[] | undefined,
  defaultModel: string,
  fallbackApiFormat: LlmApiFormat,
): LlmModelOption[] {
  const out: LlmModelOption[] = [];
  const seen = new Set<string>();

  if (Array.isArray(models)) {
    for (const item of models) {
      const id = readNonEmpty(item?.id);
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      const name = readNonEmpty(item?.name);
      const apiFormat = item?.apiFormat !== undefined ? normalizeLlmApiFormat(item.apiFormat) : undefined;
      out.push({
        id,
        ...(name !== undefined ? { name } : {}),
        ...(apiFormat !== undefined ? { apiFormat } : {}),
      });
    }
  }

  const trimmedDefault = defaultModel.trim();
  if (trimmedDefault.length > 0 && !seen.has(trimmedDefault)) {
    out.unshift({ id: trimmedDefault, apiFormat: fallbackApiFormat });
  }

  return out;
}

function parseRoleBinding(raw: unknown): LlmRoleBinding | undefined {
  const rec = asRecord(raw);
  if (rec === undefined) return undefined;
  const profileId = readNonEmpty(rec['profileId']);
  const model = readNonEmpty(rec['model']);
  if (profileId === undefined || model === undefined) return undefined;
  const rawFormat = readNonEmpty(rec['apiFormat']);
  return {
    profileId,
    model,
    ...(rawFormat !== undefined ? { apiFormat: normalizeLlmApiFormat(rawFormat) } : {}),
  };
}

function parseAuthHeaderMode(raw: unknown, apiFormat: LlmApiFormat): LlmAuthHeaderMode {
  if (raw === 'bearer' || raw === 'x-api-key' || raw === 'none') {
    return raw;
  }
  return defaultAuthHeaderMode(apiFormat);
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '#' && !inDouble && !inSingle) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

interface CodexParsedToml {
  readonly model?: string;
  readonly modelProvider?: string;
  readonly providers: readonly {
    readonly key: string;
    readonly name?: string;
    readonly baseUrl: string;
    readonly wireApi?: string;
    readonly envKey?: string;
  }[];
}

function parseCodexToml(raw: string): CodexParsedToml {
  let topModel: string | undefined;
  let topModelProvider: string | undefined;
  let currentSection: string | undefined;

  const providerFields = new Map<string, Record<string, string>>();

  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;

    const sectionMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (sectionMatch !== null) {
      currentSection = sectionMatch[1]!.trim();
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/u.exec(line);
    if (kvMatch === null) continue;

    const key = kvMatch[1]!;
    const value = unquoteTomlValue(kvMatch[2]!);

    if (currentSection === undefined) {
      if (key === 'model') topModel = readNonEmpty(value);
      if (key === 'model_provider') topModelProvider = readNonEmpty(value);
      continue;
    }

    const providerMatch = /^model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))$/u.exec(
      currentSection,
    );
    if (providerMatch !== null) {
      const providerKey = providerMatch[1] ?? providerMatch[2] ?? providerMatch[3]!;
      let fields = providerFields.get(providerKey);
      if (fields === undefined) {
        fields = {};
        providerFields.set(providerKey, fields);
      }
      fields[key] = value;
    }
  }

  const providers: {
    key: string;
    name?: string;
    baseUrl: string;
    wireApi?: string;
    envKey?: string;
  }[] = [];

  for (const [providerKey, fields] of providerFields.entries()) {
    const baseUrl = readNonEmpty(fields['base_url']);
    if (baseUrl === undefined) continue;
    const name = readNonEmpty(fields['name']);
    const wireApi = readNonEmpty(fields['wire_api']);
    const envKey = readNonEmpty(fields['env_key']);
    providers.push({
      key: providerKey,
      ...(name !== undefined ? { name } : {}),
      baseUrl,
      ...(wireApi !== undefined ? { wireApi } : {}),
      ...(envKey !== undefined ? { envKey } : {}),
    });
  }

  return {
    ...(topModel !== undefined ? { model: topModel } : {}),
    ...(topModelProvider !== undefined ? { modelProvider: topModelProvider } : {}),
    providers,
  };
}

type CcSwitchTableName = 'providers' | 'proxy_config';

interface CcSwitchExtractedProvider {
  readonly baseUrl: string;
  readonly secret: string;
  readonly apiFormat: LlmApiFormat;
  readonly defaultModel: string;
  readonly models: readonly LlmModelOption[];
}

function ccSwitchTableExists(db: DatabaseSync, tableName: CcSwitchTableName): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: unknown } | undefined;
  return typeof row?.name === 'string';
}

function ccSwitchTableColumns(db: DatabaseSync, tableName: CcSwitchTableName): Set<string> {
  if (tableName !== 'providers' && tableName !== 'proxy_config') {
    return new Set();
  }
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string' && row.name.length > 0) {
      cols.add(row.name);
    }
  }
  return cols;
}

function extractCcSwitchModels(rawModels: unknown): LlmModelOption[] {
  const out: LlmModelOption[] = [];
  if (Array.isArray(rawModels)) {
    for (const item of rawModels) {
      if (typeof item === 'string') {
        const id = readNonEmpty(item);
        if (id !== undefined) out.push({ id });
        continue;
      }
      const mRec = asRecord(item);
      if (mRec === undefined) continue;
      const id = readNonEmpty(mRec['id']);
      if (id === undefined) continue;
      const name = readNonEmpty(mRec['name']);
      const rawApi = readNonEmpty(mRec['api']) ?? readNonEmpty(mRec['apiFormat']);
      out.push({
        id,
        ...(name !== undefined ? { name } : {}),
        ...(rawApi !== undefined ? { apiFormat: normalizeLlmApiFormat(rawApi) } : {}),
      });
    }
    return out;
  }

  const mapRec = asRecord(rawModels);
  if (mapRec !== undefined) {
    for (const [modelId, rawVal] of Object.entries(mapRec)) {
      const id = readNonEmpty(modelId);
      if (id === undefined) continue;
      const mRec = asRecord(rawVal);
      const name = readNonEmpty(mRec?.['name']);
      const rawApi = readNonEmpty(mRec?.['api']) ?? readNonEmpty(mRec?.['apiFormat']);
      out.push({
        id,
        ...(name !== undefined ? { name } : {}),
        ...(rawApi !== undefined ? { apiFormat: normalizeLlmApiFormat(rawApi) } : {}),
      });
    }
  }
  return out;
}

function extractCcSwitchClaudeProvider(
  rec: Record<string, unknown>,
): CcSwitchExtractedProvider | undefined {
  const envRec = asRecord(rec['env']);
  if (envRec === undefined) return undefined;

  const envBaseUrl = readNonEmpty(envRec['ANTHROPIC_BASE_URL']);
  const secret =
    readNonEmpty(envRec['ANTHROPIC_AUTH_TOKEN']) ?? readNonEmpty(envRec['ANTHROPIC_API_KEY']) ?? '';
  if (envBaseUrl === undefined && secret.length === 0) {
    return undefined;
  }

  const modelEnvKeys = [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
  ] as const;

  const modelIds: string[] = [];
  const seen = new Set<string>();
  for (const key of modelEnvKeys) {
    const val = readNonEmpty(envRec[key]);
    if (val !== undefined && !seen.has(val)) {
      seen.add(val);
      modelIds.push(val);
    }
  }
  if (modelIds.length === 0) {
    modelIds.push('claude-haiku-4-5');
  }

  const apiFormat: LlmApiFormat = 'anthropic-messages';
  return {
    baseUrl: envBaseUrl ?? 'https://api.anthropic.com',
    secret,
    apiFormat,
    defaultModel: modelIds[0]!,
    models: modelIds.map((id) => ({ id, apiFormat })),
  };
}

function extractCcSwitchCodexProvider(
  rec: Record<string, unknown>,
  appType: string,
  env: Readonly<Record<string, string | undefined>>,
): CcSwitchExtractedProvider | undefined {
  if (typeof rec['config'] !== 'string') return undefined;
  const parsed = parseCodexToml(rec['config']);
  const provider =
    (parsed.modelProvider !== undefined
      ? parsed.providers.find((p) => p.key === parsed.modelProvider)
      : undefined) ?? parsed.providers[0];
  const auth = asRecord(rec['auth']);
  const authKey =
    readNonEmpty(auth?.['OPENAI_API_KEY']) ??
    (provider?.envKey !== undefined ? readNonEmpty(env[provider.envKey]) : undefined) ??
    '';
  const baseUrl = provider?.baseUrl ?? (authKey.length > 0 ? 'https://api.openai.com/v1' : undefined);
  if (baseUrl === undefined) return undefined;

  const apiFormat = normalizeLlmApiFormat(
    provider?.wireApi ?? (appType === 'codex' ? 'openai-responses' : undefined),
  );
  const defaultModel = parsed.model ?? 'gpt-4.1-mini';
  return {
    baseUrl,
    secret: authKey,
    apiFormat,
    defaultModel,
    models: [{ id: defaultModel, apiFormat }],
  };
}

function extractCcSwitchGenericProvider(
  rec: Record<string, unknown>,
  appType: string,
): CcSwitchExtractedProvider | undefined {
  const options = asRecord(rec['options']);
  const baseUrl =
    readNonEmpty(options?.['baseURL']) ??
    readNonEmpty(options?.['baseUrl']) ??
    readNonEmpty(options?.['base_url']) ??
    readNonEmpty(rec['baseUrl']) ??
    readNonEmpty(rec['baseURL']) ??
    readNonEmpty(rec['base_url']);
  const secret =
    readNonEmpty(options?.['apiKey']) ??
    readNonEmpty(options?.['api_key']) ??
    readNonEmpty(rec['apiKey']) ??
    readNonEmpty(rec['api_key']) ??
    readNonEmpty(rec['token']) ??
    '';

  if (appType === 'gemini' && (baseUrl === undefined || secret.length === 0)) {
    return undefined;
  }
  if (baseUrl === undefined) {
    return undefined;
  }

  const extractedModels = extractCcSwitchModels(rec['models']);
  const defaultModel =
    readNonEmpty(rec['defaultModel']) ??
    readNonEmpty(rec['model']) ??
    extractedModels[0]?.id ??
    '';
  const apiFormat = normalizeLlmApiFormat(
    readNonEmpty(rec['api']) ??
      readNonEmpty(rec['apiFormat']) ??
      readNonEmpty(rec['wire_api']) ??
      extractedModels[0]?.apiFormat,
  );
  const models = normalizeModelOptions(extractedModels, defaultModel, apiFormat);
  return {
    baseUrl,
    secret,
    apiFormat,
    defaultModel,
    models,
  };
}

function scorePiCandidate(profile: InternalProfile, modelId: string): number {
  let score = 0;
  const lowerId = modelId.toLowerCase();
  if (lowerId.includes('flash')) score += 2;
  if (lowerId.includes('cli')) score += 1;
  if (lowerId.includes('personal')) score -= 1;
  const localProxy =
    LOCAL_HOST_PATTERN.test(profile.baseUrl) || profile.name.toLowerCase().includes('catboss');
  if (localProxy) score += 2;
  return score;
}

function resolveModelApiFormat(
  profile: InternalProfile,
  modelId: string,
  explicitBindingFormat?: LlmApiFormat,
): LlmApiFormat {
  if (explicitBindingFormat !== undefined) return explicitBindingFormat;
  const matched = profile.models.find((m) => m.id === modelId);
  if (matched?.apiFormat !== undefined) return matched.apiFormat;
  return profile.apiFormat;
}

function resolveAuthModeForFormat(
  profile: InternalProfile,
  resolvedFormat: LlmApiFormat,
): LlmAuthHeaderMode {
  if (profile.source === 'vigil-config') {
    return profile.authHeaderMode;
  }
  if (resolvedFormat !== profile.apiFormat) {
    return defaultAuthHeaderMode(resolvedFormat);
  }
  return profile.authHeaderMode;
}

function toActiveRoleView(
  endpoint: ResolvedLlmEndpoint,
  inheritsDiagnosis?: boolean,
): LlmActiveRoleView {
  const trimmedKey = endpoint.apiKey.trim();
  const maskedApiKey = maskSecretApiKey(trimmedKey);
  return {
    profileId: endpoint.profileId,
    providerName: endpoint.providerName,
    model: endpoint.model,
    apiFormat: endpoint.apiFormat,
    authHeaderMode: endpoint.authHeaderMode,
    baseUrl: endpoint.baseUrl,
    source: endpoint.source,
    sourceDetail: endpoint.sourceDetail,
    hasApiKey: trimmedKey.length > 0,
    ...(maskedApiKey !== undefined ? { maskedApiKey } : {}),
    ...(inheritsDiagnosis !== undefined ? { inheritsDiagnosis } : {}),
  };
}

export class LlmConfigManager {
  private readonly modelsJsonPath: string;
  private readonly secretsJsonPath: string;
  private readonly piModelsJsonPath: string;
  private readonly claudeSettingsPath: string;
  private readonly codexConfigPath: string;
  private readonly ccSwitchDbPath: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fetchImpl?: typeof fetch;
  private readonly defaultEnabled: boolean;
  private readonly usageLedger?: UsageLedgerPort;
  private readonly explicitOverride?: LlmConfigManagerOptions['explicitOverride'];

  private enabled: boolean;
  private dailyAutoDiagnoseLimit: number = DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT;
  private diagnosis?: LlmRoleBinding;
  private assetReview?: LlmRoleBinding;
  private updatedAt = 0;

  private customProfiles: PersistedProfile[] = [];
  private customSecrets = new Map<string, string>();
  private discoveredProfiles: InternalProfile[] = [];
  private discoveredSecrets = new Map<string, string>();

  constructor(options?: LlmConfigManagerOptions) {
    const homeDir = options?.homeDir ?? os.homedir();
    const vigilRoot = options?.vigilRoot ?? path.join(homeDir, '.vigil');

    this.modelsJsonPath = options?.modelsJsonPath ?? path.join(vigilRoot, 'models.json');
    this.secretsJsonPath = options?.secretsJsonPath ?? path.join(vigilRoot, 'secrets.json');
    this.piModelsJsonPath =
      options?.piModelsJsonPath ?? path.join(homeDir, '.pi', 'agent', 'models.json');
    this.claudeSettingsPath =
      options?.claudeSettingsPath ?? path.join(homeDir, '.claude', 'settings.json');
    this.codexConfigPath = options?.codexConfigPath ?? path.join(homeDir, '.codex', 'config.toml');
    this.ccSwitchDbPath =
      options?.ccSwitchDbPath ?? path.join(homeDir, '.cc-switch', 'cc-switch.db');
    this.env = options?.env ?? process.env;
    this.fetchImpl = options?.fetchImpl;
    this.defaultEnabled = options?.defaultEnabled ?? true;
    this.usageLedger = options?.usageLedger;
    this.explicitOverride = options?.explicitOverride;
    this.enabled = this.defaultEnabled;

    this.refresh();
  }

  refresh(): LlmConfigSnapshot {
    this.loadPersisted();
    this.discoverLocalProfiles();
    return this.getSnapshot();
  }

  getDailyAutoDiagnoseLimit(): number {
    return this.dailyAutoDiagnoseLimit;
  }

  getSnapshot(): LlmConfigSnapshot {
    const allProfiles = this.getAllInternalProfiles();
    const views: LlmProviderProfileView[] = allProfiles.map((profile) => {
      const secret = this.getSecret(profile.id) ?? '';
      const hasApiKey = secret.trim().length > 0;
      const maskedApiKey = maskSecretApiKey(secret);
      return {
        id: profile.id,
        name: profile.name,
        ...(profile.presetId !== undefined ? { presetId: profile.presetId } : {}),
        source: profile.source,
        sourceDetail: profile.sourceDetail,
        apiFormat: profile.apiFormat,
        authHeaderMode: profile.authHeaderMode,
        baseUrl: profile.baseUrl,
        defaultModel: profile.defaultModel,
        models: profile.models,
        hasApiKey,
        ...(maskedApiKey !== undefined ? { maskedApiKey } : {}),
        readOnly: profile.readOnly,
        ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
      };
    });

    const diag = this.resolveActiveDiagnosis();
    const { endpoint: reviewEndpoint, inheritsDiagnosis } = this.resolveActiveAssetReviewInternal(diag);

    return {
      enabled: this.enabled,
      dailyAutoDiagnoseLimit: this.dailyAutoDiagnoseLimit,
      ...(this.diagnosis !== undefined ? { diagnosis: this.diagnosis } : {}),
      ...(this.assetReview !== undefined ? { assetReview: this.assetReview } : {}),
      ...(diag !== undefined ? { activeDiagnosis: toActiveRoleView(diag) } : {}),
      ...(reviewEndpoint !== undefined
        ? { activeAssetReview: toActiveRoleView(reviewEndpoint, inheritsDiagnosis) }
        : {}),
      profiles: views,
      presets: LLM_PROVIDER_PRESETS,
      configPath: this.modelsJsonPath,
      updatedAt: this.updatedAt,
    };
  }

  resolveActiveDiagnosis(): ResolvedLlmEndpoint | undefined {
    if (!this.enabled) return undefined;

    const allProfiles = this.getAllInternalProfiles();

    // 1) 显式 diagnosis 绑定
    if (this.diagnosis !== undefined) {
      const boundProfile = allProfiles.find((p) => p.id === this.diagnosis!.profileId);
      if (boundProfile !== undefined) {
        return this.buildEndpointFromProfile(
          boundProfile,
          this.diagnosis.model,
          this.diagnosis.apiFormat,
        );
      }
    }

    // 2) CLI / 调用方显式覆盖
    const overrideBaseUrl = readNonEmpty(this.explicitOverride?.baseUrl);
    const overrideModel = readNonEmpty(this.explicitOverride?.model);
    if (overrideBaseUrl !== undefined && overrideModel !== undefined) {
      const apiFormat = this.explicitOverride?.apiFormat ?? 'openai-completions';
      return {
        profileId: 'override:explicit',
        providerName: 'CLI 显式覆盖',
        baseUrl: overrideBaseUrl,
        apiKey: this.explicitOverride?.apiKey ?? '',
        model: overrideModel,
        apiFormat,
        authHeaderMode: defaultAuthHeaderMode(apiFormat),
        source: 'env',
        sourceDetail: 'explicit-override',
      };
    }

    // 3) 用户的自定义 profile（若有）
    const firstCustom = allProfiles.find(
      (p) => p.source === 'vigil-config' && p.baseUrl.length > 0 && p.defaultModel.length > 0,
    );
    if (firstCustom !== undefined) {
      return this.buildEndpointFromProfile(firstCustom, firstCustom.defaultModel);
    }

    // 4) 自动发现优选：env:agent-pulse -> Pi models.json 打分优选 -> 其余环境/本地客户端兜底
    const envPulse = allProfiles.find((p) => p.id === 'discovered:env:agent-pulse');
    if (envPulse !== undefined) {
      return this.buildEndpointFromProfile(envPulse, envPulse.defaultModel);
    }

    const piBest = this.pickBestPiProfile(allProfiles, overrideModel);
    if (piBest !== undefined) {
      return piBest;
    }

    const fallbackOrder = [
      'discovered:env:deepseek',
      'discovered:env:anthropic',
      'discovered:env:openai',
      'discovered:claude:settings',
    ];
    for (const id of fallbackOrder) {
      const found = allProfiles.find((p) => p.id === id);
      if (found !== undefined && found.defaultModel.length > 0) {
        return this.buildEndpointFromProfile(found, found.defaultModel);
      }
    }

    const anyCodexOrPi = allProfiles.find(
      (p) => (p.source === 'codex-config' || p.source === 'pi-models-json') && p.defaultModel.length > 0,
    );
    if (anyCodexOrPi !== undefined) {
      return this.buildEndpointFromProfile(anyCodexOrPi, anyCodexOrPi.defaultModel);
    }

    const ccSwitchCandidates = allProfiles.filter(
      (p) => p.source === 'cc-switch' && p.defaultModel.length > 0,
    );
    if (ccSwitchCandidates.length > 0) {
      const preferred =
        ccSwitchCandidates.find((p) => {
          const hasKey = (this.getSecret(p.id) ?? '').trim().length > 0;
          const isLocalProxy = LOCAL_HOST_PATTERN.test(p.baseUrl);
          return hasKey || isLocalProxy;
        }) ?? ccSwitchCandidates[0]!;
      return this.buildEndpointFromProfile(preferred, preferred.defaultModel);
    }

    return undefined;
  }

  resolveActiveAssetReview(): ResolvedLlmEndpoint | undefined {
    return this.resolveActiveAssetReviewInternal().endpoint;
  }

  /**
   * 旁路 /btw 提问专用的可用端点解析（决策 5A）：
   * 即使 this.enabled == false，只要用户主动触发且本机存在可调用凭证/本地代理，仍按优先级直连。
   * 不会修改 resolveActiveDiagnosis() 或 getSnapshot() 的行为。
   */
  resolveActiveBtwEndpoint(): ResolvedLlmEndpoint | undefined {
    const allProfiles = this.getAllInternalProfiles();

    // 1) 显式 assetReview 绑定
    if (this.assetReview !== undefined) {
      const boundProfile = allProfiles.find((p) => p.id === this.assetReview!.profileId);
      if (boundProfile !== undefined) {
        const candidate = this.buildEndpointFromProfile(
          boundProfile,
          this.assetReview.model,
          this.assetReview.apiFormat,
        );
        if (this.isCallableEndpoint(candidate)) return candidate;
      }
    }

    // 1b) 若主诊断已启用且无显式 assetReview 覆盖，优先复用主诊断完全相同的可用端点
    if (this.enabled && this.assetReview === undefined) {
      const diag = this.resolveActiveDiagnosis();
      if (diag !== undefined && this.isCallableEndpoint(diag)) {
        return diag;
      }
    }

    // 2) 显式 diagnosis 绑定
    if (this.diagnosis !== undefined) {
      const boundProfile = allProfiles.find((p) => p.id === this.diagnosis!.profileId);
      if (boundProfile !== undefined) {
        const candidate = this.buildEndpointFromProfile(
          boundProfile,
          this.diagnosis.model,
          this.diagnosis.apiFormat,
        );
        if (this.isCallableEndpoint(candidate)) return candidate;
      }
    }

    // 3) CLI / 调用方显式覆盖
    const overrideBaseUrl = readNonEmpty(this.explicitOverride?.baseUrl);
    const overrideModel = readNonEmpty(this.explicitOverride?.model);
    if (overrideBaseUrl !== undefined && overrideModel !== undefined) {
      const apiFormat = this.explicitOverride?.apiFormat ?? 'openai-completions';
      const candidate: ResolvedLlmEndpoint = {
        profileId: 'override:explicit',
        providerName: 'CLI 显式覆盖',
        baseUrl: overrideBaseUrl,
        apiKey: this.explicitOverride?.apiKey ?? '',
        model: overrideModel,
        apiFormat,
        authHeaderMode: defaultAuthHeaderMode(apiFormat),
        source: 'env',
        sourceDetail: 'explicit-override',
      };
      if (this.isCallableEndpoint(candidate)) return candidate;
    }

    // 4) 用户自定义 vigil-config profile
    for (const profile of allProfiles) {
      if (profile.source !== 'vigil-config') continue;
      if (profile.baseUrl.length === 0 || profile.defaultModel.length === 0) continue;
      const candidate = this.buildEndpointFromProfile(profile, profile.defaultModel);
      if (this.isCallableEndpoint(candidate)) return candidate;
    }

    // 5) env:agent-pulse
    const envPulse = allProfiles.find((p) => p.id === 'discovered:env:agent-pulse');
    if (envPulse !== undefined && envPulse.defaultModel.length > 0) {
      const candidate = this.buildEndpointFromProfile(envPulse, envPulse.defaultModel);
      if (this.isCallableEndpoint(candidate)) return candidate;
    }

    // 6a) 优先复用与主诊断完全一致的 Pi profile（避免切换到未经验证的其它模型）
    const piDiagCandidate = this.pickBestPiProfile(allProfiles, overrideModel);
    if (piDiagCandidate !== undefined && this.isCallableEndpoint(piDiagCandidate)) {
      return piDiagCandidate;
    }

    // 6b) 兜底：当主诊断偏好未命中可用 Pi 模型（如无 deepseek）时，再打分优选快速/本地 Pi profile
    const piBest = this.pickBestBtwPiProfile(allProfiles, overrideModel);
    if (piBest !== undefined) return piBest;

    // 7) 环境变量 providers + 8) claude:settings
    const fallbackOrder = [
      'discovered:env:deepseek',
      'discovered:env:anthropic',
      'discovered:env:openai',
      'discovered:claude:settings',
    ];
    for (const id of fallbackOrder) {
      const found = allProfiles.find((p) => p.id === id);
      if (found === undefined || found.defaultModel.length === 0) continue;
      const candidate = this.buildEndpointFromProfile(found, found.defaultModel);
      if (this.isCallableEndpoint(candidate)) return candidate;
    }

    // 9) codex-config
    for (const profile of allProfiles) {
      if (profile.source !== 'codex-config' || profile.defaultModel.length === 0) continue;
      const candidate = this.buildEndpointFromProfile(profile, profile.defaultModel);
      if (this.isCallableEndpoint(candidate)) return candidate;
    }

    // 10) 其余 pi-models-json
    for (const profile of allProfiles) {
      if (profile.source !== 'pi-models-json' || profile.defaultModel.length === 0) continue;
      const candidate = this.buildEndpointFromProfile(profile, profile.defaultModel);
      if (this.isCallableEndpoint(candidate)) return candidate;
    }

    // 11) cc-switch
    for (const profile of allProfiles) {
      if (profile.source !== 'cc-switch' || profile.defaultModel.length === 0) continue;
      const candidate = this.buildEndpointFromProfile(profile, profile.defaultModel);
      if (this.isCallableEndpoint(candidate)) return candidate;
    }

    return undefined;
  }

  save(req: LlmConfigSaveRequest): LlmConfigSaveResult {
    let savedProfileId: string | undefined;
    let secretsDirty = false;

    if (req.upsertProfile !== undefined) {
      const input = req.upsertProfile;
      const name = input.name.trim();
      const baseUrl = input.baseUrl.trim();
      if (name.length === 0 || baseUrl.length === 0) {
        return {
          ok: false,
          message: '渠道名称和 Base URL 不能为空',
          snapshot: this.getSnapshot(),
        };
      }

      const apiFormat = normalizeLlmApiFormat(input.apiFormat);
      const authHeaderMode = parseAuthHeaderMode(input.authHeaderMode, apiFormat);
      const rawDefaultModel = input.defaultModel.trim();
      const models = normalizeModelOptions(input.models, rawDefaultModel, apiFormat);
      const defaultModel = rawDefaultModel.length > 0 ? rawDefaultModel : (models[0]?.id ?? '');

      const requestedId = readNonEmpty(input.id);
      let profileId: string;
      if (requestedId !== undefined && !requestedId.startsWith('discovered:')) {
        profileId = requestedId;
      } else {
        profileId = `custom:${slugifyName(name)}-${randomBytes(3).toString('hex')}`;
      }

      const existingIdx = this.customProfiles.findIndex((p) => p.id === profileId);

      // 密钥处理：clearApiKey -> 非空 apiKey -> copyKeyFromProfileId -> 保留已有
      let nextSecret = this.customSecrets.get(profileId);
      if (input.clearApiKey === true) {
        nextSecret = undefined;
        secretsDirty = true;
      } else if (typeof input.apiKey === 'string' && input.apiKey.trim().length > 0) {
        nextSecret = input.apiKey.trim();
        secretsDirty = true;
      } else if (readNonEmpty(input.copyKeyFromProfileId) !== undefined) {
        const copied = this.getSecret(input.copyKeyFromProfileId!.trim());
        if (copied !== undefined && copied.trim().length > 0) {
          nextSecret = copied.trim();
          secretsDirty = true;
        }
      }

      const timeoutMs = readPositiveInt(input.timeoutMs);
      const newProfile: PersistedProfile = {
        id: profileId,
        name,
        ...(input.presetId !== undefined ? { presetId: input.presetId } : {}),
        apiFormat,
        authHeaderMode,
        baseUrl,
        defaultModel,
        models,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };

      if (existingIdx >= 0) {
        this.customProfiles[existingIdx] = newProfile;
      } else {
        this.customProfiles.push(newProfile);
      }

      if (nextSecret !== undefined && nextSecret.length > 0) {
        this.customSecrets.set(profileId, nextSecret);
      } else {
        this.customSecrets.delete(profileId);
      }

      savedProfileId = profileId;
    }

    if (req.deleteProfileId !== undefined) {
      const targetId = req.deleteProfileId.trim();
      this.customProfiles = this.customProfiles.filter((p) => p.id !== targetId);
      if (this.customSecrets.delete(targetId)) {
        secretsDirty = true;
      }
      if (this.diagnosis?.profileId === targetId) {
        this.diagnosis = undefined;
      }
      if (this.assetReview?.profileId === targetId) {
        this.assetReview = undefined;
      }
    }

    if (req.enabled !== undefined) {
      this.enabled = req.enabled;
    }
    if (typeof req.dailyAutoDiagnoseLimit === 'number' && Number.isFinite(req.dailyAutoDiagnoseLimit)) {
      this.dailyAutoDiagnoseLimit = clampDailyAutoDiagnoseLimit(req.dailyAutoDiagnoseLimit);
    }

    const allProfilesAfterMutation = this.getAllInternalProfiles();

    if (req.diagnosis !== undefined) {
      if (req.diagnosis === null) {
        this.diagnosis = undefined;
      } else {
        const target = allProfilesAfterMutation.find((p) => p.id === req.diagnosis!.profileId);
        if (target === undefined) {
          return {
            ok: false,
            message: `指定的诊断渠道不存在：${req.diagnosis.profileId}`,
            snapshot: this.getSnapshot(),
          };
        }
        this.diagnosis = {
          profileId: target.id,
          model: req.diagnosis.model.trim() || target.defaultModel,
          ...(req.diagnosis.apiFormat !== undefined
            ? { apiFormat: normalizeLlmApiFormat(req.diagnosis.apiFormat) }
            : {}),
        };
      }
    }

    if (req.assetReview !== undefined) {
      if (req.assetReview === null) {
        this.assetReview = undefined;
      } else {
        const target = allProfilesAfterMutation.find((p) => p.id === req.assetReview!.profileId);
        if (target === undefined) {
          return {
            ok: false,
            message: `指定的资产复核渠道不存在：${req.assetReview.profileId}`,
            snapshot: this.getSnapshot(),
          };
        }
        this.assetReview = {
          profileId: target.id,
          model: req.assetReview.model.trim() || target.defaultModel,
          ...(req.assetReview.apiFormat !== undefined
            ? { apiFormat: normalizeLlmApiFormat(req.assetReview.apiFormat) }
            : {}),
        };
      }
    }

    this.updatedAt = Date.now();
    this.persistModelsFile();
    if (secretsDirty || this.customSecrets.size > 0) {
      this.persistSecretsFile();
    }

    return {
      ok: true,
      message: '模型配置已保存',
      ...(savedProfileId !== undefined ? { savedProfileId } : {}),
      snapshot: this.getSnapshot(),
    };
  }

  async testConnectivity(req: LlmConfigTestRequest): Promise<LlmConnectivityTestResult> {
    const profileId = readNonEmpty(req.profileId);

    if (profileId !== undefined) {
      const profile = this.getAllInternalProfiles().find((p) => p.id === profileId);
      if (profile === undefined) {
        return {
          ok: false,
          latencyMs: 0,
          errorMessage: `未找到模型渠道：${profileId}`,
        };
      }

      const baseUrl = readNonEmpty(req.baseUrl) ?? profile.baseUrl;
      const model = readNonEmpty(req.model) ?? profile.defaultModel ?? profile.models[0]?.id ?? '';
      const apiFormat = req.apiFormat !== undefined
        ? normalizeLlmApiFormat(req.apiFormat)
        : resolveModelApiFormat(profile, model);
      const authHeaderMode = req.authHeaderMode ?? resolveAuthModeForFormat(profile, apiFormat);
      const apiKey = readNonEmpty(req.apiKey) ?? this.getSecret(profile.id) ?? '';
      const timeoutMs = req.timeoutMs ?? profile.timeoutMs;

      const res = await testLlmEndpoint({
        baseUrl,
        apiKey,
        model,
        apiFormat,
        authHeaderMode,
        timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      this.recordConnectivityTestUsage({
        provider: profile.name,
        model: res.model ?? (model || 'unknown'),
        targetId: profileId || model || 'unknown',
        result: res,
      });
      return res;
    }

    const baseUrl = readNonEmpty(req.baseUrl) ?? '';
    const model = readNonEmpty(req.model) ?? '';
    const apiFormat = req.apiFormat !== undefined
      ? normalizeLlmApiFormat(req.apiFormat)
      : 'openai-completions';
    const authHeaderMode = req.authHeaderMode ?? defaultAuthHeaderMode(apiFormat);

    const fallbackId = readNonEmpty(req.fallbackProfileId);
    const apiKey = readNonEmpty(req.apiKey) ?? (fallbackId !== undefined ? this.getSecret(fallbackId) : undefined) ?? '';

    if (baseUrl.length === 0 || model.length === 0) {
      return {
        ok: false,
        latencyMs: 0,
        apiFormat,
        model,
        errorMessage: 'Base URL 与模型 ID 不能为空',
      };
    }

    const fallbackProfile =
      fallbackId !== undefined
        ? this.getAllInternalProfiles().find((p) => p.id === fallbackId)
        : undefined;
    const res = await testLlmEndpoint({
      baseUrl,
      apiKey,
      model,
      apiFormat,
      authHeaderMode,
      timeoutMs: req.timeoutMs,
      fetchImpl: this.fetchImpl,
    });
    this.recordConnectivityTestUsage({
      provider: fallbackProfile?.name ?? apiFormat,
      model: res.model ?? (model || 'unknown'),
      targetId: profileId || model || 'unknown',
      result: res,
    });
    return res;
  }

  private recordConnectivityTestUsage(params: {
    readonly provider: string;
    readonly model: string;
    readonly targetId: string;
    readonly result: LlmConnectivityTestResult;
  }): void {
    const ledger = this.usageLedger;
    if (ledger === undefined) return;

    const usage = params.result.usage ?? EMPTY_USAGE;
    const entry: LlmUsageRecord = {
      ts: Date.now(),
      provider: params.provider,
      model: params.model,
      sessionId: 'llm-settings',
      targetId: params.targetId,
      reason: 'connectivity_test',
      outcome: params.result.ok ? 'remote_call' : 'degraded',
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      promptCacheHitTokens: usage.promptCacheHitTokens,
      latencyMs: Math.max(0, Math.round(params.result.latencyMs)),
    };

    try {
      ledger.record(entry);
    } catch {
      // 账本写盘失败不得中断连通性测试结果返回。
    }
  }

  // --- internals -----------------------------------------------------------

  private resolveActiveAssetReviewInternal(cachedDiag?: ResolvedLlmEndpoint): {
    endpoint: ResolvedLlmEndpoint | undefined;
    inheritsDiagnosis: boolean;
  } {
    if (!this.enabled) {
      return { endpoint: undefined, inheritsDiagnosis: false };
    }

    if (this.assetReview !== undefined) {
      const boundProfile = this.getAllInternalProfiles().find(
        (p) => p.id === this.assetReview!.profileId,
      );
      if (boundProfile !== undefined) {
        return {
          endpoint: this.buildEndpointFromProfile(
            boundProfile,
            this.assetReview.model,
            this.assetReview.apiFormat,
          ),
          inheritsDiagnosis: false,
        };
      }
    }

    const diag = cachedDiag ?? this.resolveActiveDiagnosis();
    return {
      endpoint: diag,
      inheritsDiagnosis: diag !== undefined,
    };
  }

  private buildEndpointFromProfile(
    profile: InternalProfile,
    modelId: string,
    explicitFormat?: LlmApiFormat,
  ): ResolvedLlmEndpoint {
    const effectiveModel = modelId.trim() || profile.defaultModel;
    const apiFormat = resolveModelApiFormat(profile, effectiveModel, explicitFormat);
    const authHeaderMode = resolveAuthModeForFormat(profile, apiFormat);
    const apiKey = this.getSecret(profile.id) ?? '';

    return {
      profileId: profile.id,
      providerName: profile.name,
      baseUrl: profile.baseUrl,
      apiKey,
      model: effectiveModel,
      apiFormat,
      authHeaderMode,
      source: profile.source,
      sourceDetail: profile.sourceDetail,
      ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
    };
  }

  private pickBestPiProfile(
    allProfiles: readonly InternalProfile[],
    overrideModel?: string,
  ): ResolvedLlmEndpoint | undefined {
    const piProfiles = allProfiles.filter((p) => p.source === 'pi-models-json');
    if (piProfiles.length === 0) return undefined;

    if (overrideModel !== undefined) {
      const lowerOverride = overrideModel.toLowerCase();
      const matched: { profile: InternalProfile; modelId: string; compat: number }[] = [];
      for (const profile of piProfiles) {
        for (const m of profile.models) {
          if (m.id.toLowerCase() === lowerOverride) {
            const fmt = resolveModelApiFormat(profile, m.id);
            matched.push({
              profile,
              modelId: m.id,
              compat: fmt === 'openai-completions' ? 0 : 1,
            });
          }
        }
      }
      matched.sort((a, b) => a.compat - b.compat || a.profile.discoveryOrder - b.profile.discoveryOrder);
      if (matched[0] !== undefined) {
        return this.buildEndpointFromProfile(matched[0].profile, matched[0].modelId);
      }
    }

    interface ScoredCandidate {
      profile: InternalProfile;
      modelId: string;
      score: number;
    }

    const anyDeepseekCandidates: ScoredCandidate[] = [];

    for (const profile of piProfiles) {
      for (const m of profile.models) {
        if (!m.id.toLowerCase().includes('deepseek')) continue;
        anyDeepseekCandidates.push({
          profile,
          modelId: m.id,
          score: scorePiCandidate(profile, m.id),
        });
      }
    }

    const pool = anyDeepseekCandidates;
    pool.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.profile.discoveryOrder - b.profile.discoveryOrder;
    });

    if (pool[0] !== undefined) {
      const chosenModel = overrideModel ?? pool[0].modelId;
      return this.buildEndpointFromProfile(pool[0].profile, chosenModel);
    }

    return undefined;
  }

  private isCallableEndpoint(endpoint: ResolvedLlmEndpoint): boolean {
    if (endpoint.baseUrl.trim().length === 0 || endpoint.model.trim().length === 0) {
      return false;
    }
    if (endpoint.apiKey.trim().length > 0) return true;
    if (endpoint.authHeaderMode === 'none') return true;
    return LOCAL_HOST_PATTERN.test(endpoint.baseUrl);
  }

  private pickBestBtwPiProfile(
    allProfiles: readonly InternalProfile[],
    overrideModel?: string,
  ): ResolvedLlmEndpoint | undefined {
    const piProfiles = allProfiles.filter((p) => p.source === 'pi-models-json');
    if (piProfiles.length === 0) return undefined;

    if (overrideModel !== undefined) {
      const lowerOverride = overrideModel.toLowerCase();
      const matched: { endpoint: ResolvedLlmEndpoint; compat: number; order: number }[] = [];
      for (const profile of piProfiles) {
        for (const m of profile.models) {
          if (m.id.toLowerCase() !== lowerOverride) continue;
          const endpoint = this.buildEndpointFromProfile(profile, m.id);
          if (!this.isCallableEndpoint(endpoint)) continue;
          matched.push({
            endpoint,
            compat: endpoint.apiFormat === 'openai-completions' ? 0 : 1,
            order: profile.discoveryOrder,
          });
        }
      }
      matched.sort((a, b) => a.compat - b.compat || a.order - b.order);
      if (matched[0] !== undefined) return matched[0].endpoint;
    }

    const candidates: { endpoint: ResolvedLlmEndpoint; score: number; order: number }[] = [];
    for (const profile of piProfiles) {
      const modelIds = new Set<string>();
      if (profile.defaultModel.length > 0) modelIds.add(profile.defaultModel);
      for (const m of profile.models) {
        if (m.id.trim().length > 0) modelIds.add(m.id.trim());
      }
      for (const modelId of modelIds) {
        const endpoint = this.buildEndpointFromProfile(profile, modelId);
        if (!this.isCallableEndpoint(endpoint)) continue;
        const lowerId = modelId.toLowerCase();
        let score = scorePiCandidate(profile, modelId);
        if (
          lowerId.includes('mini') ||
          lowerId.includes('haiku') ||
          lowerId.includes('lite') ||
          lowerId.includes('nano')
        ) {
          score += 1;
        }
        if (lowerId.includes('deepseek')) score += 1;
        candidates.push({ endpoint, score, order: profile.discoveryOrder });
      }
    }

    candidates.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.order - b.order;
    });
    return candidates[0]?.endpoint;
  }

  private getAllInternalProfiles(): InternalProfile[] {
    const custom: InternalProfile[] = this.customProfiles.map((p, index) => ({
      id: p.id,
      name: p.name,
      ...(p.presetId !== undefined ? { presetId: p.presetId } : {}),
      source: 'vigil-config',
      sourceDetail: '~/.vigil/models.json',
      apiFormat: p.apiFormat,
      authHeaderMode: p.authHeaderMode,
      baseUrl: p.baseUrl,
      defaultModel: p.defaultModel,
      models: p.models,
      readOnly: false,
      ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
      discoveryOrder: index,
    }));
    return [...custom, ...this.discoveredProfiles];
  }

  private getSecret(profileId: string): string | undefined {
    return this.customSecrets.get(profileId) ?? this.discoveredSecrets.get(profileId);
  }

  private loadPersisted(): void {
    const rawModels = asRecord(readJsonFile(this.modelsJsonPath));
    if (rawModels === undefined) {
      this.enabled = this.defaultEnabled;
      this.dailyAutoDiagnoseLimit = DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT;
      this.diagnosis = undefined;
      this.assetReview = undefined;
      this.customProfiles = [];
      this.updatedAt = 0;
    } else {
      this.enabled =
        typeof rawModels['enabled'] === 'boolean' ? rawModels['enabled'] : this.defaultEnabled;
      this.dailyAutoDiagnoseLimit = clampDailyAutoDiagnoseLimit(
        rawModels['dailyAutoDiagnoseLimit'],
        DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
      );
      this.diagnosis = parseRoleBinding(rawModels['diagnosis']);
      this.assetReview = parseRoleBinding(rawModels['assetReview']);
      this.updatedAt = readPositiveInt(rawModels['updatedAt']) ?? 0;

      const profiles: PersistedProfile[] = [];
      const rawProfiles = rawModels['profiles'];
      if (Array.isArray(rawProfiles)) {
        for (const item of rawProfiles) {
          const rec = asRecord(item);
          if (rec === undefined) continue;
          const id = readNonEmpty(rec['id']);
          const name = readNonEmpty(rec['name']);
          const baseUrl = readNonEmpty(rec['baseUrl']);
          if (id === undefined || name === undefined || baseUrl === undefined) continue;

          const apiFormat = normalizeLlmApiFormat(readNonEmpty(rec['apiFormat']));
          const authHeaderMode = parseAuthHeaderMode(rec['authHeaderMode'], apiFormat);
          const defaultModel = readNonEmpty(rec['defaultModel']) ?? '';
          const rawPreset = readNonEmpty(rec['presetId']) as LlmProviderPresetId | undefined;
          const timeoutMs = readPositiveInt(rec['timeoutMs']);

          const rawModelsList = Array.isArray(rec['models'])
            ? (rec['models'] as LlmModelOption[])
            : undefined;
          const models = normalizeModelOptions(rawModelsList, defaultModel, apiFormat);

          profiles.push({
            id,
            name,
            ...(rawPreset !== undefined ? { presetId: rawPreset } : {}),
            apiFormat,
            authHeaderMode,
            baseUrl,
            defaultModel,
            models,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
        }
      }
      this.customProfiles = profiles;
    }

    this.customSecrets.clear();
    const rawSecrets = asRecord(readJsonFile(this.secretsJsonPath));
    if (rawSecrets !== undefined) {
      for (const [k, v] of Object.entries(rawSecrets)) {
        const secret = readNonEmpty(v);
        if (secret !== undefined) {
          this.customSecrets.set(k, secret);
        }
      }
    }
  }

  private persistModelsFile(): void {
    const payload: PersistedModelsFile = {
      version: 1,
      enabled: this.enabled,
      dailyAutoDiagnoseLimit: this.dailyAutoDiagnoseLimit,
      ...(this.diagnosis !== undefined ? { diagnosis: this.diagnosis } : {}),
      ...(this.assetReview !== undefined ? { assetReview: this.assetReview } : {}),
      profiles: this.customProfiles,
      updatedAt: this.updatedAt,
    };
    atomicWriteFile(this.modelsJsonPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  private persistSecretsFile(): void {
    const out: Record<string, string> = {};
    for (const [k, v] of this.customSecrets.entries()) {
      out[k] = v;
    }
    atomicWriteFile(this.secretsJsonPath, `${JSON.stringify(out, null, 2)}\n`, 0o600);
  }

  private discoverLocalProfiles(): void {
    this.discoveredProfiles = [];
    this.discoveredSecrets.clear();
    let order = 0;

    // 1) ~/.pi/agent/models.json
    const piRoot = asRecord(readJsonFile(this.piModelsJsonPath));
    const piProviders = asRecord(piRoot?.['providers']);
    if (piProviders !== undefined) {
      for (const [providerName, rawVal] of Object.entries(piProviders)) {
        const rec = asRecord(rawVal);
        if (rec === undefined) continue;
        const baseUrl = readNonEmpty(rec['baseUrl']);
        if (baseUrl === undefined) continue;

        const models: LlmModelOption[] = [];
        const rawModels = rec['models'];
        if (Array.isArray(rawModels)) {
          for (const rawM of rawModels) {
            const mRec = asRecord(rawM);
            if (mRec === undefined) continue;
            const id = readNonEmpty(mRec['id']);
            if (id === undefined) continue;
            const name = readNonEmpty(mRec['name']);
            const rawApi = readNonEmpty(mRec['api']);
            models.push({
              id,
              ...(name !== undefined ? { name } : {}),
              ...(rawApi !== undefined ? { apiFormat: normalizeLlmApiFormat(rawApi) } : {}),
            });
          }
        }

        const rawProviderApi = readNonEmpty(rec['api']);
        const apiFormat = normalizeLlmApiFormat(rawProviderApi ?? models[0]?.apiFormat);
        const authHeaderMode = defaultAuthHeaderMode(apiFormat);
        const apiKey = readNonEmpty(rec['apiKey']) ?? '';
        const profileId = `discovered:pi:${providerName}`;

        if (apiKey.length > 0) {
          this.discoveredSecrets.set(profileId, apiKey);
        }

        const defaultModel = models[0]?.id ?? '';
        this.discoveredProfiles.push({
          id: profileId,
          name: providerName,
          source: 'pi-models-json',
          sourceDetail: '~/.pi/agent/models.json',
          apiFormat,
          authHeaderMode,
          baseUrl,
          defaultModel,
          models,
          readOnly: true,
          discoveryOrder: order++,
        });
      }
    }

    // 2) ~/.claude/settings.json
    const claudeRoot = asRecord(readJsonFile(this.claudeSettingsPath));
    const claudeEnv = asRecord(claudeRoot?.['env']);
    if (claudeEnv !== undefined) {
      const baseUrl = readNonEmpty(claudeEnv['ANTHROPIC_BASE_URL']);
      const authToken = readNonEmpty(claudeEnv['ANTHROPIC_AUTH_TOKEN']);
      const apiKeyEnv = readNonEmpty(claudeEnv['ANTHROPIC_API_KEY']);
      if (baseUrl !== undefined || authToken !== undefined || apiKeyEnv !== undefined) {
        const profileId = 'discovered:claude:settings';
        const effectiveBaseUrl = baseUrl ?? 'https://api.anthropic.com';
        const defaultModel = readNonEmpty(claudeEnv['ANTHROPIC_MODEL']) ?? 'claude-haiku-4-5';
        const fastModel = readNonEmpty(claudeEnv['ANTHROPIC_SMALL_FAST_MODEL']);
        const models: LlmModelOption[] = [
          { id: defaultModel, apiFormat: 'anthropic-messages' },
          ...(fastModel !== undefined && fastModel !== defaultModel
            ? [{ id: fastModel, apiFormat: 'anthropic-messages' as const }]
            : []),
        ];
        const secret = authToken ?? apiKeyEnv ?? '';
        if (secret.length > 0) {
          this.discoveredSecrets.set(profileId, secret);
        }

        this.discoveredProfiles.push({
          id: profileId,
          name: 'Claude Code (settings.json)',
          presetId: 'anthropic',
          source: 'claude-settings',
          sourceDetail: '~/.claude/settings.json',
          apiFormat: 'anthropic-messages',
          authHeaderMode: defaultAuthHeaderMode('anthropic-messages'),
          baseUrl: effectiveBaseUrl,
          defaultModel,
          models,
          readOnly: true,
          discoveryOrder: order++,
        });
      }
    }

    // 3) ~/.codex/config.toml
    const codexRaw = readTextFile(this.codexConfigPath);
    if (codexRaw !== undefined) {
      const parsed = parseCodexToml(codexRaw);
      for (const provider of parsed.providers) {
        const apiFormat = normalizeLlmApiFormat(provider.wireApi);
        const profileId = `discovered:codex:${provider.key}`;
        const defaultModel = parsed.model ?? 'gpt-4.1-mini';
        const secret = provider.envKey !== undefined ? readNonEmpty(this.env[provider.envKey]) : undefined;
        if (secret !== undefined) {
          this.discoveredSecrets.set(profileId, secret);
        }
        this.discoveredProfiles.push({
          id: profileId,
          name: provider.name ? `${provider.name} (Codex)` : `Codex · ${provider.key}`,
          source: 'codex-config',
          sourceDetail: '~/.codex/config.toml',
          apiFormat,
          authHeaderMode: defaultAuthHeaderMode(apiFormat),
          baseUrl: provider.baseUrl,
          defaultModel,
          models: [{ id: defaultModel, apiFormat }],
          readOnly: true,
          discoveryOrder: order++,
        });
      }
    }

    // 4) ~/.cc-switch/cc-switch.db（只读发现本地代理与已保存 providers）
    order = this.discoverCcSwitchProfiles(order);

    // 5) 环境变量发现
    const envBaseUrl = readNonEmpty(this.env['AGENT_PULSE_LLM_BASE_URL']);
    const envModel = readNonEmpty(this.env['AGENT_PULSE_LLM_MODEL']);
    if (envBaseUrl !== undefined && envModel !== undefined) {
      const apiFormat = normalizeLlmApiFormat(readNonEmpty(this.env['AGENT_PULSE_LLM_API_FORMAT']));
      const profileId = 'discovered:env:agent-pulse';
      const secret =
        readNonEmpty(this.env['AGENT_PULSE_LLM_API_KEY']) ??
        readNonEmpty(this.env['DEEPSEEK_API_KEY']) ??
        readNonEmpty(this.env['OPENAI_API_KEY']);
      if (secret !== undefined) {
        this.discoveredSecrets.set(profileId, secret);
      }
      this.discoveredProfiles.push({
        id: profileId,
        name: '环境变量 (AGENT_PULSE_LLM_*)',
        source: 'env',
        sourceDetail: 'AGENT_PULSE_LLM_BASE_URL',
        apiFormat,
        authHeaderMode: defaultAuthHeaderMode(apiFormat),
        baseUrl: envBaseUrl,
        defaultModel: envModel,
        models: [{ id: envModel, apiFormat }],
        readOnly: true,
        discoveryOrder: order++,
      });
    }

    const deepseekKey = readNonEmpty(this.env['DEEPSEEK_API_KEY']);
    if (deepseekKey !== undefined) {
      const profileId = 'discovered:env:deepseek';
      this.discoveredSecrets.set(profileId, deepseekKey);
      this.discoveredProfiles.push({
        id: profileId,
        name: 'DeepSeek (环境变量)',
        presetId: 'deepseek',
        source: 'env',
        sourceDetail: 'DEEPSEEK_API_KEY',
        apiFormat: 'openai-completions',
        authHeaderMode: 'bearer',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-chat',
        models: [
          { id: 'deepseek-chat', apiFormat: 'openai-completions' },
          { id: 'deepseek-reasoner', apiFormat: 'openai-completions' },
        ],
        readOnly: true,
        discoveryOrder: order++,
      });
    }

    const anthropicKey = readNonEmpty(this.env['ANTHROPIC_API_KEY']);
    if (anthropicKey !== undefined) {
      const profileId = 'discovered:env:anthropic';
      this.discoveredSecrets.set(profileId, anthropicKey);
      this.discoveredProfiles.push({
        id: profileId,
        name: 'Anthropic (环境变量)',
        presetId: 'anthropic',
        source: 'env',
        sourceDetail: 'ANTHROPIC_API_KEY',
        apiFormat: 'anthropic-messages',
        authHeaderMode: 'x-api-key',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-haiku-4-5',
        models: [
          { id: 'claude-haiku-4-5', apiFormat: 'anthropic-messages' },
          { id: 'claude-sonnet-4-5', apiFormat: 'anthropic-messages' },
        ],
        readOnly: true,
        discoveryOrder: order++,
      });
    }

    const openaiKey = readNonEmpty(this.env['OPENAI_API_KEY']);
    if (openaiKey !== undefined) {
      const profileId = 'discovered:env:openai';
      this.discoveredSecrets.set(profileId, openaiKey);
      this.discoveredProfiles.push({
        id: profileId,
        name: 'OpenAI (环境变量)',
        presetId: 'openai',
        source: 'env',
        sourceDetail: 'OPENAI_API_KEY',
        apiFormat: 'openai-completions',
        authHeaderMode: 'bearer',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4.1-mini',
        models: [
          { id: 'gpt-4.1-mini', apiFormat: 'openai-completions' },
          { id: 'gpt-5-mini', apiFormat: 'openai-completions' },
          { id: 'gpt-4o-mini', apiFormat: 'openai-completions' },
        ],
        readOnly: true,
        discoveryOrder: order++,
      });
    }
  }

  private discoverCcSwitchProfiles(startOrder: number): number {
    if (!existsSync(this.ccSwitchDbPath)) return startOrder;

    let order = startOrder;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.ccSwitchDbPath, { readOnly: true });
      const usedIds = new Set<string>(this.discoveredProfiles.map((p) => p.id));

      // A) 本地代理网关（proxy_config 表，可选）
      if (ccSwitchTableExists(db, 'proxy_config')) {
        const proxyCols = ccSwitchTableColumns(db, 'proxy_config');
        const wantedCols = [
          'app_type',
          'enabled',
          'proxy_enabled',
          'listen_address',
          'listen_port',
        ].filter((col) => proxyCols.has(col));

        if (wantedCols.length > 0 && (proxyCols.has('enabled') || proxyCols.has('proxy_enabled'))) {
          const rows = db
            .prepare(`SELECT ${wantedCols.join(', ')} FROM proxy_config`)
            .all() as Record<string, unknown>[];
          const seenProxyEndpoints = new Set<string>();

          for (const row of rows) {
            const enabled = row['enabled'];
            const proxyEnabled = row['proxy_enabled'];
            if (
              enabled !== 1 &&
              enabled !== true &&
              proxyEnabled !== 1 &&
              proxyEnabled !== true
            ) {
              continue;
            }

            const appType =
              readNonEmpty(
                typeof row['app_type'] === 'string'
                  ? row['app_type']
                  : String(row['app_type'] ?? 'claude'),
              )?.toLowerCase() ?? 'claude';
            const rawHost =
              readNonEmpty(
                typeof row['listen_address'] === 'string' ? row['listen_address'] : undefined,
              ) ?? '127.0.0.1';
            const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
            const rawPort =
              typeof row['listen_port'] === 'number'
                ? row['listen_port']
                : Number(row['listen_port']);
            const port =
              Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 15721;

            let apiFormat: LlmApiFormat;
            let baseUrl: string;
            let defaultModel: string;
            let label: string;

            if (appType === 'claude') {
              apiFormat = 'anthropic-messages';
              baseUrl = `http://${host}:${port}`;
              defaultModel = 'claude-haiku-4-5';
              label = 'Claude';
            } else if (appType === 'codex') {
              apiFormat = 'openai-responses';
              baseUrl = `http://${host}:${port}/v1`;
              defaultModel = 'gpt-4.1-mini';
              label = 'Codex';
            } else if (appType === 'opencode' || appType === 'pi') {
              apiFormat = 'openai-completions';
              baseUrl = `http://${host}:${port}/v1`;
              defaultModel = '';
              label = appType === 'opencode' ? 'OpenCode' : 'Pi';
            } else {
              continue;
            }

            const proxyKey = `${baseUrl}\0${apiFormat}`;
            if (seenProxyEndpoints.has(proxyKey)) continue;
            seenProxyEndpoints.add(proxyKey);

            const baseId = `discovered:cc-switch:proxy:${slugifyName(appType)}`;
            let profileId = baseId;
            let suffix = 2;
            while (usedIds.has(profileId)) {
              profileId = `${baseId}-${suffix}`;
              suffix += 1;
            }
            usedIds.add(profileId);

            this.discoveredProfiles.push({
              id: profileId,
              name: `CC Switch 本地代理（${label}）`,
              source: 'cc-switch',
              sourceDetail: '~/.cc-switch/cc-switch.db（本地代理）',
              apiFormat,
              authHeaderMode: defaultAuthHeaderMode(apiFormat),
              baseUrl,
              defaultModel,
              models: defaultModel.length > 0 ? [{ id: defaultModel, apiFormat }] : [],
              readOnly: true,
              discoveryOrder: order++,
            });
          }
        }
      }

      // B) 已保存 providers（providers 表）
      if (ccSwitchTableExists(db, 'providers')) {
        const providerCols = ccSwitchTableColumns(db, 'providers');
        if (
          providerCols.has('id') &&
          providerCols.has('app_type') &&
          providerCols.has('name') &&
          providerCols.has('settings_config')
        ) {
          const hasIsCurrent = providerCols.has('is_current');
          const sql = `SELECT id, app_type, name, settings_config${hasIsCurrent ? ', is_current' : ''} FROM providers${hasIsCurrent ? ' ORDER BY is_current DESC, rowid ASC' : ''} LIMIT 48`;
          const rows = db.prepare(sql).all() as Record<string, unknown>[];
          const seenFingerprints = new Set<string>();
          let emittedCount = 0;

          for (const row of rows) {
            if (emittedCount >= 24) break;

            const rawId = readNonEmpty(
              row['id'] !== undefined && row['id'] !== null ? String(row['id']) : undefined,
            );
            const appType = readNonEmpty(
              row['app_type'] !== undefined && row['app_type'] !== null
                ? String(row['app_type'])
                : undefined,
            )?.toLowerCase();
            const rawName = readNonEmpty(
              row['name'] !== undefined && row['name'] !== null ? String(row['name']) : undefined,
            );
            const rawSettings = readNonEmpty(
              typeof row['settings_config'] === 'string' ? row['settings_config'] : undefined,
            );
            if (
              rawId === undefined ||
              appType === undefined ||
              rawName === undefined ||
              rawSettings === undefined
            ) {
              continue;
            }

            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(rawSettings);
            } catch {
              continue;
            }
            const rec = asRecord(parsedJson);
            if (rec === undefined) continue;

            let extracted: CcSwitchExtractedProvider | undefined;
            if (asRecord(rec['env']) !== undefined) {
              extracted = extractCcSwitchClaudeProvider(rec);
            } else if (typeof rec['config'] === 'string') {
              extracted = extractCcSwitchCodexProvider(rec, appType, this.env);
            } else {
              extracted = extractCcSwitchGenericProvider(rec, appType);
            }
            if (extracted === undefined) continue;

            const fingerprint = `${extracted.apiFormat}\0${extracted.baseUrl}\0${extracted.secret}`;
            if (seenFingerprints.has(fingerprint)) continue;
            seenFingerprints.add(fingerprint);

            const baseId = `discovered:cc-switch:${slugifyName(appType)}:${slugifyName(rawId)}`;
            let profileId = baseId;
            let suffix = 2;
            while (usedIds.has(profileId)) {
              profileId = `${baseId}-${suffix}`;
              suffix += 1;
            }
            usedIds.add(profileId);

            if (extracted.secret.length > 0) {
              this.discoveredSecrets.set(profileId, extracted.secret);
            }

            const isCurrent =
              hasIsCurrent && (row['is_current'] === 1 || row['is_current'] === true);
            const name = isCurrent ? `${rawName}（CC Switch · 当前）` : `${rawName}（CC Switch）`;

            this.discoveredProfiles.push({
              id: profileId,
              name,
              source: 'cc-switch',
              sourceDetail: `~/.cc-switch/cc-switch.db · ${appType}`,
              apiFormat: extracted.apiFormat,
              authHeaderMode: defaultAuthHeaderMode(extracted.apiFormat),
              baseUrl: extracted.baseUrl,
              defaultModel: extracted.defaultModel,
              models: extracted.models,
              readOnly: true,
              discoveryOrder: order++,
            });
            emittedCount += 1;
          }
        }
      }

      return order;
    } catch {
      return order;
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
}
