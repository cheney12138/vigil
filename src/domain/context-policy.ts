import type { ExecutionSurface } from './headless-control.js';
import type { CompactionTriggerSource, ManagedAgentSourceId } from './types.js';

/**
 * Pure 0-token Context Budget Alignment, Adaptive Compaction Presets, and
 * Cross-Process Anti-Loop Gate State Machine (Layer 2).
 *
 * Strictly pure: no Node I/O, no clocks, no adapters, no LLMs.
 */

// ============================================================================
// Model Specs & Context Window Lookup (Pure Layer 1/2 Metadata)
// ============================================================================

export interface ModelSpec {
  readonly inputPerM: number;
  readonly outputPerM: number;
  readonly contextWindow: number;
}

const MODEL_SPEC_CLAUDE_OPUS: ModelSpec = { inputPerM: 15, outputPerM: 75, contextWindow: 200_000 };
const MODEL_SPEC_CLAUDE_SONNET: ModelSpec = { inputPerM: 3, outputPerM: 15, contextWindow: 200_000 };
const MODEL_SPEC_CLAUDE_HAIKU: ModelSpec = { inputPerM: 0.8, outputPerM: 4, contextWindow: 200_000 };
const MODEL_SPEC_OPENAI_MINI_REASONING: ModelSpec = {
  inputPerM: 1.1,
  outputPerM: 4.4,
  contextWindow: 200_000,
};
const MODEL_SPEC_OPENAI_4_MINI: ModelSpec = { inputPerM: 0.4, outputPerM: 1.6, contextWindow: 128_000 };
const MODEL_SPEC_GPT5_O3: ModelSpec = { inputPerM: 2.5, outputPerM: 10, contextWindow: 400_000 };
const MODEL_SPEC_GPT4O_41: ModelSpec = { inputPerM: 2.5, outputPerM: 10, contextWindow: 128_000 };
const MODEL_SPEC_GEMINI_PRO: ModelSpec = { inputPerM: 1.25, outputPerM: 10, contextWindow: 1_000_000 };
const MODEL_SPEC_GEMINI_FLASH: ModelSpec = { inputPerM: 0.3, outputPerM: 2.5, contextWindow: 1_000_000 };
const MODEL_SPEC_DEEPSEEK_V4: ModelSpec = { inputPerM: 0.55, outputPerM: 2.19, contextWindow: 1_000_000 };
const MODEL_SPEC_DEEPSEEK: ModelSpec = { inputPerM: 0.55, outputPerM: 2.19, contextWindow: 128_000 };
const MODEL_SPEC_CHINA_OPEN: ModelSpec = { inputPerM: 0.5, outputPerM: 2.0, contextWindow: 128_000 };

const O3_WORD_PATTERN = /(?:^|[^a-z0-9])o3(?:$|[^a-z0-9])/u;
const O3_MINI_PATTERN = /(?:^|[^a-z0-9])o3[-_\s]+mini(?:$|[^a-z0-9])/u;
const CODENAME_PRO_PATTERN = /(?:^|[-_\s/])(?:carbon|neon)(?:$|[-_\s/])/u;
const CODENAME_FLASH_PATTERN = /(?:^|[-_\s/])hydrogen(?:$|[-_\s/])/u;
const ONE_M_WINDOW_PATTERN = /\[1m\]|(?:^|[-_\s/])1m(?:$|[-_\s/])/i;
const CLAUDE_45_46_VERSION_PATTERN = /(?:^|[a-z\s/])[-_]?4[._-]?(?:5|6)(?:$|[^0-9])/u;
const CLAUDE_1M_CAPABLE_VERSION_PATTERN =
  /(?:^|[a-z\s/])[-_]?(?:4[._-]?(?:5|6)|[5-9](?:[._-]\d+)?)(?:$|[^0-9])/u;

function nonEmptyText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * Returns true for Claude 4.5/4.6 family models (Opus/Sonnet/Haiku) whose
 * extended 1M context window may not carry an explicit `[1m]` suffix.
 */
export function isClaude45Or46Model(model: string | undefined): boolean {
  const cleaned = nonEmptyText(model)?.toLowerCase();
  if (cleaned === undefined) {
    return false;
  }
  const isClaudeFamily =
    cleaned.includes('claude') ||
    cleaned.includes('opus') ||
    cleaned.includes('sonnet') ||
    cleaned.includes('haiku');
  return isClaudeFamily && CLAUDE_45_46_VERSION_PATTERN.test(cleaned);
}

function isClaude1MCapableModel(model: string | undefined): boolean {
  const cleaned = nonEmptyText(model)?.toLowerCase();
  if (cleaned === undefined) {
    return true;
  }
  const isClaudeFamily =
    cleaned.includes('claude') ||
    cleaned.includes('opus') ||
    cleaned.includes('sonnet') ||
    cleaned.includes('haiku');
  return isClaudeFamily && CLAUDE_1M_CAPABLE_VERSION_PATTERN.test(cleaned);
}

function matchBaseModelSpec(normalized: string): ModelSpec | undefined {
  if (normalized.includes('opus')) {
    return MODEL_SPEC_CLAUDE_OPUS;
  }
  if (normalized.includes('sonnet')) {
    return MODEL_SPEC_CLAUDE_SONNET;
  }
  if (normalized.includes('haiku')) {
    return MODEL_SPEC_CLAUDE_HAIKU;
  }

  if (
    normalized.includes('codex-mini') ||
    normalized.includes('codex mini') ||
    normalized.includes('o4-mini') ||
    normalized.includes('o4 mini') ||
    O3_MINI_PATTERN.test(normalized)
  ) {
    return MODEL_SPEC_OPENAI_MINI_REASONING;
  }
  if (
    normalized.includes('gpt-4o-mini') ||
    normalized.includes('gpt 4o mini') ||
    normalized.includes('4o-mini') ||
    normalized.includes('gpt-4.1-mini') ||
    normalized.includes('gpt 4.1 mini') ||
    normalized.includes('4.1-mini')
  ) {
    return MODEL_SPEC_OPENAI_4_MINI;
  }
  if (
    normalized.includes('gpt-5') ||
    normalized.includes('gpt 5') ||
    normalized.includes('codex-5') ||
    normalized.includes('codex 5') ||
    O3_WORD_PATTERN.test(normalized)
  ) {
    return MODEL_SPEC_GPT5_O3;
  }
  if (
    normalized.includes('gpt-4.1') ||
    normalized.includes('gpt 4.1') ||
    normalized.includes('gpt-4o') ||
    normalized.includes('gpt 4o')
  ) {
    return MODEL_SPEC_GPT4O_41;
  }

  if (
    (normalized.includes('gemini') && normalized.includes('flash')) ||
    CODENAME_FLASH_PATTERN.test(normalized)
  ) {
    return MODEL_SPEC_GEMINI_FLASH;
  }
  if (
    (normalized.includes('gemini') && normalized.includes('pro')) ||
    CODENAME_PRO_PATTERN.test(normalized)
  ) {
    return MODEL_SPEC_GEMINI_PRO;
  }

  if (normalized.includes('deepseek')) {
    if (normalized.includes('deepseek-v4') || normalized.includes('deepseek v4')) {
      return MODEL_SPEC_DEEPSEEK_V4;
    }
    return MODEL_SPEC_DEEPSEEK;
  }

  if (
    normalized.includes('qwen') ||
    normalized.includes('glm') ||
    normalized.includes('kimi') ||
    normalized.includes('minimax')
  ) {
    return MODEL_SPEC_CHINA_OPEN;
  }

  return undefined;
}

/**
 * Case-insensitive substring lookup for model pricing (USD per 1M tokens) and
 * default context window size. Specific/mini variants are matched before
 * broader family patterns. Recognizes explicit `[1m]` / `1m` context variants
 * and returns `undefined` for unknown models so we never fabricate cost estimates.
 */
export function lookupModelSpec(model: string | undefined): ModelSpec | undefined {
  const cleaned = nonEmptyText(model);
  if (cleaned === undefined) {
    return undefined;
  }
  const spec = matchBaseModelSpec(cleaned.toLowerCase());
  if (spec === undefined) {
    return undefined;
  }
  if (spec.contextWindow < 1_000_000 && ONE_M_WINDOW_PATTERN.test(cleaned)) {
    return {
      ...spec,
      contextWindow: 1_000_000,
    };
  }
  return spec;
}

// ============================================================================
// Context Policy Types, Presets & Harness Defaults
// ============================================================================

export type AgentContextCapabilityTier =
  | 'runtime_controllable'
  | 'native_config_managed'
  | 'observe_only';

export type ContextCompactPresetId = 'native_default' | 'compact' | 'balanced' | 'spacious';

export interface CompactThresholdSpec {
  readonly mode: 'native_default' | 'managed';
  readonly preset: ContextCompactPresetId;
  /** Ratio threshold (e.g. 0.65 / 0.75 / 0.85). */
  readonly triggerRatio?: number;
  /** Absolute token ceiling cap (e.g. 300_000 / 460_000 / 640_000). */
  readonly triggerCapTokens?: number;
  /** Anti-cache-sawtooth floor in tokens (defaults to 120_000). */
  readonly floorTokens?: number;
}

export interface AgentContextPolicyOverride {
  readonly syncExternalConfig: boolean;
  readonly preset: ContextCompactPresetId;
  readonly interactiveOverride?: CompactThresholdSpec;
  readonly headlessOverride?: CompactThresholdSpec;
}

export interface ContextPolicyConfig {
  readonly schemaVersion: 1;
  readonly updatedAt: number;
  readonly surfaces: Readonly<Record<ExecutionSurface, CompactThresholdSpec>>;
  readonly agentOverrides?: Readonly<
    Partial<Record<ManagedAgentSourceId, AgentContextPolicyOverride>>
  >;
}

export interface HarnessEffectiveWindowDefault {
  readonly sourceId: ManagedAgentSourceId;
  readonly capabilityTier: AgentContextCapabilityTier;
  readonly defaultEffectiveWindowTokens?: number;
  readonly safetyMarginTokens: number;
  readonly nativeAutoCompactTokens?: number;
  readonly nativeReserveTokens?: number;
}

export interface ResolveContextBudgetInput {
  readonly agentSource?: ManagedAgentSourceId | string;
  readonly executionSurface: ExecutionSurface;
  readonly model?: string;
  /** Layer A: Model theoretical physical window (e.g. 1_000_000 from models.json or lookupModelSpec). */
  readonly modelPhysicalWindow?: number;
  /** Layer B: Harness real effective ceiling (e.g. Codex 258_400 or explicit modelContextWindow). */
  readonly harnessEffectiveWindow?: number;
  /** Harness built-in reserve margin (e.g. Pi 16_384, Claude 33_000). */
  readonly harnessReserveTokens?: number;
  /** Measured current context watermark; displayWindowTokens is always >= observedContextTokens. */
  readonly observedContextTokens?: number;
  /** Layer C: Active user context policy. */
  readonly policy?: ContextPolicyConfig;
  /** Optional explicit spec override (useful for generating per-preset previews). */
  readonly specOverride?: CompactThresholdSpec;
}

export interface ResolvedContextBudget {
  readonly capabilityTier: AgentContextCapabilityTier;
  readonly agentSource?: ManagedAgentSourceId;
  readonly executionSurface: ExecutionSurface;
  readonly preset: ContextCompactPresetId;
  readonly modelPhysicalWindow?: number;
  readonly harnessEffectiveWindow?: number;
  readonly configuredCeiling?: number;
  readonly displayWindowTokens?: number;
  readonly safetyMarginTokens: number;
  readonly nativeAutoCompactTokens?: number;
  readonly effectiveAutoCompactTokens?: number;
  readonly effectiveAutoCompactRatio?: number;
  readonly isVigilManagedAutoCompact: boolean;
}

export type ContextSyncStatus =
  | 'native_default'
  | 'synced'
  | 'pending_apply'
  | 'conflict_preexisting'
  | 'drifted_external_edit'
  | 'env_overridden'
  | 'observe_only'
  | 'error';

export interface ContextPolicyPresetPreview {
  readonly preset: ContextCompactPresetId;
  readonly label: string;
  readonly targetTokens?: number;
  readonly targetRatio?: number;
  readonly summary: string;
}

export interface AgentContextPolicyView {
  readonly sourceId: ManagedAgentSourceId;
  readonly displayName: string;
  readonly capabilityTier: AgentContextCapabilityTier;
  readonly installed: boolean;
  readonly selectedPreset: ContextCompactPresetId;
  readonly headlessPreset?: ContextCompactPresetId;
  readonly modelLabel?: string;
  readonly modelPhysicalWindow?: number;
  readonly harnessEffectiveWindow?: number;
  readonly configuredCeiling?: number;
  readonly nativeAutoCompactTokens?: number;
  readonly effectiveAutoCompactTokens?: number;
  readonly effectiveAutoCompactRatio?: number;
  readonly headlessAutoCompactTokens?: number;
  readonly headlessAutoCompactRatio?: number;
  readonly syncStatus: ContextSyncStatus;
  readonly configPath?: string;
  readonly externalValueSummary?: string;
  readonly canResetToBackup: boolean;
  readonly statusNote?: string;
  readonly limitExplanation?: string;
  readonly presetPreviews: readonly ContextPolicyPresetPreview[];
}

export interface ContextPolicySnapshot {
  readonly schemaVersion: 1;
  readonly updatedAt: number;
  readonly headlessDefaultPreset: ContextCompactPresetId;
  readonly headlessDefaultSummary: string;
  readonly agents: readonly AgentContextPolicyView[];
  readonly observeOnlySourceIds: readonly ManagedAgentSourceId[];
}

export interface AutoCompactReceipt {
  readonly triggerSource: CompactionTriggerSource;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly reclaimedTokens: number;
  readonly reclaimedRatio: number;
  readonly completedAt: number;
}

export type AutoCompactCircuitState = 'armed' | 'cooldown' | 'backoff' | 'circuit_broken';

export type AutoCompactCircuitReason = 'floor_saturated' | 'repeated_failure';

export type AutoCompactSkipReason =
  | 'below_threshold'
  | 'insufficient_growth_since_last_compact'
  | 'turn_or_time_cooldown'
  | 'backoff_active'
  | 'circuit_broken_floor_saturated'
  | 'circuit_broken_repeated_failure'
  | 'unsafe_lifecycle_phase';

export interface SessionAutoCompactStatus {
  readonly sessionId: string;
  readonly circuitState: AutoCompactCircuitState;
  readonly circuitReason?: AutoCompactCircuitReason;
  readonly circuitBroken: boolean;
  readonly attemptCount: number;
  readonly consecutiveLowYieldCount: number;
  readonly consecutiveFailureCount: number;
  readonly currentTurnIndex: number;
  readonly lastAttemptTurnIndex?: number;
  readonly lastAttemptAt?: number;
  readonly lastSucceededAt?: number;
  readonly lastTokensBefore?: number;
  readonly lastTokensAfter?: number;
  readonly lastThresholdTokens?: number;
  readonly backoffUntilTurn?: number;
  readonly updatedAt: number;
}

export interface EvaluateAutoCompactGateInput {
  readonly sessionId: string;
  readonly lifecyclePhase:
    | 'agent_settled'
    | 'session_start'
    | 'before_agent_start'
    | 'agent_end'
    | 'agent_before_settle'
    | (string & {});
  readonly aborted?: boolean;
  readonly stopReason?: string;
  readonly inFlight?: boolean;
  readonly currentTokens?: number;
  readonly effectiveThresholdTokens?: number;
  readonly currentTurnIndex: number;
  readonly nowMs: number;
  readonly state?: SessionAutoCompactStatus;
}

export interface AutoCompactGateDecision {
  readonly allowed: boolean;
  readonly skipReason?: AutoCompactSkipReason;
  readonly circuitState: AutoCompactCircuitState;
  readonly requiredTokens?: number;
  readonly detail: string;
}

export interface RecordAutoCompactAttemptInput {
  readonly sessionId: string;
  readonly previousState?: SessionAutoCompactStatus;
  readonly outcome: 'succeeded' | 'failed';
  readonly currentTurnIndex: number;
  readonly nowMs: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly thresholdTokens?: number;
}

// ============================================================================
// Constants & Preset Specs
// ============================================================================

export const DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS = 120_000;
export const DEFAULT_SAFETY_MARGIN_TOKENS = 16_384;
export const PI_DEFAULT_RESERVE_TOKENS = 16_384;
export const CLAUDE_DEFAULT_RESERVE_TOKENS = 33_000;
export const CLAUDE_MIN_AUTO_COMPACT_WINDOW = 160_000;
export const CLAUDE_MAX_AUTO_COMPACT_WINDOW = 1_000_000;
export const CODEX_DEFAULT_EFFECTIVE_WINDOW = 258_400;

export const AUTO_COMPACT_COOLDOWN_TURNS = 3;
export const AUTO_COMPACT_COOLDOWN_MS = 60_000;
export const AUTO_COMPACT_MIN_GROWTH_TOKENS = 40_000;
export const AUTO_COMPACT_MIN_GROWTH_RATIO = 0.15;
export const AUTO_COMPACT_MIN_RECLAIM_RATIO = 0.25;
export const AUTO_COMPACT_MIN_RECLAIM_TOKENS = 80_000;
export const AUTO_COMPACT_LOW_YIELD_BACKOFF_TURNS = 6;
export const AUTO_COMPACT_FLOOR_SATURATION_RATIO = 0.80;
export const AUTO_COMPACT_FAILURE_BACKOFF_TURNS: readonly number[] = [2, 4, 8];
export const AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES = 3;

export const HEADLESS_AUTO_COMPACT_INSTRUCTIONS =
  '保留4类精确事实（早期探索从简）：1.红线与否决项：禁改文件/接口、已否决方案与仓库禁令；2.环境锚点：工作目录、Git分支、工单/PR号与范围；3.进展与死胡同：已改文件路径/符号、末次校验报错原文与失败尝试；4.下一步具体待办。';

export const CONTEXT_COMPACT_PRESETS: Readonly<Record<ContextCompactPresetId, CompactThresholdSpec>> =
  {
    native_default: {
      mode: 'native_default',
      preset: 'native_default',
    },
    compact: {
      mode: 'managed',
      preset: 'compact',
      triggerRatio: 0.65,
      triggerCapTokens: 300_000,
      floorTokens: DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
    },
    balanced: {
      mode: 'managed',
      preset: 'balanced',
      triggerRatio: 0.75,
      triggerCapTokens: 460_000,
      floorTokens: DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
    },
    spacious: {
      mode: 'managed',
      preset: 'spacious',
      triggerRatio: 0.85,
      triggerCapTokens: 640_000,
      floorTokens: DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
    },
  };

export const CONTEXT_COMPACT_PRESET_LABELS: Readonly<Record<ContextCompactPresetId, string>> = {
  native_default: '跟随默认',
  compact: '紧凑',
  balanced: '均衡',
  spacious: '宽裕',
};

export const DEFAULT_CONTEXT_POLICY_CONFIG: ContextPolicyConfig = {
  schemaVersion: 1,
  updatedAt: 0,
  surfaces: {
    headless_orchestrated: CONTEXT_COMPACT_PRESETS.balanced,
    interactive: CONTEXT_COMPACT_PRESETS.native_default,
  },
  agentOverrides: {},
};

export function createDefaultContextPolicyConfig(updatedAt = 0): ContextPolicyConfig {
  return {
    schemaVersion: 1,
    updatedAt,
    surfaces: {
      headless_orchestrated: { ...CONTEXT_COMPACT_PRESETS.balanced },
      interactive: { ...CONTEXT_COMPACT_PRESETS.native_default },
    },
    agentOverrides: {},
  };
}

export function presetSpecForId(preset: ContextCompactPresetId): CompactThresholdSpec {
  return CONTEXT_COMPACT_PRESETS[preset];
}

export const HARNESS_EFFECTIVE_WINDOW_DEFAULTS: Readonly<
  Record<ManagedAgentSourceId, HarnessEffectiveWindowDefault>
> = {
  pi: {
    sourceId: 'pi',
    capabilityTier: 'runtime_controllable',
    safetyMarginTokens: PI_DEFAULT_RESERVE_TOKENS,
    nativeReserveTokens: PI_DEFAULT_RESERVE_TOKENS,
  },
  codex: {
    sourceId: 'codex',
    capabilityTier: 'native_config_managed',
    defaultEffectiveWindowTokens: CODEX_DEFAULT_EFFECTIVE_WINDOW,
    safetyMarginTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
    nativeAutoCompactTokens: CODEX_DEFAULT_EFFECTIVE_WINDOW,
  },
  'claude-code': {
    sourceId: 'claude-code',
    capabilityTier: 'native_config_managed',
    defaultEffectiveWindowTokens: 200_000,
    safetyMarginTokens: CLAUDE_DEFAULT_RESERVE_TOKENS,
    nativeAutoCompactTokens: 167_000,
    nativeReserveTokens: CLAUDE_DEFAULT_RESERVE_TOKENS,
  },
  antigravity: {
    sourceId: 'antigravity',
    capabilityTier: 'observe_only',
    safetyMarginTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
  },
  workbuddy: {
    sourceId: 'workbuddy',
    capabilityTier: 'observe_only',
    safetyMarginTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
  },
  copilot: {
    sourceId: 'copilot',
    capabilityTier: 'observe_only',
    safetyMarginTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
  },
  dsh: {
    sourceId: 'dsh',
    capabilityTier: 'observe_only',
    safetyMarginTokens: DEFAULT_SAFETY_MARGIN_TOKENS,
  },
};

export const OBSERVE_ONLY_CONTEXT_SOURCE_IDS: readonly ManagedAgentSourceId[] = [
  'antigravity',
  'workbuddy',
  'copilot',
  'dsh',
];

// ============================================================================
// Normalization & Tool-Specific Native Mapping Pure Functions
// ============================================================================

export function normalizeContextAgentSource(
  agentSource: string | undefined,
): ManagedAgentSourceId | undefined {
  const cleaned = nonEmptyText(agentSource)?.toLowerCase();
  if (cleaned === undefined) {
    return undefined;
  }
  switch (cleaned) {
    case 'pi':
    case 'pi-agent':
      return 'pi';
    case 'codex':
      return 'codex';
    case 'claude':
    case 'claude-code':
      return 'claude-code';
    case 'antigravity':
    case 'agy':
    case 'gemini':
      return 'antigravity';
    case 'workbuddy':
    case 'codebuddy':
      return 'workbuddy';
    case 'copilot':
    case 'github-copilot':
    case 'gh-copilot':
      return 'copilot';
    case 'dsh':
    case 'deepseek-harness':
      return 'dsh';
    default:
      return undefined;
  }
}

export function getAgentContextCapabilityTier(
  agentSource: string | undefined,
): AgentContextCapabilityTier {
  const normalized = normalizeContextAgentSource(agentSource);
  if (normalized === undefined) {
    return 'observe_only';
  }
  return HARNESS_EFFECTIVE_WINDOW_DEFAULTS[normalized].capabilityTier;
}

function toPositiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

function clampInt(value: number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, Math.round(value)));
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a !== undefined && b !== undefined) {
    return Math.min(a, b);
  }
  return a ?? b;
}

/**
 * Maps a Vigil target auto-compact trigger threshold (e.g. 460K) into Claude Code's
 * native `settings.json` `autoCompactWindow` (`[160_000, min(1_000_000, ceiling)]`).
 * On 1M models, 460K maps to 493_000 (triggers at 493K - 33K = 460K), while
 * 200K models automatically clamp via `min(200_000, 493_000)` back to native 167K.
 */
export function computeClaudeAutoCompactWindow(
  targetTokens: number,
  ceiling?: number,
): number {
  const normalizedTarget = Number.isFinite(targetTokens) ? Math.round(targetTokens) : 0;
  const resolvedCeiling = toPositiveInt(ceiling) ?? CLAUDE_MAX_AUTO_COMPACT_WINDOW;
  const upper = Math.max(
    CLAUDE_MIN_AUTO_COMPACT_WINDOW,
    Math.min(CLAUDE_MAX_AUTO_COMPACT_WINDOW, resolvedCeiling),
  );
  return clampInt(
    normalizedTarget + CLAUDE_DEFAULT_RESERVE_TOKENS,
    CLAUDE_MIN_AUTO_COMPACT_WINDOW,
    upper,
  );
}

/**
 * Maps `(modelWindow, targetTokens)` into a Pi `compaction.modelOverrides`
 * `reserveTokens` integer, strictly floored at `16_384` so switching to a smaller
 * model can never produce negative reserve budgets.
 */
export function computePiReserveTokens(modelWindow: number, targetTokens: number): number {
  if (!Number.isFinite(modelWindow) || modelWindow <= 0 || !Number.isFinite(targetTokens)) {
    return PI_DEFAULT_RESERVE_TOKENS;
  }
  return Math.max(
    PI_DEFAULT_RESERVE_TOKENS,
    Math.round(modelWindow) - Math.round(targetTokens),
  );
}

// ============================================================================
// Three-Tier Context Budget Resolution (Pure SSOT)
// ============================================================================

function selectActiveSpecForBudget(
  input: ResolveContextBudgetInput,
  normalizedSource: ManagedAgentSourceId | undefined,
  capabilityTier: AgentContextCapabilityTier,
): CompactThresholdSpec {
  if (capabilityTier === 'observe_only') {
    return CONTEXT_COMPACT_PRESETS.native_default;
  }
  if (input.specOverride !== undefined) {
    return input.specOverride;
  }
  const policy = input.policy ?? DEFAULT_CONTEXT_POLICY_CONFIG;
  const override = normalizedSource !== undefined ? policy.agentOverrides?.[normalizedSource] : undefined;

  if (capabilityTier === 'native_config_managed') {
    if (override !== undefined && override.syncExternalConfig) {
      const surfaceOverride =
        input.executionSurface === 'headless_orchestrated'
          ? override.headlessOverride
          : override.interactiveOverride;
      return surfaceOverride ?? presetSpecForId(override.preset);
    }
    return CONTEXT_COMPACT_PRESETS.native_default;
  }

  // Tier 1: runtime_controllable (Pi)
  if (override !== undefined) {
    if (input.executionSurface === 'headless_orchestrated') {
      if (override.headlessOverride !== undefined) {
        return override.headlessOverride;
      }
      if (override.syncExternalConfig) {
        return presetSpecForId(override.preset);
      }
      return policy.surfaces.headless_orchestrated;
    }
    if (override.interactiveOverride !== undefined) {
      return override.interactiveOverride;
    }
    if (override.syncExternalConfig) {
      return presetSpecForId(override.preset);
    }
    return policy.surfaces.interactive;
  }

  return policy.surfaces[input.executionSurface];
}

export function resolveContextBudget(input: ResolveContextBudgetInput): ResolvedContextBudget {
  const normalizedSource = normalizeContextAgentSource(input.agentSource);
  const defaults =
    normalizedSource !== undefined
      ? HARNESS_EFFECTIVE_WINDOW_DEFAULTS[normalizedSource]
      : undefined;
  const capabilityTier: AgentContextCapabilityTier = defaults?.capabilityTier ?? 'observe_only';

  const explicitPhysical = toPositiveInt(input.modelPhysicalWindow);
  const explicitHarness = toPositiveInt(input.harnessEffectiveWindow);
  const observed = toPositiveInt(input.observedContextTokens);
  const specWindow = input.model !== undefined ? lookupModelSpec(input.model)?.contextWindow : undefined;

  let resolvedPhysical = explicitPhysical ?? specWindow;
  if (
    explicitPhysical === undefined &&
    explicitHarness === undefined &&
    observed !== undefined &&
    observed > 200_000 &&
    (isClaude45Or46Model(input.model) ||
      (normalizedSource === 'claude-code' && isClaude1MCapableModel(input.model)))
  ) {
    resolvedPhysical = Math.max(resolvedPhysical ?? 0, 1_000_000);
  }

  let resolvedHarness = explicitHarness;
  if (resolvedHarness === undefined && defaults?.defaultEffectiveWindowTokens !== undefined) {
    if (normalizedSource === 'claude-code') {
      resolvedHarness = resolvedPhysical ?? defaults.defaultEffectiveWindowTokens;
    } else {
      resolvedHarness = defaults.defaultEffectiveWindowTokens;
    }
  }

  let configuredCeiling: number | undefined;
  if (explicitPhysical !== undefined && explicitHarness !== undefined) {
    configuredCeiling = Math.min(explicitPhysical, explicitHarness);
  } else if (explicitHarness !== undefined && explicitPhysical === undefined) {
    // Explicit harness/probe window (e.g. Codex models_cache or turn model_context_window)
    // supersedes static model-family heuristic specs.
    configuredCeiling = explicitHarness;
  } else if (explicitPhysical !== undefined && resolvedHarness !== undefined) {
    configuredCeiling = Math.min(explicitPhysical, resolvedHarness);
  } else {
    configuredCeiling = minDefined(resolvedPhysical, resolvedHarness);
  }

  const displayWindowTokens =
    configuredCeiling !== undefined
      ? observed !== undefined
        ? Math.max(configuredCeiling, observed)
        : configuredCeiling
      : undefined;

  const explicitReserve = toPositiveInt(input.harnessReserveTokens);
  const baseMargin = defaults?.safetyMarginTokens ?? DEFAULT_SAFETY_MARGIN_TOKENS;
  const safetyMarginTokens =
    explicitReserve !== undefined
      ? Math.max(DEFAULT_SAFETY_MARGIN_TOKENS, explicitReserve)
      : baseMargin;

  let nativeAutoCompactTokens: number | undefined;
  if (capabilityTier !== 'observe_only' && configuredCeiling !== undefined) {
    if (normalizedSource === 'codex') {
      nativeAutoCompactTokens = configuredCeiling;
    } else if (normalizedSource === 'claude-code') {
      nativeAutoCompactTokens = Math.max(
        Math.min(32_000, configuredCeiling),
        configuredCeiling - safetyMarginTokens,
      );
    } else {
      // Pi and other runtime_controllable harnesses
      nativeAutoCompactTokens = Math.max(
        Math.min(32_000, configuredCeiling),
        configuredCeiling - safetyMarginTokens,
      );
    }
  }

  const spec = selectActiveSpecForBudget(input, normalizedSource, capabilityTier);

  let effectiveAutoCompactTokens: number | undefined;
  let isVigilManagedAutoCompact = false;

  if (capabilityTier !== 'observe_only' && configuredCeiling !== undefined) {
    if (spec.mode === 'managed') {
      const upperBound =
        configuredCeiling <= safetyMarginTokens
          ? Math.max(1, configuredCeiling)
          : Math.max(Math.min(32_000, configuredCeiling), configuredCeiling - safetyMarginTokens);
      const requestedFloor = Math.max(
        DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
        toPositiveInt(spec.floorTokens) ?? DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
      );
      const effectiveFloor = Math.min(upperBound, requestedFloor);
      const ratioTarget =
        spec.triggerRatio !== undefined && Number.isFinite(spec.triggerRatio)
          ? Math.round(spec.triggerRatio * configuredCeiling)
          : undefined;
      const capTarget = toPositiveInt(spec.triggerCapTokens);
      const rawTarget = minDefined(capTarget, ratioTarget) ?? nativeAutoCompactTokens ?? upperBound;
      effectiveAutoCompactTokens = clampInt(rawTarget, effectiveFloor, upperBound);
      isVigilManagedAutoCompact = true;
    } else {
      effectiveAutoCompactTokens = nativeAutoCompactTokens;
      isVigilManagedAutoCompact = false;
    }
  }

  const effectiveAutoCompactRatio =
    effectiveAutoCompactTokens !== undefined &&
    configuredCeiling !== undefined &&
    configuredCeiling > 0
      ? Number((effectiveAutoCompactTokens / configuredCeiling).toFixed(4))
      : undefined;

  return {
    capabilityTier,
    ...(normalizedSource === undefined ? {} : { agentSource: normalizedSource }),
    executionSurface: input.executionSurface,
    preset: capabilityTier === 'observe_only' ? 'native_default' : spec.preset,
    ...(resolvedPhysical === undefined ? {} : { modelPhysicalWindow: resolvedPhysical }),
    ...(resolvedHarness === undefined ? {} : { harnessEffectiveWindow: resolvedHarness }),
    ...(configuredCeiling === undefined ? {} : { configuredCeiling }),
    ...(displayWindowTokens === undefined ? {} : { displayWindowTokens }),
    safetyMarginTokens,
    ...(nativeAutoCompactTokens === undefined ? {} : { nativeAutoCompactTokens }),
    ...(effectiveAutoCompactTokens === undefined ? {} : { effectiveAutoCompactTokens }),
    ...(effectiveAutoCompactRatio === undefined ? {} : { effectiveAutoCompactRatio }),
    isVigilManagedAutoCompact,
  };
}

// ============================================================================
// Cross-Process 5-Gate Auto-Compact State Machine
// ============================================================================

export function evaluateAutoCompactGate(
  input: EvaluateAutoCompactGateInput,
): AutoCompactGateDecision {
  const prevState = input.state;
  const currentCircuit: AutoCompactCircuitState = prevState?.circuitState ?? 'armed';

  // Gate 1: Lifecycle & re-entrancy safety check (only safe on non-aborted agent_settled)
  if (
    input.lifecyclePhase !== 'agent_settled' ||
    input.aborted === true ||
    input.stopReason === 'error' ||
    input.inFlight === true
  ) {
    return {
      allowed: false,
      skipReason: 'unsafe_lifecycle_phase',
      circuitState: currentCircuit,
      detail: `生命周期阶段 ${input.lifecyclePhase} 不允许自动压缩`,
    };
  }

  // Gate 4/5: Permanent session circuit breaker
  if (prevState?.circuitState === 'circuit_broken' || prevState?.circuitBroken === true) {
    const isFailureBreak = prevState.circuitReason === 'repeated_failure';
    return {
      allowed: false,
      skipReason: isFailureBreak
        ? 'circuit_broken_repeated_failure'
        : 'circuit_broken_floor_saturated',
      circuitState: 'circuit_broken',
      detail: isFailureBreak
        ? '连续自动压缩失败已触发熔断，本会话不再自动触发'
        : '压缩后底噪已饱和，已触发熔断并交由换窗提醒接管',
    };
  }

  // Gate 4/5: Active backoff turn window
  if (
    prevState?.backoffUntilTurn !== undefined &&
    input.currentTurnIndex < prevState.backoffUntilTurn
  ) {
    return {
      allowed: false,
      skipReason: 'backoff_active',
      circuitState: 'backoff',
      detail: `处于退避保护期（至第 ${prevState.backoffUntilTurn} 轮）`,
    };
  }

  const threshold = toPositiveInt(input.effectiveThresholdTokens);
  const currentTokens = toPositiveInt(input.currentTokens);
  if (threshold === undefined || currentTokens === undefined) {
    return {
      allowed: false,
      skipReason: 'below_threshold',
      circuitState: currentCircuit === 'circuit_broken' ? 'circuit_broken' : 'armed',
      ...(threshold === undefined ? {} : { requiredTokens: threshold }),
      detail: '缺少当前上下文水位或有效压缩阈值',
    };
  }

  // Gate 2: Raw threshold & net growth above lastTokensAfter
  if (currentTokens < threshold) {
    return {
      allowed: false,
      skipReason: 'below_threshold',
      circuitState: 'armed',
      requiredTokens: threshold,
      detail: `当前水位 ${currentTokens} 低于触发线 ${threshold}`,
    };
  }

  if (prevState?.lastTokensAfter !== undefined && prevState.lastTokensAfter > 0) {
    const minGrowth = Math.max(
      AUTO_COMPACT_MIN_GROWTH_TOKENS,
      Math.round(AUTO_COMPACT_MIN_GROWTH_RATIO * threshold),
    );
    const requiredTokens = Math.max(threshold, prevState.lastTokensAfter + minGrowth);
    if (currentTokens < requiredTokens) {
      return {
        allowed: false,
        skipReason: 'insufficient_growth_since_last_compact',
        circuitState: currentCircuit === 'backoff' ? 'armed' : currentCircuit,
        requiredTokens,
        detail: `距上次压缩后水位 ${prevState.lastTokensAfter} 净增长不足（需达到 ${requiredTokens}）`,
      };
    }
  }

  const requiredTokens =
    prevState?.lastTokensAfter !== undefined && prevState.lastTokensAfter > 0
      ? Math.max(
          threshold,
          prevState.lastTokensAfter +
            Math.max(
              AUTO_COMPACT_MIN_GROWTH_TOKENS,
              Math.round(AUTO_COMPACT_MIN_GROWTH_RATIO * threshold),
            ),
        )
      : threshold;

  // Gate 3: Dual-dimension cooldown (>= 3 turns since last non-failure attempt & >= 60s since last attempt)
  const inFailureRetryRecovery = (prevState?.consecutiveFailureCount ?? 0) > 0;
  if (
    !inFailureRetryRecovery &&
    prevState?.lastAttemptTurnIndex !== undefined &&
    input.currentTurnIndex - prevState.lastAttemptTurnIndex < AUTO_COMPACT_COOLDOWN_TURNS
  ) {
    return {
      allowed: false,
      skipReason: 'turn_or_time_cooldown',
      circuitState: 'cooldown',
      requiredTokens,
      detail: `轮次冷却中（需间隔至少 ${AUTO_COMPACT_COOLDOWN_TURNS} 轮）`,
    };
  }

  if (
    prevState?.lastAttemptAt !== undefined &&
    Number.isFinite(input.nowMs) &&
    input.nowMs - prevState.lastAttemptAt < AUTO_COMPACT_COOLDOWN_MS
  ) {
    return {
      allowed: false,
      skipReason: 'turn_or_time_cooldown',
      circuitState: 'cooldown',
      requiredTokens,
      detail: '时间冷却中（距上次尝试不足 60 秒）',
    };
  }

  return {
    allowed: true,
    circuitState: 'armed',
    requiredTokens,
    detail: `达到自动压缩门控条件（${currentTokens} >= ${requiredTokens}）`,
  };
}

export function recordAutoCompactAttempt(
  input: RecordAutoCompactAttemptInput,
): SessionAutoCompactStatus {
  const prev = input.previousState;
  const attemptCount = (prev?.attemptCount ?? 0) + 1;

  if (prev?.circuitState === 'circuit_broken' || prev?.circuitBroken === true) {
    return {
      ...prev,
      sessionId: input.sessionId,
      circuitState: 'circuit_broken',
      circuitBroken: true,
      attemptCount,
      currentTurnIndex: input.currentTurnIndex,
      lastAttemptTurnIndex: input.currentTurnIndex,
      lastAttemptAt: input.nowMs,
      updatedAt: input.nowMs,
    };
  }

  if (input.outcome === 'failed') {
    const consecutiveFailureCount = (prev?.consecutiveFailureCount ?? 0) + 1;
    const isCircuitBroken = consecutiveFailureCount >= AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES;
    const backoffTurns =
      AUTO_COMPACT_FAILURE_BACKOFF_TURNS[
        Math.min(consecutiveFailureCount - 1, AUTO_COMPACT_FAILURE_BACKOFF_TURNS.length - 1)
      ] ?? 8;

    return {
      sessionId: input.sessionId,
      circuitState: isCircuitBroken ? 'circuit_broken' : 'backoff',
      ...(isCircuitBroken ? { circuitReason: 'repeated_failure' as const } : {}),
      circuitBroken: isCircuitBroken,
      attemptCount,
      consecutiveLowYieldCount: prev?.consecutiveLowYieldCount ?? 0,
      consecutiveFailureCount,
      currentTurnIndex: input.currentTurnIndex,
      lastAttemptTurnIndex: input.currentTurnIndex,
      lastAttemptAt: input.nowMs,
      ...(prev?.lastSucceededAt === undefined ? {} : { lastSucceededAt: prev.lastSucceededAt }),
      ...(prev?.lastTokensBefore === undefined ? {} : { lastTokensBefore: prev.lastTokensBefore }),
      ...(prev?.lastTokensAfter === undefined ? {} : { lastTokensAfter: prev.lastTokensAfter }),
      ...(input.thresholdTokens !== undefined
        ? { lastThresholdTokens: Math.round(input.thresholdTokens) }
        : prev?.lastThresholdTokens !== undefined
          ? { lastThresholdTokens: prev.lastThresholdTokens }
          : {}),
      ...(isCircuitBroken ? {} : { backoffUntilTurn: input.currentTurnIndex + backoffTurns }),
      updatedAt: input.nowMs,
    };
  }

  // outcome === 'succeeded'
  const tokensBefore = toPositiveInt(input.tokensBefore);
  const tokensAfter =
    input.tokensAfter !== undefined && Number.isFinite(input.tokensAfter) && input.tokensAfter >= 0
      ? Math.round(input.tokensAfter)
      : undefined;
  const thresholdTokens = toPositiveInt(input.thresholdTokens) ?? prev?.lastThresholdTokens;

  const reclaimed =
    tokensBefore !== undefined && tokensAfter !== undefined
      ? Math.max(0, tokensBefore - tokensAfter)
      : undefined;
  const reclaimRatio =
    reclaimed !== undefined && tokensBefore !== undefined && tokensBefore > 0
      ? reclaimed / tokensBefore
      : undefined;

  const isLowYield =
    reclaimRatio !== undefined &&
    reclaimed !== undefined &&
    reclaimRatio < AUTO_COMPACT_MIN_RECLAIM_RATIO &&
    reclaimed < AUTO_COMPACT_MIN_RECLAIM_TOKENS;

  const isFloorAboveThresholdRatio =
    tokensAfter !== undefined &&
    thresholdTokens !== undefined &&
    thresholdTokens > 0 &&
    tokensAfter >= AUTO_COMPACT_FLOOR_SATURATION_RATIO * thresholdTokens;

  const shouldCircuitBreakFloor =
    isFloorAboveThresholdRatio &&
    (isLowYield || (reclaimRatio !== undefined && reclaimRatio < 0.30));

  let consecutiveLowYieldCount = 0;
  let circuitState: AutoCompactCircuitState = 'cooldown';
  let circuitReason: AutoCompactCircuitReason | undefined;
  let backoffUntilTurn: number | undefined;

  if (isLowYield || shouldCircuitBreakFloor) {
    consecutiveLowYieldCount = (prev?.consecutiveLowYieldCount ?? 0) + 1;
    if (shouldCircuitBreakFloor || consecutiveLowYieldCount >= 2) {
      circuitState = 'circuit_broken';
      circuitReason = 'floor_saturated';
    } else {
      circuitState = 'backoff';
      backoffUntilTurn = input.currentTurnIndex + AUTO_COMPACT_LOW_YIELD_BACKOFF_TURNS;
    }
  }

  return {
    sessionId: input.sessionId,
    circuitState,
    ...(circuitReason === undefined ? {} : { circuitReason }),
    circuitBroken: circuitState === 'circuit_broken',
    attemptCount,
    consecutiveLowYieldCount,
    consecutiveFailureCount: 0,
    currentTurnIndex: input.currentTurnIndex,
    lastAttemptTurnIndex: input.currentTurnIndex,
    lastAttemptAt: input.nowMs,
    lastSucceededAt: input.nowMs,
    ...(tokensBefore === undefined ? {} : { lastTokensBefore: tokensBefore }),
    ...(tokensAfter === undefined ? {} : { lastTokensAfter: tokensAfter }),
    ...(thresholdTokens === undefined ? {} : { lastThresholdTokens: thresholdTokens }),
    ...(backoffUntilTurn === undefined ? {} : { backoffUntilTurn }),
    updatedAt: input.nowMs,
  };
}

// ============================================================================
// Pure View Helpers (Receipt & Preset Previews)
// ============================================================================

export function buildAutoCompactReceipt(input: {
  readonly triggerSource: CompactionTriggerSource;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly completedAt: number;
}): AutoCompactReceipt {
  const before = Math.max(0, Math.round(input.tokensBefore));
  const after = Math.max(0, Math.round(input.tokensAfter));
  const reclaimedTokens = Math.max(0, before - after);
  const reclaimedRatio = before > 0 ? Number((reclaimedTokens / before).toFixed(4)) : 0;
  return {
    triggerSource: input.triggerSource,
    tokensBefore: before,
    tokensAfter: after,
    reclaimedTokens,
    reclaimedRatio,
    completedAt: input.completedAt,
  };
}

function formatCompactCapacity(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return '0';
  }
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return `${Math.round(tokens)}`;
}

export function buildContextPolicyPresetPreviews(input: {
  readonly agentSource: ManagedAgentSourceId | string;
  readonly executionSurface?: ExecutionSurface;
  readonly model?: string;
  readonly modelPhysicalWindow?: number;
  readonly harnessEffectiveWindow?: number;
  readonly harnessReserveTokens?: number;
}): readonly ContextPolicyPresetPreview[] {
  const presets: readonly ContextCompactPresetId[] = [
    'native_default',
    'compact',
    'balanced',
    'spacious',
  ];
  return presets.map((preset) => {
    const budget = resolveContextBudget({
      agentSource: input.agentSource,
      executionSurface: input.executionSurface ?? 'interactive',
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: input.modelPhysicalWindow }),
      ...(input.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: input.harnessEffectiveWindow }),
      ...(input.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: input.harnessReserveTokens }),
      specOverride: presetSpecForId(preset),
    });
    const label = CONTEXT_COMPACT_PRESET_LABELS[preset];
    const targetTokens = budget.effectiveAutoCompactTokens;
    const targetRatio = budget.effectiveAutoCompactRatio;

    let summary: string;
    if (preset === 'native_default') {
      summary =
        targetTokens !== undefined
          ? `跟随工具默认（约 ${formatCompactCapacity(targetTokens)}）`
          : '跟随工具默认';
    } else if (targetTokens !== undefined && targetRatio !== undefined) {
      summary = `满 ${formatCompactCapacity(targetTokens)}（${Math.round(targetRatio * 100)}%）自动整理`;
    } else {
      const spec = presetSpecForId(preset);
      const capText =
        spec.triggerCapTokens !== undefined
          ? ` / 上限 ${formatCompactCapacity(spec.triggerCapTokens)}`
          : '';
      const ratioText =
        spec.triggerRatio !== undefined ? `${Math.round(spec.triggerRatio * 100)}%` : '';
      summary = `按 ${ratioText}${capText} 自动整理`;
    }

    return {
      preset,
      label,
      ...(targetTokens === undefined ? {} : { targetTokens }),
      ...(targetRatio === undefined ? {} : { targetRatio }),
      summary,
    };
  });
}

// ============================================================================
// Headless Auto-Compact Audit Types & Pure Aggregation (Layer 2)
// ============================================================================

export type AutoCompactAuditOutcome =
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'skipped'
  | 'circuit_broken';

export interface AutoCompactAuditRecord {
  readonly id: string;
  readonly ts: number;
  readonly sessionId: string;
  readonly agentType: string;
  readonly projectName?: string;
  readonly externalTaskIdentifier?: string;
  readonly triggerSource: CompactionTriggerSource;
  readonly outcome: AutoCompactAuditOutcome;
  readonly skipReason?: AutoCompactSkipReason;
  readonly circuitState?: AutoCompactCircuitState;
  readonly circuitReason?: AutoCompactCircuitReason;
  readonly turnIndex?: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly reclaimedTokens?: number;
  readonly reclaimedRatio?: number;
  readonly thresholdTokens?: number;
  readonly durationMs?: number;
  readonly timedOut?: boolean;
  readonly errorMessage?: string;
}

export interface AutoCompactAuditSummary {
  readonly windowDays: number;
  readonly totalTriggered: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly timedOutCount: number;
  readonly skippedCount: number;
  readonly circuitBrokenCount: number;
  readonly totalReclaimedTokens: number;
  readonly averageReclaimedRatio?: number;
  readonly averageDurationMs?: number;
  readonly lastAttemptAt?: number;
}

export interface AutoCompactAuditSnapshot {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly windowDays: number;
  readonly summary: AutoCompactAuditSummary;
  readonly records: readonly AutoCompactAuditRecord[];
}

export const AUTO_COMPACT_AUDIT_DEFAULT_WINDOW_DAYS = 14;
export const AUTO_COMPACT_AUDIT_DEFAULT_LIMIT = 80;
export const AUTO_COMPACT_AUDIT_MAX_ERROR_CHARS = 240;

export function clipAutoCompactErrorMessage(value: string | undefined): string | undefined {
  const cleaned = nonEmptyText(value);
  if (cleaned === undefined) {
    return undefined;
  }
  return cleaned.length > AUTO_COMPACT_AUDIT_MAX_ERROR_CHARS
    ? cleaned.slice(0, AUTO_COMPACT_AUDIT_MAX_ERROR_CHARS)
    : cleaned;
}

export function buildAutoCompactAuditSnapshot(
  records: readonly AutoCompactAuditRecord[],
  options?: {
    readonly nowMs?: number;
    readonly windowDays?: number;
    readonly limit?: number;
  },
): AutoCompactAuditSnapshot {
  const windowDays =
    options?.windowDays !== undefined &&
    Number.isFinite(options.windowDays) &&
    options.windowDays > 0
      ? Math.max(1, Math.floor(options.windowDays))
      : AUTO_COMPACT_AUDIT_DEFAULT_WINDOW_DAYS;
  const limit =
    options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.max(1, Math.floor(options.limit))
      : AUTO_COMPACT_AUDIT_DEFAULT_LIMIT;
  const nowMs =
    options?.nowMs !== undefined && Number.isFinite(options.nowMs)
      ? options.nowMs
      : records.reduce((max, entry) => (Number.isFinite(entry.ts) && entry.ts > max ? entry.ts : max), 0);
  const cutoffMs = nowMs - windowDays * 86_400_000;

  const filtered = records
    .filter((entry) => Number.isFinite(entry.ts) && entry.ts >= cutoffMs)
    .map((entry): AutoCompactAuditRecord => {
      const hasTokenDelta =
        entry.tokensBefore !== undefined &&
        Number.isFinite(entry.tokensBefore) &&
        entry.tokensBefore > 0 &&
        entry.tokensAfter !== undefined &&
        Number.isFinite(entry.tokensAfter) &&
        entry.tokensAfter >= 0;
      const reclaimedTokens = hasTokenDelta
        ? Math.max(0, entry.tokensBefore! - entry.tokensAfter!)
        : entry.reclaimedTokens;
      const reclaimedRatio =
        hasTokenDelta && reclaimedTokens !== undefined
          ? Number((reclaimedTokens / entry.tokensBefore!).toFixed(4))
          : entry.reclaimedRatio;
      const clippedError = clipAutoCompactErrorMessage(entry.errorMessage);
      return {
        ...entry,
        ...(reclaimedTokens === undefined ? {} : { reclaimedTokens }),
        ...(reclaimedRatio === undefined ? {} : { reclaimedRatio }),
        ...(clippedError === undefined ? {} : { errorMessage: clippedError }),
      };
    })
    .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.id.localeCompare(b.id)));

  let succeededCount = 0;
  let failedCount = 0;
  let timedOutCount = 0;
  let skippedCount = 0;
  let circuitBrokenCount = 0;
  let totalReclaimedTokens = 0;
  let ratioSum = 0;
  let ratioCount = 0;
  let durationSum = 0;
  let durationCount = 0;
  let lastAttemptAt: number | undefined;

  for (const entry of filtered) {
    const isAttempt =
      entry.outcome === 'succeeded' ||
      entry.outcome === 'failed' ||
      entry.outcome === 'timed_out';
    switch (entry.outcome) {
      case 'succeeded':
        succeededCount += 1;
        break;
      case 'failed':
        failedCount += 1;
        break;
      case 'timed_out':
        timedOutCount += 1;
        break;
      case 'skipped':
        skippedCount += 1;
        break;
      case 'circuit_broken':
        circuitBrokenCount += 1;
        break;
    }

    if (
      entry.reclaimedTokens !== undefined &&
      Number.isFinite(entry.reclaimedTokens) &&
      entry.reclaimedTokens > 0
    ) {
      totalReclaimedTokens += Math.round(entry.reclaimedTokens);
    }
    if (
      entry.outcome === 'succeeded' &&
      entry.reclaimedRatio !== undefined &&
      Number.isFinite(entry.reclaimedRatio)
    ) {
      ratioSum += entry.reclaimedRatio;
      ratioCount += 1;
    }
    if (
      (isAttempt || (entry.outcome === 'circuit_broken' && entry.durationMs !== undefined)) &&
      entry.durationMs !== undefined &&
      Number.isFinite(entry.durationMs) &&
      entry.durationMs >= 0
    ) {
      durationSum += entry.durationMs;
      durationCount += 1;
    }
    if (isAttempt || (entry.outcome === 'circuit_broken' && entry.durationMs !== undefined)) {
      if (lastAttemptAt === undefined || entry.ts > lastAttemptAt) {
        lastAttemptAt = entry.ts;
      }
    }
  }

  const totalTriggered = succeededCount + failedCount + timedOutCount;
  const averageReclaimedRatio =
    ratioCount > 0 ? Number((ratioSum / ratioCount).toFixed(4)) : undefined;
  const averageDurationMs =
    durationCount > 0 ? Math.round(durationSum / durationCount) : undefined;

  return {
    schemaVersion: 1,
    generatedAt: nowMs,
    windowDays,
    summary: {
      windowDays,
      totalTriggered,
      succeededCount,
      failedCount,
      timedOutCount,
      skippedCount,
      circuitBrokenCount,
      totalReclaimedTokens,
      ...(averageReclaimedRatio === undefined ? {} : { averageReclaimedRatio }),
      ...(averageDurationMs === undefined ? {} : { averageDurationMs }),
      ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
    },
    records: filtered.slice(0, limit),
  };
}
