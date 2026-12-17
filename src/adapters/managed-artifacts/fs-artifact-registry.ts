// ============================================================================
// FsArtifactRegistry — Disk-Truth Managed Artifact Scanner, Migration & Removal
//
// Implements `ManagedArtifactRegistryPort` strictly within `src/adapters/**`:
// - Never imports `src/app/**` or `fs-handbook-store.ts`.
// - External hook/LaunchAgent/fence uninstall/upgrade callbacks are injected via
//   `FsArtifactRegistryOptions` from the composition root (`src/app/**`), with
//   safe local fallbacks for standalone adapter usage and sandboxed tests.
// ============================================================================

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  extractLegacySmartFlowEntries,
  findManagedFenceSpan,
  parsePlaybooksFromFenceContent,
  removeLegacySmartFlowEntries,
  removeManagedFence,
  upsertManagedFence,
} from '../../domain/fence-codec.js';
import {
  HARNESS_PACK_SUPPORTED_SOURCES,
  buildClaudeStandaloneEfficiencyFile,
  buildVigilManagedFenceBlock,
  isHarnessPackSupported,
  type HarnessPackSourceId,
} from '../../domain/harness-playbooks.js';
import {
  estimateMarkdownTokens,
  type ArtifactUninstallMode,
  type ArtifactUninstallResult,
  type LegacyMigrationResult,
  type ManagedArtifactCategory,
  type ManagedArtifactItem,
  type ManagedArtifactScope,
  type ManagedArtifactsSnapshot,
} from '../../domain/managed-artifacts.js';
import type { HarnessPlaybookId, ManagedAgentSourceId } from '../../domain/types.js';
import type {
  HandbookRuleTopic,
  HandbookStorePort,
  ManagedArtifactRegistryPort,
} from '../../ports/managed-artifacts.js';
import {
  listExecutableSkillsSync,
  removeAllExecutableSkillSymlinks,
  removeExecutableSkill,
} from './fs-executable-skill-store.js';
import {
  backupFileToVigilBackups,
  createBackupBatchLabel,
  readManifest,
  removeManifestEntries,
  removeManifestEntry,
  upsertManifestEntry,
  type VigilManifestFile,
} from './manifest-store.js';
import { FsAgentContextSync } from '../context-policy/agent-config-sync.js';
import { FsHarnessWindowProbe } from '../context-policy/window-probe.js';
import { readJsonProperty, readTomlRootIntegerKey } from '../shared/surgical-config-editor.js';
import {
  formatDisplayPath,
  resolveVigilRoot,
  vigilAgentsDir,
  vigilBackupsDir,
  vigilHandbookDir,
  vigilHandbookSkillPath,
  vigilManagedSkillDir,
  vigilManagedSkillMdPath,
  vigilManagedSkillScriptPath,
  vigilManifestPath,
  vigilProjectsDir,
  vigilSkillsDir,
  type VigilPathOptions,
} from './paths.js';

export type ManagedArtifactEntry = ManagedArtifactItem;
export type UninstallMode = ArtifactUninstallMode;

export interface FsArtifactRegistryOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly copilotRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly handbookStore: HandbookStorePort;
  readonly knownProjectDirs?: () => readonly string[];
  readonly onArtifactsUninstalled?: (
    items: readonly ManagedArtifactItem[],
    mode: ArtifactUninstallMode,
  ) => void;
  readonly uninstallHook?: (
    sourceId: ManagedAgentSourceId,
    options?: { readonly rollbackFeaturesHooks?: boolean },
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly uninstallPiBeacon?: () => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly uninstallLaunchAgent?: () => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly uninstallEfficiencyFence?: (
    sourceId: HarnessPackSourceId,
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly upgradeEfficiencyFence?: (
    sourceId: HarnessPackSourceId,
    playbooks: readonly HarnessPlaybookId[],
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly rollbackContextPolicyAgent?: (
    sourceId: ManagedAgentSourceId,
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly snapshotEnricher?: (snapshot: ManagedArtifactsSnapshot) => ManagedArtifactsSnapshot;
}

interface BackupSession {
  readonly batchLabel: string;
  readonly backedUpPaths: Set<string>;
  backupDir?: string;
}

interface HookTargetSpec {
  readonly id: string;
  readonly sourceId: ManagedAgentSourceId;
  readonly title: string;
  readonly description: string;
  readonly path: string;
  readonly kind: 'agy' | 'hooks-map';
  readonly markers: readonly string[];
}

interface FenceTargetSpec {
  readonly sourceId: HarnessPackSourceId;
  readonly title: string;
  readonly targetPath: string;
}

const PREVIEW_MAX_CHARS = 600;
const LAUNCH_AGENT_PLIST_NAME = 'com.agentpulse.daemon.plist';

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function countLines(text: string): number {
  if (text.trim().length === 0) return 0;
  return text.replace(/\r?\n$/u, '').split(/\r?\n/u).length;
}

function truncatePreview(text: string, maxChars = PREVIEW_MAX_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function hashFilePath(filePath: string): string {
  return createHash('sha1').update(filePath).digest('hex').slice(0, 10);
}

function isPathInside(targetPath: string, rootDir: string): boolean {
  const absTarget = resolve(targetPath);
  const absRoot = resolve(rootDir);
  const rel = relative(absRoot, absTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function inferHandbookTopic(text: string): HandbookRuleTopic {
  if (/边界|严禁|禁止|红线|架构|依赖方向/u.test(text)) return 'boundary';
  if (/避坑|陷阱|坑|trap|踩坑|报错|失败/iu.test(text)) return 'trap';
  if (/上下文|目录|结构|context|索引/iu.test(text)) return 'context';
  return 'workflow';
}

function extractSkillFrontmatterAndExcerpt(skillContent: string): {
  readonly frontmatter: string;
  readonly excerpt: string;
} {
  const normalized = skillContent.trim();
  if (normalized.length === 0) {
    return { frontmatter: '', excerpt: '' };
  }
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(normalized);
  const frontmatter = fmMatch?.[0] ?? normalized.split(/\r?\n/u).slice(0, 12).join('\n');
  return {
    frontmatter,
    excerpt: truncatePreview(normalized),
  };
}

// ============================================================================
// Local Symlink-Safe File & JSONC Helpers (Zero `src/app/**` Imports)
// ============================================================================

async function readOptionalTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    return undefined;
  }
}

async function resolveWriteTargetPath(filePath: string): Promise<string> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      try {
        return await realpath(filePath);
      } catch {
        const linkTarget = await readlink(filePath);
        return resolve(dirname(filePath), linkTarget);
      }
    }
  } catch {
    // Does not exist yet
  }
  return filePath;
}

async function writeTextFilePreservingSymlink(filePath: string, content: string): Promise<void> {
  const targetPath = await resolveWriteTargetPath(filePath);
  await mkdir(dirname(targetPath), { recursive: true });

  let existingMode: number | undefined;
  try {
    const info = await stat(targetPath);
    existingMode = info.mode & 0o777;
  } catch {
    // New file uses default mode
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    await writeFile(
      tmpPath,
      content,
      existingMode !== undefined ? { encoding: 'utf8', mode: existingMode } : { encoding: 'utf8' },
    );
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function removeOrWritePreservingSymlink(
  filePath: string,
  content: string,
  options?: { readonly removeIfEmpty?: boolean },
): Promise<void> {
  if (options?.removeIfEmpty === true && content.trim().length === 0) {
    let isSymlink = false;
    try {
      const info = await lstat(filePath);
      isSymlink = info.isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    if (!isSymlink) {
      await unlink(filePath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      });
      return;
    }
  }
  await writeTextFilePreservingSymlink(filePath, content);
}

function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  let noComments = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length) {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    noComments += ch;
    i += 1;
  }

  let result = '';
  inString = false;
  escaped = false;
  i = 0;

  while (i < noComments.length) {
    const ch = noComments[i]!;
    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/u.test(noComments[j]!)) j += 1;
      if (j < noComments.length && (noComments[j] === '}' || noComments[j] === ']')) {
        i += 1;
        continue;
      }
    }

    result += ch;
    i += 1;
  }

  return result;
}

function tryParseJsoncObject(raw: string): Record<string, unknown> | undefined {
  if (raw.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as unknown;
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function extractHookEntryCommand(rec: Record<string, unknown> | undefined): string | undefined {
  if (rec === undefined) return undefined;
  if (typeof rec.command === 'string') return rec.command;
  if (typeof rec.bash === 'string') return rec.bash;
  return undefined;
}

function hasMarkerInHooksMap(
  hooksMap: Record<string, unknown> | undefined,
  markers: readonly string[],
): boolean {
  if (hooksMap === undefined) return false;
  for (const eventValue of Object.values(hooksMap)) {
    if (!Array.isArray(eventValue)) continue;
    for (const group of eventValue) {
      const groupRec = asRecord(group);
      if (groupRec === undefined) continue;
      const directCmd = extractHookEntryCommand(groupRec);
      if (directCmd !== undefined && markers.some((m) => directCmd.includes(m))) {
        return true;
      }
      if (!Array.isArray(groupRec.hooks)) continue;
      for (const hookItem of groupRec.hooks) {
        const hookCmd = extractHookEntryCommand(asRecord(hookItem));
        if (hookCmd !== undefined && markers.some((m) => hookCmd.includes(m))) {
          return true;
        }
      }
    }
  }
  return false;
}

function stripMarkersFromHooksMap(
  hooksMap: Record<string, unknown>,
  markers: readonly string[],
): { readonly nextHooks: Record<string, unknown>; readonly changed: boolean } {
  const nextHooks: Record<string, unknown> = {};
  let changed = false;

  for (const [eventName, eventValue] of Object.entries(hooksMap)) {
    if (!Array.isArray(eventValue)) {
      nextHooks[eventName] = eventValue;
      continue;
    }

    const nextGroups: unknown[] = [];
    for (const group of eventValue) {
      const groupRec = asRecord(group);
      if (groupRec === undefined) {
        nextGroups.push(group);
        continue;
      }
      const directCmd = extractHookEntryCommand(groupRec);
      if (directCmd !== undefined && markers.some((m) => directCmd.includes(m))) {
        changed = true;
        continue;
      }
      if (!Array.isArray(groupRec.hooks)) {
        nextGroups.push(group);
        continue;
      }
      const keptHooks = groupRec.hooks.filter((item) => {
        const hookCmd = extractHookEntryCommand(asRecord(item));
        if (hookCmd === undefined) return true;
        const matched = markers.some((m) => hookCmd.includes(m));
        if (matched) changed = true;
        return !matched;
      });
      if (keptHooks.length > 0) {
        nextGroups.push({ ...groupRec, hooks: keptHooks });
      }
    }

    if (nextGroups.length > 0) {
      nextHooks[eventName] = nextGroups;
    }
  }

  return { nextHooks, changed };
}

function canonicalizePath(targetPath: string): string {
  try {
    return resolve(targetPath);
  } catch {
    return targetPath;
  }
}

// ============================================================================
// FsArtifactRegistry
// ============================================================================

export class FsArtifactRegistry implements ManagedArtifactRegistryPort {
  private readonly options: FsArtifactRegistryOptions;
  private readonly handbookStore: HandbookStorePort;
  private readonly pathOpts: VigilPathOptions;
  private readonly homeDir: string;
  private readonly vigilRoot: string;
  private readonly manifestPath: string;
  private readonly handbookDir: string;
  private readonly handbookSkillPath: string;
  private readonly skillsDir: string;
  private readonly agentsDir: string;
  private readonly projectsDir: string;
  private readonly backupsDir: string;

  private readonly claudeRoot: string;
  private readonly codexRoot: string;
  private readonly workBuddyRoot: string;
  private readonly dshRoot: string;
  private readonly copilotRoot: string;
  private readonly piDir: string;
  private readonly geminiConfigDir: string;
  private readonly agentPulseDir: string;
  private readonly smartflowDir: string;
  private readonly launchAgentPlistPath: string;

  private readonly legacyPathByHash = new Map<string, string>();

  constructor(options: FsArtifactRegistryOptions) {
    this.options = options;
    this.handbookStore = options.handbookStore;
    this.homeDir = nonEmptyTrimmed(options.homeDir) ?? homedir();
    const pathOptions: VigilPathOptions = {
      homeDir: this.homeDir,
      ...(options.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
      ...(options.env === undefined ? {} : { env: options.env }),
    };

    this.pathOpts = pathOptions;
    this.vigilRoot = resolveVigilRoot(pathOptions);
    this.manifestPath = vigilManifestPath(pathOptions);
    this.handbookDir = vigilHandbookDir(pathOptions);
    this.handbookSkillPath = vigilHandbookSkillPath(pathOptions);
    this.skillsDir = vigilSkillsDir(pathOptions);
    this.agentsDir = vigilAgentsDir(pathOptions);
    this.projectsDir = vigilProjectsDir(pathOptions);
    this.backupsDir = vigilBackupsDir(pathOptions);

    const allowProcessEnv = options.homeDir === undefined;
    const envSource = options.env ?? (allowProcessEnv ? process.env : undefined);

    this.claudeRoot =
      nonEmptyTrimmed(envSource?.['CLAUDE_CONFIG_DIR']) ?? join(this.homeDir, '.claude');
    this.codexRoot =
      nonEmptyTrimmed(envSource?.['CODEX_HOME']) ?? join(this.homeDir, '.codex');
    this.workBuddyRoot =
      nonEmptyTrimmed(envSource?.['WORKBUDDY_HOME']) ?? join(this.homeDir, '.workbuddy');
    this.dshRoot = nonEmptyTrimmed(envSource?.['DSH_HOME']) ?? join(this.homeDir, '.dsh');
    this.copilotRoot =
      nonEmptyTrimmed(options.copilotRoot) ??
      nonEmptyTrimmed(envSource?.['COPILOT_HOME']) ??
      join(this.homeDir, '.copilot');
    this.piDir = join(this.homeDir, '.pi');
    this.geminiConfigDir = join(this.homeDir, '.gemini', 'config');
    this.agentPulseDir = join(this.homeDir, '.agentpulse');
    this.smartflowDir = join(this.homeDir, '.smartflow');
    this.launchAgentPlistPath = join(
      this.homeDir,
      'Library',
      'LaunchAgents',
      LAUNCH_AGENT_PLIST_NAME,
    );
  }

  async recordExternalArtifact(entry: {
    readonly id: string;
    readonly category: ManagedArtifactCategory;
    readonly targetPath: string;
    readonly origin: string;
    readonly projectName?: string;
    readonly projectCwd?: string;
    readonly preExisted?: boolean;
    readonly preExistingState?: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    await upsertManifestEntry(this.manifestPath, {
      ...entry,
      recordedAt: Date.now(),
    });
  }

  async inspectSnapshot(): Promise<ManagedArtifactsSnapshot> {
    const manifest = await readManifest(this.manifestPath);
    const items: ManagedArtifactItem[] = [];

    // 1. Hooks & Extensions
    items.push(...(await this.scanHooks()));

    // 2. LaunchAgent
    const launchAgentItem = await this.scanLaunchAgent();
    if (launchAgentItem !== undefined) {
      items.push(launchAgentItem);
    }

    // 3. Global Efficiency Fences (L0)
    items.push(...(await this.scanEfficiencyFences()));

    // 4. Managed Handbook Skill Symlinks & Executable Skills
    items.push(...(await this.scanHandbookSkillLinks()));
    items.push(...(await this.scanManagedExecutableSkills()));

    // 5. Managed Handbook Rules
    items.push(...(await this.scanHandbookRules()));

    // 6. Hard Policy Guards
    items.push(...(await this.scanPolicyGuards()));

    // 7. Legacy Scattered Rules (`## SmartFlow 沉淀规范`)
    items.push(...(await this.scanLegacyRules(manifest)));

    // 8. Context Auto-Compact Policy & External Sync
    items.push(...(await this.scanContextPolicies(manifest)));

    // Reconcile manifest: prune ghost entries whose artifacts no longer exist on disk
    const scannedIds = new Set(items.map((item) => item.id));
    await this.reconcileManifest(manifest, scannedIds);

    const activeCount = items.filter((i) => i.status === 'active').length;
    const legacyCount = items.filter((i) => i.status === 'legacy').length;
    const hookCount = items.filter((i) => i.category === 'hook').length;
    const fenceCount = items.filter((i) => i.category === 'efficiency_fence').length;
    const handbookRuleCount = items.filter((i) => i.category === 'handbook_rule').length;
    const policyGuardCount = items.filter((i) => i.category === 'policy_guard').length;
    const totalEstimatedTokens = items
      .filter((i) => i.category === 'efficiency_fence' || i.category === 'handbook_skill')
      .reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0);

    const snapshot: ManagedArtifactsSnapshot = {
      scannedAt: Date.now(),
      vigilRoot: this.vigilRoot,
      handbookDir: this.handbookDir,
      items,
      summary: {
        activeCount,
        legacyCount,
        hookCount,
        fenceCount,
        handbookRuleCount,
        policyGuardCount,
        totalEstimatedTokens,
      },
    };

    if (this.options.snapshotEnricher !== undefined) {
      try {
        return this.options.snapshotEnricher(snapshot);
      } catch {
        return snapshot;
      }
    }

    return snapshot;
  }

  async uninstallById(artifactId: string): Promise<ArtifactUninstallResult> {
    const snapshot = await this.inspectSnapshot();
    const matchedItem = snapshot.items.find((item) => item.id === artifactId);
    const session: BackupSession = {
      batchLabel: createBackupBatchLabel(),
      backedUpPaths: new Set(),
    };
    const res = await this.uninstallByIdInternal(artifactId, session);
    if (res.removedIds.length > 0 && matchedItem !== undefined) {
      this.notifyArtifactsUninstalled([matchedItem], 'external_only');
    }
    return res;
  }

  async uninstallByCategory(category: ManagedArtifactCategory): Promise<ArtifactUninstallResult> {
    const snapshot = await this.inspectSnapshot();
    const targets = snapshot.items.filter((item) => item.category === category);

    if (targets.length === 0) {
      return {
        ok: true,
        removedIds: [],
        skippedIds: [],
        message: `类别 ${category} 下没有可卸载的托管项`,
      };
    }

    const session: BackupSession = {
      batchLabel: createBackupBatchLabel(),
      backedUpPaths: new Set(),
    };

    const removedIds: string[] = [];
    const skippedIds: string[] = [];

    for (const item of targets) {
      const res = await this.uninstallByIdInternal(item.id, session);
      removedIds.push(...res.removedIds);
      skippedIds.push(...res.skippedIds);
    }

    const removedIdSet = new Set(removedIds);
    const removedItems = targets.filter((item) => removedIdSet.has(item.id));
    this.notifyArtifactsUninstalled(removedItems, 'external_only');

    return {
      ok: skippedIds.length === 0,
      removedIds,
      skippedIds,
      ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
      message:
        skippedIds.length === 0
          ? `已卸载 ${removedIds.length} 项（${category}）`
          : `已卸载 ${removedIds.length} 项，跳过 ${skippedIds.length} 项（${category}）`,
    };
  }

  async uninstallAll(mode: ArtifactUninstallMode): Promise<ArtifactUninstallResult> {
    const session: BackupSession = {
      batchLabel: createBackupBatchLabel(),
      backedUpPaths: new Set(),
    };

    const snapshot = await this.inspectSnapshot();
    const externalCategories: ReadonlySet<ManagedArtifactCategory> = new Set([
      'hook',
      'launch_agent',
      'efficiency_fence',
      'handbook_skill',
      'legacy_rule',
      'context_policy',
    ]);

    const removedIds: string[] = [];
    const skippedIds: string[] = [];

    for (const item of snapshot.items) {
      if (!externalCategories.has(item.category)) {
        continue;
      }
      if (
        mode === 'external_only' &&
        (item.id.startsWith('managed-skill:') || item.id === 'context-policy:global')
      ) {
        continue;
      }
      const res = await this.uninstallByIdInternal(item.id, session);
      removedIds.push(...res.removedIds);
      skippedIds.push(...res.skippedIds);
    }

    // Belt-and-suspenders: ensure all handbook & executable skill symlinks are cleared
    await this.handbookStore.removeAllSkillSymlinks();
    removeAllExecutableSkillSymlinks(this.pathOpts);

    if (mode === 'purge_local_data') {
      for (const item of snapshot.items) {
        if (item.category === 'handbook_rule' || item.category === 'policy_guard') {
          if (!removedIds.includes(item.id)) {
            removedIds.push(item.id);
          }
        }
      }
      await this.purgeLocalDataSafely();
    }

    const removedIdSet = new Set(removedIds);
    const removedItems = snapshot.items.filter((item) => removedIdSet.has(item.id));
    this.notifyArtifactsUninstalled(removedItems, mode);

    const ok = skippedIds.length === 0;
    const message =
      mode === 'purge_local_data'
        ? `已无痕撤回外部注入（${removedIds.length} 项）并彻底清除本地 Vigil / AgentPulse / SmartFlow 数据`
        : `已无痕撤回全部外部注入（${removedIds.length} 项），并保留本地手册与历史数据`;

    return {
      ok,
      mode,
      removedIds,
      skippedIds,
      ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
      message,
    };
  }

  async migrateLegacyArtifacts(): Promise<LegacyMigrationResult> {
    const session: BackupSession = {
      batchLabel: createBackupBatchLabel(),
      backedUpPaths: new Set(),
    };

    let migratedFenceCount = 0;
    let migratedRuleCount = 0;
    const cleanedFilesSet = new Set<string>();

    // Step 1: Upgrade legacy efficiency fences (`<!-- vigil-harness-pack:start ... -->`)
    const initialSnapshot = await this.inspectSnapshot();
    const legacyFences = initialSnapshot.items.filter(
      (item) => item.category === 'efficiency_fence' && item.status === 'legacy',
    );

    for (const fence of legacyFences) {
      const sourceId = fence.sourceId;
      if (sourceId === undefined || !isHarnessPackSupported(sourceId)) {
        continue;
      }
      const content = await readOptionalTextFile(fence.targetPath);
      if (content === undefined) continue;

      const playbooks = parsePlaybooksFromFenceContent(content);
      await this.backupOnce(session, fence.targetPath);

      if (this.options.upgradeEfficiencyFence !== undefined) {
        await this.options.upgradeEfficiencyFence(sourceId, playbooks);
      } else {
        await this.upgradeFenceLocally(sourceId, fence.targetPath, content, playbooks);
      }

      migratedFenceCount += 1;
      cleanedFilesSet.add(fence.targetPath);
    }

    // Step 2: Migrate legacy `## SmartFlow 沉淀规范` entries into `~/.vigil/handbook/`
    // Re-read manifest and scan all global + project instruction files AFTER fence upgrades
    const manifest = await readManifest(this.manifestPath);
    const candidateFiles = await this.collectLegacyCandidateFiles(manifest);
    const staleManifestIds = new Set<string>();

    for (const candidate of candidateFiles) {
      const content = await readOptionalTextFile(candidate.filePath);
      if (content === undefined) continue;

      const entries = extractLegacySmartFlowEntries(content);
      if (entries.length === 0) continue;

      await this.backupOnce(session, candidate.filePath);

      const migratedIds = new Set<string>();
      const pathHash = hashFilePath(candidate.filePath);
      const projectCwd = candidate.scope === 'project' ? dirname(candidate.filePath) : undefined;
      const projectName =
        candidate.scope === 'project' && projectCwd !== undefined
          ? basename(projectCwd)
          : undefined;

      for (const entry of entries) {
        const title = entry.title ?? entry.id;
        await this.handbookStore.upsertRule({
          id: entry.id,
          title,
          body: entry.body,
          scope: candidate.scope,
          topic: inferHandbookTopic(`${title}\n${entry.body}`),
          origin: '历史沉淀迁回',
          ...(projectName !== undefined ? { projectName } : {}),
          ...(projectCwd !== undefined ? { projectCwd } : {}),
        });
        migratedIds.add(entry.id);
        staleManifestIds.add(`legacy-rule:${pathHash}:${entry.id}`);
        migratedRuleCount += 1;
      }

      const removal = removeLegacySmartFlowEntries(content, migratedIds);
      if (removal.removedIds.length > 0) {
        await removeOrWritePreservingSymlink(candidate.filePath, removal.content, {
          removeIfEmpty: true,
        });
        cleanedFilesSet.add(candidate.filePath);
      }
    }

    if (staleManifestIds.size > 0) {
      await removeManifestEntries(this.manifestPath, staleManifestIds);
    }

    if (migratedRuleCount > 0) {
      await this.handbookStore.rebuildSkillIndex();
      await this.handbookStore.syncSkillSymlinks();
    }

    const cleanedFiles = Array.from(cleanedFilesSet);
    const message =
      migratedFenceCount === 0 && migratedRuleCount === 0
        ? '未检测到需要迁移的历史围栏或 SmartFlow 沉淀条目'
        : `已升级 ${migratedFenceCount} 处历史围栏，迁回 ${migratedRuleCount} 条历史沉淀，清理 ${cleanedFiles.length} 个文件`;

    return {
      ok: true,
      migratedFenceCount,
      migratedRuleCount,
      cleanedFiles,
      ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
      message,
    };
  }

  // --------------------------------------------------------------------------
  // Private: Path & Target Discovery
  // --------------------------------------------------------------------------

  private hookTargetSpecs(): readonly HookTargetSpec[] {
    return [
      {
        id: 'hook:antigravity',
        sourceId: 'antigravity',
        title: 'Antigravity PreToolUse Hook',
        description: '~/.gemini/config/hooks.json 中的 Vigil 拦截与遥测 Hook',
        path: join(this.geminiConfigDir, 'hooks.json'),
        kind: 'agy',
        markers: ['hook agy', 'agent-pulse'],
      },
      {
        id: 'hook:claude-code',
        sourceId: 'claude-code',
        title: 'Claude Code Hook',
        description: '~/.claude/settings.json 中的 Vigil Hook',
        path: join(this.claudeRoot, 'settings.json'),
        kind: 'hooks-map',
        markers: ['hook claude', 'vigil-claude-hook'],
      },
      {
        id: 'hook:codex',
        sourceId: 'codex',
        title: 'OpenAI Codex Hook',
        description: '~/.codex/hooks.json 中的 Vigil Hook',
        path: join(this.codexRoot, 'hooks.json'),
        kind: 'hooks-map',
        markers: ['hook codex', 'vigil-codex-hook'],
      },
      {
        id: 'hook:workbuddy',
        sourceId: 'workbuddy',
        title: 'WorkBuddy Hook',
        description: '~/.workbuddy/settings.json 中的 Vigil Hook',
        path: join(this.workBuddyRoot, 'settings.json'),
        kind: 'hooks-map',
        markers: ['hook workbuddy', 'vigil-workbuddy-hook'],
      },
      {
        id: 'hook:dsh',
        sourceId: 'dsh',
        title: 'DeepSeek Harness Hook',
        description: '~/.dsh/hooks.json 中的 Vigil Hook',
        path: join(this.dshRoot, 'hooks.json'),
        kind: 'hooks-map',
        markers: ['hook dsh', 'vigil-dsh-hook'],
      },
      {
        id: 'hook:copilot',
        sourceId: 'copilot',
        title: 'GitHub Copilot CLI Hook',
        description: '~/.copilot/hooks/vigil.json 中的 Vigil Hook',
        path: join(this.copilotRoot, 'hooks', 'vigil.json'),
        kind: 'hooks-map',
        markers: ['copilot-hook', 'vigil-copilot-hook'],
      },
    ];
  }

  private codexRulesPath(): string {
    return join(this.codexRoot, 'rules', 'vigil.rules');
  }

  private piBeaconPath(): string {
    return join(this.piDir, 'agent', 'extensions', 'agent-pulse-beacon.ts');
  }

  private claudeStandaloneEfficiencyPath(): string {
    return join(this.agentsDir, 'claude-code.md');
  }

  private fenceTargetSpecs(): readonly FenceTargetSpec[] {
    return [
      {
        sourceId: 'antigravity',
        title: 'Antigravity 全局效率围栏 (L0)',
        targetPath: join(this.geminiConfigDir, 'AGENTS.md'),
      },
      {
        sourceId: 'claude-code',
        title: 'Claude Code 全局效率围栏 (L0)',
        targetPath: join(this.claudeRoot, 'CLAUDE.md'),
      },
      {
        sourceId: 'codex',
        title: 'OpenAI Codex 全局效率围栏 (L0)',
        targetPath: join(this.codexRoot, 'AGENTS.md'),
      },
      {
        sourceId: 'workbuddy',
        title: 'WorkBuddy 全局效率围栏 (L0)',
        targetPath: join(this.workBuddyRoot, 'AGENTS.md'),
      },
      {
        sourceId: 'pi',
        title: 'Pi 全局效率围栏 (L0)',
        targetPath: join(this.piDir, 'agent', 'AGENTS.md'),
      },
      {
        sourceId: 'dsh',
        title: 'DeepSeek Harness 全局效率围栏 (L0)',
        targetPath: join(this.dshRoot, 'AGENTS.md'),
      },
      {
        sourceId: 'copilot',
        title: 'GitHub Copilot CLI 全局效率围栏 (L0)',
        targetPath: join(this.copilotRoot, 'copilot-instructions.md'),
      },
    ];
  }

  private globalInstructionFiles(): readonly {
    readonly filePath: string;
    readonly sourceId: ManagedAgentSourceId;
  }[] {
    return [
      { filePath: join(this.geminiConfigDir, 'AGENTS.md'), sourceId: 'antigravity' },
      { filePath: join(this.claudeRoot, 'CLAUDE.md'), sourceId: 'claude-code' },
      { filePath: join(this.codexRoot, 'AGENTS.md'), sourceId: 'codex' },
      { filePath: join(this.workBuddyRoot, 'AGENTS.md'), sourceId: 'workbuddy' },
      { filePath: join(this.piDir, 'agent', 'AGENTS.md'), sourceId: 'pi' },
      { filePath: join(this.dshRoot, 'AGENTS.md'), sourceId: 'dsh' },
      { filePath: join(this.copilotRoot, 'copilot-instructions.md'), sourceId: 'copilot' },
    ];
  }

  private async collectLegacyCandidateFiles(manifest: VigilManifestFile): Promise<
    readonly {
      readonly filePath: string;
      readonly scope: ManagedArtifactScope;
      readonly sourceId?: ManagedAgentSourceId;
    }[]
  > {
    const seen = new Set<string>();
    const results: Array<{
      readonly filePath: string;
      readonly scope: ManagedArtifactScope;
      readonly sourceId?: ManagedAgentSourceId;
    }> = [];

    const addFile = (
      rawPath: string,
      scope: ManagedArtifactScope,
      sourceId?: ManagedAgentSourceId,
    ): void => {
      const canonical = canonicalizePath(rawPath);
      if (seen.has(canonical)) return;
      seen.add(canonical);
      this.legacyPathByHash.set(hashFilePath(canonical), canonical);
      results.push({
        filePath: canonical,
        scope,
        ...(sourceId !== undefined ? { sourceId } : {}),
      });
    };

    for (const globalFile of this.globalInstructionFiles()) {
      addFile(globalFile.filePath, 'global', globalFile.sourceId);
    }

    const projectDirs = new Set<string>();
    if (this.options.knownProjectDirs !== undefined) {
      for (const dir of this.options.knownProjectDirs()) {
        if (dir.trim().length > 0) projectDirs.add(dir.trim());
      }
    }

    for (const entry of Object.values(manifest.entries)) {
      if (entry.projectCwd !== undefined && entry.projectCwd.trim().length > 0) {
        projectDirs.add(entry.projectCwd.trim());
      }
      if (entry.category === 'legacy_rule' && entry.targetPath.trim().length > 0) {
        const isGlobal = this.globalInstructionFiles().some(
          (g) => canonicalizePath(g.filePath) === canonicalizePath(entry.targetPath),
        );
        addFile(entry.targetPath, isGlobal ? 'global' : 'project');
      }
    }

    const rules = await this.handbookStore.listRules();
    for (const rule of rules) {
      if (rule.projectCwd !== undefined && rule.projectCwd.trim().length > 0) {
        projectDirs.add(rule.projectCwd.trim());
      }
    }

    for (const meta of await this.readProjectMetas()) {
      if (meta.repoRoot !== undefined) {
        projectDirs.add(meta.repoRoot);
      }
    }

    for (const dir of projectDirs) {
      addFile(join(dir, 'AGENTS.md'), 'project');
      addFile(join(dir, 'CLAUDE.md'), 'project');
    }

    return results;
  }

  private async readProjectMetas(): Promise<
    readonly {
      readonly slug: string;
      readonly projectName?: string;
      readonly repoRoot?: string;
      readonly rulesPath: string;
    }[]
  > {
    let entries;
    try {
      entries = await readdir(this.projectsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const metas: Array<{
      readonly slug: string;
      readonly projectName?: string;
      readonly repoRoot?: string;
      readonly rulesPath: string;
    }> = [];

    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const slug = dirent.name;
      const dirPath = join(this.projectsDir, slug);
      const rulesPath = join(dirPath, 'rules.json');
      const metaRaw = await readOptionalTextFile(join(dirPath, 'meta.json'));
      let projectName: string | undefined;
      let repoRoot: string | undefined;

      if (metaRaw !== undefined) {
        const parsed = tryParseJsoncObject(metaRaw);
        if (parsed !== undefined) {
          if (typeof parsed.projectName === 'string' && parsed.projectName.trim().length > 0) {
            projectName = parsed.projectName.trim();
          }
          const rawRoot = parsed.repoRoot ?? parsed.projectCwd ?? parsed.cwd;
          if (typeof rawRoot === 'string' && rawRoot.trim().length > 0) {
            repoRoot = rawRoot.trim();
          }
        }
      }

      metas.push({
        slug,
        ...(projectName !== undefined ? { projectName } : {}),
        ...(repoRoot !== undefined ? { repoRoot } : {}),
        rulesPath,
      });
    }

    return metas;
  }

  // --------------------------------------------------------------------------
  // Private: 7-Category Disk-Truth Scanners
  // --------------------------------------------------------------------------

  private async scanHooks(): Promise<ManagedArtifactItem[]> {
    const items: ManagedArtifactItem[] = [];

    for (const spec of this.hookTargetSpecs()) {
      const raw = await readOptionalTextFile(spec.path);
      if (raw === undefined || raw.trim().length === 0) continue;

      const parsed = tryParseJsoncObject(raw);
      let installed = false;
      let previewSource = raw;

      if (spec.kind === 'agy') {
        if (parsed !== undefined && 'agent-pulse' in parsed && parsed['agent-pulse'] !== undefined) {
          installed = true;
          previewSource = JSON.stringify({ 'agent-pulse': parsed['agent-pulse'] }, null, 2);
        } else if (parsed === undefined && raw.includes('"agent-pulse"')) {
          installed = true;
        }
      } else {
        const hooksMap = parsed !== undefined ? asRecord(parsed.hooks) : undefined;
        if (hasMarkerInHooksMap(hooksMap, spec.markers)) {
          installed = true;
          previewSource = JSON.stringify({ hooks: hooksMap }, null, 2);
        } else if (
          parsed === undefined &&
          spec.markers.some((marker) => raw.includes(marker))
        ) {
          installed = true;
        }
      }

      if (!installed) continue;

      items.push({
        id: spec.id,
        category: 'hook',
        scope: 'global',
        sourceId: spec.sourceId,
        title: spec.title,
        description: spec.description,
        origin: '数据源接入',
        targetPath: spec.path,
        displayPath: formatDisplayPath(spec.path, this.homeDir),
        status: 'active',
        removable: true,
        lineCount: countLines(previewSource),
        preview: truncatePreview(previewSource),
      });
    }

    // Codex vigil.rules
    const codexRulesPath = this.codexRulesPath();
    const codexRulesRaw = await readOptionalTextFile(codexRulesPath);
    if (codexRulesRaw !== undefined) {
      items.push({
        id: 'hook:codex-rules',
        category: 'hook',
        scope: 'global',
        sourceId: 'codex',
        title: 'Codex 安全命令前缀规则 (vigil.rules)',
        description: '~/.codex/rules/vigil.rules 自动积累的安全前缀白名单',
        origin: '数据源接入',
        targetPath: codexRulesPath,
        displayPath: formatDisplayPath(codexRulesPath, this.homeDir),
        status: 'active',
        removable: true,
        lineCount: countLines(codexRulesRaw),
        preview: truncatePreview(codexRulesRaw),
      });
    }

    // Pi beacon extension
    const piBeaconPath = this.piBeaconPath();
    const piBeaconRaw = await readOptionalTextFile(piBeaconPath);
    if (piBeaconRaw !== undefined) {
      items.push({
        id: 'hook:pi-beacon',
        category: 'hook',
        scope: 'global',
        sourceId: 'pi',
        title: 'Pi 心跳与步骤扩展 (agent-pulse-beacon.ts)',
        description: '~/.pi/agent/extensions/agent-pulse-beacon.ts 扩展脚本',
        origin: '数据源接入',
        targetPath: piBeaconPath,
        displayPath: formatDisplayPath(piBeaconPath, this.homeDir),
        status: 'active',
        removable: true,
        lineCount: countLines(piBeaconRaw),
        preview: truncatePreview(piBeaconRaw),
      });
    }

    return items;
  }

  private async scanLaunchAgent(): Promise<ManagedArtifactItem | undefined> {
    const raw = await readOptionalTextFile(this.launchAgentPlistPath);
    if (raw === undefined) return undefined;

    return {
      id: 'launch-agent:daemon',
      category: 'launch_agent',
      scope: 'global',
      title: 'Daemon 开机自启配置 (LaunchAgent)',
      description: 'macOS launchd 常驻保活描述文件（com.agentpulse.daemon）',
      origin: '后台守护进程',
      targetPath: this.launchAgentPlistPath,
      displayPath: formatDisplayPath(this.launchAgentPlistPath, this.homeDir),
      status: 'active',
      removable: true,
      lineCount: countLines(raw),
      preview: truncatePreview(raw),
    };
  }

  private async scanEfficiencyFences(): Promise<ManagedArtifactItem[]> {
    const items: ManagedArtifactItem[] = [];
    const claudeStandalonePath = this.claudeStandaloneEfficiencyPath();

    for (const spec of this.fenceTargetSpecs()) {
      const content = await readOptionalTextFile(spec.targetPath);
      if (content === undefined) continue;

      const span = findManagedFenceSpan(content);
      if (span === undefined) continue;

      const fenceText = content.slice(span.startIdx, span.endIdx + span.endMarkerLength);
      let injectedText = fenceText;

      if (
        spec.sourceId === 'claude-code' &&
        (span.mode === 'import' || fenceText.includes('claude-code.md'))
      ) {
        const standaloneRaw = await readOptionalTextFile(claudeStandalonePath);
        if (standaloneRaw !== undefined && standaloneRaw.trim().length > 0) {
          injectedText = `${fenceText}\n\n${standaloneRaw.trim()}`;
        }
      }

      const status = span.isLegacy ? 'legacy' : 'active';
      items.push({
        id: `fence:${spec.sourceId}`,
        category: 'efficiency_fence',
        scope: 'global',
        sourceId: spec.sourceId,
        title: spec.title,
        description: span.isLegacy
          ? '旧版 vigil-harness-pack 围栏（建议迁移升级为 v2 极简围栏）'
          : '首轮常驻极简效率围栏（L0）',
        origin: '能效工坊',
        targetPath: spec.targetPath,
        displayPath: formatDisplayPath(spec.targetPath, this.homeDir),
        status,
        removable: true,
        lineCount: countLines(injectedText),
        estimatedTokens: estimateMarkdownTokens(injectedText),
        preview: truncatePreview(injectedText),
      });
    }

    return items;
  }

  private async scanHandbookSkillLinks(): Promise<ManagedArtifactItem[]> {
    const links = await this.handbookStore.inspectSkillSymlinks();
    const skillRaw = (await readOptionalTextFile(this.handbookSkillPath)) ?? '';
    const { frontmatter, excerpt } = extractSkillFrontmatterAndExcerpt(skillRaw);
    const items: ManagedArtifactItem[] = [];

    for (const link of links) {
      if (!link.linked) continue;

      let effectiveSkillRaw = skillRaw;
      let effectiveFrontmatter = frontmatter;
      let effectiveExcerpt = excerpt;
      if (effectiveSkillRaw.length === 0) {
        const fallbackSkill = await readOptionalTextFile(join(link.targetDir, 'SKILL.md'));
        if (fallbackSkill !== undefined) {
          effectiveSkillRaw = fallbackSkill;
          const extracted = extractSkillFrontmatterAndExcerpt(fallbackSkill);
          effectiveFrontmatter = extracted.frontmatter;
          effectiveExcerpt = extracted.excerpt;
        }
      }

      const frontmatterTokens = estimateMarkdownTokens(effectiveFrontmatter);
      items.push({
        id: `skill-link:${link.hostId}`,
        category: 'handbook_skill',
        scope: 'global',
        title: `L1 规范手册软链接 (${link.hostId})`,
        description: `L1 规范手册按需加载索引 · vigil-handbook（首轮仅注入 frontmatter ~${frontmatterTokens} tokens）`,
        origin: 'L1 规范手册',
        targetPath: link.linkPath,
        displayPath: link.displayPath || formatDisplayPath(link.linkPath, this.homeDir),
        status: 'active',
        removable: true,
        lineCount: countLines(effectiveFrontmatter || effectiveExcerpt),
        estimatedTokens: frontmatterTokens,
        preview: effectiveExcerpt,
      });
    }

    return items;
  }

  private async scanManagedExecutableSkills(): Promise<ManagedArtifactItem[]> {
    const skills = listExecutableSkillsSync(this.pathOpts);
    return skills.map((skill) => ({
      id: `managed-skill:${skill.slug}`,
      category: 'handbook_skill',
      scope: skill.projectCwd !== undefined ? 'project' : 'global',
      assetId: skill.assetId,
      title: `L2 可执行脚本 · ${skill.title} (${skill.skillName})`,
      description: `L2 可执行脚本 Skill · ${skill.description}`,
      origin: '沉淀工坊 · 可执行脚本',
      targetPath: skill.scriptPath,
      displayPath: formatDisplayPath(skill.scriptPath, this.homeDir),
      status: 'active',
      removable: true,
      ...(skill.projectName !== undefined ? { projectName: skill.projectName } : {}),
      ...(skill.projectCwd !== undefined ? { projectCwd: skill.projectCwd } : {}),
      lineCount: countLines(skill.scriptPreview),
      estimatedTokens: estimateMarkdownTokens(skill.frontmatter),
      preview: truncatePreview(skill.scriptPreview, 1200),
      ...(skill.createdAt !== undefined ? { updatedAt: skill.createdAt } : {}),
    }));
  }

  private async scanHandbookRules(): Promise<ManagedArtifactItem[]> {
    const rules = await this.handbookStore.listRules();
    return rules.map((rule) => {
      const contentText = rule.rawBlock.trim().length > 0 ? rule.rawBlock : rule.body;
      return {
        id: `handbook-rule:${rule.id}`,
        category: 'handbook_rule',
        scope: rule.scope,
        title: rule.title,
        description:
          rule.projectName !== undefined && rule.projectName.length > 0
            ? `${rule.topic} · ${rule.projectName}`
            : `${rule.topic} · 全局托管规则`,
        origin: rule.origin,
        targetPath: rule.filePath,
        displayPath: rule.displayPath || formatDisplayPath(rule.filePath, this.homeDir),
        status: 'active',
        removable: true,
        ...(rule.projectName !== undefined ? { projectName: rule.projectName } : {}),
        ...(rule.projectCwd !== undefined ? { projectCwd: rule.projectCwd } : {}),
        lineCount: countLines(contentText),
        estimatedTokens: estimateMarkdownTokens(contentText),
        preview: truncatePreview(contentText),
        updatedAt: rule.createdAt,
      };
    });
  }

  private async scanPolicyGuards(): Promise<ManagedArtifactItem[]> {
    const items: ManagedArtifactItem[] = [];

    // Global ~/.agentpulse/rules.json
    const globalPolicyPath = join(this.agentPulseDir, 'rules.json');
    const globalRaw = await readOptionalTextFile(globalPolicyPath);
    if (globalRaw !== undefined && globalRaw.trim().length > 0 && globalRaw.trim() !== '{}') {
      items.push({
        id: 'policy:global',
        category: 'policy_guard',
        scope: 'global',
        title: '全局硬门禁策略 (rules.json)',
        description: '~/.agentpulse/rules.json 全局强制拦截与交付契约规则',
        origin: '规则门禁',
        targetPath: globalPolicyPath,
        displayPath: formatDisplayPath(globalPolicyPath, this.homeDir),
        status: 'active',
        removable: true,
        lineCount: countLines(globalRaw),
        preview: truncatePreview(globalRaw),
      });
    }

    // Per-project private ~/.vigil/projects/<slug>/rules.json
    const metas = await this.readProjectMetas();
    for (const meta of metas) {
      const raw = await readOptionalTextFile(meta.rulesPath);
      if (raw === undefined || raw.trim().length === 0 || raw.trim() === '{}') {
        continue;
      }
      const displayProject = meta.projectName ?? meta.slug;
      items.push({
        id: `policy:project:${meta.slug}`,
        category: 'policy_guard',
        scope: 'project',
        title: `${displayProject} 私密硬门禁策略`,
        description: '~/.vigil/projects/ 下项目隔离托管的规则门禁',
        origin: '项目私密策略',
        targetPath: meta.rulesPath,
        displayPath: formatDisplayPath(meta.rulesPath, this.homeDir),
        status: 'active',
        removable: true,
        projectName: displayProject,
        ...(meta.repoRoot !== undefined ? { projectCwd: meta.repoRoot } : {}),
        lineCount: countLines(raw),
        preview: truncatePreview(raw),
      });
    }

    return items;
  }

  private async scanLegacyRules(manifest: VigilManifestFile): Promise<ManagedArtifactItem[]> {
    const items: ManagedArtifactItem[] = [];
    const candidates = await this.collectLegacyCandidateFiles(manifest);

    for (const candidate of candidates) {
      const content = await readOptionalTextFile(candidate.filePath);
      if (content === undefined) continue;

      const entries = extractLegacySmartFlowEntries(content);
      if (entries.length === 0) continue;

      const pathHash = hashFilePath(candidate.filePath);
      const projectCwd = candidate.scope === 'project' ? dirname(candidate.filePath) : undefined;
      const projectName =
        candidate.scope === 'project' && projectCwd !== undefined
          ? basename(projectCwd)
          : undefined;

      for (const entry of entries) {
        items.push({
          id: `legacy-rule:${pathHash}:${entry.id}`,
          category: 'legacy_rule',
          scope: candidate.scope,
          ...(candidate.sourceId !== undefined ? { sourceId: candidate.sourceId } : {}),
          title: entry.title ?? entry.id,
          description:
            candidate.scope === 'global'
              ? '散落在全局指令文件中的历史 SmartFlow 沉淀条目'
              : '散落在项目指令文件中的历史 SmartFlow 沉淀条目',
          origin: '历史沉淀（建议迁回）',
          targetPath: candidate.filePath,
          displayPath: formatDisplayPath(candidate.filePath, this.homeDir),
          status: 'legacy',
          removable: true,
          ...(projectName !== undefined ? { projectName } : {}),
          ...(projectCwd !== undefined ? { projectCwd } : {}),
          lineCount: countLines(entry.rawBlock),
          estimatedTokens: estimateMarkdownTokens(entry.rawBlock),
          preview: truncatePreview(entry.rawBlock),
        });
      }
    }

    return items;
  }

  private async scanContextPolicies(manifest: VigilManifestFile): Promise<ManagedArtifactItem[]> {
    const items: ManagedArtifactItem[] = [];

    const policyFilePath = join(this.agentPulseDir, 'context-policy.json');
    const policyRaw = await readOptionalTextFile(policyFilePath);
    if (policyRaw !== undefined && policyRaw.trim().length > 0 && policyRaw.trim() !== '{}') {
      items.push({
        id: 'context-policy:global',
        category: 'context_policy',
        scope: 'global',
        title: '上下文自动整理策略 (context-policy.json)',
        description: '~/.agentpulse/context-policy.json 全局与各 Agent 上下文整理档位配置',
        origin: '上下文自动整理',
        targetPath: policyFilePath,
        displayPath: formatDisplayPath(policyFilePath, this.homeDir),
        status: 'active',
        removable: true,
        lineCount: countLines(policyRaw),
        preview: truncatePreview(policyRaw),
      });
    }

    const ledgerPath = join(this.agentPulseDir, 'context-sync-ledger.json');
    const ledgerRaw = await readOptionalTextFile(ledgerPath);
    const ledgerEntries = new Map<
      string,
      {
        readonly configPath?: string;
        readonly keyDescription?: string;
        readonly managed?: boolean;
        readonly lastAppliedValue?: number;
        readonly lastAppliedPiOverrides?: Readonly<Record<string, number>>;
      }
    >();
    if (ledgerRaw !== undefined && ledgerRaw.trim().length > 0) {
      try {
        const parsed = JSON.parse(ledgerRaw) as {
          readonly schemaVersion?: unknown;
          readonly entries?: unknown;
        };
        if (
          parsed.schemaVersion === 1 &&
          typeof parsed.entries === 'object' &&
          parsed.entries !== null &&
          !Array.isArray(parsed.entries)
        ) {
          for (const [k, v] of Object.entries(parsed.entries as Record<string, unknown>)) {
            if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
              const rec = v as Record<string, unknown>;
              ledgerEntries.set(k, {
                ...(typeof rec.configPath === 'string' ? { configPath: rec.configPath } : {}),
                ...(typeof rec.keyDescription === 'string'
                  ? { keyDescription: rec.keyDescription }
                  : {}),
                ...(typeof rec.managed === 'boolean' ? { managed: rec.managed } : {}),
                ...(typeof rec.lastAppliedValue === 'number'
                  ? { lastAppliedValue: rec.lastAppliedValue }
                  : {}),
                ...(typeof rec.lastAppliedPiOverrides === 'object' &&
                rec.lastAppliedPiOverrides !== null &&
                !Array.isArray(rec.lastAppliedPiOverrides)
                  ? {
                      lastAppliedPiOverrides: rec.lastAppliedPiOverrides as Record<string, number>,
                    }
                  : {}),
              });
            }
          }
        }
      } catch {
        // Ignore corrupt ledger JSON during inventory scan
      }
    }

    const agentSpecs: Array<{
      readonly sourceId: 'codex' | 'claude-code' | 'pi';
      readonly title: string;
      readonly description: string;
      readonly defaultPath: string;
      readonly defaultKey: string;
    }> = [
      {
        sourceId: 'codex',
        title: 'Codex 上下文自动整理对齐',
        description: 'Vigil 写入 ~/.codex/config.toml 根表 model_auto_compact_token_limit（支持无痕还原）',
        defaultPath: join(this.codexRoot, 'config.toml'),
        defaultKey: 'model_auto_compact_token_limit',
      },
      {
        sourceId: 'claude-code',
        title: 'Claude Code 上下文自动整理对齐',
        description: 'Vigil 写入 ~/.claude/settings.json 顶层 autoCompactWindow（支持无痕还原）',
        defaultPath: join(this.claudeRoot, 'settings.json'),
        defaultKey: 'autoCompactWindow',
      },
      {
        sourceId: 'pi',
        title: 'Pi 交互式上下文整理对齐',
        description:
          'Vigil 写入 ~/.pi/agent/settings.json 模型专属 compaction.modelOverrides（支持无痕还原）',
        defaultPath: join(this.piDir, 'agent', 'settings.json'),
        defaultKey: 'compaction.modelOverrides',
      },
    ];

    for (const spec of agentSpecs) {
      const artifactId = `context-policy:${spec.sourceId}`;
      const manifestEntry = manifest.entries[artifactId];
      const ledgerEntry = ledgerEntries.get(spec.sourceId);
      const isManaged = ledgerEntry?.managed === true || manifestEntry !== undefined;
      if (!isManaged) {
        continue;
      }

      const targetPath = ledgerEntry?.configPath ?? manifestEntry?.targetPath ?? spec.defaultPath;
      const content = await readOptionalTextFile(targetPath);
      if (content === undefined) {
        continue;
      }

      // Confirm Vigil's managed key is still present on disk (or fallback to ledger record)
      let previewText = '';
      if (spec.sourceId === 'codex') {
        const val = readTomlRootIntegerKey(content, 'model_auto_compact_token_limit');
        if (val === undefined && ledgerEntry?.managed !== true) continue;
        previewText = `model_auto_compact_token_limit = ${val ?? ledgerEntry?.lastAppliedValue ?? '?'}`;
      } else if (spec.sourceId === 'claude-code') {
        const val = readJsonProperty(content, 'autoCompactWindow');
        if (val === undefined && ledgerEntry?.managed !== true) continue;
        previewText = `"autoCompactWindow": ${String(val ?? ledgerEntry?.lastAppliedValue ?? '?')}`;
      } else {
        const overrides = readJsonProperty(content, ['compaction', 'modelOverrides']);
        if (overrides === undefined && ledgerEntry?.managed !== true) continue;
        const appliedKeys = Object.keys(ledgerEntry?.lastAppliedPiOverrides ?? {});
        previewText =
          appliedKeys.length > 0
            ? `compaction.modelOverrides[${appliedKeys.join(', ')}]`
            : 'compaction.modelOverrides';
      }

      items.push({
        id: artifactId,
        category: 'context_policy',
        scope: 'global',
        sourceId: spec.sourceId,
        title: spec.title,
        description: spec.description,
        origin: '上下文自动整理',
        targetPath,
        displayPath: formatDisplayPath(targetPath, this.homeDir),
        status: 'active',
        removable: true,
        lineCount: 1,
        preview: previewText,
      });
    }

    return items;
  }

  private async reconcileManifest(
    manifest: VigilManifestFile,
    scannedIds: ReadonlySet<string>,
  ): Promise<void> {
    const knownManagedPrefixes = [
      'hook:',
      'launch-agent:',
      'fence:',
      'skill-link:',
      'managed-skill:',
      'handbook-rule:',
      'policy:',
      'legacy-rule:',
      'context-policy:',
    ];
    const staleIds = new Set<string>();

    for (const [key, entry] of Object.entries(manifest.entries)) {
      const id = entry.id || key;
      if (scannedIds.has(id)) continue;

      const isKnownManagedId = knownManagedPrefixes.some((prefix) => id.startsWith(prefix));
      if (isKnownManagedId || !existsSync(entry.targetPath)) {
        staleIds.add(key);
      }
    }

    if (staleIds.size > 0) {
      await removeManifestEntries(this.manifestPath, staleIds);
    }
  }

  // --------------------------------------------------------------------------
  // Private: Uninstall Routing & Safe Execution
  // --------------------------------------------------------------------------

  private notifyArtifactsUninstalled(
    items: readonly ManagedArtifactItem[],
    mode: ArtifactUninstallMode,
  ): void {
    if (items.length === 0 || this.options.onArtifactsUninstalled === undefined) {
      return;
    }
    try {
      this.options.onArtifactsUninstalled(items, mode);
    } catch {
      // Fail-open: never let DB reconciliation break disk uninstallation
    }
  }

  private async backupOnce(session: BackupSession, filePath: string): Promise<void> {
    const resolved = resolve(filePath);
    if (session.backedUpPaths.has(resolved)) return;
    const dir = await backupFileToVigilBackups(resolved, this.backupsDir, session.batchLabel);
    if (dir !== undefined) {
      session.backedUpPaths.add(resolved);
      session.backupDir = dir;
    }
  }

  private async uninstallByIdInternal(
    artifactId: string,
    session: BackupSession,
  ): Promise<ArtifactUninstallResult> {
    // 1. `hook:*`
    if (artifactId.startsWith('hook:')) {
      return this.uninstallHookArtifact(artifactId, session);
    }

    // 2. `launch-agent:daemon`
    if (artifactId === 'launch-agent:daemon') {
      const exists = existsSync(this.launchAgentPlistPath);
      if (!exists) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
          message: 'LaunchAgent 文件已不存在',
        };
      }
      await this.backupOnce(session, this.launchAgentPlistPath);
      if (this.options.uninstallLaunchAgent !== undefined) {
        const res = await this.options.uninstallLaunchAgent();
        if (!res.ok) {
          return {
            ok: false,
            removedIds: [],
            skippedIds: [artifactId],
            ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
            message: res.message,
          };
        }
      } else {
        await unlink(this.launchAgentPlistPath).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        });
      }
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: '已移除 LaunchAgent 自启配置',
      };
    }

    // 3. `fence:<sourceId>`
    if (artifactId.startsWith('fence:')) {
      const rawSource = artifactId.slice('fence:'.length) as ManagedAgentSourceId;
      if (!isHarnessPackSupported(rawSource)) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `不支持的效率围栏来源：${rawSource}`,
        };
      }
      const spec = this.fenceTargetSpecs().find((item) => item.sourceId === rawSource);
      if (spec === undefined) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `未找到效率围栏目标路径：${artifactId}`,
        };
      }
      await this.backupOnce(session, spec.targetPath);
      if (rawSource === 'claude-code') {
        await this.backupOnce(session, this.claudeStandaloneEfficiencyPath());
      }

      if (this.options.uninstallEfficiencyFence !== undefined) {
        const res = await this.options.uninstallEfficiencyFence(rawSource);
        if (!res.ok) {
          return {
            ok: false,
            removedIds: [],
            skippedIds: [artifactId],
            ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
            message: res.message,
          };
        }
      } else {
        const existing = await readOptionalTextFile(spec.targetPath);
        if (existing !== undefined) {
          const next = removeManagedFence(existing);
          if (next !== undefined && next !== existing) {
            await removeOrWritePreservingSymlink(spec.targetPath, next, { removeIfEmpty: true });
          }
        }
        if (rawSource === 'claude-code') {
          const standalonePath = this.claudeStandaloneEfficiencyPath();
          if (existsSync(standalonePath)) {
            await removeOrWritePreservingSymlink(standalonePath, '', { removeIfEmpty: true });
          }
        }
      }

      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: `已无痕剥离 ${rawSource} 效率围栏`,
      };
    }

    // 4. `skill-link:<hostId>`
    if (artifactId.startsWith('skill-link:')) {
      const hostId = artifactId.slice('skill-link:'.length);
      const links = await this.handbookStore.inspectSkillSymlinks();
      const target = links.find((l) => l.hostId === hostId && l.linked);
      if (target === undefined) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
          message: `Skill 软链接 ${hostId} 未挂载`,
        };
      }
      try {
        const info = await lstat(target.linkPath);
        if (info.isSymbolicLink() || info.isFile()) {
          await unlink(target.linkPath);
        } else {
          return {
            ok: false,
            removedIds: [],
            skippedIds: [artifactId],
            message: `拒绝删除非软链接目录：${target.linkPath}`,
          };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: `已移除 ${hostId} 的 vigil-handbook Skill 软链接`,
      };
    }

    // 4b. `managed-skill:<slug>`
    if (artifactId.startsWith('managed-skill:')) {
      const slug = artifactId.slice('managed-skill:'.length);
      if (
        slug.length === 0 ||
        slug.includes('/') ||
        slug.includes('\\') ||
        slug.includes('..') ||
        !/^[a-z0-9][a-z0-9_-]*$/u.test(slug)
      ) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `非法的托管脚本 Skill 标识：${artifactId}`,
        };
      }
      const skillDir = vigilManagedSkillDir(slug, this.pathOpts);
      const skillMdPath = vigilManagedSkillMdPath(slug, this.pathOpts);
      const scriptPath = vigilManagedSkillScriptPath(slug, this.pathOpts);
      if (!existsSync(skillDir) && !existsSync(skillMdPath) && !existsSync(scriptPath)) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
          message: `可执行脚本 Skill 不存在：${slug}`,
        };
      }
      await this.backupOnce(session, skillMdPath);
      await this.backupOnce(session, scriptPath);
      removeExecutableSkill(slug, this.pathOpts);
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: `已无痕卸载可执行脚本 Skill (${slug})`,
      };
    }

    // 5. `handbook-rule:<ruleId>`
    if (artifactId.startsWith('handbook-rule:')) {
      const ruleId = artifactId.slice('handbook-rule:'.length);
      const res = await this.handbookStore.removeRule(ruleId);
      if (!res.removed) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `未找到托管手册规则：${ruleId}`,
        };
      }
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        message: `已删除托管手册规则 ${ruleId}`,
      };
    }

    // 6. `policy:global` / `policy:project:<slug>`
    if (artifactId === 'policy:global') {
      const policyPath = join(this.agentPulseDir, 'rules.json');
      if (!existsSync(policyPath)) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          message: '全局硬门禁策略文件不存在',
        };
      }
      await this.backupOnce(session, policyPath);
      await unlink(policyPath).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      });
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: '已移除全局硬门禁策略 (~/.agentpulse/rules.json)',
      };
    }

    if (artifactId.startsWith('policy:project:')) {
      const slug = artifactId.slice('policy:project:'.length);
      if (slug.length === 0 || slug.includes('/') || slug.includes('\\') || slug.includes('..')) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `非法的项目策略标识：${artifactId}`,
        };
      }
      const policyPath = join(this.projectsDir, slug, 'rules.json');
      if (!existsSync(policyPath)) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          message: `项目策略文件不存在：${slug}`,
        };
      }
      await this.backupOnce(session, policyPath);
      await unlink(policyPath).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      });
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: `已移除项目私密策略 (${slug})`,
      };
    }

    // 7. `legacy-rule:<pathHash>:<entryId>`
    if (artifactId.startsWith('legacy-rule:')) {
      const rest = artifactId.slice('legacy-rule:'.length);
      const colonIdx = rest.indexOf(':');
      if (colonIdx <= 0 || colonIdx === rest.length - 1) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `非法的历史规则标识：${artifactId}`,
        };
      }
      const pathHash = rest.slice(0, colonIdx);
      const entryId = rest.slice(colonIdx + 1);
      const targetPath = await this.resolveLegacyPathByHash(pathHash);
      if (targetPath === undefined) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `未定位到历史规则所属文件：${artifactId}`,
        };
      }
      const content = await readOptionalTextFile(targetPath);
      if (content === undefined) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          message: '历史规则所属文件已不存在',
        };
      }

      await this.backupOnce(session, targetPath);
      const removal = removeLegacySmartFlowEntries(content, new Set([entryId]));
      if (removal.removedIds.length === 0) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
          message: `文件中未找到历史条目 ${entryId}`,
        };
      }

      await removeOrWritePreservingSymlink(targetPath, removal.content, { removeIfEmpty: true });
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: `已精准剥离历史沉淀条目 ${entryId}`,
      };
    }

    // 8. `context-policy:*`
    if (artifactId === 'context-policy:global') {
      const policyPath = join(this.agentPulseDir, 'context-policy.json');
      if (!existsSync(policyPath)) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          message: '全局上下文整理策略文件已不存在',
        };
      }
      await this.backupOnce(session, policyPath);
      await unlink(policyPath).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      });
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: '已移除全局上下文整理策略 (~/.agentpulse/context-policy.json)',
      };
    }

    if (artifactId.startsWith('context-policy:')) {
      const rawSource = artifactId.slice('context-policy:'.length) as ManagedAgentSourceId;
      if (rawSource !== 'codex' && rawSource !== 'claude-code' && rawSource !== 'pi') {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: `不支持的上下文策略来源：${rawSource}`,
        };
      }
      const targetPath =
        rawSource === 'codex'
          ? join(this.codexRoot, 'config.toml')
          : rawSource === 'claude-code'
            ? join(this.claudeRoot, 'settings.json')
            : join(this.piDir, 'agent', 'settings.json');
      await this.backupOnce(session, targetPath);

      if (this.options.rollbackContextPolicyAgent !== undefined) {
        const res = await this.options.rollbackContextPolicyAgent(rawSource);
        if (!res.ok) {
          return {
            ok: false,
            removedIds: [],
            skippedIds: [artifactId],
            ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
            message: res.message,
          };
        }
      } else {
        const probe = new FsHarnessWindowProbe({
          homeDir: this.homeDir,
          codexRoot: this.codexRoot,
          claudeRoot: this.claudeRoot,
          piDir: this.piDir,
          ...(this.options.env === undefined ? {} : { env: this.options.env }),
        });
        const sync = new FsAgentContextSync({
          homeDir: this.homeDir,
          vigilRoot: this.vigilRoot,
          codexRoot: this.codexRoot,
          claudeRoot: this.claudeRoot,
          piDir: this.piDir,
          ...(this.options.env === undefined ? {} : { env: this.options.env }),
          probe,
        });
        const res = await sync.resetAgentToBackup(rawSource);
        if (!res.ok) {
          return {
            ok: false,
            removedIds: [],
            skippedIds: [artifactId],
            ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
            message: res.message ?? `还原 ${rawSource} 原生上下文配置失败`,
          };
        }
      }

      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: `已无痕还原 ${rawSource} 原生上下文整理配置`,
      };
    }

    return {
      ok: false,
      removedIds: [],
      skippedIds: [artifactId],
      message: `未知的托管产出物 ID：${artifactId}`,
    };
  }

  private async uninstallHookArtifact(
    artifactId: string,
    session: BackupSession,
  ): Promise<ArtifactUninstallResult> {
    if (artifactId === 'hook:pi-beacon') {
      const beaconPath = this.piBeaconPath();
      if (!existsSync(beaconPath)) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          message: 'Pi 心跳扩展已不存在',
        };
      }
      await this.backupOnce(session, beaconPath);
      if (this.options.uninstallPiBeacon !== undefined) {
        const res = await this.options.uninstallPiBeacon();
        if (!res.ok) {
          return {
            ok: false,
            removedIds: [],
            skippedIds: [artifactId],
            ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
            message: res.message,
          };
        }
      } else {
        await unlink(beaconPath).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        });
      }
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: '已移除 Pi 心跳扩展',
      };
    }

    if (artifactId === 'hook:codex-rules') {
      const rulesPath = this.codexRulesPath();
      const raw = await readOptionalTextFile(rulesPath);
      if (raw === undefined) {
        await removeManifestEntry(this.manifestPath, artifactId);
        return {
          ok: true,
          removedIds: [],
          skippedIds: [artifactId],
          message: 'Codex vigil.rules 已不存在',
        };
      }
      if (!raw.includes('# vigil-managed:')) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          message: 'vigil.rules 缺少 # vigil-managed: 标识，已跳过删除以保护手写规则',
        };
      }
      await this.backupOnce(session, rulesPath);
      await unlink(rulesPath).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      });
      await removeManifestEntry(this.manifestPath, artifactId);
      return {
        ok: true,
        removedIds: [artifactId],
        skippedIds: [],
        ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
        message: '已移除 Vigil 托管的 Codex vigil.rules',
      };
    }

    const spec = this.hookTargetSpecs().find((item) => item.id === artifactId);
    if (spec === undefined) {
      return {
        ok: false,
        removedIds: [],
        skippedIds: [artifactId],
        message: `未知的 Hook ID：${artifactId}`,
      };
    }

    await this.backupOnce(session, spec.path);

    if (this.options.uninstallHook !== undefined) {
      let hookOptions: { readonly rollbackFeaturesHooks?: boolean } | undefined;
      if (spec.sourceId === 'codex') {
        const manifest = await readManifest(this.manifestPath);
        const rollback =
          manifest.entries['hook:codex']?.preExistingState?.['featuresHooksWasEnabled'] === false;
        hookOptions = { rollbackFeaturesHooks: rollback };
      }
      const res = await this.options.uninstallHook(spec.sourceId, hookOptions);
      if (!res.ok) {
        return {
          ok: false,
          removedIds: [],
          skippedIds: [artifactId],
          ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
          message: res.message,
        };
      }
    } else {
      await this.uninstallHookFallback(spec);
    }

    await removeManifestEntry(this.manifestPath, artifactId);
    return {
      ok: true,
      removedIds: [artifactId],
      skippedIds: [],
      ...(session.backupDir !== undefined ? { backupDir: session.backupDir } : {}),
      message: `已无痕卸载 ${spec.sourceId} Hook`,
    };
  }

  private async uninstallHookFallback(spec: HookTargetSpec): Promise<void> {
    const raw = await readOptionalTextFile(spec.path);
    if (raw === undefined || raw.trim().length === 0) return;

    const parsed = tryParseJsoncObject(raw);
    if (parsed === undefined) return;

    if (spec.kind === 'agy') {
      if (!('agent-pulse' in parsed)) return;
      const nextObj: Record<string, unknown> = { ...parsed };
      delete nextObj['agent-pulse'];
      await writeTextFilePreservingSymlink(spec.path, `${JSON.stringify(nextObj, null, 2)}\n`);
      return;
    }

    const hooksMap = asRecord(parsed.hooks);
    if (hooksMap === undefined) return;
    const { nextHooks, changed } = stripMarkersFromHooksMap(hooksMap, spec.markers);
    if (!changed) return;

    const nextObj: Record<string, unknown> = { ...parsed };
    if (Object.keys(nextHooks).length === 0) {
      if (spec.id === 'hook:copilot') {
        await removeOrWritePreservingSymlink(spec.path, '', { removeIfEmpty: true });
        return;
      }
      delete nextObj.hooks;
    } else {
      nextObj.hooks = nextHooks;
    }
    await writeTextFilePreservingSymlink(spec.path, `${JSON.stringify(nextObj, null, 2)}\n`);
  }

  private async upgradeFenceLocally(
    sourceId: HarnessPackSourceId,
    targetPath: string,
    existingContent: string,
    playbooks: readonly HarnessPlaybookId[],
  ): Promise<void> {
    if (playbooks.length === 0) {
      const removed = removeManagedFence(existingContent);
      if (removed !== undefined && removed !== existingContent) {
        await removeOrWritePreservingSymlink(targetPath, removed, { removeIfEmpty: true });
      }
      if (sourceId === 'claude-code') {
        const standalonePath = this.claudeStandaloneEfficiencyPath();
        if (existsSync(standalonePath)) {
          await removeOrWritePreservingSymlink(standalonePath, '', { removeIfEmpty: true });
        }
      }
      return;
    }

    let block: string;
    if (sourceId === 'claude-code') {
      const standalonePath = this.claudeStandaloneEfficiencyPath();
      await writeTextFilePreservingSymlink(
        standalonePath,
        buildClaudeStandaloneEfficiencyFile(playbooks),
      );
      const importRef =
        this.options.vigilRoot !== undefined || this.options.homeDir !== undefined
          ? standalonePath
          : '~/.vigil/agents/claude-code.md';
      block = buildVigilManagedFenceBlock({
        sourceId,
        enabledPlaybooks: playbooks,
        importPath: importRef,
      });
    } else {
      block = buildVigilManagedFenceBlock({
        sourceId,
        enabledPlaybooks: playbooks,
      });
    }

    const nextContent = upsertManagedFence(existingContent, block);
    if (nextContent !== existingContent) {
      await writeTextFilePreservingSymlink(targetPath, nextContent);
    }
  }

  private async resolveLegacyPathByHash(pathHash: string): Promise<string | undefined> {
    const cached = this.legacyPathByHash.get(pathHash);
    if (cached !== undefined) return cached;
    const manifest = await readManifest(this.manifestPath);
    await this.collectLegacyCandidateFiles(manifest);
    return this.legacyPathByHash.get(pathHash);
  }

  private async purgeLocalDataSafely(): Promise<void> {
    const safeTargetsInVigilRoot = [
      this.handbookDir,
      this.skillsDir,
      this.projectsDir,
      this.agentsDir,
      this.manifestPath,
      join(this.vigilRoot, 'retrospectives'),
      join(this.vigilRoot, 'distill-policy.json'),
      join(this.vigilRoot, 'guard-state'),
      join(this.agentPulseDir, 'retrospectives'),
      join(this.agentPulseDir, 'distill-policy.json'),
      join(this.agentPulseDir, 'guard-state'),
    ];
    for (const target of safeTargetsInVigilRoot) {
      if (isPathInside(target, this.vigilRoot) || isPathInside(target, this.homeDir)) {
        await rm(target, { recursive: true, force: true });
      }
    }

    const safeFilesInHome = [
      join(this.agentPulseDir, 'rules.json'),
      join(this.agentPulseDir, 'context-policy.json'),
      join(this.agentPulseDir, 'context-sync-ledger.json'),
      join(this.agentPulseDir, 'auto-compact-state.json'),
      join(this.agentPulseDir, 'runtime-sessions.json'),
      join(this.agentPulseDir, 'l2-cache.json'),
      join(this.agentPulseDir, 'usage-ledger.jsonl'),
      join(this.smartflowDir, 'trace.db'),
      join(this.smartflowDir, 'trace.db-wal'),
      join(this.smartflowDir, 'trace.db-shm'),
    ];
    for (const target of safeFilesInHome) {
      if (isPathInside(target, this.homeDir)) {
        await rm(target, { force: true });
      }
    }
  }
}

export { HARNESS_PACK_SUPPORTED_SOURCES };
