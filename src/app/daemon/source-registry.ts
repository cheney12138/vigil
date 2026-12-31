// ============================================================================
// 多源运行时控制器（SourceRegistry）
//
// 统一管理 7 个 Coding Agent 数据源：'pi' | 'antigravity' | 'claude-code' | 'codex' | 'workbuddy' | 'dsh' | 'copilot'
// 职责：
// 1. 持久化各源 `monitoringEnabled` 开关到 <pulseStateDir>/sources.json（默认全开启）；
// 2. 包装各源的 LiveIngestionPort，实现按开关动态启停 + `watchFile` 路径路由；
// 3. 汇总磁盘探测（detectedOnDisk）、Hook 安装状态（hookInstalled）与活跃会话数；
// 4. 响应 `source_control` 指令（开关监听 / 安装或卸载 Hook），并在禁用某源时
//    通知 Daemon 立即清理该源残留会话。
// ============================================================================

import { existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  AgentSourceStatus,
  AgentSourceUsage,
  HarnessPlaybookId,
  LiveFactsBatch,
  LiveIngestionPort,
  ManagedAgentSourceId,
  ManagedArtifactCategory,
  SourceControlAction,
  SourceControlResult,
} from '../../ports/index.js';
import { defaultCliDistPath, installAgyHook, isAgyHookInstalled } from '../agy-hook.js';
import {
  asRecord,
  defaultClaudeConfigDir,
  defaultClaudeSettingsPath,
  hasVigilHookInMap,
  installClaudeHook,
  isClaudeHookInstalled,
  writeJsonFileAtomically,
} from '../claude-hook.js';
import { parseJsoncObject } from '../config-file-editor.js';
import {
  areCodexVigilHooksTrustedSync,
  defaultCodexHooksPath,
  defaultCodexRootDir,
  installCodexHook,
  isCodexHookInstalled,
} from '../codex-hook.js';
import {
  defaultWorkBuddyConfigDir,
  defaultWorkBuddySettingsPath,
  installWorkBuddyHook,
  isWorkBuddyHookInstalled,
} from '../workbuddy-hook.js';
import {
  defaultDshHooksPath,
  defaultDshRootDir,
  installDshHook,
  isDshHookInstalled,
} from '../dsh-hook.js';
import {
  defaultCopilotHookPath,
  defaultCopilotRootDir,
  installCopilotHook,
  isCopilotHookInstalled,
} from '../copilot-hook.js';
import {
  ALL_HARNESS_PLAYBOOK_IDS,
  HARNESS_PLAYBOOK_CATALOG,
  defaultHarnessPackTargetPath,
  harnessPackDisplayPath,
  installHarnessPack,
  isHarnessPackInstalledSync,
  isHarnessPackSupported,
  promoteHarnessPackToTop,
  readInstalledHarnessPlaybooksSync,
  setHarnessPlaybookEnabled,
} from '../harness-pack.js';
import {
  inspectThirdPartyHooksSync,
  removeThirdPartyHookFromConfig,
} from './hook-health.js';
import type {
  HarnessAdoptionRecordInput,
  HarnessAdoptionRecorderPort,
} from '../../adapters/smartflow/harness-adoption-recorder.js';
import {
  defaultAgyKeepaliveSourceDir,
  installAgyKeepaliveSidecar,
  isAgyKeepaliveSidecarOptedOutSync,
} from '../../adapters/keepalive/index.js';
import { readCacheKeepaliveConfigSync } from '../../adapters/headless-steering/fs-steering-store.js';
import { getAdapterHealthStatus } from '../../adapters/shared/adapter-health.js';

export const MANAGED_SOURCE_IDS: readonly ManagedAgentSourceId[] = [
  'pi',
  'antigravity',
  'claude-code',
  'codex',
  'workbuddy',
  'dsh',
  'copilot',
];

export interface WatchableIngestionPort extends LiveIngestionPort {
  watchFile?(filePath: string): Promise<void> | void;
  wake?(): void;
}

export interface SourceConfigEntry {
  monitoringEnabled: boolean;
  hookExpected?: boolean;
}

export type SourceConfigMap = Record<ManagedAgentSourceId, SourceConfigEntry>;

export interface SourceRegistryOptions {
  readonly tailers: Partial<Record<ManagedAgentSourceId, WatchableIngestionPort>>;
  readonly homeDir?: string;
  readonly stateDir?: string;
  readonly sourcesFilePath?: string;
  readonly piDir?: string;
  readonly antigravityRoot?: string;
  readonly geminiConfigDir?: string;
  readonly claudeRoot?: string;
  readonly codexRoot?: string;
  readonly workBuddyRoot?: string;
  readonly dshRoot?: string;
  readonly copilotRoot?: string;
  readonly piBeaconSourcePath?: string;
  readonly piBeaconTargetPath?: string;
  readonly agyHooksJsonPath?: string;
  readonly claudeSettingsPath?: string;
  readonly codexHooksPath?: string;
  readonly workBuddySettingsPath?: string;
  readonly dshHooksPath?: string;
  readonly copilotHookPath?: string;
  readonly cliDistPath?: string;
  /** 启动时通过 CLI 参数临时禁用的源（不覆盖 sources.json，除非后续用户手动切换）。 */
  readonly disabledByCli?: ReadonlySet<ManagedAgentSourceId>;
  readonly adoptionRecorder?: HarnessAdoptionRecorderPort;
  readonly onSourceDisabled?: (sourceId: ManagedAgentSourceId) => void;
  readonly onExternalArtifactMutated?: () => Promise<void> | void;
  readonly onRecordExternalArtifact?: (entry: {
    id: string;
    category: ManagedArtifactCategory;
    targetPath: string;
    origin: string;
    preExisted?: boolean;
    preExistingState?: Record<string, unknown>;
  }) => Promise<void> | void;
  readonly onLog?: (message: string) => void;
}

export interface InstallPiBeaconOptions {
  readonly sourcePath?: string;
  readonly targetPath?: string;
  readonly homeDir?: string;
  readonly uninstall?: boolean;
}

export interface InstallPiBeaconResult {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly installed: boolean;
  readonly changed: boolean;
}

export interface VerifyAndRepairHooksResult {
  readonly piBeaconUpgraded: boolean;
  readonly repairedSources: readonly ManagedAgentSourceId[];
}

const PI_BEACON_REQUIRED_FINGERPRINTS: readonly string[] = [
  'agentPulseBeacon',
  'UPDATE_STEPS_TOOL_NAME',
  'requestBashPermission',
  'socketIsOwnedByUser',
  'isDangerousCommandGuardEnabledSync',
];

export function isPiBeaconInstalled(
  options: {
    readonly sourcePath?: string;
    readonly targetPath?: string;
    readonly homeDir?: string;
  } = {},
): boolean {
  const homeDir = options.homeDir ?? homedir();
  const sourcePath = options.sourcePath ?? defaultPiBeaconSourcePath();
  const targetPath = options.targetPath ?? defaultPiBeaconTargetPath(homeDir);

  let targetContent: string;
  try {
    targetContent = readFileSync(targetPath, 'utf8');
  } catch {
    return false;
  }
  if (targetContent.trim().length === 0) {
    return false;
  }

  try {
    const sourceContent = readFileSync(sourcePath, 'utf8');
    return targetContent === sourceContent;
  } catch {
    return PI_BEACON_REQUIRED_FINGERPRINTS.every((marker) => targetContent.includes(marker));
  }
}

export function defaultSourcesStateDir(homeDir = homedir()): string {
  const fromEnv = process.env['AGENT_PULSE_STATE_DIR'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  return join(homeDir, '.agentpulse');
}

export function defaultPiBeaconSourcePath(): string {
  return fileURLToPath(
    new URL('../../../extensions/pi/agent-pulse-beacon.ts', import.meta.url),
  );
}

export function defaultPiBeaconTargetPath(homeDir = homedir()): string {
  return join(homeDir, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts');
}

export async function installPiBeaconFile(
  options: InstallPiBeaconOptions = {},
): Promise<InstallPiBeaconResult> {
  const homeDir = options.homeDir ?? homedir();
  const sourcePath = options.sourcePath ?? defaultPiBeaconSourcePath();
  const targetPath = options.targetPath ?? defaultPiBeaconTargetPath(homeDir);

  if (options.uninstall === true) {
    const exists = await readFile(targetPath, 'utf8').then(
      () => true,
      () => false,
    );
    if (!exists) {
      return { sourcePath, targetPath, installed: false, changed: false };
    }
    await rm(targetPath, { force: true });
    return { sourcePath, targetPath, installed: false, changed: true };
  }

  const sourceContent = await readFile(sourcePath, 'utf8');
  const existing = await readFile(targetPath, 'utf8').catch(() => undefined);
  if (existing === sourceContent) {
    return { sourcePath, targetPath, installed: true, changed: false };
  }
  await mkdir(join(targetPath, '..'), { recursive: true });
  await copyFile(sourcePath, targetPath);
  return { sourcePath, targetPath, installed: true, changed: true };
}

function defaultSourceConfig(): SourceConfigMap {
  return {
    pi: { monitoringEnabled: true },
    antigravity: { monitoringEnabled: true },
    'claude-code': { monitoringEnabled: true },
    codex: { monitoringEnabled: true },
    workbuddy: { monitoringEnabled: true },
    dsh: { monitoringEnabled: true },
    copilot: { monitoringEnabled: true },
  };
}

function loadSourceConfigSync(filePath: string): SourceConfigMap {
  const config = defaultSourceConfig();
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = asRecord(JSON.parse(raw));
    if (parsed === undefined) return config;
    for (const id of MANAGED_SOURCE_IDS) {
      const entry = asRecord(parsed[id]);
      if (entry !== undefined && typeof entry.monitoringEnabled === 'boolean') {
        config[id] = {
          monitoringEnabled: entry.monitoringEnabled,
          ...(typeof entry.hookExpected === 'boolean'
            ? { hookExpected: entry.hookExpected }
            : {}),
        };
      }
    }
  } catch {
    /* 文件不存在或损坏时退回全部默认开启 */
  }
  return config;
}

function isAgyHookInstalledSync(hooksJsonPath: string): boolean {
  return isAgyHookInstalled({ hooksJsonPath });
}

export class SourceRegistry implements LiveIngestionPort {
  private readonly options: SourceRegistryOptions;
  private readonly homeDir: string;
  private readonly stateDir: string;
  private readonly sourcesFilePath: string;
  private readonly piDir: string;
  private readonly antigravityRoot: string;
  private readonly geminiConfigDir: string;
  private readonly claudeRoot: string;
  private readonly codexRoot: string;
  private readonly workBuddyRoot: string;
  private readonly dshRoot: string;
  private readonly copilotRoot: string;
  private readonly piBeaconSourcePath: string;
  private readonly piBeaconTargetPath: string;
  private readonly agyHooksJsonPath: string;
  private readonly claudeSettingsPath: string;
  private readonly codexHooksPath: string;
  private readonly workBuddySettingsPath: string;
  private readonly dshHooksPath: string;
  private readonly copilotHookPath: string;
  private readonly cliDistPath: string;
  private readonly config: SourceConfigMap;
  private readonly cliDisabled: Set<ManagedAgentSourceId>;
  private readonly runningTailers = new Set<ManagedAgentSourceId>();
  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private started = false;

  constructor(options: SourceRegistryOptions) {
    this.options = options;
    this.homeDir = options.homeDir ?? homedir();
    const stateDir = options.stateDir ?? defaultSourcesStateDir(this.homeDir);
    this.stateDir = stateDir;
    this.sourcesFilePath = options.sourcesFilePath ?? join(stateDir, 'sources.json');
    this.piDir = options.piDir ?? join(this.homeDir, '.pi');
    this.antigravityRoot =
      options.antigravityRoot ?? join(this.homeDir, '.gemini', 'antigravity');
    this.geminiConfigDir = options.geminiConfigDir ?? join(this.homeDir, '.gemini', 'config');
    this.claudeRoot = options.claudeRoot ?? defaultClaudeConfigDir(this.homeDir);
    this.codexRoot = options.codexRoot ?? defaultCodexRootDir(this.homeDir);
    this.workBuddyRoot = options.workBuddyRoot ?? defaultWorkBuddyConfigDir(this.homeDir);
    this.dshRoot = options.dshRoot ?? defaultDshRootDir(this.homeDir);
    this.copilotRoot = options.copilotRoot ?? defaultCopilotRootDir(this.homeDir);
    this.piBeaconSourcePath = options.piBeaconSourcePath ?? defaultPiBeaconSourcePath();
    this.piBeaconTargetPath =
      options.piBeaconTargetPath ?? defaultPiBeaconTargetPath(this.homeDir);
    this.agyHooksJsonPath =
      options.agyHooksJsonPath ?? join(this.geminiConfigDir, 'hooks.json');
    this.claudeSettingsPath =
      options.claudeSettingsPath ?? defaultClaudeSettingsPath(this.claudeRoot);
    this.codexHooksPath = options.codexHooksPath ?? defaultCodexHooksPath(this.codexRoot);
    this.workBuddySettingsPath =
      options.workBuddySettingsPath ?? defaultWorkBuddySettingsPath(this.workBuddyRoot);
    this.dshHooksPath = options.dshHooksPath ?? defaultDshHooksPath(this.dshRoot);
    this.copilotHookPath = options.copilotHookPath ?? defaultCopilotHookPath(this.copilotRoot);
    this.cliDistPath = options.cliDistPath ?? defaultCliDistPath();
    this.config = loadSourceConfigSync(this.sourcesFilePath);
    this.cliDisabled = new Set(options.disabledByCli ?? []);
  }

  isMonitoringEnabled(sourceId: ManagedAgentSourceId): boolean {
    if (this.cliDisabled.has(sourceId)) return false;
    return this.config[sourceId].monitoringEnabled;
  }

  /**
   * 校验并安全修复/升级已安装但过期或失效的 Hook 扩展（覆盖 Pi、Antigravity、Claude、WorkBuddy、Codex、DSH、Copilot）。
   * 未曾安装过且未预期启用 Hook 的源不会被强行写入，用户显式关闭或卸载的源也不会被强制恢复。
   */
  async verifyAndRepairHooks(): Promise<VerifyAndRepairHooksResult> {
    const repairedSources: ManagedAgentSourceId[] = [];
    let piBeaconUpgraded = false;

    for (const sourceId of MANAGED_SOURCE_IDS) {
      if (!this.isMonitoringEnabled(sourceId)) continue;
      if (this.config[sourceId].hookExpected === false) continue;

      if (sourceId === 'pi') {
        if (existsSync(this.piBeaconTargetPath) && !this.isHookInstalled('pi')) {
          try {
            const result = await installPiBeaconFile({
              sourcePath: this.piBeaconSourcePath,
              targetPath: this.piBeaconTargetPath,
              homeDir: this.homeDir,
              uninstall: false,
            });
            if (result.changed) {
              piBeaconUpgraded = true;
              repairedSources.push('pi');
              this.log(`已自动升级过期的 Pi 心跳扩展：${this.piBeaconTargetPath}`);
            }
          } catch (error) {
            this.log(`自动升级 Pi 心跳扩展失败：${errorMessage(error)}`);
          }
        }
        continue;
      }

      const expectedAndDetected =
        this.config[sourceId].hookExpected === true && this.isDetectedOnDisk(sourceId);
      const hasLegacyOrExistingInstall = this.hasExistingVigilHookArtifact(sourceId);
      if (!hasLegacyOrExistingInstall && !expectedAndDetected) {
        continue;
      }

      const needsRepair =
        !this.isHookInstalled(sourceId) || this.isLegacyHookMissingModernEvents(sourceId);
      if (!needsRepair) {
        if (sourceId === 'antigravity') {
          await this.ensureAgyKeepaliveSidecarSyncedIfAllowed();
        }
        continue;
      }

      try {
        const changed = await this.repairOrUpgradeSourceHook(sourceId);
        if (changed) {
          repairedSources.push(sourceId);
          this.log(`已自动升级/修复 ${sourceId} Hook：${this.hookConfigDisplayPath(sourceId)}`);
        }
      } catch (error) {
        this.log(`自动升级 ${sourceId} Hook 失败：${errorMessage(error)}`);
      }
    }

    return { piBeaconUpgraded, repairedSources };
  }

  private hasExistingVigilHookArtifact(sourceId: ManagedAgentSourceId): boolean {
    switch (sourceId) {
      case 'pi':
        return existsSync(this.piBeaconTargetPath);
      case 'antigravity': {
        const parsed = readJsoncObjectSafeSync(this.agyHooksJsonPath);
        return parsed !== undefined && asRecord(parsed['agent-pulse']) !== undefined;
      }
      case 'claude-code': {
        const parsed = readJsoncObjectSafeSync(this.claudeSettingsPath);
        return hasVigilHookInMap(asRecord(parsed?.hooks), ['hook claude', 'vigil-claude-hook']);
      }
      case 'workbuddy': {
        const parsed = readJsoncObjectSafeSync(this.workBuddySettingsPath);
        return hasVigilHookInMap(asRecord(parsed?.hooks), [
          'hook workbuddy',
          'vigil-workbuddy-hook',
        ]);
      }
      case 'codex': {
        const parsed = readJsoncObjectSafeSync(this.codexHooksPath);
        return hasVigilHookInMap(asRecord(parsed?.hooks), ['hook codex', 'vigil-codex-hook']);
      }
      case 'dsh': {
        const parsed = readJsoncObjectSafeSync(this.dshHooksPath);
        return hasVigilHookInMap(asRecord(parsed?.hooks), ['hook dsh', 'vigil-dsh-hook']);
      }
      case 'copilot':
        return existsSync(this.copilotHookPath);
    }
  }

  private isLegacyHookMissingModernEvents(sourceId: ManagedAgentSourceId): boolean {
    switch (sourceId) {
      case 'pi':
      case 'antigravity':
        return false;
      case 'claude-code':
        return isHooksMapMissingEvents(
          readJsoncObjectSafeSync(this.claudeSettingsPath)?.hooks,
          ['hook claude', 'vigil-claude-hook'],
          ['SessionStart', 'PreToolUse', 'PostToolUse'],
        );
      case 'workbuddy':
        return isHooksMapMissingEvents(
          readJsoncObjectSafeSync(this.workBuddySettingsPath)?.hooks,
          ['hook workbuddy', 'vigil-workbuddy-hook'],
          ['SessionStart', 'PreToolUse', 'PostToolUse'],
        );
      case 'codex':
        return (
          isHooksMapMissingEvents(
            readJsoncObjectSafeSync(this.codexHooksPath)?.hooks,
            ['hook codex', 'vigil-codex-hook'],
            ['SessionStart', 'PreToolUse', 'PostToolUse'],
          ) ||
          !areCodexVigilHooksTrustedSync(
            this.codexHooksPath,
            join(dirname(this.codexHooksPath), 'config.toml'),
          )
        );
      case 'dsh':
        return isHooksMapMissingEvents(
          readJsoncObjectSafeSync(this.dshHooksPath)?.hooks,
          ['hook dsh', 'vigil-dsh-hook'],
          ['SessionStart', 'PreToolUse', 'PostToolUse'],
        );
      case 'copilot':
        return isCopilotHooksMapMissingEvents(
          readJsoncObjectSafeSync(this.copilotHookPath)?.hooks,
          ['sessionStart', 'preToolUse', 'postToolUse'],
        );
    }
  }

  private async ensureAgyKeepaliveSidecarSyncedIfAllowed(): Promise<boolean> {
    if (isAgyKeepaliveSidecarOptedOutSync(this.homeDir)) {
      return false;
    }
    const keepaliveCfg = readCacheKeepaliveConfigSync(this.homeDir);
    if (!keepaliveCfg.enabled) {
      return false;
    }
    const sourceDir = defaultAgyKeepaliveSourceDir();
    if (!existsSync(sourceDir)) {
      return false;
    }
    try {
      const sidecarRes = await installAgyKeepaliveSidecar({
        sourceDir,
        homeDir: this.homeDir,
      });
      if (sidecarRes.changed) {
        this.log(`已自动同步 Antigravity 保活 Sidecar：${sidecarRes.targetDir}`);
      }
      return sidecarRes.changed;
    } catch (error) {
      this.log(`自动同步 Antigravity 保活 Sidecar 失败：${errorMessage(error)}`);
      return false;
    }
  }

  private async repairOrUpgradeSourceHook(sourceId: ManagedAgentSourceId): Promise<boolean> {
    switch (sourceId) {
      case 'pi': {
        const res = await installPiBeaconFile({
          sourcePath: this.piBeaconSourcePath,
          targetPath: this.piBeaconTargetPath,
          homeDir: this.homeDir,
          uninstall: false,
        });
        return res.changed;
      }
      case 'antigravity': {
        const res = await installAgyHook({
          hooksJsonPath: this.agyHooksJsonPath,
          cliDistPath: this.cliDistPath,
        });
        let sidecarChanged = false;
        const sourceDir = defaultAgyKeepaliveSourceDir();
        if (existsSync(sourceDir)) {
          try {
            const sidecarRes = await installAgyKeepaliveSidecar({
              sourceDir,
              homeDir: this.homeDir,
            });
            sidecarChanged = sidecarRes.changed;
          } catch (error) {
            this.log(`自动升级 Antigravity 保活 Sidecar 失败：${errorMessage(error)}`);
          }
        }
        return res.changed || sidecarChanged;
      }
      case 'claude-code': {
        const res = await installClaudeHook({
          settingsPath: this.claudeSettingsPath,
          cliDistPath: this.cliDistPath,
        });
        return res.changed;
      }
      case 'workbuddy': {
        const res = await installWorkBuddyHook({
          settingsPath: this.workBuddySettingsPath,
          cliDistPath: this.cliDistPath,
        });
        return res.changed;
      }
      case 'codex': {
        const res = await installCodexHook({
          hooksPath: this.codexHooksPath,
          cliDistPath: this.cliDistPath,
        });
        return res.changed;
      }
      case 'dsh': {
        const res = await installDshHook({
          settingsPath: this.dshHooksPath,
          cliDistPath: this.cliDistPath,
        });
        return res.changed;
      }
      case 'copilot': {
        const res = await installCopilotHook({
          hookPath: this.copilotHookPath,
          cliDistPath: this.cliDistPath,
        });
        return res.changed;
      }
    }
  }

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.onBatch = onBatch;

    await this.verifyAndRepairHooks();
    if (this.syncHookExpectedBaseline()) {
      await writeJsonFileAtomically(this.sourcesFilePath, this.config).catch(() => undefined);
    }

    const toStart: { id: ManagedAgentSourceId; tailer: WatchableIngestionPort }[] = [];
    for (const id of MANAGED_SOURCE_IDS) {
      if (!this.isMonitoringEnabled(id)) continue;
      const tailer = this.options.tailers[id];
      if (tailer !== undefined) {
        toStart.push({ id, tailer });
      }
    }

    const results = await Promise.allSettled(
      toStart.map(async ({ id, tailer }) => {
        await tailer.start(onBatch);
        this.runningTailers.add(id);
      }),
    );

    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const id = toStart[index]!.id;
        this.log(`数据源 ${id} 启动失败：${errorMessage(result.reason)}`);
      }
    });
  }

  async stop(): Promise<void> {
    const running = [...this.runningTailers];
    this.runningTailers.clear();
    const results = await Promise.allSettled(
      running.map(async (id) => {
        const tailer = this.options.tailers[id];
        if (tailer !== undefined) {
          await tailer.stop();
        }
      }),
    );
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const id = running[index]!;
        this.log(`数据源 ${id} 停止失败：${errorMessage(result.reason)}`);
      }
    });
    this.started = false;
    this.onBatch = undefined;
  }

  async watchFile(filePath: string): Promise<void> {
    const normalized = filePath.replace(/\\/gu, '/');
    let targetId: ManagedAgentSourceId = 'pi';
    if (
      normalized.includes('/.codex/') ||
      normalized.startsWith(`${this.codexRoot.replace(/\\/gu, '/')}/`)
    ) {
      targetId = 'codex';
    } else if (
      normalized.includes('/.workbuddy/') ||
      normalized.startsWith(`${this.workBuddyRoot.replace(/\\/gu, '/')}/`)
    ) {
      targetId = 'workbuddy';
    } else if (
      normalized.includes('/.dsh/') ||
      normalized.startsWith(`${this.dshRoot.replace(/\\/gu, '/')}/`)
    ) {
      targetId = 'dsh';
    } else if (
      normalized.includes('/.copilot/') ||
      normalized.startsWith(`${this.copilotRoot.replace(/\\/gu, '/')}/`)
    ) {
      targetId = 'copilot';
    } else if (
      normalized.includes('/.claude/') ||
      normalized.startsWith(`${this.claudeRoot.replace(/\\/gu, '/')}/`)
    ) {
      targetId = 'claude-code';
    }

    if (!this.isMonitoringEnabled(targetId)) {
      return;
    }
    const tailer = this.options.tailers[targetId];
    if (tailer?.watchFile !== undefined) {
      await tailer.watchFile(filePath);
    }
  }

  wakeTailer(sourceId: ManagedAgentSourceId): void {
    if (!this.isMonitoringEnabled(sourceId)) {
      return;
    }
    const tailer = this.options.tailers[sourceId];
    tailer?.wake?.();
  }

  getInstalledHarnessPlaybooks(sourceId: ManagedAgentSourceId): readonly HarnessPlaybookId[] {
    if (!isHarnessPackSupported(sourceId)) return [];
    const targetPath = this.harnessPackTargetPath(sourceId);
    if (targetPath === undefined) return [];
    return readInstalledHarnessPlaybooksSync(targetPath);
  }

  getStatuses(
    activeCountsBySource: ReadonlyMap<ManagedAgentSourceId, number> = new Map(),
    usageBySource: ReadonlyMap<ManagedAgentSourceId, AgentSourceUsage> = new Map(),
  ): readonly AgentSourceStatus[] {
    let learnedBaseline = false;
    const statuses = MANAGED_SOURCE_IDS.map((id) => {
      const packSupported = isHarnessPackSupported(id);
      const packTargetPath = this.harnessPackTargetPath(id);
      const packDisplayPath = harnessPackDisplayPath(id);
      const usage = usageBySource.get(id);
      const detectedOnDisk = this.isDetectedOnDisk(id);
      const hookInstalled = this.isHookInstalled(id);
      if (hookInstalled && this.config[id].hookExpected !== true) {
        this.config[id] = {
          ...this.config[id],
          hookExpected: true,
        };
        learnedBaseline = true;
      }
      const hookDrifted =
        this.config[id].hookExpected === true && detectedOnDisk && !hookInstalled;
      const hookIssues = inspectThirdPartyHooksSync({
        sourceId: id,
        configPath: this.hookConfigActualPath(id),
        displayConfigPath: this.hookConfigDisplayPath(id),
        homeDir: this.homeDir,
      });
      const adapterHealth = getAdapterHealthStatus(id);
      return {
        id,
        monitoringEnabled: this.isMonitoringEnabled(id),
        detectedOnDisk,
        activeSessionCount: activeCountsBySource.get(id) ?? 0,
        hookSupported: true,
        hookInstalled,
        hookConfigPath: this.hookConfigDisplayPath(id),
        harnessPackSupported: packSupported,
        harnessPackInstalled:
          packSupported && packTargetPath !== undefined
            ? isHarnessPackInstalledSync(packTargetPath)
            : false,
        ...(packDisplayPath === undefined ? {} : { harnessPackPath: packDisplayPath }),
        ...(usage === undefined ? {} : { usage }),
        ...(hookIssues.length > 0 ? { hookIssues } : {}),
        ...(hookDrifted ? { hookDrifted: true as const } : {}),
        ...(adapterHealth === undefined ? {} : { adapterHealth }),
      };
    });

    if (learnedBaseline && (this.started || existsSync(dirname(this.sourcesFilePath)))) {
      void writeJsonFileAtomically(this.sourcesFilePath, this.config).catch(() => undefined);
    }

    return statuses;
  }

  async applyControl(action: SourceControlAction): Promise<SourceControlResult> {
    const { sourceId, op } = action;
    if (!MANAGED_SOURCE_IDS.includes(sourceId)) {
      return {
        sourceId,
        op,
        ok: false,
        message: `未知数据源：${String(sourceId)}`,
      };
    }

    if (op === 'set_monitoring') {
      const nextEnabled =
        typeof action.enabled === 'boolean'
          ? action.enabled
          : !this.isMonitoringEnabled(sourceId);

      this.cliDisabled.delete(sourceId);
      this.config[sourceId] = {
        ...this.config[sourceId],
        monitoringEnabled: nextEnabled,
      };
      try {
        await writeJsonFileAtomically(this.sourcesFilePath, this.config);
      } catch (error) {
        return {
          sourceId,
          op,
          ok: false,
          message: `保存配置失败：${errorMessage(error)}`,
        };
      }

      const tailer = this.options.tailers[sourceId];
      try {
        if (nextEnabled) {
          if (
            this.started &&
            this.onBatch !== undefined &&
            tailer !== undefined &&
            !this.runningTailers.has(sourceId)
          ) {
            await tailer.start(this.onBatch);
            this.runningTailers.add(sourceId);
          }
        } else {
          if (tailer !== undefined && this.runningTailers.has(sourceId)) {
            this.runningTailers.delete(sourceId);
            await tailer.stop();
          }
          this.options.onSourceDisabled?.(sourceId);
        }
      } catch (error) {
        return {
          sourceId,
          op,
          ok: false,
          message: `${nextEnabled ? '启动' : '停止'} ${sourceId} 失败：${errorMessage(error)}`,
        };
      }

      return {
        sourceId,
        op,
        ok: true,
        message: nextEnabled ? `已开启 ${sourceId} 监听` : `已关闭 ${sourceId} 监听`,
      };
    }

    if (op === 'install_harness_pack' || op === 'uninstall_harness_pack') {
      if (!isHarnessPackSupported(sourceId)) {
        return {
          sourceId,
          op,
          ok: false,
          message: `${sourceId} 暂不支持 Harness Efficacy Pack`,
        };
      }
      const uninstallPack = op === 'uninstall_harness_pack';
      try {
        const result = await installHarnessPack({
          sourceId,
          targetPath: this.harnessPackTargetPath(sourceId),
          uninstall: uninstallPack,
        });
        let autoInstalledPiBeacon = false;
        if (
          !uninstallPack &&
          sourceId === 'pi' &&
          !isPiBeaconInstalled({
            sourcePath: this.piBeaconSourcePath,
            targetPath: this.piBeaconTargetPath,
            homeDir: this.homeDir,
          })
        ) {
          await installPiBeaconFile({
            sourcePath: this.piBeaconSourcePath,
            targetPath: this.piBeaconTargetPath,
            homeDir: this.homeDir,
            uninstall: false,
          });
          autoInstalledPiBeacon = true;
        }
        if (result.changed) {
          this.recordHarnessAdoptionSafe({
            agent: sourceId,
            packVersion: result.packVersion,
            action: uninstallPack ? 'disabled' : 'enabled',
            targetPath: result.displayPath,
            note: 'settings',
          });
        }
        await this.notifyExternalArtifactMutatedSafe();
        return {
          sourceId,
          op,
          ok: true,
          message: uninstallPack
            ? `已卸载 ${sourceId} 效率约定包（${result.displayPath}）`
            : autoInstalledPiBeacon
              ? `已安装 Pi 效率约定包（${result.displayPath}），并同步安装 Pi 心跳与 update_steps 扩展`
              : `已安装 ${sourceId} 效率约定包（${result.displayPath}）`,
        };
      } catch (error) {
        return {
          sourceId,
          op,
          ok: false,
          message: `${uninstallPack ? '卸载' : '安装'} ${sourceId} 效率约定包失败：${errorMessage(error)}`,
        };
      }
    }

    if (op === 'set_harness_playbook') {
      if (!isHarnessPackSupported(sourceId)) {
        return {
          sourceId,
          op,
          ok: false,
          message: `${sourceId} 暂不支持 Harness Efficacy Pack`,
        };
      }
      if (
        action.playbookId === undefined ||
        !ALL_HARNESS_PLAYBOOK_IDS.includes(action.playbookId)
      ) {
        return {
          sourceId,
          op,
          ok: false,
          message: `未知策略 ID：${String(action.playbookId)}`,
        };
      }
      if (typeof action.enabled !== 'boolean') {
        return {
          sourceId,
          op,
          ok: false,
          message: '缺少有效的 enabled 布尔开关参数',
        };
      }

      const playbookTitle =
        HARNESS_PLAYBOOK_CATALOG.find((item) => item.id === action.playbookId)?.title ??
        action.playbookId;
      try {
        const result = await setHarnessPlaybookEnabled({
          sourceId,
          playbookId: action.playbookId,
          enabled: action.enabled,
          targetPath: this.harnessPackTargetPath(sourceId),
        });

        let autoInstalledPiBeacon = false;
        if (
          action.enabled &&
          sourceId === 'pi' &&
          action.playbookId === 'checklist-anchoring' &&
          !isPiBeaconInstalled({
            sourcePath: this.piBeaconSourcePath,
            targetPath: this.piBeaconTargetPath,
            homeDir: this.homeDir,
          })
        ) {
          await installPiBeaconFile({
            sourcePath: this.piBeaconSourcePath,
            targetPath: this.piBeaconTargetPath,
            homeDir: this.homeDir,
            uninstall: false,
          });
          autoInstalledPiBeacon = true;
        }

        if (result.changed) {
          this.recordHarnessAdoptionSafe({
            agent: sourceId,
            packVersion: result.packVersion,
            action: result.enabledPlaybooks.length > 0 ? 'enabled' : 'disabled',
            targetPath: result.displayPath,
            note: 'workshop',
          });
        }

        await this.notifyExternalArtifactMutatedSafe();
        return {
          sourceId,
          op,
          ok: true,
          message: action.enabled
            ? autoInstalledPiBeacon
              ? `已为 ${sourceId} 开启「${playbookTitle}」（${result.displayPath}），并同步安装 Pi 心跳与 update_steps 扩展`
              : `已为 ${sourceId} 开启「${playbookTitle}」（${result.displayPath}）`
            : `已为 ${sourceId} 关闭「${playbookTitle}」（${result.displayPath}）`,
        };
      } catch (error) {
        return {
          sourceId,
          op,
          ok: false,
          message: `${action.enabled ? '开启' : '关闭'} ${sourceId} 策略「${playbookTitle}」失败：${errorMessage(error)}`,
        };
      }
    }

    if (op === 'promote_harness_pack_top') {
      if (!isHarnessPackSupported(sourceId)) {
        return {
          sourceId,
          op,
          ok: false,
          message: `${sourceId} 暂不支持 Harness Efficacy Pack`,
        };
      }
      try {
        const result = await promoteHarnessPackToTop({
          sourceId,
          targetPath: this.harnessPackTargetPath(sourceId),
        });
        if (!result.installed) {
          return {
            sourceId,
            op,
            ok: false,
            message: `${sourceId} 尚未安装效率约定包（${result.displayPath}），无法置顶`,
          };
        }
        if (result.changed) {
          this.recordHarnessAdoptionSafe({
            agent: sourceId,
            packVersion: result.packVersion,
            action: 'enabled',
            targetPath: result.displayPath,
            note: 'promoted_to_top',
          });
        }
        await this.notifyExternalArtifactMutatedSafe();
        return {
          sourceId,
          op,
          ok: true,
          message: result.changed
            ? `已将 ${sourceId} 效率约定置顶至规则文件顶部（${result.displayPath}）`
            : `${sourceId} 效率约定已在规则文件顶部（${result.displayPath}）`,
        };
      } catch (error) {
        return {
          sourceId,
          op,
          ok: false,
          message: `置顶 ${sourceId} 效率约定失败：${errorMessage(error)}`,
        };
      }
    }

    if (op === 'remove_third_party_hook') {
      const hookName = action.hookName?.trim();
      if (hookName === undefined || hookName.length === 0) {
        return {
          sourceId,
          op,
          ok: false,
          message: '缺少待清理的第三方 Hook 名称（hookName）',
        };
      }
      const res = await removeThirdPartyHookFromConfig({
        sourceId,
        configPath: this.hookConfigActualPath(sourceId),
        displayPath: this.hookConfigDisplayPath(sourceId),
        hookName,
        ...(action.hookCommands === undefined ? {} : { hookCommands: action.hookCommands }),
        backupDir: join(this.stateDir, 'backups'),
        homeDir: this.homeDir,
      });
      if (res.ok) {
        await this.notifyExternalArtifactMutatedSafe();
      }
      return {
        sourceId,
        op,
        ok: res.ok,
        message: res.message,
      };
    }

    if (op === 'dismiss_hook_drift') {
      this.config[sourceId] = {
        ...this.config[sourceId],
        hookExpected: false,
      };
      try {
        await writeJsonFileAtomically(this.sourcesFilePath, this.config);
      } catch (error) {
        return {
          sourceId,
          op,
          ok: false,
          message: `保存配置失败：${errorMessage(error)}`,
        };
      }
      return {
        sourceId,
        op,
        ok: true,
        message: '已忽略该宿主的 Hook 丢失提示',
      };
    }

    const uninstall = op === 'uninstall_hook';
    try {
      let message: string;
      switch (sourceId) {
        case 'pi': {
          await installPiBeaconFile({
            sourcePath: this.piBeaconSourcePath,
            targetPath: this.piBeaconTargetPath,
            homeDir: this.homeDir,
            uninstall,
          });
          message = uninstall ? '已卸载 Pi 心跳扩展' : '已安装 Pi 心跳扩展';
          break;
        }
        case 'antigravity': {
          await installAgyHook({
            hooksJsonPath: this.agyHooksJsonPath,
            cliDistPath: this.cliDistPath,
            uninstall,
          });
          try {
            const sourceDir = defaultAgyKeepaliveSourceDir();
            if (uninstall || existsSync(sourceDir)) {
              await installAgyKeepaliveSidecar({
                sourceDir,
                homeDir: this.homeDir,
                uninstall,
              });
            }
          } catch (error) {
            this.log(
              `${uninstall ? '卸载' : '安装'} Antigravity 保活 Sidecar 失败：${errorMessage(error)}`,
            );
          }
          message = uninstall ? '已卸载 Antigravity Hook' : '已安装 Antigravity Hook';
          break;
        }
        case 'claude-code': {
          await installClaudeHook({
            settingsPath: this.claudeSettingsPath,
            cliDistPath: this.cliDistPath,
            uninstall,
          });
          message = uninstall ? '已卸载 Claude Code Hook' : '已安装 Claude Code Hook';
          break;
        }
        case 'codex': {
          const wasHookInstalled = !uninstall && this.isHookInstalled('codex');
          const preExisted = !uninstall && existsSync(this.codexHooksPath);
          const codexConfigTomlPath = join(dirname(this.codexHooksPath), 'config.toml');
          const featuresHooksWasEnabled = !uninstall
            ? await detectCodexFeaturesHooksEnabled(codexConfigTomlPath)
            : false;
          await installCodexHook({
            hooksPath: this.codexHooksPath,
            cliDistPath: this.cliDistPath,
            uninstall,
          });
          if (!uninstall && !wasHookInstalled) {
            await this.recordExternalArtifactSafe({
              id: 'hook:codex',
              category: 'hook',
              targetPath: this.codexHooksPath,
              origin: 'source_control:install_hook',
              preExisted,
              preExistingState: { featuresHooksWasEnabled },
            });
          }
          message = uninstall ? '已卸载 Codex Hook' : '已安装 Codex Hook';
          break;
        }
        case 'workbuddy': {
          await installWorkBuddyHook({
            settingsPath: this.workBuddySettingsPath,
            cliDistPath: this.cliDistPath,
            uninstall,
          });
          message = uninstall ? '已卸载 WorkBuddy Hook' : '已安装 WorkBuddy Hook';
          break;
        }
        case 'dsh': {
          await installDshHook({
            settingsPath: this.dshHooksPath,
            cliDistPath: this.cliDistPath,
            uninstall,
          });
          message = uninstall ? '已卸载 DeepSeek Harness Hook' : '已安装 DeepSeek Harness Hook';
          break;
        }
        case 'copilot': {
          await installCopilotHook({
            hookPath: this.copilotHookPath,
            cliDistPath: this.cliDistPath,
            uninstall,
          });
          message = uninstall ? '已卸载 Copilot CLI Hook' : '已安装 Copilot CLI Hook';
          break;
        }
      }

      await this.persistHookExpectedSafe(sourceId, !uninstall);
      await this.notifyExternalArtifactMutatedSafe();
      return {
        sourceId,
        op,
        ok: true,
        message,
      };
    } catch (error) {
      return {
        sourceId,
        op,
        ok: false,
        message: `${uninstall ? '卸载' : '安装'} ${sourceId} Hook 失败：${errorMessage(error)}`,
      };
    }
  }

  private isDetectedOnDisk(sourceId: ManagedAgentSourceId): boolean {
    switch (sourceId) {
      case 'pi':
        return existsSync(this.piDir);
      case 'antigravity':
        return existsSync(this.antigravityRoot);
      case 'claude-code':
        return existsSync(this.claudeRoot);
      case 'codex':
        return (
          existsSync(this.codexRoot) ||
          existsSync('/Applications/ChatGPT.app/Contents/Resources/codex')
        );
      case 'workbuddy':
        return existsSync(this.workBuddyRoot) || existsSync('/Applications/WorkBuddy.app');
      case 'dsh':
        return isDirectorySync(this.dshRoot) || existsSync('/opt/homebrew/bin/dsh');
      case 'copilot':
        return isDirectorySync(this.copilotRoot) || isCommandInPathSync('copilot');
    }
  }

  private isHookInstalled(sourceId: ManagedAgentSourceId): boolean {
    switch (sourceId) {
      case 'pi':
        return isPiBeaconInstalled({
          sourcePath: this.piBeaconSourcePath,
          targetPath: this.piBeaconTargetPath,
          homeDir: this.homeDir,
        });
      case 'antigravity':
        return isAgyHookInstalledSync(this.agyHooksJsonPath);
      case 'claude-code':
        return isClaudeHookInstalled({ settingsPath: this.claudeSettingsPath });
      case 'codex':
        return isCodexHookInstalled({ hooksPath: this.codexHooksPath });
      case 'workbuddy':
        return isWorkBuddyHookInstalled({ settingsPath: this.workBuddySettingsPath });
      case 'dsh':
        return isDshHookInstalled({ settingsPath: this.dshHooksPath });
      case 'copilot':
        return isCopilotHookInstalled({ hookPath: this.copilotHookPath });
    }
  }

  private hookConfigDisplayPath(sourceId: ManagedAgentSourceId): string {
    switch (sourceId) {
      case 'pi':
        return '~/.pi/agent/extensions/agent-pulse-beacon.ts';
      case 'antigravity':
        return '~/.gemini/config/hooks.json';
      case 'claude-code':
        return '~/.claude/settings.json';
      case 'codex':
        return '~/.codex/hooks.json';
      case 'workbuddy':
        return '~/.workbuddy/settings.json';
      case 'dsh':
        return '~/.dsh/hooks.json';
      case 'copilot':
        return '~/.copilot/hooks/vigil.json';
    }
  }

  private hookConfigActualPath(sourceId: ManagedAgentSourceId): string {
    switch (sourceId) {
      case 'pi':
        return this.piBeaconTargetPath;
      case 'antigravity':
        return this.agyHooksJsonPath;
      case 'claude-code':
        return this.claudeSettingsPath;
      case 'codex':
        return this.codexHooksPath;
      case 'workbuddy':
        return this.workBuddySettingsPath;
      case 'dsh':
        return this.dshHooksPath;
      case 'copilot':
        return this.copilotHookPath;
    }
  }

  private harnessPackTargetPath(sourceId: ManagedAgentSourceId): string | undefined {
    if (!isHarnessPackSupported(sourceId)) return undefined;
    return defaultHarnessPackTargetPath(sourceId, {
      homeDir: this.homeDir,
      piDir: this.piDir,
      geminiConfigDir: this.geminiConfigDir,
      claudeRoot: this.claudeRoot,
      codexRoot: this.codexRoot,
      workBuddyRoot: this.workBuddyRoot,
      dshRoot: this.dshRoot,
      copilotRoot: this.copilotRoot,
    });
  }

  private async recordExternalArtifactSafe(entry: {
    id: string;
    category: ManagedArtifactCategory;
    targetPath: string;
    origin: string;
    preExisted?: boolean;
    preExistingState?: Record<string, unknown>;
  }): Promise<void> {
    const recorder = this.options.onRecordExternalArtifact;
    if (recorder === undefined) return;
    try {
      await recorder(entry);
    } catch (error) {
      this.log(`记录外部托管条目失败（已忽略，不影响启停）：${errorMessage(error)}`);
    }
  }

  private async notifyExternalArtifactMutatedSafe(): Promise<void> {
    const callback = this.options.onExternalArtifactMutated;
    if (callback === undefined) return;
    try {
      await callback();
    } catch (error) {
      this.log(`刷新托管产出物状态失败（已忽略，不影响启停）：${errorMessage(error)}`);
    }
  }

  private recordHarnessAdoptionSafe(input: HarnessAdoptionRecordInput): void {
    const recorder = this.options.adoptionRecorder;
    if (recorder === undefined) return;
    try {
      recorder.record(input);
    } catch (error) {
      this.log(`记录 Harness 采纳事件失败（已忽略，不影响启停）：${errorMessage(error)}`);
    }
  }

  private syncHookExpectedBaseline(): boolean {
    let changed = false;
    for (const id of MANAGED_SOURCE_IDS) {
      if (this.isHookInstalled(id) && this.config[id].hookExpected !== true) {
        this.config[id] = {
          ...this.config[id],
          hookExpected: true,
        };
        changed = true;
      }
    }
    return changed;
  }

  private async persistHookExpectedSafe(
    sourceId: ManagedAgentSourceId,
    expected: boolean,
  ): Promise<void> {
    this.config[sourceId] = {
      ...this.config[sourceId],
      hookExpected: expected,
    };
    try {
      await writeJsonFileAtomically(this.sourcesFilePath, this.config);
    } catch {
      /* 忽略持久化失败，避免影响 Hook 安装/卸载主流程 */
    }
  }

  private log(message: string): void {
    this.options.onLog?.(message);
  }
}

function readJsoncObjectSafeSync(filePath: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (raw.trim().length === 0) return undefined;
    return parseJsoncObject(raw, filePath);
  } catch {
    return undefined;
  }
}

function isHooksMapMissingEvents(
  rawHooks: unknown,
  markers: readonly string[],
  requiredEvents: readonly string[],
): boolean {
  const hooksMap = asRecord(rawHooks);
  if (hooksMap === undefined) return false;
  for (const eventName of requiredEvents) {
    if (!hasVigilHookInMap({ [eventName]: hooksMap[eventName] }, markers)) {
      return true;
    }
  }
  return false;
}

function isCopilotHooksMapMissingEvents(
  rawHooks: unknown,
  requiredEvents: readonly string[],
): boolean {
  const hooksMap = asRecord(rawHooks);
  if (hooksMap === undefined) return false;
  const markers = ['copilot-hook', 'vigil-copilot-hook'];
  for (const eventName of requiredEvents) {
    const entries = hooksMap[eventName];
    if (!Array.isArray(entries)) return true;
    const found = entries.some((entry) => {
      const rec = asRecord(entry);
      if (rec === undefined) return false;
      const cmd =
        typeof rec.bash === 'string'
          ? rec.bash
          : typeof rec.command === 'string'
            ? rec.command
            : '';
      return markers.some((marker) => cmd.includes(marker));
    });
    if (!found) return true;
  }
  return false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDirectorySync(targetPath: string): boolean {
  try {
    return existsSync(targetPath) && statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isCommandInPathSync(commandName: string): boolean {
  const pathEnv = process.env['PATH'];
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

function stripTomlInlineComment(line: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

async function detectCodexFeaturesHooksEnabled(configTomlPath: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(configTomlPath, 'utf8');
  } catch {
    return false;
  }

  let currentSection: string | undefined;
  let hooksEnabled = false;
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (line.length === 0) continue;

    if (line.startsWith('[')) {
      if (line.startsWith('[[') && line.endsWith(']]')) {
        currentSection = '__array_table__';
      } else if (line.endsWith(']')) {
        currentSection = line.slice(1, -1).trim();
      }
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();

    if (currentSection === undefined && key === 'features.hooks') {
      hooksEnabled = val === 'true';
    } else if (currentSection === 'features' && key === 'hooks') {
      hooksEnabled = val === 'true';
    }
  }

  return hooksEnabled;
}
