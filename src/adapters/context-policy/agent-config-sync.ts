// ============================================================================
// FsAgentContextSync — 多工具三向防覆盖同步、备份回滚与跨端状态快照构建器
//
// 实现 `AgentContextSyncPort`：
// 1. 维护 `~/.agentpulse/context-sync-ledger.json`（VITEST 内存隔离）与
//    `~/.vigil/manifest.json`（分类 `'context_policy'`）+ `~/.vigil/backups/` 备份；
// 2. 三向防覆盖：未接管前已有外部值 -> `conflict_preexisting`；已接管后磁盘被外部
//    修改 -> `drifted_external_edit`（立即停止自动覆写）；支持 `adoptExternalConfig`
//    与 `resetAgentToBackup` 精确回滚；
// 3. 工具写入映射：
//    - Codex: `~/.codex/config.toml` 根表 `model_auto_compact_token_limit`；
//    - Claude Code: `~/.claude/settings.json` 顶层 `autoCompactWindow`；
//    - Pi: 仅交互显式非 `native_default` 时按 `${provider}/${model.id}` 写
//      `compaction.modelOverrides[key].reserveTokens`（严禁改全局 `reserveTokens`）。
// ============================================================================

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  CLAUDE_DEFAULT_RESERVE_TOKENS,
  CODEX_DEFAULT_EFFECTIVE_WINDOW,
  CONTEXT_COMPACT_PRESETS,
  OBSERVE_ONLY_CONTEXT_SOURCE_IDS,
  buildContextPolicyPresetPreviews,
  computeClaudeAutoCompactWindow,
  computePiReserveTokens,
  isClaude45Or46Model,
  presetSpecForId,
  resolveContextBudget,
} from '../../domain/context-policy.js';
import type {
  AgentContextPolicyView,
  ContextCompactPresetId,
  ContextPolicyConfig,
  ContextPolicyPresetPreview,
  ContextPolicySnapshot,
  ContextSyncStatus,
  ManagedAgentSourceId,
} from '../../domain/types.js';
import type {
  AgentContextAdoptResult,
  AgentContextSyncPort,
  AgentContextSyncResult,
} from '../../ports/context-policy.js';
import {
  backupFileToVigilBackups,
  removeManifestEntry,
  upsertManifestEntry,
} from '../managed-artifacts/manifest-store.js';
import {
  formatDisplayPath,
  vigilBackupsDir,
  vigilManifestPath,
  type VigilPathOptions,
} from '../managed-artifacts/paths.js';
import {
  deleteJsonProperty,
  deleteTomlRootKey,
  parseJsoncObject,
  readJsonProperty,
  readOptionalTextFile,
  readTomlRootIntegerKey,
  readTomlRootKeyRaw,
  removeOrWritePreservingSymlink,
  upsertJsonProperty,
  upsertTomlRootIntegerKey,
  writeTextFileAtomicSync,
  writeTextFilePreservingSymlink,
} from '../shared/surgical-config-editor.js';
import { defaultContextPolicyPath } from './policy-store.js';
import {
  FsHarnessWindowProbe,
  type DetailedProbedHarnessContextInfo,
} from './window-probe.js';

export interface ContextSyncLedgerEntry {
  readonly sourceId: ManagedAgentSourceId;
  readonly configPath: string;
  readonly keyDescription: string;
  readonly managed: boolean;
  readonly existedBeforeTakeover: boolean;
  readonly previousValue?: number;
  readonly previousPiOverrides?: Readonly<Record<string, number | null>>;
  readonly lastAppliedValue?: number;
  readonly lastAppliedPiOverrides?: Readonly<Record<string, number>>;
  readonly backupDir?: string;
  readonly takenOverAt: number;
  readonly updatedAt: number;
}

interface ContextSyncLedgerFile {
  readonly schemaVersion: 1;
  readonly entries: Record<string, ContextSyncLedgerEntry>;
}

export interface FsAgentContextSyncOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly ledgerFilePath?: string;
  readonly memoryOnlyLedger?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly piDir?: string;
  readonly codexRoot?: string;
  readonly claudeRoot?: string;
  readonly antigravityRoot?: string;
  readonly workBuddyRoot?: string;
  readonly dshRoot?: string;
  readonly copilotRoot?: string;
  readonly probe?: FsHarnessWindowProbe;
  readonly lockRetryDelaysMs?: readonly number[];
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

const CONTROLLABLE_SOURCE_IDS: readonly ManagedAgentSourceId[] = ['pi', 'codex', 'claude-code'];

const DISPLAY_NAMES: Readonly<Record<ManagedAgentSourceId, string>> = {
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  workbuddy: 'WorkBuddy',
  copilot: 'Copilot',
  dsh: 'DeepSeek Harness',
};

const CODEX_MIN_AUTO_COMPACT_LIMIT = 120_000;
const CODEX_MAX_AUTO_COMPACT_LIMIT = 245_000;
const CODEX_UPPER_SAFETY_RESERVE = 16_000;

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

function clampInt(value: number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, Math.round(value)));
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

function isClaudeModelLockedTo200K(modelLabel: string | undefined): boolean {
  const cleaned = nonEmptyTrimmed(modelLabel)?.toLowerCase();
  if (cleaned === undefined) return false;
  if (/\[1m\]|(?:^|[-_\s/])1m(?:$|[-_\s/])/i.test(cleaned)) {
    return false;
  }
  if (cleaned.includes('claude-sonnet-5') || isClaude45Or46Model(cleaned)) {
    // 4.5 / 4.6 / 5 系列支持 1M 授权变体，不锁定死在 200K
    return false;
  }
  return true;
}

function sanitizeLedgerEntry(
  rawKey: string,
  rawValue: unknown,
): ContextSyncLedgerEntry | undefined {
  const obj = asPlainObject(rawValue);
  if (obj === undefined) return undefined;
  const sourceId = nonEmptyTrimmed(obj.sourceId) ?? nonEmptyTrimmed(rawKey);
  const configPath = nonEmptyTrimmed(obj.configPath);
  const keyDescription = nonEmptyTrimmed(obj.keyDescription);
  if (
    sourceId === undefined ||
    configPath === undefined ||
    keyDescription === undefined ||
    typeof obj.managed !== 'boolean'
  ) {
    return undefined;
  }

  const previousValue =
    typeof obj.previousValue === 'number' && Number.isSafeInteger(obj.previousValue)
      ? obj.previousValue
      : undefined;
  const lastAppliedValue =
    typeof obj.lastAppliedValue === 'number' && Number.isSafeInteger(obj.lastAppliedValue)
      ? obj.lastAppliedValue
      : undefined;

  let previousPiOverrides: Record<string, number | null> | undefined;
  const rawPrevPi = asPlainObject(obj.previousPiOverrides);
  if (rawPrevPi !== undefined) {
    previousPiOverrides = {};
    for (const [k, v] of Object.entries(rawPrevPi)) {
      if (v === null) {
        previousPiOverrides[k] = null;
      } else if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
        previousPiOverrides[k] = v;
      }
    }
  }

  let lastAppliedPiOverrides: Record<string, number> | undefined;
  const rawAppliedPi = asPlainObject(obj.lastAppliedPiOverrides);
  if (rawAppliedPi !== undefined) {
    lastAppliedPiOverrides = {};
    for (const [k, v] of Object.entries(rawAppliedPi)) {
      if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
        lastAppliedPiOverrides[k] = v;
      }
    }
  }

  const backupDir = nonEmptyTrimmed(obj.backupDir);
  const takenOverAt =
    typeof obj.takenOverAt === 'number' && Number.isFinite(obj.takenOverAt)
      ? obj.takenOverAt
      : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;

  return {
    sourceId: sourceId as ManagedAgentSourceId,
    configPath,
    keyDescription,
    managed: obj.managed,
    existedBeforeTakeover: obj.existedBeforeTakeover === true,
    ...(previousValue === undefined ? {} : { previousValue }),
    ...(previousPiOverrides === undefined ? {} : { previousPiOverrides }),
    ...(lastAppliedValue === undefined ? {} : { lastAppliedValue }),
    ...(lastAppliedPiOverrides === undefined ? {} : { lastAppliedPiOverrides }),
    ...(backupDir === undefined ? {} : { backupDir }),
    takenOverAt,
    updatedAt,
  };
}

export function defaultContextSyncLedgerPath(homeDir?: string): string {
  const trimmed = nonEmptyTrimmed(homeDir);
  return join(trimmed ?? homedir(), '.agentpulse', 'context-sync-ledger.json');
}

export function computeCodexAutoCompactLimit(
  effectiveAutoCompactTokens: number,
  effectiveWindow: number,
): number {
  const windowCap = Math.max(
    CODEX_MIN_AUTO_COMPACT_LIMIT,
    effectiveWindow - CODEX_UPPER_SAFETY_RESERVE,
  );
  const upperBound = Math.min(windowCap, CODEX_MAX_AUTO_COMPACT_LIMIT);
  return clampInt(effectiveAutoCompactTokens, CODEX_MIN_AUTO_COMPACT_LIMIT, upperBound);
}

function pickNearestPreset(
  candidates: readonly { readonly preset: ContextCompactPresetId; readonly value: number }[],
  actualValue: number,
): ContextCompactPresetId {
  let bestPreset: ContextCompactPresetId = 'balanced';
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const diff = Math.abs(candidate.value - actualValue);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestPreset = candidate.preset;
    }
  }
  return bestPreset;
}

export class FsAgentContextSync implements AgentContextSyncPort {
  readonly ledgerFilePath: string;
  readonly memoryOnlyLedger: boolean;
  private readonly homeDir: string;
  private readonly isIsolatedHome: boolean;
  private readonly envSource: NodeJS.ProcessEnv | undefined;
  private readonly pathOpts: VigilPathOptions;
  private readonly manifestPath: string;
  private readonly backupsDir: string;
  private readonly piDir: string;
  private readonly codexRoot: string;
  private readonly claudeRoot: string;
  private readonly probe: FsHarnessWindowProbe;
  private readonly lockRetryDelaysMs: readonly number[] | undefined;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private readonly ledgerEntries = new Map<ManagedAgentSourceId, ContextSyncLedgerEntry>();
  private cachedLedgerMtimeMs: number | undefined;

  constructor(options: FsAgentContextSyncOptions = {}) {
    const explicitHome = nonEmptyTrimmed(options.homeDir);
    const explicitVigilRoot = nonEmptyTrimmed(options.vigilRoot);
    const explicitLedgerPath = nonEmptyTrimmed(options.ledgerFilePath);
    const isTestEnv = process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test';

    this.isIsolatedHome = explicitHome !== undefined;
    this.homeDir = explicitHome ?? homedir();
    this.envSource = options.env ?? (this.isIsolatedHome ? undefined : process.env);

    this.memoryOnlyLedger =
      options.memoryOnlyLedger === true ||
      (explicitLedgerPath === undefined &&
        explicitHome === undefined &&
        explicitVigilRoot === undefined &&
        isTestEnv);

    this.ledgerFilePath = explicitLedgerPath ?? defaultContextSyncLedgerPath(this.homeDir);
    this.pathOpts = {
      homeDir: this.homeDir,
      ...(explicitVigilRoot === undefined ? {} : { vigilRoot: explicitVigilRoot }),
      ...(this.envSource === undefined ? {} : { env: this.envSource }),
    };
    this.manifestPath = vigilManifestPath(this.pathOpts);
    this.backupsDir = vigilBackupsDir(this.pathOpts);

    this.piDir = nonEmptyTrimmed(options.piDir) ?? join(this.homeDir, '.pi');
    this.codexRoot =
      nonEmptyTrimmed(options.codexRoot) ??
      nonEmptyTrimmed(this.envSource?.['CODEX_HOME']) ??
      join(this.homeDir, '.codex');
    this.claudeRoot =
      nonEmptyTrimmed(options.claudeRoot) ??
      nonEmptyTrimmed(this.envSource?.['CLAUDE_CONFIG_DIR']) ??
      join(this.homeDir, '.claude');

    this.probe =
      options.probe ??
      new FsHarnessWindowProbe({
        homeDir: this.homeDir,
        ...(this.envSource === undefined ? {} : { env: this.envSource }),
        piDir: this.piDir,
        codexRoot: this.codexRoot,
        claudeRoot: this.claudeRoot,
        ...(options.antigravityRoot === undefined
          ? {}
          : { antigravityRoot: options.antigravityRoot }),
        ...(options.workBuddyRoot === undefined ? {} : { workBuddyRoot: options.workBuddyRoot }),
        ...(options.dshRoot === undefined ? {} : { dshRoot: options.dshRoot }),
        ...(options.copilotRoot === undefined ? {} : { copilotRoot: options.copilotRoot }),
      });

    this.lockRetryDelaysMs = options.lockRetryDelaysMs;
    this.now = options.now ?? (() => Date.now());
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }

    if (!this.memoryOnlyLedger) {
      this.syncLedgerFromDiskIfNeeded(true);
    }
  }

  getLedgerEntry(sourceId: ManagedAgentSourceId): ContextSyncLedgerEntry | undefined {
    if (!this.memoryOnlyLedger) {
      this.syncLedgerFromDiskIfNeeded(false);
    }
    return this.ledgerEntries.get(sourceId);
  }

  async inspectSnapshot(policy: ContextPolicyConfig): Promise<ContextPolicySnapshot> {
    if (!this.memoryOnlyLedger) {
      this.syncLedgerFromDiskIfNeeded(false);
    }

    const probedList = await this.probe.probeAllDetailed();
    const probedMap = new Map<ManagedAgentSourceId, DetailedProbedHarnessContextInfo>(
      probedList.map((info) => [info.sourceId, info]),
    );

    const agents: AgentContextPolicyView[] = [];
    for (const sourceId of CONTROLLABLE_SOURCE_IDS) {
      const probed = probedMap.get(sourceId) ?? (await this.probe.probeAgentDetailed(sourceId));
      if (sourceId === 'pi') {
        agents.push(this.buildPiAgentView(policy, probed));
      } else if (sourceId === 'codex') {
        agents.push(this.buildCodexAgentView(policy, probed));
      } else if (sourceId === 'claude-code') {
        agents.push(this.buildClaudeAgentView(policy, probed));
      }
    }

    const installedObserveOnly = OBSERVE_ONLY_CONTEXT_SOURCE_IDS.filter(
      (id) => probedMap.get(id)?.installed === true,
    );
    const observeOnlySourceIds: readonly ManagedAgentSourceId[] =
      installedObserveOnly.length > 0
        ? installedObserveOnly
        : ['antigravity', 'workbuddy', 'copilot'];

    const headlessSpec = policy.surfaces.headless_orchestrated;
    const headlessDefaultPreset = headlessSpec.preset;
    const headlessDefaultSummary = this.buildHeadlessDefaultSummary(headlessSpec);

    return {
      schemaVersion: 1,
      updatedAt: Math.max(this.now(), policy.updatedAt),
      headlessDefaultPreset,
      headlessDefaultSummary,
      agents,
      observeOnlySourceIds,
    };
  }

  async applyAgentPolicy(input: {
    readonly sourceId: ManagedAgentSourceId;
    readonly preset: ContextCompactPresetId;
    readonly policy: ContextPolicyConfig;
    readonly forceTakeover?: boolean;
  }): Promise<AgentContextSyncResult> {
    if (!this.memoryOnlyLedger) {
      this.syncLedgerFromDiskIfNeeded(false);
    }

    const { sourceId, preset } = input;
    if (!CONTROLLABLE_SOURCE_IDS.includes(sourceId)) {
      return {
        ok: false,
        sourceId,
        syncStatus: 'observe_only',
        message: `${DISPLAY_NAMES[sourceId] ?? sourceId} 暂不支持自动配置同步`,
      };
    }

    if (preset === 'native_default') {
      return this.resetAgentToBackup(sourceId);
    }

    if (sourceId === 'codex') {
      return this.applyCodexPolicy(preset, input.forceTakeover === true);
    }
    if (sourceId === 'claude-code') {
      return this.applyClaudePolicy(preset, input.forceTakeover === true);
    }
    return this.applyPiInteractivePolicy(preset, input.forceTakeover === true);
  }

  async resetAgentToBackup(sourceId: ManagedAgentSourceId): Promise<AgentContextSyncResult> {
    if (!this.memoryOnlyLedger) {
      this.syncLedgerFromDiskIfNeeded(false);
    }

    if (!CONTROLLABLE_SOURCE_IDS.includes(sourceId)) {
      return {
        ok: false,
        sourceId,
        syncStatus: 'observe_only',
        message: `${DISPLAY_NAMES[sourceId] ?? sourceId} 暂不支持配置还原`,
      };
    }

    if (sourceId === 'codex') {
      return this.rollbackCodex();
    }
    if (sourceId === 'claude-code') {
      return this.rollbackClaude();
    }
    return this.rollbackPi();
  }

  async adoptExternalConfig(sourceId: ManagedAgentSourceId): Promise<AgentContextAdoptResult> {
    if (!this.memoryOnlyLedger) {
      this.syncLedgerFromDiskIfNeeded(false);
    }

    const probed = await this.probe.probeAgentDetailed(sourceId);

    if (sourceId === 'codex') {
      const configPath = probed.configPath ?? join(this.codexRoot, 'config.toml');
      const diskValue = probed.codexAutoCompactLimit;
      if (diskValue === undefined) {
        this.deleteLedgerEntry('codex');
        await this.removeManifestSafely('codex');
        return {
          ok: true,
          sourceId: 'codex',
          adoptedPreset: 'native_default',
          message: 'Codex 外部阈值已移除，已恢复跟随默认',
        };
      }
      const effectiveWindow = probed.harnessEffectiveWindow ?? CODEX_DEFAULT_EFFECTIVE_WINDOW;
      const presetCandidates = (['compact', 'balanced', 'spacious'] as const).map((preset) => {
        const budget = resolveContextBudget({
          agentSource: 'codex',
          executionSurface: 'interactive',
          model: probed.modelLabel,
          modelPhysicalWindow: probed.modelPhysicalWindow,
          harnessEffectiveWindow: effectiveWindow,
          specOverride: presetSpecForId(preset),
        });
        const mapped = computeCodexAutoCompactLimit(
          budget.effectiveAutoCompactTokens ?? effectiveWindow,
          effectiveWindow,
        );
        return { preset, value: mapped };
      });
      const adoptedPreset = pickNearestPreset(presetCandidates, diskValue);
      const existing = this.ledgerEntries.get('codex');
      const nowMs = this.now();
      this.setLedgerEntry({
        sourceId: 'codex',
        configPath,
        keyDescription: 'model_auto_compact_token_limit',
        managed: true,
        existedBeforeTakeover: existing?.existedBeforeTakeover ?? true,
        previousValue: existing !== undefined ? existing.previousValue : diskValue,
        lastAppliedValue: diskValue,
        ...(existing?.backupDir === undefined ? {} : { backupDir: existing.backupDir }),
        takenOverAt: existing?.takenOverAt ?? nowMs,
        updatedAt: nowMs,
      });
      await this.upsertManifestSafely('codex', configPath, 'model_auto_compact_token_limit', {
        existedBeforeTakeover: existing?.existedBeforeTakeover ?? true,
        ...(existing?.previousValue !== undefined
          ? { previousValue: existing.previousValue }
          : { previousValue: diskValue }),
        ...(existing?.backupDir === undefined ? {} : { backupDir: existing.backupDir }),
      });
      const summary = formatCompactCapacity(diskValue);
      return {
        ok: true,
        sourceId: 'codex',
        adoptedPreset,
        externalValueSummary: summary,
        message: `已保留 Codex 外部配置（${summary}）`,
      };
    }

    if (sourceId === 'claude-code') {
      const configPath = probed.configPath ?? join(this.claudeRoot, 'settings.json');
      const diskValue = probed.claudeAutoCompactWindow;
      if (diskValue === undefined) {
        this.deleteLedgerEntry('claude-code');
        await this.removeManifestSafely('claude-code');
        return {
          ok: true,
          sourceId: 'claude-code',
          adoptedPreset: 'native_default',
          message: 'Claude Code 外部阈值已移除，已恢复跟随默认',
        };
      }
      const presetCandidates = (['compact', 'balanced', 'spacious'] as const).map((preset) => {
        const target = this.computeClaudeTargetWindow(preset, probed);
        return { preset, value: target };
      });
      const adoptedPreset = pickNearestPreset(presetCandidates, diskValue);
      const existing = this.ledgerEntries.get('claude-code');
      const nowMs = this.now();
      this.setLedgerEntry({
        sourceId: 'claude-code',
        configPath,
        keyDescription: 'autoCompactWindow',
        managed: true,
        existedBeforeTakeover: existing?.existedBeforeTakeover ?? true,
        previousValue: existing !== undefined ? existing.previousValue : diskValue,
        lastAppliedValue: diskValue,
        ...(existing?.backupDir === undefined ? {} : { backupDir: existing.backupDir }),
        takenOverAt: existing?.takenOverAt ?? nowMs,
        updatedAt: nowMs,
      });
      await this.upsertManifestSafely('claude-code', configPath, 'autoCompactWindow', {
        existedBeforeTakeover: existing?.existedBeforeTakeover ?? true,
        ...(existing?.previousValue !== undefined
          ? { previousValue: existing.previousValue }
          : { previousValue: diskValue }),
        ...(existing?.backupDir === undefined ? {} : { backupDir: existing.backupDir }),
      });
      const summary = formatCompactCapacity(diskValue);
      return {
        ok: true,
        sourceId: 'claude-code',
        adoptedPreset,
        externalValueSummary: summary,
        message: `已保留 Claude Code 外部配置（${summary}）`,
      };
    }

    if (sourceId === 'pi') {
      const configPath = probed.configPath ?? join(this.piDir, 'agent', 'settings.json');
      const targets = this.resolvePiTargetModels(probed);
      const diskOverrides = probed.piModelOverrides ?? {};
      const activeKey = probed.piActiveModelKey ?? targets[0]?.key;
      const adoptedMap: Record<string, number> = {};
      for (const target of targets) {
        const val = diskOverrides[target.key];
        if (val !== undefined) {
          adoptedMap[target.key] = val;
        }
      }
      if (Object.keys(adoptedMap).length === 0) {
        this.deleteLedgerEntry('pi');
        await this.removeManifestSafely('pi');
        return {
          ok: true,
          sourceId: 'pi',
          adoptedPreset: 'native_default',
          message: 'Pi 按模型整理配置已恢复跟随默认',
        };
      }

      let adoptedPreset: ContextCompactPresetId = 'balanced';
      if (activeKey !== undefined && adoptedMap[activeKey] !== undefined) {
        const activeTarget = targets.find((t) => t.key === activeKey);
        const window = activeTarget?.contextWindow ?? probed.modelPhysicalWindow;
        if (window !== undefined) {
          const candidates = (['compact', 'balanced', 'spacious'] as const).map((preset) => ({
            preset,
            value: this.computePiTargetReserveTokens(preset, window),
          }));
          adoptedPreset = pickNearestPreset(candidates, adoptedMap[activeKey]!);
        }
      }

      const existing = this.ledgerEntries.get('pi');
      const nowMs = this.now();
      const previousPiOverrides: Record<string, number | null> = {};
      for (const k of Object.keys(adoptedMap)) {
        previousPiOverrides[k] =
          existing?.previousPiOverrides?.[k] !== undefined
            ? existing.previousPiOverrides[k]!
            : adoptedMap[k]!;
      }

      this.setLedgerEntry({
        sourceId: 'pi',
        configPath,
        keyDescription: 'compaction.modelOverrides',
        managed: true,
        existedBeforeTakeover: existing?.existedBeforeTakeover ?? true,
        previousPiOverrides,
        lastAppliedPiOverrides: adoptedMap,
        ...(existing?.backupDir === undefined ? {} : { backupDir: existing.backupDir }),
        takenOverAt: existing?.takenOverAt ?? nowMs,
        updatedAt: nowMs,
      });
      await this.upsertManifestSafely('pi', configPath, 'compaction.modelOverrides', {
        existedBeforeTakeover: existing?.existedBeforeTakeover ?? true,
        previousPiOverrides,
        ...(existing?.backupDir === undefined ? {} : { backupDir: existing.backupDir }),
      });

      const activeReserve = activeKey !== undefined ? adoptedMap[activeKey] : undefined;
      const summary =
        activeReserve !== undefined && probed.modelPhysicalWindow !== undefined
          ? formatCompactCapacity(Math.max(0, probed.modelPhysicalWindow - activeReserve))
          : '外部按模型预留已更新';
      return {
        ok: true,
        sourceId: 'pi',
        adoptedPreset,
        externalValueSummary: summary,
        message: `已保留 Pi 外部按模型配置（${summary}）`,
      };
    }

    return {
      ok: false,
      sourceId,
      message: `${DISPLAY_NAMES[sourceId] ?? sourceId} 暂不支持接管外部配置`,
    };
  }

  // --------------------------------------------------------------------------
  // Private: Tool-Specific Apply & Rollback
  // --------------------------------------------------------------------------

  private async applyCodexPolicy(
    preset: Exclude<ContextCompactPresetId, 'native_default'>,
    forceTakeover: boolean,
  ): Promise<AgentContextSyncResult> {
    const probed = await this.probe.probeAgentDetailed('codex');
    const configPath = probed.configPath ?? join(this.codexRoot, 'config.toml');
    const effectiveWindow = probed.harnessEffectiveWindow ?? CODEX_DEFAULT_EFFECTIVE_WINDOW;
    const budget = resolveContextBudget({
      agentSource: 'codex',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      ...(probed.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: probed.modelPhysicalWindow }),
      harnessEffectiveWindow: effectiveWindow,
      ...(probed.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: probed.harnessReserveTokens }),
      specOverride: presetSpecForId(preset),
    });
    const desiredLimit = computeCodexAutoCompactLimit(
      budget.effectiveAutoCompactTokens ?? effectiveWindow,
      effectiveWindow,
    );

    const existingRaw = await readOptionalTextFile(configPath);
    const fileExisted = existingRaw !== undefined;
    const diskValue =
      existingRaw !== undefined
        ? readTomlRootIntegerKey(existingRaw, 'model_auto_compact_token_limit')
        : undefined;
    const rawDisk =
      existingRaw !== undefined
        ? readTomlRootKeyRaw(existingRaw, 'model_auto_compact_token_limit')
        : undefined;

    const ledger = this.ledgerEntries.get('codex');
    if (ledger?.managed === true) {
      const hasDrift =
        diskValue !== ledger.lastAppliedValue || (diskValue === undefined && rawDisk !== undefined);
      if (hasDrift && !forceTakeover) {
        return {
          ok: false,
          sourceId: 'codex',
          syncStatus: 'drifted_external_edit',
          configPath,
          message: '检测到 ~/.codex/config.toml 已被外部修改，已停止自动覆写',
        };
      }
      if (!hasDrift && diskValue === desiredLimit) {
        return {
          ok: true,
          sourceId: 'codex',
          syncStatus: 'synced',
          configPath,
          appliedValueSummary: formatCompactCapacity(desiredLimit),
          message: `Codex 已对齐至 ${formatCompactCapacity(desiredLimit)}`,
        };
      }
    } else if ((diskValue !== undefined || rawDisk !== undefined) && !forceTakeover) {
      return {
        ok: false,
        sourceId: 'codex',
        syncStatus: 'conflict_preexisting',
        configPath,
        message: '检测到 ~/.codex/config.toml 已有自定义整理阈值，请确认对齐或保留外部值',
      };
    }

    let backupDir = ledger?.backupDir;
    if (fileExisted && (!ledger?.managed || backupDir === undefined)) {
      backupDir = await this.backupFileSafely(configPath);
    }

    const nextToml = upsertTomlRootIntegerKey(
      existingRaw ?? '',
      'model_auto_compact_token_limit',
      desiredLimit,
    );
    try {
      await writeTextFilePreservingSymlink(configPath, nextToml);
    } catch (error) {
      return {
        ok: false,
        sourceId: 'codex',
        syncStatus: 'error',
        configPath,
        message: `写入 ~/.codex/config.toml 失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const nowMs = this.now();
    const existedBeforeTakeover = ledger?.managed ? ledger.existedBeforeTakeover : fileExisted;
    const previousValue = ledger?.managed ? ledger.previousValue : diskValue;

    this.setLedgerEntry({
      sourceId: 'codex',
      configPath,
      keyDescription: 'model_auto_compact_token_limit',
      managed: true,
      existedBeforeTakeover,
      ...(previousValue === undefined ? {} : { previousValue }),
      lastAppliedValue: desiredLimit,
      ...(backupDir === undefined ? {} : { backupDir }),
      takenOverAt: ledger?.takenOverAt ?? nowMs,
      updatedAt: nowMs,
    });
    await this.upsertManifestSafely('codex', configPath, 'model_auto_compact_token_limit', {
      existedBeforeTakeover,
      ...(previousValue === undefined ? {} : { previousValue }),
      ...(backupDir === undefined ? {} : { backupDir }),
    });

    return {
      ok: true,
      sourceId: 'codex',
      syncStatus: 'synced',
      configPath,
      appliedValueSummary: formatCompactCapacity(desiredLimit),
      message: `Codex 已同步至 ${formatCompactCapacity(desiredLimit)}`,
    };
  }

  private async rollbackCodex(): Promise<AgentContextSyncResult> {
    const configPath = join(this.codexRoot, 'config.toml');
    const ledger = this.ledgerEntries.get('codex');
    const existingRaw = await readOptionalTextFile(configPath);

    if (existingRaw !== undefined) {
      if (ledger !== undefined && ledger.previousValue !== undefined) {
        const nextToml = upsertTomlRootIntegerKey(
          existingRaw,
          'model_auto_compact_token_limit',
          ledger.previousValue,
        );
        if (nextToml !== existingRaw) {
          await writeTextFilePreservingSymlink(configPath, nextToml);
        }
      } else {
        const nextToml = deleteTomlRootKey(existingRaw, 'model_auto_compact_token_limit');
        if (nextToml !== existingRaw) {
          await removeOrWritePreservingSymlink(configPath, nextToml, {
            removeIfEmpty: ledger?.existedBeforeTakeover === false,
          });
        }
      }
    }

    this.deleteLedgerEntry('codex');
    await this.removeManifestSafely('codex');

    return {
      ok: true,
      sourceId: 'codex',
      syncStatus: 'native_default',
      configPath,
      message: '已恢复 Codex 原生整理配置',
    };
  }

  private computeClaudeTargetWindow(
    preset: Exclude<ContextCompactPresetId, 'native_default'>,
    probed: DetailedProbedHarnessContextInfo,
  ): number {
    const lockedTo200K = isClaudeModelLockedTo200K(probed.modelLabel);
    const targetWindow = lockedTo200K ? (probed.modelPhysicalWindow ?? 200_000) : 1_000_000;
    const budget = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      modelPhysicalWindow: targetWindow,
      harnessEffectiveWindow: targetWindow,
      harnessReserveTokens: CLAUDE_DEFAULT_RESERVE_TOKENS,
      specOverride: presetSpecForId(preset),
    });
    return computeClaudeAutoCompactWindow(
      budget.effectiveAutoCompactTokens ?? targetWindow - CLAUDE_DEFAULT_RESERVE_TOKENS,
      targetWindow,
    );
  }

  private async applyClaudePolicy(
    preset: Exclude<ContextCompactPresetId, 'native_default'>,
    forceTakeover: boolean,
  ): Promise<AgentContextSyncResult> {
    const probed = await this.probe.probeAgentDetailed('claude-code');
    const configPath = probed.configPath ?? join(this.claudeRoot, 'settings.json');
    const desiredWindow = this.computeClaudeTargetWindow(preset, probed);

    const existingRaw = await readOptionalTextFile(configPath);
    const fileExisted = existingRaw !== undefined;
    if (existingRaw !== undefined && existingRaw.trim().length > 0) {
      try {
        parseJsoncObject(existingRaw, configPath);
      } catch (error) {
        return {
          ok: false,
          sourceId: 'claude-code',
          syncStatus: 'error',
          configPath,
          message: `~/.claude/settings.json 语法异常，已中止写入：${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    const rawExistingVal =
      existingRaw !== undefined ? readJsonProperty(existingRaw, 'autoCompactWindow') : undefined;
    const diskValue =
      typeof rawExistingVal === 'number' && Number.isSafeInteger(rawExistingVal)
        ? rawExistingVal
        : undefined;

    const ledger = this.ledgerEntries.get('claude-code');
    if (ledger?.managed === true) {
      const hasDrift =
        diskValue !== ledger.lastAppliedValue ||
        (diskValue === undefined && rawExistingVal !== undefined);
      if (hasDrift && !forceTakeover) {
        return {
          ok: false,
          sourceId: 'claude-code',
          syncStatus: 'drifted_external_edit',
          configPath,
          message: '检测到 ~/.claude/settings.json 已被外部修改，已停止自动覆写',
        };
      }
      if (!hasDrift && diskValue === desiredWindow) {
        const finalStatus: ContextSyncStatus =
          probed.externalEnvOverrideVar !== undefined ? 'env_overridden' : 'synced';
        return {
          ok: true,
          sourceId: 'claude-code',
          syncStatus: finalStatus,
          configPath,
          appliedValueSummary: formatCompactCapacity(desiredWindow),
          message:
            finalStatus === 'env_overridden'
              ? `已更新配置，但外部环境变量 ${probed.externalEnvOverrideVar} 优先级更高`
              : `Claude Code 已对齐至 ${formatCompactCapacity(desiredWindow)}`,
        };
      }
    } else if (rawExistingVal !== undefined && !forceTakeover) {
      return {
        ok: false,
        sourceId: 'claude-code',
        syncStatus: 'conflict_preexisting',
        configPath,
        message: '检测到 ~/.claude/settings.json 已有 autoCompactWindow 设置，请确认对齐或保留外部值',
      };
    }

    let backupDir = ledger?.backupDir;
    if (fileExisted && (!ledger?.managed || backupDir === undefined)) {
      backupDir = await this.backupFileSafely(configPath);
    }

    const nextJson = upsertJsonProperty(existingRaw ?? '', 'autoCompactWindow', desiredWindow);
    try {
      await writeTextFilePreservingSymlink(configPath, nextJson);
    } catch (error) {
      return {
        ok: false,
        sourceId: 'claude-code',
        syncStatus: 'error',
        configPath,
        message: `写入 ~/.claude/settings.json 失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const nowMs = this.now();
    const existedBeforeTakeover = ledger?.managed ? ledger.existedBeforeTakeover : fileExisted;
    const previousValue = ledger?.managed ? ledger.previousValue : diskValue;

    this.setLedgerEntry({
      sourceId: 'claude-code',
      configPath,
      keyDescription: 'autoCompactWindow',
      managed: true,
      existedBeforeTakeover,
      ...(previousValue === undefined ? {} : { previousValue }),
      lastAppliedValue: desiredWindow,
      ...(backupDir === undefined ? {} : { backupDir }),
      takenOverAt: ledger?.takenOverAt ?? nowMs,
      updatedAt: nowMs,
    });
    await this.upsertManifestSafely('claude-code', configPath, 'autoCompactWindow', {
      existedBeforeTakeover,
      ...(previousValue === undefined ? {} : { previousValue }),
      ...(backupDir === undefined ? {} : { backupDir }),
    });

    const finalStatus: ContextSyncStatus =
      probed.externalEnvOverrideVar !== undefined ? 'env_overridden' : 'synced';
    return {
      ok: true,
      sourceId: 'claude-code',
      syncStatus: finalStatus,
      configPath,
      appliedValueSummary: formatCompactCapacity(desiredWindow),
      message:
        finalStatus === 'env_overridden'
          ? `已写入 autoCompactWindow=${formatCompactCapacity(desiredWindow)}，但外部环境变量 ${probed.externalEnvOverrideVar} 优先级更高`
          : `Claude Code 已同步至 ${formatCompactCapacity(desiredWindow)}`,
    };
  }

  private async rollbackClaude(): Promise<AgentContextSyncResult> {
    const configPath = join(this.claudeRoot, 'settings.json');
    const ledger = this.ledgerEntries.get('claude-code');
    const existingRaw = await readOptionalTextFile(configPath);

    if (existingRaw !== undefined) {
      if (ledger !== undefined && ledger.previousValue !== undefined) {
        const nextJson = upsertJsonProperty(existingRaw, 'autoCompactWindow', ledger.previousValue);
        if (nextJson !== existingRaw) {
          await writeTextFilePreservingSymlink(configPath, nextJson);
        }
      } else {
        const nextJson = deleteJsonProperty(existingRaw, 'autoCompactWindow');
        if (nextJson !== existingRaw) {
          const parsed = parseJsoncObject(nextJson);
          const isEmptyObj = Object.keys(parsed).length === 0;
          await removeOrWritePreservingSymlink(configPath, isEmptyObj && ledger?.existedBeforeTakeover === false ? '' : nextJson, {
            removeIfEmpty: ledger?.existedBeforeTakeover === false,
          });
        }
      }
    }

    this.deleteLedgerEntry('claude-code');
    await this.removeManifestSafely('claude-code');

    return {
      ok: true,
      sourceId: 'claude-code',
      syncStatus: 'native_default',
      configPath,
      message: '已恢复 Claude Code 原生整理配置',
    };
  }

  private resolvePiTargetModels(
    probed: DetailedProbedHarnessContextInfo,
  ): readonly { readonly key: string; readonly contextWindow: number }[] {
    const byKey = new Map<string, number>();
    for (const item of probed.piLargeModels ?? []) {
      byKey.set(item.key, item.contextWindow);
    }
    if (probed.piActiveModelKey !== undefined && probed.modelPhysicalWindow !== undefined) {
      byKey.set(probed.piActiveModelKey, probed.modelPhysicalWindow);
    }
    return [...byKey.entries()].map(([key, contextWindow]) => ({ key, contextWindow }));
  }

  private computePiTargetReserveTokens(
    preset: Exclude<ContextCompactPresetId, 'native_default'>,
    modelWindow: number,
  ): number {
    const budget = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'interactive',
      modelPhysicalWindow: modelWindow,
      harnessEffectiveWindow: modelWindow,
      specOverride: presetSpecForId(preset),
    });
    const target = budget.effectiveAutoCompactTokens ?? modelWindow;
    const reserve = computePiReserveTokens(modelWindow, target);
    if (!Number.isSafeInteger(reserve) || reserve < 0) {
      throw new Error(`计算 Pi reserveTokens 非法：${String(reserve)}`);
    }
    return reserve;
  }

  private async applyPiInteractivePolicy(
    preset: Exclude<ContextCompactPresetId, 'native_default'>,
    forceTakeover: boolean,
  ): Promise<AgentContextSyncResult> {
    const probed = await this.probe.probeAgentDetailed('pi');
    const settingsPath = probed.configPath ?? join(this.piDir, 'agent', 'settings.json');
    const targets = this.resolvePiTargetModels(probed);

    if (targets.length === 0) {
      return {
        ok: true,
        sourceId: 'pi',
        syncStatus: 'pending_apply',
        configPath: settingsPath,
        message: '未检测到 Pi 激活模型窗口信息，已记录策略并等待模型配置就绪',
      };
    }

    const desiredMap: Record<string, number> = {};
    for (const target of targets) {
      desiredMap[target.key] = this.computePiTargetReserveTokens(preset, target.contextWindow);
    }

    const existingRaw = await readOptionalTextFile(settingsPath);
    const fileExisted = existingRaw !== undefined;
    if (existingRaw !== undefined && existingRaw.trim().length > 0) {
      try {
        parseJsoncObject(existingRaw, settingsPath);
      } catch (error) {
        return {
          ok: false,
          sourceId: 'pi',
          syncStatus: 'error',
          configPath: settingsPath,
          message: `~/.pi/agent/settings.json 语法异常，已中止写入：${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    const diskOverrides: Record<string, number | undefined> = {};
    for (const key of Object.keys(desiredMap)) {
      const val =
        existingRaw !== undefined
          ? readJsonProperty(existingRaw, ['compaction', 'modelOverrides', key, 'reserveTokens'])
          : undefined;
      if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) {
        diskOverrides[key] = val;
      } else if (val !== undefined) {
        diskOverrides[key] = -1;
      }
    }

    const ledger = this.ledgerEntries.get('pi');
    if (ledger?.managed === true) {
      const managedEntries = ledger.lastAppliedPiOverrides ?? {};
      let hasDrift = false;
      for (const [k, expectedVal] of Object.entries(managedEntries)) {
        const curRaw =
          existingRaw !== undefined
            ? readJsonProperty(existingRaw, ['compaction', 'modelOverrides', k, 'reserveTokens'])
            : undefined;
        if (curRaw !== expectedVal) {
          hasDrift = true;
          break;
        }
      }
      if (hasDrift && !forceTakeover) {
        return {
          ok: false,
          sourceId: 'pi',
          syncStatus: 'drifted_external_edit',
          configPath: settingsPath,
          message: '检测到 ~/.pi/agent/settings.json 的按模型预留已被外部修改，已停止自动覆写',
        };
      }
      const sameTargetSet =
        Object.keys(desiredMap).length === Object.keys(managedEntries).length &&
        Object.entries(desiredMap).every(([k, v]) => managedEntries[k] === v);
      if (!hasDrift && sameTargetSet) {
        return {
          ok: true,
          sourceId: 'pi',
          syncStatus: 'synced',
          configPath: settingsPath,
          message: 'Pi 本地按模型整理配置已对齐',
        };
      }
    } else if (!forceTakeover) {
      const hasPreexisting = Object.values(diskOverrides).some((v) => v !== undefined);
      if (hasPreexisting) {
        return {
          ok: false,
          sourceId: 'pi',
          syncStatus: 'conflict_preexisting',
          configPath: settingsPath,
          message: '检测到 ~/.pi/agent/settings.json 已有按模型预留配置，请确认对齐或保留外部值',
        };
      }
    }

    let backupDir = ledger?.backupDir;
    if (fileExisted && (!ledger?.managed || backupDir === undefined)) {
      backupDir = await this.backupFileSafely(settingsPath);
    }

    let nextRaw = existingRaw ?? '';
    const previousPiOverrides: Record<string, number | null> = {
      ...(ledger?.previousPiOverrides ?? {}),
    };
    // 若旧管理键不再在 targets 中，回滚该旧键
    if (ledger?.managed === true && ledger.lastAppliedPiOverrides !== undefined) {
      for (const oldKey of Object.keys(ledger.lastAppliedPiOverrides)) {
        if (!Object.prototype.hasOwnProperty.call(desiredMap, oldKey)) {
          const prevVal = previousPiOverrides[oldKey];
          if (typeof prevVal === 'number') {
            nextRaw = upsertJsonProperty(
              nextRaw,
              ['compaction', 'modelOverrides', oldKey, 'reserveTokens'],
              prevVal,
            );
          } else {
            nextRaw = deleteJsonProperty(
              nextRaw,
              ['compaction', 'modelOverrides', oldKey, 'reserveTokens'],
              { pruneEmptyParents: true },
            );
          }
        }
      }
    }

    for (const [key, reserveTokens] of Object.entries(desiredMap)) {
      if (!Object.prototype.hasOwnProperty.call(previousPiOverrides, key)) {
        const prev = diskOverrides[key];
        previousPiOverrides[key] = prev !== undefined && prev >= 0 ? prev : null;
      }
      // 严禁改全局 compaction.reserveTokens，仅写精确双斜杠键名 modelOverrides[key].reserveTokens
      nextRaw = upsertJsonProperty(
        nextRaw,
        ['compaction', 'modelOverrides', key, 'reserveTokens'],
        reserveTokens,
      );
    }

    try {
      await writeTextFilePreservingSymlink(settingsPath, nextRaw, {
        waitForLock: true,
        ...(this.lockRetryDelaysMs === undefined
          ? {}
          : { lockRetryDelaysMs: this.lockRetryDelaysMs }),
      });
    } catch (error) {
      return {
        ok: false,
        sourceId: 'pi',
        syncStatus: 'error',
        configPath: settingsPath,
        message: `写入 ~/.pi/agent/settings.json 失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const nowMs = this.now();
    const existedBeforeTakeover = ledger?.managed ? ledger.existedBeforeTakeover : fileExisted;

    this.setLedgerEntry({
      sourceId: 'pi',
      configPath: settingsPath,
      keyDescription: 'compaction.modelOverrides',
      managed: true,
      existedBeforeTakeover,
      previousPiOverrides,
      lastAppliedPiOverrides: desiredMap,
      ...(backupDir === undefined ? {} : { backupDir }),
      takenOverAt: ledger?.takenOverAt ?? nowMs,
      updatedAt: nowMs,
    });
    await this.upsertManifestSafely('pi', settingsPath, 'compaction.modelOverrides', {
      existedBeforeTakeover,
      previousPiOverrides,
      ...(backupDir === undefined ? {} : { backupDir }),
    });

    return {
      ok: true,
      sourceId: 'pi',
      syncStatus: 'synced',
      configPath: settingsPath,
      message: `Pi 已按模型写入整理预留（${Object.keys(desiredMap).length} 个大模型）`,
    };
  }

  private async rollbackPi(): Promise<AgentContextSyncResult> {
    const settingsPath = join(this.piDir, 'agent', 'settings.json');
    const ledger = this.ledgerEntries.get('pi');
    const existingRaw = await readOptionalTextFile(settingsPath);

    if (existingRaw !== undefined && ledger !== undefined) {
      let nextRaw = existingRaw;
      const managedKeys = new Set([
        ...Object.keys(ledger.lastAppliedPiOverrides ?? {}),
        ...Object.keys(ledger.previousPiOverrides ?? {}),
      ]);

      for (const key of managedKeys) {
        const prevVal = ledger.previousPiOverrides?.[key];
        if (typeof prevVal === 'number' && Number.isSafeInteger(prevVal) && prevVal >= 0) {
          nextRaw = upsertJsonProperty(
            nextRaw,
            ['compaction', 'modelOverrides', key, 'reserveTokens'],
            prevVal,
          );
        } else {
          nextRaw = deleteJsonProperty(
            nextRaw,
            ['compaction', 'modelOverrides', key, 'reserveTokens'],
            { pruneEmptyParents: true },
          );
        }
      }

      if (nextRaw !== existingRaw) {
        await writeTextFilePreservingSymlink(settingsPath, nextRaw, {
          waitForLock: true,
          ...(this.lockRetryDelaysMs === undefined
            ? {}
            : { lockRetryDelaysMs: this.lockRetryDelaysMs }),
        });
      }
    }

    this.deleteLedgerEntry('pi');
    await this.removeManifestSafely('pi');

    return {
      ok: true,
      sourceId: 'pi',
      syncStatus: 'synced',
      configPath: settingsPath,
      message: '已恢复 Pi 本地终端原生整理配置（后台无头默认仍生效）',
    };
  }

  // --------------------------------------------------------------------------
  // Private: View Builders
  // --------------------------------------------------------------------------

  private buildHeadlessDefaultSummary(spec: ContextPolicyConfig['surfaces']['headless_orchestrated']): string {
    if (spec.mode === 'native_default' || spec.preset === 'native_default') {
      return '后台无头工单跟随各自工具默认阈值，不额外干预';
    }
    const capText =
      spec.triggerCapTokens !== undefined
        ? formatCompactCapacity(spec.triggerCapTokens)
        : undefined;
    const ratioText =
      spec.triggerRatio !== undefined ? `${Math.round(spec.triggerRatio * 100)}%` : undefined;
    if (capText !== undefined && ratioText !== undefined) {
      return `默认满 ${capText}（或达 ${ratioText} 容量）在回合结束后自动整理，不打断执行`;
    }
    if (capText !== undefined) {
      return `默认满 ${capText} 在回合结束后自动整理，不打断执行`;
    }
    return '后台无头工单在回合结束后按预设自动整理，不打断执行';
  }

  private buildPiAgentView(
    policy: ContextPolicyConfig,
    probed: DetailedProbedHarnessContextInfo,
  ): AgentContextPolicyView {
    const override = policy.agentOverrides?.pi;
    const selectedPreset: ContextCompactPresetId =
      override?.syncExternalConfig === true ? override.preset : 'native_default';
    const headlessBudget = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'headless_orchestrated',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      ...(probed.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: probed.modelPhysicalWindow }),
      ...(probed.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: probed.harnessEffectiveWindow }),
      ...(probed.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: probed.harnessReserveTokens }),
      policy,
    });
    const interactiveBudget = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      ...(probed.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: probed.modelPhysicalWindow }),
      ...(probed.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: probed.harnessEffectiveWindow }),
      ...(probed.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: probed.harnessReserveTokens }),
      policy,
    });

    const ledger = this.ledgerEntries.get('pi');
    const targets = this.resolvePiTargetModels(probed);
    const diskOverrides = probed.piModelOverrides ?? {};
    const activeKey = probed.piActiveModelKey ?? targets[0]?.key;

    let syncStatus: ContextSyncStatus;
    let externalValueSummary: string | undefined;

    if (ledger?.managed === true) {
      const applied = ledger.lastAppliedPiOverrides ?? {};
      let driftedKey: string | undefined;
      for (const [k, expectedVal] of Object.entries(applied)) {
        if (diskOverrides[k] !== expectedVal) {
          driftedKey = k;
          break;
        }
      }
      if (driftedKey !== undefined) {
        syncStatus = 'drifted_external_edit';
        const curReserve = diskOverrides[driftedKey];
        const matchedTarget = targets.find((t) => t.key === driftedKey);
        if (curReserve !== undefined && matchedTarget !== undefined) {
          externalValueSummary = formatCompactCapacity(
            Math.max(0, matchedTarget.contextWindow - curReserve),
          );
        } else {
          externalValueSummary = '已移除或修改外部预留';
        }
      } else {
        syncStatus = 'synced';
      }
    } else if (selectedPreset !== 'native_default') {
      const preexistingKeys = targets.filter((t) => diskOverrides[t.key] !== undefined);
      if (preexistingKeys.length > 0) {
        syncStatus = 'conflict_preexisting';
        const sample = preexistingKeys.find((t) => t.key === activeKey) ?? preexistingKeys[0]!;
        externalValueSummary = formatCompactCapacity(
          Math.max(0, sample.contextWindow - diskOverrides[sample.key]!),
        );
      } else {
        syncStatus = 'pending_apply';
      }
    } else {
      syncStatus = 'native_default';
    }

    const headlessPreset =
      override?.headlessOverride?.preset ?? policy.surfaces.headless_orchestrated.preset;

    let statusNote: string;
    if (syncStatus === 'conflict_preexisting') {
      statusNote = '检测到 ~/.pi/agent/settings.json 已有自定义模型整理预留，请确认对齐或保留外部值';
    } else if (syncStatus === 'drifted_external_edit') {
      statusNote = '~/.pi/agent/settings.json 已被外部修改，已暂停自动覆写';
    } else if (selectedPreset === 'native_default') {
      const nativeCap = formatCompactCapacity(
        interactiveBudget.nativeAutoCompactTokens ?? interactiveBudget.configuredCeiling ?? 1_000_000,
      );
      statusNote = `跟随 Pi 原生上限（约 ${nativeCap}）`;
    } else if (interactiveBudget.effectiveAutoCompactTokens !== undefined) {
      const pct = Math.round((interactiveBudget.effectiveAutoCompactRatio ?? 0) * 100);
      statusNote = `满 ${formatCompactCapacity(interactiveBudget.effectiveAutoCompactTokens)}（${pct}%）自动整理 · 同步至 ~/.pi/agent/settings.json`;
    } else {
      statusNote = '已启用按模型自动整理策略';
    }

    const limitExplanation =
      'Pi 支持将后台无头工单（如 Multica）与本地终端分开设置；后台工单仅在回合结束后整理，绝不打断执行。';

    const presetPreviews = buildContextPolicyPresetPreviews({
      agentSource: 'pi',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      ...(probed.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: probed.modelPhysicalWindow }),
      ...(probed.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: probed.harnessEffectiveWindow }),
      ...(probed.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: probed.harnessReserveTokens }),
    });

    const displayConfigPath =
      selectedPreset === 'native_default' && ledger?.managed !== true
        ? formatDisplayPath(defaultContextPolicyPath(this.homeDir), this.homeDir)
        : formatDisplayPath(
            probed.configPath ?? join(this.piDir, 'agent', 'settings.json'),
            this.homeDir,
          );

    const interactiveDisplayTokens =
      selectedPreset === 'native_default'
        ? (interactiveBudget.nativeAutoCompactTokens ?? interactiveBudget.effectiveAutoCompactTokens)
        : interactiveBudget.effectiveAutoCompactTokens;
    const interactiveDisplayRatio =
      interactiveDisplayTokens !== undefined &&
      interactiveBudget.configuredCeiling !== undefined &&
      interactiveBudget.configuredCeiling > 0
        ? Number((interactiveDisplayTokens / interactiveBudget.configuredCeiling).toFixed(4))
        : interactiveBudget.effectiveAutoCompactRatio;

    const headlessDisplayTokens =
      headlessPreset === 'native_default'
        ? (headlessBudget.nativeAutoCompactTokens ?? headlessBudget.effectiveAutoCompactTokens)
        : headlessBudget.effectiveAutoCompactTokens;
    const headlessDisplayRatio =
      headlessDisplayTokens !== undefined &&
      headlessBudget.configuredCeiling !== undefined &&
      headlessBudget.configuredCeiling > 0
        ? Number((headlessDisplayTokens / headlessBudget.configuredCeiling).toFixed(4))
        : headlessBudget.effectiveAutoCompactRatio;

    return {
      sourceId: 'pi',
      displayName: DISPLAY_NAMES.pi,
      capabilityTier: 'runtime_controllable',
      installed: probed.installed,
      selectedPreset,
      headlessPreset,
      ...(probed.modelLabel === undefined ? {} : { modelLabel: probed.modelLabel }),
      ...(interactiveBudget.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: interactiveBudget.modelPhysicalWindow }),
      ...(interactiveBudget.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: interactiveBudget.harnessEffectiveWindow }),
      ...(interactiveBudget.configuredCeiling === undefined
        ? {}
        : { configuredCeiling: interactiveBudget.configuredCeiling }),
      ...(interactiveBudget.nativeAutoCompactTokens === undefined
        ? {}
        : { nativeAutoCompactTokens: interactiveBudget.nativeAutoCompactTokens }),
      ...(interactiveDisplayTokens === undefined
        ? {}
        : { effectiveAutoCompactTokens: interactiveDisplayTokens }),
      ...(interactiveDisplayRatio === undefined
        ? {}
        : { effectiveAutoCompactRatio: interactiveDisplayRatio }),
      ...(headlessDisplayTokens === undefined
        ? {}
        : { headlessAutoCompactTokens: headlessDisplayTokens }),
      ...(headlessDisplayRatio === undefined
        ? {}
        : { headlessAutoCompactRatio: headlessDisplayRatio }),
      syncStatus,
      configPath: displayConfigPath,
      ...(externalValueSummary === undefined ? {} : { externalValueSummary }),
      canResetToBackup: ledger?.managed === true,
      statusNote,
      limitExplanation,
      presetPreviews,
    };
  }

  private buildCodexAgentView(
    policy: ContextPolicyConfig,
    probed: DetailedProbedHarnessContextInfo,
  ): AgentContextPolicyView {
    const override = policy.agentOverrides?.codex;
    const selectedPreset: ContextCompactPresetId =
      override?.syncExternalConfig === true ? override.preset : 'native_default';
    const effectiveWindow = probed.harnessEffectiveWindow ?? CODEX_DEFAULT_EFFECTIVE_WINDOW;

    const budget = resolveContextBudget({
      agentSource: 'codex',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      ...(probed.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: probed.modelPhysicalWindow }),
      harnessEffectiveWindow: effectiveWindow,
      ...(probed.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: probed.harnessReserveTokens }),
      policy,
    });

    const ledger = this.ledgerEntries.get('codex');
    const diskValue = probed.codexAutoCompactLimit;
    const rawDisk = probed.codexRawAutoCompactValue;

    let syncStatus: ContextSyncStatus;
    let externalValueSummary: string | undefined;

    if (ledger?.managed === true) {
      if (diskValue !== ledger.lastAppliedValue || (diskValue === undefined && rawDisk !== undefined)) {
        syncStatus = 'drifted_external_edit';
        externalValueSummary =
          diskValue !== undefined
            ? formatCompactCapacity(diskValue)
            : (rawDisk ?? '已移除外部配置');
      } else {
        syncStatus = 'synced';
      }
    } else if (selectedPreset !== 'native_default') {
      if (diskValue !== undefined || rawDisk !== undefined) {
        syncStatus = 'conflict_preexisting';
        externalValueSummary =
          diskValue !== undefined ? formatCompactCapacity(diskValue) : rawDisk!;
      } else {
        syncStatus = 'pending_apply';
      }
    } else {
      syncStatus = 'native_default';
      if (diskValue !== undefined) {
        externalValueSummary = formatCompactCapacity(diskValue);
      }
    }

    const ceiling = budget.configuredCeiling ?? effectiveWindow;
    let effectiveTokens = budget.effectiveAutoCompactTokens;
    let effectiveRatio = budget.effectiveAutoCompactRatio;

    if (selectedPreset !== 'native_default') {
      const clampedDesired = computeCodexAutoCompactLimit(
        effectiveTokens ?? ceiling,
        effectiveWindow,
      );
      effectiveTokens =
        syncStatus === 'synced' && diskValue !== undefined ? diskValue : clampedDesired;
      effectiveRatio = ceiling > 0 ? Number((effectiveTokens / ceiling).toFixed(4)) : undefined;
    }

    let statusNote: string;
    if (syncStatus === 'conflict_preexisting') {
      statusNote = '检测到 ~/.codex/config.toml 已有自定义整理阈值，请确认对齐或保留外部值';
    } else if (syncStatus === 'drifted_external_edit') {
      statusNote = '~/.codex/config.toml 已被外部修改，已暂停自动覆写';
    } else if (selectedPreset === 'native_default') {
      statusNote = `本地与后台共用 · 跟随 Codex 原生上限（约 ${formatCompactCapacity(budget.nativeAutoCompactTokens ?? effectiveWindow)}）`;
    } else {
      const pct = Math.round((effectiveRatio ?? 0) * 100);
      statusNote = `本地与后台共用 · 满 ${formatCompactCapacity(effectiveTokens ?? ceiling)}（${pct}%）自动整理 · 同步至 ~/.codex/config.toml`;
    }

    const limitExplanation =
      probed.modelPhysicalWindow !== undefined && probed.modelPhysicalWindow > ceiling
        ? `模型支持更大窗口，但 Codex 工具自身上限为 ${formatCompactCapacity(ceiling)}，已按真实可用容量对齐`
        : undefined;

    const rawPreviews = buildContextPolicyPresetPreviews({
      agentSource: 'codex',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      ...(probed.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: probed.modelPhysicalWindow }),
      harnessEffectiveWindow: effectiveWindow,
      ...(probed.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: probed.harnessReserveTokens }),
    });
    const presetPreviews: ContextPolicyPresetPreview[] = rawPreviews.map((item) => {
      if (item.preset === 'native_default' || item.targetTokens === undefined) {
        return item;
      }
      const clamped = computeCodexAutoCompactLimit(item.targetTokens, effectiveWindow);
      const ratio = ceiling > 0 ? Number((clamped / ceiling).toFixed(4)) : item.targetRatio;
      const pct = ratio !== undefined ? Math.round(ratio * 100) : 0;
      return {
        ...item,
        targetTokens: clamped,
        ...(ratio === undefined ? {} : { targetRatio: ratio }),
        summary: `满 ${formatCompactCapacity(clamped)}（${pct}%）自动整理`,
      };
    });

    return {
      sourceId: 'codex',
      displayName: DISPLAY_NAMES.codex,
      capabilityTier: 'native_config_managed',
      installed: probed.installed,
      selectedPreset,
      ...(probed.modelLabel === undefined ? {} : { modelLabel: probed.modelLabel }),
      ...(budget.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: budget.modelPhysicalWindow }),
      ...(budget.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: budget.harnessEffectiveWindow }),
      ...(budget.configuredCeiling === undefined
        ? {}
        : { configuredCeiling: budget.configuredCeiling }),
      ...(budget.nativeAutoCompactTokens === undefined
        ? {}
        : { nativeAutoCompactTokens: budget.nativeAutoCompactTokens }),
      ...(effectiveTokens === undefined ? {} : { effectiveAutoCompactTokens: effectiveTokens }),
      ...(effectiveRatio === undefined ? {} : { effectiveAutoCompactRatio: effectiveRatio }),
      syncStatus,
      configPath: formatDisplayPath(
        probed.configPath ?? join(this.codexRoot, 'config.toml'),
        this.homeDir,
      ),
      ...(externalValueSummary === undefined ? {} : { externalValueSummary }),
      canResetToBackup: ledger?.managed === true,
      statusNote,
      ...(limitExplanation === undefined ? {} : { limitExplanation }),
      presetPreviews,
    };
  }

  private buildClaudeAgentView(
    policy: ContextPolicyConfig,
    probed: DetailedProbedHarnessContextInfo,
  ): AgentContextPolicyView {
    const override = policy.agentOverrides?.['claude-code'];
    const selectedPreset: ContextCompactPresetId =
      override?.syncExternalConfig === true ? override.preset : 'native_default';

    const budget = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      ...(probed.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: probed.modelPhysicalWindow }),
      ...(probed.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: probed.harnessEffectiveWindow }),
      ...(probed.harnessReserveTokens === undefined
        ? {}
        : { harnessReserveTokens: probed.harnessReserveTokens }),
      policy,
    });

    const ledger = this.ledgerEntries.get('claude-code');
    const diskValue = probed.claudeAutoCompactWindow;

    let syncStatus: ContextSyncStatus;
    let externalValueSummary: string | undefined;

    if (probed.externalEnvOverrideVar !== undefined) {
      syncStatus = 'env_overridden';
      externalValueSummary = `${probed.externalEnvOverrideVar}=${probed.externalEnvOverrideValue ?? ''}`;
    } else if (ledger?.managed === true) {
      if (diskValue !== ledger.lastAppliedValue) {
        syncStatus = 'drifted_external_edit';
        externalValueSummary =
          diskValue !== undefined ? formatCompactCapacity(diskValue) : '已移除外部配置';
      } else {
        syncStatus = 'synced';
      }
    } else if (selectedPreset !== 'native_default') {
      if (diskValue !== undefined) {
        syncStatus = 'conflict_preexisting';
        externalValueSummary = formatCompactCapacity(diskValue);
      } else {
        syncStatus = 'pending_apply';
      }
    } else {
      syncStatus = 'native_default';
      if (diskValue !== undefined) {
        externalValueSummary = formatCompactCapacity(diskValue);
      }
    }

    const locked200K = isClaudeModelLockedTo200K(probed.modelLabel);
    const activeConfiguredWindow =
      syncStatus === 'synced' && diskValue !== undefined
        ? diskValue
        : selectedPreset !== 'native_default'
          ? this.computeClaudeTargetWindow(selectedPreset, probed)
          : undefined;

    const oneMTarget =
      selectedPreset !== 'native_default'
        ? Math.max(0, this.computeClaudeTargetWindow(selectedPreset, { ...probed, modelLabel: undefined }) - CLAUDE_DEFAULT_RESERVE_TOKENS)
        : undefined;

    let effectiveTokens = budget.effectiveAutoCompactTokens;
    let effectiveRatio = budget.effectiveAutoCompactRatio;

    if (selectedPreset !== 'native_default' && activeConfiguredWindow !== undefined) {
      if (locked200K) {
        const clamped200K = Math.min(200_000, activeConfiguredWindow);
        effectiveTokens = Math.max(0, clamped200K - CLAUDE_DEFAULT_RESERVE_TOKENS);
        effectiveRatio = Number((effectiveTokens / 200_000).toFixed(4));
      } else {
        const displayCeiling = Math.max(budget.configuredCeiling ?? 1_000_000, 1_000_000);
        effectiveTokens = Math.max(0, Math.min(displayCeiling, activeConfiguredWindow) - CLAUDE_DEFAULT_RESERVE_TOKENS);
        effectiveRatio = Number((effectiveTokens / displayCeiling).toFixed(4));
      }
    }

    let statusNote: string;
    if (syncStatus === 'env_overridden') {
      statusNote = `检测到外部环境变量 ${probed.externalEnvOverrideVar}，界面档位暂不覆盖运行时行为`;
    } else if (syncStatus === 'conflict_preexisting') {
      statusNote = '检测到 ~/.claude/settings.json 已有自定义自动整理上限，请确认对齐或保留外部值';
    } else if (syncStatus === 'drifted_external_edit') {
      statusNote = '~/.claude/settings.json 已被外部修改，已暂停自动覆写';
    } else if (selectedPreset === 'native_default') {
      statusNote = '本地与后台共用 · 跟随 Claude Code 原生上限（200K 约 167K · 1M 约 967K）';
    } else if (!locked200K && oneMTarget !== undefined) {
      statusNote = `本地与后台共用 · 1M 模型满 ${formatCompactCapacity(oneMTarget)} 自动整理（200K 模型保持原生 167K）`;
    } else {
      statusNote = `本地与后台共用 · 满 ${formatCompactCapacity(effectiveTokens ?? 167_000)} 自动整理 · 同步至 ~/.claude/settings.json`;
    }

    const limitExplanation =
      'Claude Code 标准模型上限为 200K，长上下文模型为 1M；设置整理线后对 1M 模型生效，200K 模型自动保持原生 167K 上限。';

    const previewWindow = !locked200K ? 1_000_000 : (probed.modelPhysicalWindow ?? 200_000);
    const presetPreviews = buildContextPolicyPresetPreviews({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      ...(probed.modelLabel === undefined ? {} : { model: probed.modelLabel }),
      modelPhysicalWindow: previewWindow,
      harnessEffectiveWindow: previewWindow,
      harnessReserveTokens: CLAUDE_DEFAULT_RESERVE_TOKENS,
    });

    return {
      sourceId: 'claude-code',
      displayName: DISPLAY_NAMES['claude-code'],
      capabilityTier: 'native_config_managed',
      installed: probed.installed,
      selectedPreset,
      ...(probed.modelLabel === undefined ? {} : { modelLabel: probed.modelLabel }),
      ...(budget.modelPhysicalWindow === undefined
        ? {}
        : { modelPhysicalWindow: budget.modelPhysicalWindow }),
      ...(budget.harnessEffectiveWindow === undefined
        ? {}
        : { harnessEffectiveWindow: budget.harnessEffectiveWindow }),
      ...(budget.configuredCeiling === undefined
        ? {}
        : { configuredCeiling: budget.configuredCeiling }),
      ...(budget.nativeAutoCompactTokens === undefined
        ? {}
        : { nativeAutoCompactTokens: budget.nativeAutoCompactTokens }),
      ...(effectiveTokens === undefined ? {} : { effectiveAutoCompactTokens: effectiveTokens }),
      ...(effectiveRatio === undefined ? {} : { effectiveAutoCompactRatio: effectiveRatio }),
      syncStatus,
      configPath: formatDisplayPath(
        probed.configPath ?? join(this.claudeRoot, 'settings.json'),
        this.homeDir,
      ),
      ...(externalValueSummary === undefined ? {} : { externalValueSummary }),
      canResetToBackup: ledger?.managed === true,
      statusNote,
      limitExplanation,
      presetPreviews,
    };
  }

  // --------------------------------------------------------------------------
  // Private: Ledger & Manifest Persistence
  // --------------------------------------------------------------------------

  private async backupFileSafely(configPath: string): Promise<string | undefined> {
    if (this.memoryOnlyLedger || !existsSync(configPath)) {
      return undefined;
    }
    try {
      return await backupFileToVigilBackups(configPath, this.backupsDir);
    } catch (error) {
      this.onError?.(error);
      return undefined;
    }
  }

  private async upsertManifestSafely(
    sourceId: ManagedAgentSourceId,
    configPath: string,
    keyDescription: string,
    state: {
      readonly existedBeforeTakeover: boolean;
      readonly previousValue?: number;
      readonly previousPiOverrides?: Readonly<Record<string, number | null>>;
      readonly backupDir?: string;
    },
  ): Promise<void> {
    if (this.memoryOnlyLedger) return;
    try {
      await upsertManifestEntry(this.manifestPath, {
        id: `context-policy:${sourceId}`,
        category: 'context_policy',
        targetPath: configPath,
        origin: '上下文容量与自动整理',
        preExisted: state.existedBeforeTakeover,
        preExistingState: {
          sourceId,
          keyDescription,
          ...(state.previousValue === undefined ? {} : { previousValue: state.previousValue }),
          ...(state.previousPiOverrides === undefined
            ? {}
            : { previousPiOverrides: state.previousPiOverrides }),
          ...(state.backupDir === undefined ? {} : { backupDir: state.backupDir }),
        },
        recordedAt: this.now(),
      });
    } catch (error) {
      this.onError?.(error);
    }
  }

  private async removeManifestSafely(sourceId: ManagedAgentSourceId): Promise<void> {
    if (this.memoryOnlyLedger) return;
    try {
      await removeManifestEntry(this.manifestPath, `context-policy:${sourceId}`);
    } catch (error) {
      this.onError?.(error);
    }
  }

  private setLedgerEntry(entry: ContextSyncLedgerEntry): void {
    this.ledgerEntries.set(entry.sourceId, entry);
    if (!this.memoryOnlyLedger) {
      this.persistLedgerToDisk();
    }
  }

  private deleteLedgerEntry(sourceId: ManagedAgentSourceId): void {
    const deleted = this.ledgerEntries.delete(sourceId);
    if (deleted && !this.memoryOnlyLedger) {
      this.persistLedgerToDisk();
    }
  }

  private syncLedgerFromDiskIfNeeded(force: boolean): void {
    let mtimeMs: number | undefined;
    try {
      mtimeMs = statSync(this.ledgerFilePath).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.cachedLedgerMtimeMs !== undefined || force) {
          this.cachedLedgerMtimeMs = undefined;
          this.ledgerEntries.clear();
        }
        return;
      }
      this.onError?.(error);
      return;
    }

    if (!force && this.cachedLedgerMtimeMs === mtimeMs) {
      return;
    }

    try {
      const raw = readFileSync(this.ledgerFilePath, 'utf8');
      this.ledgerEntries.clear();
      if (raw.trim().length > 0) {
        const parsed = asPlainObject(JSON.parse(raw) as unknown);
        const entriesObj = parsed?.schemaVersion === 1 ? asPlainObject(parsed.entries) : undefined;
        if (entriesObj !== undefined) {
          for (const [k, v] of Object.entries(entriesObj)) {
            const sanitized = sanitizeLedgerEntry(k, v);
            if (sanitized !== undefined) {
              this.ledgerEntries.set(sanitized.sourceId, sanitized);
            }
          }
        }
      }
      this.cachedLedgerMtimeMs = mtimeMs;
    } catch (error) {
      this.onError?.(error);
      this.ledgerEntries.clear();
      this.cachedLedgerMtimeMs = mtimeMs;
    }
  }

  private persistLedgerToDisk(): void {
    const entries: Record<string, ContextSyncLedgerEntry> = {};
    for (const [sourceId, entry] of this.ledgerEntries.entries()) {
      entries[sourceId] = entry;
    }
    const payloadObj: ContextSyncLedgerFile = {
      schemaVersion: 1,
      entries,
    };
    const payload = `${JSON.stringify(payloadObj, null, 2)}\n`;
    try {
      writeTextFileAtomicSync(this.ledgerFilePath, payload, {
        defaultMode: 0o600,
        dirMode: 0o700,
      });
      try {
        this.cachedLedgerMtimeMs = statSync(this.ledgerFilePath).mtimeMs;
      } catch {
        this.cachedLedgerMtimeMs = undefined;
      }
    } catch (error) {
      this.onError?.(error);
    }
  }
}
