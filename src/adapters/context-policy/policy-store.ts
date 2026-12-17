// ============================================================================
// FsContextPolicyStore — `~/.agentpulse/context-policy.json` 原子持久化适配器
//
// 实现 `ContextPolicyStorePort`：
// - 真实落盘路径 `~/.agentpulse/context-policy.json`（0o600 原子写入，0o700 目录）；
// - 缺失/损坏/异常 schema 时优雅回退 `createDefaultContextPolicyConfig()`（无头默认 460K）；
// - VITEST / test 环境下未显式传 `homeDir` / `filePath` 时自动隔离为纯内存存储。
// ============================================================================

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  CONTEXT_COMPACT_PRESETS,
  DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS,
  createDefaultContextPolicyConfig,
  presetSpecForId,
} from '../../domain/context-policy.js';
import type {
  AgentContextPolicyOverride,
  CompactThresholdSpec,
  ContextCompactPresetId,
  ContextPolicyConfig,
  ManagedAgentSourceId,
} from '../../domain/types.js';
import type { ContextPolicyStorePort } from '../../ports/context-policy.js';
import { writeTextFileAtomicSync } from '../shared/surgical-config-editor.js';

export interface FsContextPolicyStoreOptions {
  readonly filePath?: string;
  readonly homeDir?: string;
  readonly memoryOnly?: boolean;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

const VALID_PRESETS: ReadonlySet<ContextCompactPresetId> = new Set([
  'native_default',
  'compact',
  'balanced',
  'spacious',
]);

const VALID_SOURCE_IDS: ReadonlySet<ManagedAgentSourceId> = new Set([
  'pi',
  'antigravity',
  'claude-code',
  'codex',
  'workbuddy',
  'dsh',
  'copilot',
]);

function nonEmptyString(value: unknown): string | undefined {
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

function optionalPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

function optionalRatio(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    return undefined;
  }
  return Number(value.toFixed(4));
}

function sanitizeCompactThresholdSpec(
  raw: unknown,
  fallback: CompactThresholdSpec,
): CompactThresholdSpec {
  const obj = asPlainObject(raw);
  if (obj === undefined) {
    return { ...fallback };
  }
  const rawPreset = nonEmptyString(obj.preset);
  const preset =
    rawPreset !== undefined && VALID_PRESETS.has(rawPreset as ContextCompactPresetId)
      ? (rawPreset as ContextCompactPresetId)
      : fallback.preset;

  const base = presetSpecForId(preset);
  if (preset === 'native_default' || obj.mode === 'native_default') {
    if (preset === 'native_default') {
      return { ...CONTEXT_COMPACT_PRESETS.native_default };
    }
    // mode === 'native_default' but preset specified something else: honor native_default consistently
    return { ...CONTEXT_COMPACT_PRESETS.native_default };
  }

  const triggerRatio = optionalRatio(obj.triggerRatio) ?? base.triggerRatio;
  const triggerCapTokens = optionalPositiveInt(obj.triggerCapTokens) ?? base.triggerCapTokens;
  const floorTokens =
    optionalPositiveInt(obj.floorTokens) ??
    base.floorTokens ??
    DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS;

  return {
    mode: 'managed',
    preset,
    ...(triggerRatio === undefined ? {} : { triggerRatio }),
    ...(triggerCapTokens === undefined ? {} : { triggerCapTokens }),
    floorTokens: Math.max(DEFAULT_CONTEXT_COMPACT_FLOOR_TOKENS, floorTokens),
  };
}

function sanitizeAgentOverride(raw: unknown): AgentContextPolicyOverride | undefined {
  const obj = asPlainObject(raw);
  if (obj === undefined) return undefined;

  const rawPreset = nonEmptyString(obj.preset);
  if (rawPreset === undefined || !VALID_PRESETS.has(rawPreset as ContextCompactPresetId)) {
    return undefined;
  }
  const preset = rawPreset as ContextCompactPresetId;
  const syncExternalConfig =
    typeof obj.syncExternalConfig === 'boolean'
      ? obj.syncExternalConfig
      : preset !== 'native_default';

  const baseSpec = presetSpecForId(preset);
  const interactiveOverride =
    obj.interactiveOverride !== undefined
      ? sanitizeCompactThresholdSpec(obj.interactiveOverride, baseSpec)
      : undefined;
  const headlessOverride =
    obj.headlessOverride !== undefined
      ? sanitizeCompactThresholdSpec(obj.headlessOverride, baseSpec)
      : undefined;

  return {
    syncExternalConfig,
    preset,
    ...(interactiveOverride === undefined ? {} : { interactiveOverride }),
    ...(headlessOverride === undefined ? {} : { headlessOverride }),
  };
}

export function sanitizeContextPolicyConfig(raw: unknown): ContextPolicyConfig {
  const obj = asPlainObject(raw);
  if (obj === undefined || obj.schemaVersion !== 1) {
    return createDefaultContextPolicyConfig();
  }

  const defaults = createDefaultContextPolicyConfig();
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? Math.round(obj.updatedAt)
      : 0;

  const surfacesObj = asPlainObject(obj.surfaces);
  const headlessSpec = sanitizeCompactThresholdSpec(
    surfacesObj?.headless_orchestrated,
    defaults.surfaces.headless_orchestrated,
  );
  const interactiveSpec = sanitizeCompactThresholdSpec(
    surfacesObj?.interactive,
    defaults.surfaces.interactive,
  );

  const rawOverrides = asPlainObject(obj.agentOverrides);
  const agentOverrides: Partial<Record<ManagedAgentSourceId, AgentContextPolicyOverride>> = {};
  if (rawOverrides !== undefined) {
    for (const [sourceKey, overrideVal] of Object.entries(rawOverrides)) {
      if (!VALID_SOURCE_IDS.has(sourceKey as ManagedAgentSourceId)) continue;
      const sanitized = sanitizeAgentOverride(overrideVal);
      if (sanitized !== undefined) {
        agentOverrides[sourceKey as ManagedAgentSourceId] = sanitized;
      }
    }
  }

  return {
    schemaVersion: 1,
    updatedAt,
    surfaces: {
      headless_orchestrated: headlessSpec,
      interactive: interactiveSpec,
    },
    agentOverrides,
  };
}

export function defaultContextPolicyPath(homeDir?: string): string {
  const trimmedHome = nonEmptyString(homeDir);
  return join(trimmedHome ?? homedir(), '.agentpulse', 'context-policy.json');
}

export class FsContextPolicyStore implements ContextPolicyStorePort {
  readonly filePath: string;
  readonly memoryOnly: boolean;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private cachedPolicy: ContextPolicyConfig;
  private cachedMtimeMs: number | undefined;

  constructor(options: FsContextPolicyStoreOptions = {}) {
    const explicitFilePath = nonEmptyString(options.filePath);
    const explicitHomeDir = nonEmptyString(options.homeDir);
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    this.memoryOnly =
      options.memoryOnly === true ||
      (explicitFilePath === undefined && explicitHomeDir === undefined && isTestEnv);
    this.filePath = explicitFilePath ?? defaultContextPolicyPath(explicitHomeDir);
    this.now = options.now ?? (() => Date.now());
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }

    this.cachedPolicy = createDefaultContextPolicyConfig();
    if (!this.memoryOnly) {
      this.reloadFromDiskIfNeeded(true);
    }
  }

  defaultContextPolicyPath(): string {
    return this.filePath;
  }

  getPolicy(): ContextPolicyConfig {
    if (!this.memoryOnly) {
      this.reloadFromDiskIfNeeded(false);
    }
    return this.cachedPolicy;
  }

  savePolicy(policy: ContextPolicyConfig): ContextPolicyConfig {
    const sanitized = sanitizeContextPolicyConfig({
      ...policy,
      schemaVersion: 1,
      updatedAt:
        typeof policy.updatedAt === 'number' &&
        Number.isFinite(policy.updatedAt) &&
        policy.updatedAt > 0
          ? Math.round(policy.updatedAt)
          : this.now(),
    });
    this.cachedPolicy = sanitized;
    if (!this.memoryOnly) {
      this.persistToDisk(sanitized);
    }
    return sanitized;
  }

  updatePolicy(
    updater: (current: ContextPolicyConfig) => ContextPolicyConfig,
  ): ContextPolicyConfig {
    const current = this.getPolicy();
    const updated = updater(current);
    const nextUpdatedAt =
      typeof updated.updatedAt === 'number' &&
      Number.isFinite(updated.updatedAt) &&
      updated.updatedAt > current.updatedAt
        ? Math.round(updated.updatedAt)
        : Math.max(this.now(), current.updatedAt);
    return this.savePolicy({
      ...updated,
      schemaVersion: 1,
      updatedAt: nextUpdatedAt,
    });
  }

  private reloadFromDiskIfNeeded(force: boolean): void {
    let mtimeMs: number | undefined;
    try {
      mtimeMs = statSync(this.filePath).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.cachedMtimeMs !== undefined || force) {
          this.cachedMtimeMs = undefined;
          this.cachedPolicy = createDefaultContextPolicyConfig();
        }
        return;
      }
      this.onError?.(error);
      return;
    }

    if (!force && this.cachedMtimeMs === mtimeMs) {
      return;
    }

    try {
      const raw = readFileSync(this.filePath, 'utf8');
      if (raw.trim().length === 0) {
        this.cachedPolicy = createDefaultContextPolicyConfig();
        this.cachedMtimeMs = mtimeMs;
        return;
      }
      const parsed: unknown = JSON.parse(raw);
      this.cachedPolicy = sanitizeContextPolicyConfig(parsed);
      this.cachedMtimeMs = mtimeMs;
    } catch (error) {
      this.onError?.(error);
      this.cachedPolicy = createDefaultContextPolicyConfig();
      this.cachedMtimeMs = mtimeMs;
    }
  }

  private persistToDisk(policy: ContextPolicyConfig): void {
    const payload = `${JSON.stringify(policy, null, 2)}\n`;
    try {
      writeTextFileAtomicSync(this.filePath, payload, {
        defaultMode: 0o600,
        dirMode: 0o700,
      });
      try {
        this.cachedMtimeMs = statSync(this.filePath).mtimeMs;
      } catch {
        this.cachedMtimeMs = undefined;
      }
    } catch (error) {
      this.onError?.(error);
    }
  }
}
