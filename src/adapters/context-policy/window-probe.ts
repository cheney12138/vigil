// ============================================================================
// FsHarnessWindowProbe — 只读探测本机各 Agent 的真实模型窗口、Harness 上限与外部配置
//
// 实现 `HarnessWindowProbePort`：
// - Pi: 读取 `~/.pi/agent/models.json` 与 `~/.pi/agent/settings.json`，提取激活模型真实
//   `contextWindow` 并枚举全部 `contextWindow >= 400_000` 的 `${provider}/${model.id}` 键；
// - Codex: 读取 `~/.codex/models_cache.json` 与 `~/.codex/config.toml`（核查
//   `model_context_window` 与 `model_auto_compact_token_limit`），缺省对齐 `258_400`；
// - Claude Code: 读取 `~/.claude/settings.json`（`autoCompactWindow` / `modelSettings` /
//   `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`）与 `process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`；
// - Tier 3 工具（antigravity / workbuddy / copilot / dsh）: 探测安装态并标记观察态。
// ============================================================================

import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import {
  CLAUDE_DEFAULT_RESERVE_TOKENS,
  CODEX_DEFAULT_EFFECTIVE_WINDOW,
  DEFAULT_SAFETY_MARGIN_TOKENS,
  PI_DEFAULT_RESERVE_TOKENS,
  lookupModelSpec,
} from '../../domain/context-policy.js';
import type { ManagedAgentSourceId } from '../../domain/types.js';
import type {
  HarnessWindowProbePort,
  ProbedHarnessContextInfo,
} from '../../ports/context-policy.js';
import {
  parseJsoncObject,
  readTomlRootIntegerKey,
  readTomlRootKeyRaw,
  readTomlRootStringKey,
} from '../shared/surgical-config-editor.js';

export const PI_LARGE_MODEL_MIN_WINDOW = 400_000;

export interface PiLargeModelEntry {
  readonly key: string;
  readonly provider: string;
  readonly modelId: string;
  readonly contextWindow: number;
}

export interface DetailedProbedHarnessContextInfo extends ProbedHarnessContextInfo {
  readonly piDefaultProvider?: string;
  readonly piDefaultModel?: string;
  readonly piActiveModelKey?: string;
  readonly piLargeModels?: readonly PiLargeModelEntry[];
  readonly piModelOverrides?: Readonly<Record<string, number>>;
  readonly piGlobalReserveTokens?: number;
  readonly codexModelContextWindow?: number;
  readonly codexAutoCompactLimit?: number;
  readonly codexRawAutoCompactValue?: string;
  readonly claudeAutoCompactWindow?: number;
  readonly claudeModelSettingsAutoCompactWindow?: number;
  readonly claudeEnvOverrideSource?: 'process_env' | 'settings_env';
}

export interface FsHarnessWindowProbeOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly piDir?: string;
  readonly codexRoot?: string;
  readonly claudeRoot?: string;
  readonly antigravityRoot?: string;
  readonly workBuddyRoot?: string;
  readonly dshRoot?: string;
  readonly copilotRoot?: string;
}

const ALL_SOURCE_IDS: readonly ManagedAgentSourceId[] = [
  'pi',
  'codex',
  'claude-code',
  'antigravity',
  'workbuddy',
  'copilot',
  'dsh',
];

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function isDirectorySync(targetPath: string): boolean {
  try {
    return existsSync(targetPath) && statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isCommandInPathSync(commandName: string, envSource: NodeJS.ProcessEnv | undefined): boolean {
  const pathEnv = envSource?.['PATH'];
  if (typeof pathEnv !== 'string' || pathEnv.length === 0) return false;
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    try {
      const fullPath = join(trimmed, commandName);
      if (existsSync(fullPath) && !statSync(fullPath).isDirectory()) {
        return true;
      }
    } catch {
      /* ignore inaccessible PATH entries */
    }
  }
  return false;
}

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

async function readOptionalJsonObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  const raw = await readOptionalText(filePath);
  if (raw === undefined || raw.trim().length === 0) return undefined;
  try {
    return parseJsoncObject(raw, filePath);
  } catch {
    return undefined;
  }
}

function toPublicProbedInfo(detailed: DetailedProbedHarnessContextInfo): ProbedHarnessContextInfo {
  return {
    sourceId: detailed.sourceId,
    installed: detailed.installed,
    ...(detailed.modelLabel === undefined ? {} : { modelLabel: detailed.modelLabel }),
    ...(detailed.modelPhysicalWindow === undefined
      ? {}
      : { modelPhysicalWindow: detailed.modelPhysicalWindow }),
    ...(detailed.harnessEffectiveWindow === undefined
      ? {}
      : { harnessEffectiveWindow: detailed.harnessEffectiveWindow }),
    ...(detailed.harnessReserveTokens === undefined
      ? {}
      : { harnessReserveTokens: detailed.harnessReserveTokens }),
    ...(detailed.configPath === undefined ? {} : { configPath: detailed.configPath }),
    ...(detailed.externalConfiguredTokens === undefined
      ? {}
      : { externalConfiguredTokens: detailed.externalConfiguredTokens }),
    ...(detailed.externalEnvOverrideVar === undefined
      ? {}
      : { externalEnvOverrideVar: detailed.externalEnvOverrideVar }),
    ...(detailed.externalEnvOverrideValue === undefined
      ? {}
      : { externalEnvOverrideValue: detailed.externalEnvOverrideValue }),
  };
}

export class FsHarnessWindowProbe implements HarnessWindowProbePort {
  private readonly homeDir: string;
  private readonly isIsolatedHome: boolean;
  private readonly envSource: NodeJS.ProcessEnv | undefined;
  private readonly piDir: string;
  private readonly codexRoot: string;
  private readonly claudeRoot: string;
  private readonly antigravityRoot: string;
  private readonly geminiConfigDir: string;
  private readonly workBuddyRoot: string;
  private readonly dshRoot: string;
  private readonly copilotRoot: string;

  constructor(options: FsHarnessWindowProbeOptions = {}) {
    const explicitHome = nonEmptyTrimmed(options.homeDir);
    this.isIsolatedHome = explicitHome !== undefined;
    this.homeDir = explicitHome ?? homedir();
    this.envSource = options.env ?? (this.isIsolatedHome ? undefined : process.env);

    this.piDir = nonEmptyTrimmed(options.piDir) ?? join(this.homeDir, '.pi');
    this.codexRoot =
      nonEmptyTrimmed(options.codexRoot) ??
      nonEmptyTrimmed(this.envSource?.['CODEX_HOME']) ??
      join(this.homeDir, '.codex');
    this.claudeRoot =
      nonEmptyTrimmed(options.claudeRoot) ??
      nonEmptyTrimmed(this.envSource?.['CLAUDE_CONFIG_DIR']) ??
      join(this.homeDir, '.claude');
    this.antigravityRoot =
      nonEmptyTrimmed(options.antigravityRoot) ?? join(this.homeDir, '.gemini', 'antigravity');
    this.geminiConfigDir = join(this.homeDir, '.gemini', 'config');
    this.workBuddyRoot =
      nonEmptyTrimmed(options.workBuddyRoot) ??
      nonEmptyTrimmed(this.envSource?.['WORKBUDDY_HOME']) ??
      join(this.homeDir, '.workbuddy');
    this.dshRoot =
      nonEmptyTrimmed(options.dshRoot) ??
      nonEmptyTrimmed(this.envSource?.['DSH_HOME']) ??
      join(this.homeDir, '.dsh');
    this.copilotRoot =
      nonEmptyTrimmed(options.copilotRoot) ??
      nonEmptyTrimmed(this.envSource?.['COPILOT_HOME']) ??
      join(this.homeDir, '.copilot');
  }

  async probeAgent(sourceId: ManagedAgentSourceId): Promise<ProbedHarnessContextInfo> {
    const detailed = await this.probeAgentDetailed(sourceId);
    return toPublicProbedInfo(detailed);
  }

  async probeAll(): Promise<readonly ProbedHarnessContextInfo[]> {
    const all = await this.probeAllDetailed();
    return all.map(toPublicProbedInfo);
  }

  async probeAllDetailed(): Promise<readonly DetailedProbedHarnessContextInfo[]> {
    return Promise.all(ALL_SOURCE_IDS.map((sourceId) => this.probeAgentDetailed(sourceId)));
  }

  async probeAgentDetailed(
    sourceId: ManagedAgentSourceId,
  ): Promise<DetailedProbedHarnessContextInfo> {
    switch (sourceId) {
      case 'pi':
        return this.probePi();
      case 'codex':
        return this.probeCodex();
      case 'claude-code':
        return this.probeClaudeCode();
      case 'antigravity':
        return {
          sourceId: 'antigravity',
          installed: existsSync(this.antigravityRoot) || existsSync(this.geminiConfigDir),
          harnessReserveTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
        };
      case 'workbuddy':
        return {
          sourceId: 'workbuddy',
          installed:
            existsSync(this.workBuddyRoot) ||
            (!this.isIsolatedHome && existsSync('/Applications/WorkBuddy.app')),
          harnessReserveTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
        };
      case 'copilot':
        return {
          sourceId: 'copilot',
          installed:
            isDirectorySync(this.copilotRoot) ||
            (!this.isIsolatedHome && isCommandInPathSync('copilot', this.envSource)),
          harnessReserveTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
        };
      case 'dsh':
        return {
          sourceId: 'dsh',
          installed:
            isDirectorySync(this.dshRoot) ||
            (!this.isIsolatedHome && existsSync('/opt/homebrew/bin/dsh')),
          harnessReserveTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
        };
    }
  }

  private async probePi(): Promise<DetailedProbedHarnessContextInfo> {
    const settingsPath = join(this.piDir, 'agent', 'settings.json');
    const modelsPath = join(this.piDir, 'agent', 'models.json');
    const installed =
      existsSync(this.piDir) ||
      existsSync(settingsPath) ||
      existsSync(modelsPath) ||
      (!this.isIsolatedHome && isCommandInPathSync('pi', this.envSource));

    const settingsObj = await readOptionalJsonObject(settingsPath);
    const modelsObj = await readOptionalJsonObject(modelsPath);

    const defaultProvider = nonEmptyTrimmed(settingsObj?.['defaultProvider']);
    const defaultModel = nonEmptyTrimmed(settingsObj?.['defaultModel']);

    // 解析 compaction.reserveTokens 与 compaction.modelOverrides（仅数字字段，绝不读密钥）
    const compactionObj = asPlainObject(settingsObj?.['compaction']);
    const piGlobalReserveTokens = nonNegativeInt(compactionObj?.['reserveTokens']);
    const rawOverrides = asPlainObject(compactionObj?.['modelOverrides']);
    const piModelOverrides: Record<string, number> = {};
    if (rawOverrides !== undefined) {
      for (const [key, val] of Object.entries(rawOverrides)) {
        const entryObj = asPlainObject(val);
        const reserve = nonNegativeInt(entryObj?.['reserveTokens']);
        if (reserve !== undefined) {
          piModelOverrides[key] = reserve;
        }
      }
    }

    // 枚举 ~/.pi/agent/models.json 中所有模型（严禁读取或保存 apiKey）
    const allModels: PiLargeModelEntry[] = [];
    const providersObj = asPlainObject(modelsObj?.['providers']);
    if (providersObj !== undefined) {
      for (const [providerName, providerVal] of Object.entries(providersObj)) {
        const providerRec = asPlainObject(providerVal);
        if (providerRec === undefined || !Array.isArray(providerRec['models'])) continue;
        const cleanProvider = providerName.trim();
        if (cleanProvider.length === 0) continue;

        for (const rawModel of providerRec['models'] as readonly unknown[]) {
          const modelRec = asPlainObject(rawModel);
          if (modelRec === undefined) continue;
          const modelId = nonEmptyTrimmed(modelRec['id']);
          const contextWindow = positiveInt(modelRec['contextWindow']);
          if (modelId === undefined || contextWindow === undefined) continue;
          allModels.push({
            key: `${cleanProvider}/${modelId}`,
            provider: cleanProvider,
            modelId,
            contextWindow,
          });
        }
      }
    }

    const piLargeModels = allModels.filter(
      (entry) => entry.contextWindow >= PI_LARGE_MODEL_MIN_WINDOW,
    );

    // 精确匹配 defaultProvider + defaultModel
    let matchedModel: PiLargeModelEntry | undefined;
    if (defaultModel !== undefined) {
      if (defaultProvider !== undefined) {
        const expectedKey = `${defaultProvider}/${defaultModel}`;
        matchedModel =
          allModels.find((m) => m.key === expectedKey) ??
          allModels.find((m) => m.key.toLowerCase() === expectedKey.toLowerCase()) ??
          allModels.find(
            (m) =>
              m.provider.toLowerCase() === defaultProvider.toLowerCase() &&
              m.modelId.toLowerCase() === defaultModel.toLowerCase(),
          );
      }
      if (matchedModel === undefined) {
        matchedModel =
          allModels.find((m) => m.key === defaultModel) ??
          allModels.find((m) => m.modelId === defaultModel) ??
          allModels.find((m) => m.modelId.toLowerCase() === defaultModel.toLowerCase());
      }
      if (matchedModel === undefined) {
        const slashIdx = defaultModel.lastIndexOf('/');
        const bare = slashIdx >= 0 ? defaultModel.slice(slashIdx + 1) : defaultModel;
        matchedModel = allModels.find((m) => {
          const mSlash = m.modelId.lastIndexOf('/');
          const mBare = mSlash >= 0 ? m.modelId.slice(mSlash + 1) : m.modelId;
          return (
            mBare.toLowerCase() === bare.toLowerCase() &&
            (defaultProvider === undefined ||
              m.provider.toLowerCase() === defaultProvider.toLowerCase())
          );
        });
      }
    }

    const piActiveModelKey =
      matchedModel?.key ??
      (defaultProvider !== undefined && defaultModel !== undefined
        ? `${defaultProvider}/${defaultModel}`
        : defaultModel);

    const modelPhysicalWindow =
      matchedModel?.contextWindow ??
      (defaultModel !== undefined ? lookupModelSpec(defaultModel)?.contextWindow : undefined);

    const modelLabel = defaultModel ?? matchedModel?.modelId;
    const harnessReserveTokens = piGlobalReserveTokens ?? PI_DEFAULT_RESERVE_TOKENS;

    let externalConfiguredTokens: number | undefined;
    if (
      piActiveModelKey !== undefined &&
      Object.prototype.hasOwnProperty.call(piModelOverrides, piActiveModelKey) &&
      modelPhysicalWindow !== undefined
    ) {
      externalConfiguredTokens = Math.max(
        0,
        modelPhysicalWindow - piModelOverrides[piActiveModelKey]!,
      );
    }

    return {
      sourceId: 'pi',
      installed,
      ...(modelLabel === undefined ? {} : { modelLabel }),
      ...(modelPhysicalWindow === undefined ? {} : { modelPhysicalWindow }),
      ...(modelPhysicalWindow === undefined ? {} : { harnessEffectiveWindow: modelPhysicalWindow }),
      harnessReserveTokens,
      configPath: settingsPath,
      ...(externalConfiguredTokens === undefined ? {} : { externalConfiguredTokens }),
      ...(defaultProvider === undefined ? {} : { piDefaultProvider: defaultProvider }),
      ...(defaultModel === undefined ? {} : { piDefaultModel: defaultModel }),
      ...(piActiveModelKey === undefined ? {} : { piActiveModelKey }),
      piLargeModels,
      piModelOverrides,
      ...(piGlobalReserveTokens === undefined ? {} : { piGlobalReserveTokens }),
    };
  }

  private async probeCodex(): Promise<DetailedProbedHarnessContextInfo> {
    const configTomlPath = join(this.codexRoot, 'config.toml');
    const modelsCachePath = join(this.codexRoot, 'models_cache.json');
    const installed =
      existsSync(this.codexRoot) ||
      existsSync(configTomlPath) ||
      existsSync(modelsCachePath) ||
      (!this.isIsolatedHome &&
        (existsSync('/Applications/ChatGPT.app/Contents/Resources/codex') ||
          isCommandInPathSync('codex', this.envSource)));

    const rawToml = await readOptionalText(configTomlPath);
    const configuredModel =
      rawToml !== undefined ? readTomlRootStringKey(rawToml, 'model') : undefined;
    const codexModelContextWindow =
      rawToml !== undefined ? readTomlRootIntegerKey(rawToml, 'model_context_window') : undefined;
    const codexAutoCompactLimit =
      rawToml !== undefined
        ? readTomlRootIntegerKey(rawToml, 'model_auto_compact_token_limit')
        : undefined;
    const codexRawAutoCompactValue =
      rawToml !== undefined
        ? readTomlRootKeyRaw(rawToml, 'model_auto_compact_token_limit')
        : undefined;

    const cacheObj = await readOptionalJsonObject(modelsCachePath);
    const rawModels = Array.isArray(cacheObj?.['models']) ? cacheObj['models'] : [];

    interface CodexCachedModel {
      readonly slug?: string;
      readonly displayName?: string;
      readonly contextWindow?: number;
      readonly maxContextWindow?: number;
      readonly effectivePercent?: number;
      readonly visibility?: string;
      readonly priority?: number;
    }

    const cachedModels: CodexCachedModel[] = [];
    for (const entry of rawModels) {
      const rec = asPlainObject(entry);
      if (rec === undefined) continue;
      const slug = nonEmptyTrimmed(rec['slug']);
      const displayName = nonEmptyTrimmed(rec['display_name']);
      const contextWindow = positiveInt(rec['context_window']);
      const maxContextWindow = positiveInt(rec['max_context_window']);
      const effectivePercent = positiveInt(rec['effective_context_window_percent']);
      const visibility = nonEmptyTrimmed(rec['visibility']);
      const priority =
        typeof rec['priority'] === 'number' && Number.isFinite(rec['priority'])
          ? rec['priority']
          : undefined;
      cachedModels.push({
        ...(slug === undefined ? {} : { slug }),
        ...(displayName === undefined ? {} : { displayName }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxContextWindow === undefined ? {} : { maxContextWindow }),
        ...(effectivePercent === undefined ? {} : { effectivePercent }),
        ...(visibility === undefined ? {} : { visibility }),
        ...(priority === undefined ? {} : { priority }),
      });
    }

    let matchedCache: CodexCachedModel | undefined;
    if (configuredModel !== undefined) {
      const lower = configuredModel.toLowerCase();
      matchedCache =
        cachedModels.find((m) => m.slug?.toLowerCase() === lower) ??
        cachedModels.find((m) => m.displayName?.toLowerCase() === lower);
    }
    if (matchedCache === undefined && cachedModels.length > 0) {
      const visible = cachedModels.filter(
        (m) => m.contextWindow !== undefined && m.visibility !== 'hide',
      );
      const pool = visible.length > 0 ? visible : cachedModels.filter((m) => m.contextWindow !== undefined);
      if (pool.length > 0) {
        matchedCache = [...pool].sort(
          (a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER),
        )[0];
      }
    }

    const cacheEffectiveWindow =
      matchedCache?.contextWindow !== undefined
        ? matchedCache.effectivePercent !== undefined
          ? Math.round((matchedCache.contextWindow * matchedCache.effectivePercent) / 100)
          : matchedCache.contextWindow
        : undefined;

    const harnessEffectiveWindow =
      codexModelContextWindow ?? cacheEffectiveWindow ?? CODEX_DEFAULT_EFFECTIVE_WINDOW;

    const modelLabel = configuredModel ?? matchedCache?.slug;
    const modelPhysicalWindow =
      matchedCache?.maxContextWindow ??
      matchedCache?.contextWindow ??
      (modelLabel !== undefined ? lookupModelSpec(modelLabel)?.contextWindow : undefined) ??
      (codexModelContextWindow !== undefined
        ? Math.max(codexModelContextWindow, harnessEffectiveWindow)
        : 272_000);

    return {
      sourceId: 'codex',
      installed,
      ...(modelLabel === undefined ? {} : { modelLabel }),
      modelPhysicalWindow,
      harnessEffectiveWindow,
      harnessReserveTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
      configPath: configTomlPath,
      ...(codexAutoCompactLimit === undefined
        ? {}
        : { externalConfiguredTokens: codexAutoCompactLimit }),
      ...(codexModelContextWindow === undefined ? {} : { codexModelContextWindow }),
      ...(codexAutoCompactLimit === undefined ? {} : { codexAutoCompactLimit }),
      ...(codexRawAutoCompactValue === undefined ? {} : { codexRawAutoCompactValue }),
    };
  }

  private async probeClaudeCode(): Promise<DetailedProbedHarnessContextInfo> {
    const settingsPath = join(this.claudeRoot, 'settings.json');
    const installed =
      existsSync(this.claudeRoot) ||
      existsSync(settingsPath) ||
      (!this.isIsolatedHome && isCommandInPathSync('claude', this.envSource));

    const settingsObj = await readOptionalJsonObject(settingsPath);
    const modelLabel = nonEmptyTrimmed(settingsObj?.['model']);

    const claudeAutoCompactWindow = positiveInt(settingsObj?.['autoCompactWindow']);
    let claudeModelSettingsAutoCompactWindow: number | undefined;
    const modelSettingsObj = asPlainObject(settingsObj?.['modelSettings']);
    if (modelSettingsObj !== undefined) {
      if (modelLabel !== undefined) {
        const direct = asPlainObject(modelSettingsObj[modelLabel]);
        claudeModelSettingsAutoCompactWindow = positiveInt(direct?.['autoCompactWindow']);
      }
      if (claudeModelSettingsAutoCompactWindow === undefined) {
        for (const val of Object.values(modelSettingsObj)) {
          const rec = asPlainObject(val);
          const candidate = positiveInt(rec?.['autoCompactWindow']);
          if (candidate !== undefined) {
            claudeModelSettingsAutoCompactWindow = candidate;
            break;
          }
        }
      }
    }

    const settingsEnvObj = asPlainObject(settingsObj?.['env']);
    const processAutoCompactWindow = nonEmptyTrimmed(
      this.envSource?.['CLAUDE_CODE_AUTO_COMPACT_WINDOW'],
    );
    const settingsPctOverride = nonEmptyTrimmed(settingsEnvObj?.['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE']);
    const processPctOverride = nonEmptyTrimmed(this.envSource?.['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE']);

    let externalEnvOverrideVar: string | undefined;
    let externalEnvOverrideValue: string | undefined;
    let claudeEnvOverrideSource: 'process_env' | 'settings_env' | undefined;

    if (processAutoCompactWindow !== undefined) {
      externalEnvOverrideVar = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
      externalEnvOverrideValue = processAutoCompactWindow;
      claudeEnvOverrideSource = 'process_env';
    } else if (processPctOverride !== undefined) {
      externalEnvOverrideVar = 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE';
      externalEnvOverrideValue = processPctOverride;
      claudeEnvOverrideSource = 'process_env';
    } else if (settingsPctOverride !== undefined) {
      externalEnvOverrideVar = 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE';
      externalEnvOverrideValue = settingsPctOverride;
      claudeEnvOverrideSource = 'settings_env';
    }

    const specWindow =
      modelLabel !== undefined ? lookupModelSpec(modelLabel)?.contextWindow : undefined;
    const modelPhysicalWindow = specWindow ?? 200_000;
    const harnessEffectiveWindow = modelPhysicalWindow;
    const externalConfiguredTokens =
      claudeAutoCompactWindow ?? claudeModelSettingsAutoCompactWindow;

    return {
      sourceId: 'claude-code',
      installed,
      ...(modelLabel === undefined ? {} : { modelLabel }),
      modelPhysicalWindow,
      harnessEffectiveWindow,
      harnessReserveTokens: CLAUDE_DEFAULT_RESERVE_TOKENS,
      configPath: settingsPath,
      ...(externalConfiguredTokens === undefined ? {} : { externalConfiguredTokens }),
      ...(externalEnvOverrideVar === undefined ? {} : { externalEnvOverrideVar }),
      ...(externalEnvOverrideValue === undefined ? {} : { externalEnvOverrideValue }),
      ...(claudeAutoCompactWindow === undefined ? {} : { claudeAutoCompactWindow }),
      ...(claudeModelSettingsAutoCompactWindow === undefined
        ? {}
        : { claudeModelSettingsAutoCompactWindow }),
      ...(claudeEnvOverrideSource === undefined ? {} : { claudeEnvOverrideSource }),
    };
  }
}
