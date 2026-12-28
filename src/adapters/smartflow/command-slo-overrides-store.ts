// ============================================================================
// CommandSloOverridesStore — 命令 SLO 敏感度与抑制规则持久化适配器
//
// 职责：
// - 持久化全局 `sensitivity`（默认 `strict_deadlock_only`）与每项目/全局的命令抑制规则
//   （`snooze_24h` / `whitelist_project`）；
// - 维护仅驻留内存的有界 `mutedCallKeys`（max 500，FIFO 淘汰）用于 `once` 抑制；
// - 默认落盘 `~/.agentpulse/command-slo-overrides.json`（0o600 原子写入，JSON 损坏容错）；
// - VITEST / test 环境下未显式指定 `filePath` / `homeDir` 时自动隔离为纯内存模式。
// ============================================================================

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  makeScopedCommandBaselineKey,
  normalizeCommandProjectKey,
} from '../../domain/command-slo.js';
import type {
  CommandSloConfigSnapshot,
  CommandSloOverrideEntry,
  CommandStallSensitivity,
} from '../../domain/types.js';
import type { CommandSloOverridesStorePort } from '../../ports/index.js';

export const DEFAULT_COMMAND_SLO_SNOOZE_MS = 86_400_000;
const MAX_MUTED_CALL_KEYS = 500;

export interface CommandSloOverridesStoreOptions {
  readonly filePath?: string;
  readonly homeDir?: string;
  readonly memoryOnly?: boolean;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

interface PersistedCommandSloOverridesPayload {
  readonly version: 1;
  readonly savedAt: number;
  readonly sensitivity: CommandStallSensitivity;
  readonly overrides: readonly CommandSloOverrideEntry[];
}

export function defaultCommandSloOverridesPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'command-slo-overrides.json');
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isSensitivity(value: unknown): value is CommandStallSensitivity {
  return value === 'strict_deadlock_only' || value === 'balanced' || value === 'off';
}

function isOverrideMode(value: unknown): value is CommandSloOverrideEntry['mode'] {
  return value === 'snooze_24h' || value === 'whitelist_project';
}

function normalizeScopeKey(projectKey?: string): string {
  if (projectKey === undefined) return '*';
  const trimmed = projectKey.trim();
  if (trimmed.length === 0 || trimmed === '*') return '*';
  return normalizeCommandProjectKey(trimmed) ?? '*';
}

function sanitizeOverrideEntry(raw: unknown): CommandSloOverrideEntry | undefined {
  const obj = asPlainObject(raw);
  if (obj === undefined) return undefined;
  if (!isOverrideMode(obj.mode)) return undefined;
  const commandKey = nonEmptyString(obj.commandKey);
  if (commandKey === undefined) return undefined;
  const createdAt = optionalFiniteNumber(obj.createdAt);
  if (createdAt === undefined) return undefined;

  const projectKey = normalizeScopeKey(nonEmptyString(obj.projectKey));
  const key = makeScopedCommandBaselineKey(projectKey, commandKey);
  const untilTs = optionalFiniteNumber(obj.untilTs);

  if (obj.mode === 'snooze_24h') {
    if (untilTs === undefined) return undefined;
    return {
      key,
      projectKey,
      commandKey,
      mode: 'snooze_24h',
      createdAt,
      untilTs,
    };
  }

  return {
    key,
    projectKey,
    commandKey,
    mode: 'whitelist_project',
    createdAt,
  };
}

export class CommandSloOverridesStore implements CommandSloOverridesStorePort {
  readonly filePath: string | undefined;
  private readonly memoryOnly: boolean;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private sensitivity: CommandStallSensitivity = 'strict_deadlock_only';
  private readonly overrides = new Map<string, CommandSloOverrideEntry>();
  private readonly mutedCallKeys = new Set<string>();

  constructor(options: CommandSloOverridesStoreOptions = {}) {
    const explicitFilePath = nonEmptyString(options.filePath);
    const explicitHomeDir = nonEmptyString(options.homeDir);
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    this.memoryOnly =
      options.memoryOnly === true ||
      (explicitFilePath === undefined && explicitHomeDir === undefined && isTestEnv);
    this.filePath = this.memoryOnly
      ? undefined
      : (explicitFilePath ?? defaultCommandSloOverridesPath(explicitHomeDir));
    this.now = options.now ?? (() => Date.now());
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }

    if (!this.memoryOnly && this.filePath !== undefined) {
      this.loadFromDisk(this.filePath);
    }
  }

  getSensitivity(): CommandStallSensitivity {
    return this.sensitivity;
  }

  setSensitivity(sensitivity: CommandStallSensitivity): CommandSloConfigSnapshot {
    const nowMs = this.now();
    this.sensitivity = sensitivity;
    this.pruneExpired(nowMs);
    this.persistIfEnabled(nowMs);
    return this.getSnapshot(nowMs);
  }

  listOverrides(nowMs = this.now()): readonly CommandSloOverrideEntry[] {
    if (this.pruneExpired(nowMs)) {
      this.persistIfEnabled(nowMs);
    }
    return [...this.overrides.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  getSnapshot(nowMs = this.now()): CommandSloConfigSnapshot {
    return {
      sensitivity: this.sensitivity,
      overrides: this.listOverrides(nowMs),
    };
  }

  muteCall(callKey: string): void {
    const cleanKey = nonEmptyString(callKey);
    if (cleanKey === undefined) return;
    if (this.mutedCallKeys.has(cleanKey)) {
      this.mutedCallKeys.delete(cleanKey);
    }
    this.mutedCallKeys.add(cleanKey);
    while (this.mutedCallKeys.size > MAX_MUTED_CALL_KEYS) {
      const oldest = this.mutedCallKeys.values().next().value;
      if (oldest === undefined) break;
      this.mutedCallKeys.delete(oldest);
    }
  }

  isCallMuted(callKey: string): boolean {
    const cleanKey = nonEmptyString(callKey);
    if (cleanKey === undefined) return false;
    return this.mutedCallKeys.has(cleanKey);
  }

  suppressCommand(input: {
    readonly projectKey: string;
    readonly commandKey: string;
    readonly mode: 'snooze_24h' | 'whitelist_project';
    readonly durationMs?: number;
    readonly nowMs?: number;
  }): CommandSloConfigSnapshot {
    const nowMs = input.nowMs ?? this.now();
    const commandKey = nonEmptyString(input.commandKey);
    if (commandKey === undefined) {
      return this.getSnapshot(nowMs);
    }
    const projectKey = normalizeScopeKey(input.projectKey);
    const key = makeScopedCommandBaselineKey(projectKey, commandKey);
    const entry: CommandSloOverrideEntry =
      input.mode === 'snooze_24h'
        ? {
            key,
            projectKey,
            commandKey,
            mode: 'snooze_24h',
            createdAt: nowMs,
            untilTs:
              nowMs +
              (typeof input.durationMs === 'number' &&
              Number.isFinite(input.durationMs) &&
              input.durationMs > 0
                ? input.durationMs
                : DEFAULT_COMMAND_SLO_SNOOZE_MS),
          }
        : {
            key,
            projectKey,
            commandKey,
            mode: 'whitelist_project',
            createdAt: nowMs,
          };

    this.overrides.set(key, entry);
    this.pruneExpired(nowMs);
    this.persistIfEnabled(nowMs);
    return this.getSnapshot(nowMs);
  }

  removeOverride(key: string): CommandSloConfigSnapshot {
    const nowMs = this.now();
    const cleanKey = nonEmptyString(key);
    let changed = false;
    if (cleanKey !== undefined) {
      changed = this.overrides.delete(cleanKey);
    }
    const pruned = this.pruneExpired(nowMs);
    if (changed || pruned) {
      this.persistIfEnabled(nowMs);
    }
    return this.getSnapshot(nowMs);
  }

  clearAllOverrides(): CommandSloConfigSnapshot {
    const nowMs = this.now();
    const changed = this.overrides.size > 0;
    this.overrides.clear();
    if (changed) {
      this.persistIfEnabled(nowMs);
    }
    return this.getSnapshot(nowMs);
  }

  isSuppressed(input: {
    readonly projectKey?: string;
    readonly commandKey: string;
    readonly callKey?: string;
    readonly nowMs?: number;
  }): boolean {
    const nowMs = input.nowMs ?? this.now();
    if (this.pruneExpired(nowMs)) {
      this.persistIfEnabled(nowMs);
    }
    if (input.callKey !== undefined && this.isCallMuted(input.callKey)) {
      return true;
    }
    const commandKey = nonEmptyString(input.commandKey);
    if (commandKey === undefined) return false;

    if (input.projectKey !== undefined) {
      const projectKey = normalizeScopeKey(input.projectKey);
      if (this.overrides.has(makeScopedCommandBaselineKey(projectKey, commandKey))) {
        return true;
      }
    }
    return this.overrides.has(makeScopedCommandBaselineKey('*', commandKey));
  }

  private pruneExpired(nowMs = this.now()): boolean {
    let changed = false;
    for (const [key, entry] of this.overrides.entries()) {
      if (entry.untilTs !== undefined && nowMs >= entry.untilTs) {
        this.overrides.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  private loadFromDisk(filePath: string): void {
    try {
      if (!existsSync(filePath)) {
        return;
      }
      const rawText = readFileSync(filePath, 'utf8');
      const root = asPlainObject(JSON.parse(rawText) as unknown);
      if (root === undefined || root.version !== 1) {
        return;
      }
      if (isSensitivity(root.sensitivity)) {
        this.sensitivity = root.sensitivity;
      }
      if (Array.isArray(root.overrides)) {
        const nowMs = this.now();
        for (const rawEntry of root.overrides) {
          const sanitized = sanitizeOverrideEntry(rawEntry);
          if (sanitized === undefined) continue;
          if (sanitized.untilTs !== undefined && nowMs >= sanitized.untilTs) continue;
          this.overrides.set(sanitized.key, sanitized);
        }
      }
    } catch (error) {
      this.onError?.(error);
    }
  }

  private persistIfEnabled(nowMs: number): void {
    if (this.memoryOnly || this.filePath === undefined) {
      return;
    }
    const payload: PersistedCommandSloOverridesPayload = {
      version: 1,
      savedAt: nowMs,
      sensitivity: this.sensitivity,
      overrides: [...this.overrides.values()].sort((a, b) => a.key.localeCompare(b.key)),
    };
    const dir = dirname(this.filePath);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        /* 忽略权限设置失败 */
      }
      renameSync(tmpPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        /* 忽略权限设置失败 */
      }
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* 忽略临时文件清理失败 */
      }
      this.onError?.(error);
    }
  }
}
