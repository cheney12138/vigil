// ============================================================================
// Pi Model Config Resolver — 零硬编码的本地 LLM 配置发现
//
// 优先级：显式参数 > 环境变量 AGENT_PULSE_LLM_* > 读取 Pi 的
// `~/.pi/agent/models.json`（在 providers 中找 api === 'openai-completions'
// 且有 deepseek 模型的 provider，优先本地代理与 flash 型号）。
//
// 安全红线：本文件绝不打印、记录或抛出任何包含 apiKey 的错误信息；
// 解析失败一律安静返回 undefined，由调用方回落到 NoOp 诊断器。
// ============================================================================

import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ResolvedLlmConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly source: 'explicit' | 'env' | 'pi-models-json';
  readonly providerName?: string;
}

export interface ResolveLlmConfigOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly modelsJsonPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const ENV_KEYS = {
  baseUrl: 'AGENT_PULSE_LLM_BASE_URL',
  model: 'AGENT_PULSE_LLM_MODEL',
  apiKey: 'AGENT_PULSE_LLM_API_KEY',
} as const;

/** 允许从这些环境变量补齐 apiKey（显式参数优先）。 */
const API_KEY_FALLBACK_KEYS = [ENV_KEYS.apiKey, 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY'] as const;

const OPENAI_COMPATIBLE_API = 'openai-completions';
const LOCAL_HOST_PATTERN = /(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])/i;

function readNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pickApiKey(
  explicit: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const direct = readNonEmpty(explicit);
  if (direct !== undefined) return direct;
  for (const key of API_KEY_FALLBACK_KEYS) {
    const fromEnv = readNonEmpty(env[key]);
    if (fromEnv !== undefined) return fromEnv;
  }
  return '';
}

// ---------------------------------------------------------------------------
// ~/.pi/agent/models.json 解析
// ---------------------------------------------------------------------------

interface ModelEntry {
  readonly id: string;
  readonly api?: string;
}

interface ProviderEntry {
  readonly name: string;
  readonly api?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly models: readonly ModelEntry[];
  readonly order: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseModelEntries(value: unknown): ModelEntry[] {
  if (!Array.isArray(value)) return [];
  const models: ModelEntry[] = [];
  for (const raw of value) {
    const record = asRecord(raw);
    if (record === undefined) continue;
    const id = readNonEmpty(record['id']);
    if (id === undefined) continue;
    const api = readNonEmpty(record['api']);
    models.push(api !== undefined ? { id, api } : { id });
  }
  return models;
}

function parseProviders(raw: string): ProviderEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const root = asRecord(parsed);
  if (root === undefined) return [];
  const providersRecord = asRecord(root['providers']);
  if (providersRecord === undefined) return [];

  const providers: ProviderEntry[] = [];
  let order = 0;
  for (const [name, value] of Object.entries(providersRecord)) {
    const record = asRecord(value);
    if (record === undefined) continue;

    const api = readNonEmpty(record['api']);
    const baseUrl = readNonEmpty(record['baseUrl']);
    const apiKey = readNonEmpty(record['apiKey']);

    providers.push({
      name,
      ...(api !== undefined ? { api } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      models: parseModelEntries(record['models']),
      order,
    });
    order += 1;
  }
  return providers;
}

interface ModelCandidate {
  readonly providerName: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly providerOrder: number;
  readonly model: ModelEntry;
  readonly score: number;
}

function isOpenAiCompletionsProvider(provider: ProviderEntry): boolean {
  return provider.api === OPENAI_COMPATIBLE_API && provider.baseUrl !== undefined;
}

function isDeepSeekModel(model: ModelEntry): boolean {
  return model.id.toLowerCase().includes('deepseek');
}

function scoreModel(provider: ProviderEntry, model: ModelEntry): number {
  let score = 0;
  const lowerId = model.id.toLowerCase();
  if (lowerId.includes('flash')) score += 2;
  if (lowerId.includes('cli')) score += 1;
  if (lowerId.includes('personal')) score -= 1;
  const localProxy =
    LOCAL_HOST_PATTERN.test(provider.baseUrl ?? '') || provider.name.toLowerCase().includes('catboss');
  if (localProxy) score += 2;
  return score;
}

function rankCandidates(providers: readonly ProviderEntry[]): ModelCandidate[] {
  const candidates: ModelCandidate[] = [];
  for (const provider of providers) {
    const baseUrl = provider.baseUrl;
    if (provider.api !== OPENAI_COMPATIBLE_API || baseUrl === undefined) continue;
    for (const model of provider.models) {
      if (!isDeepSeekModel(model)) continue;
      candidates.push({
        providerName: provider.name,
        baseUrl,
        ...(provider.apiKey !== undefined ? { apiKey: provider.apiKey } : {}),
        providerOrder: provider.order,
        model,
        score: scoreModel(provider, model),
      });
    }
  }
  return candidates.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return a.providerOrder - b.providerOrder;
  });
}

function loadModelsJson(modelsPath: string): ProviderEntry[] {
  try {
    return parseProviders(readFileSync(modelsPath, 'utf8'));
  } catch {
    return [];
  }
}

function defaultModelsJsonPath(): string {
  return path.join(os.homedir(), '.pi', 'agent', 'models.json');
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 解析一份可用的 LLM 配置；找不到就返回 `undefined`，绝不抛异常。
 *
 * apiKey 有可能为空字符串（本地代理常不需要鉴权），适配器此时不会发送 Authorization 头。
 */
export function resolveLlmConfig(options?: ResolveLlmConfigOptions): ResolvedLlmConfig | undefined {
  const opts = options ?? {};
  const env = opts.env ?? process.env;

  const explicitBaseUrl = readNonEmpty(opts.baseUrl);
  const explicitModel = readNonEmpty(opts.model);

  // 1) 显式 baseUrl + model（apiKey 可用显式值或环境变量补齐）。
  if (explicitBaseUrl !== undefined && explicitModel !== undefined) {
    return {
      baseUrl: explicitBaseUrl,
      apiKey: pickApiKey(opts.apiKey, env),
      model: explicitModel,
      source: 'explicit',
    };
  }

  const envBaseUrl = readNonEmpty(env[ENV_KEYS.baseUrl]);
  const envModel = explicitModel ?? readNonEmpty(env[ENV_KEYS.model]);

  // 2) 环境变量装配。
  if (envBaseUrl !== undefined && envModel !== undefined) {
    return {
      baseUrl: envBaseUrl,
      apiKey: pickApiKey(opts.apiKey, env),
      model: envModel,
      source: 'env',
    };
  }

  // 3) 自动读 ~/.pi/agent/models.json。
  const modelsPath = readNonEmpty(opts.modelsJsonPath) ?? defaultModelsJsonPath();
  const providers = loadModelsJson(modelsPath);
  if (providers.length === 0) return undefined;

  if (explicitModel !== undefined) {
    const matched = providers
      .flatMap((provider) => {
        const baseUrl = provider.baseUrl;
        if (baseUrl === undefined) return [];
        const compatible = isOpenAiCompletionsProvider(provider) ? 0 : 1;
        return provider.models
          .filter((model) => model.id.toLowerCase() === explicitModel.toLowerCase())
          .map((model) => ({ provider, model, baseUrl, compatible }));
      })
      .sort((a, b) => a.compatible - b.compatible || a.provider.order - b.provider.order);

    const hit = matched[0];
    if (hit !== undefined) {
      return {
        baseUrl: hit.baseUrl,
        apiKey: pickApiKey(hit.provider.apiKey, env),
        model: hit.model.id,
        source: 'pi-models-json',
        providerName: hit.provider.name,
      };
    }

    // 模型 ID 未在文件里登记：退化为「用最强 provider 的地址 + 用户指定的 model」。
    const fallbackCandidate = rankCandidates(providers)[0];
    if (fallbackCandidate !== undefined) {
      return {
        baseUrl: fallbackCandidate.baseUrl,
        apiKey: pickApiKey(fallbackCandidate.apiKey ?? opts.apiKey, env),
        model: explicitModel,
        source: 'pi-models-json',
        providerName: fallbackCandidate.providerName,
      };
    }
    return undefined;
  }

  const best = rankCandidates(providers)[0];
  if (best === undefined) return undefined;

  return {
    baseUrl: best.baseUrl,
    apiKey: pickApiKey(best.apiKey, env),
    model: best.model.id,
    source: 'pi-models-json',
    providerName: best.providerName,
  };
}
