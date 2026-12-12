// ============================================================================
// Reversible Per-Harness Efficacy Pack（阶段清单锚定 + 文件互斥并行子任务约定）
//
// 设计红线：
// 1. 严格围栏化：仅管理 `<!-- vigil-managed:start ... -->` ... `<!-- vigil-managed:end -->`
//    （及兼容迁移旧 `<!-- vigil-harness-pack:start -->` ... `<!-- vigil-harness-pack:end -->`）
//    区间内容；安装幂等、卸载无痕，绝不破坏用户既有全局规则或注释。
// 2. 软链接穿透与零空文件残留：通过 `writeTextFilePreservingSymlink` /
//    `removeOrWritePreservingSymlink` 原子操作，保护 dotfiles 软链接并在卸载净空后清理普通空文件。
// 3. Claude Code 默认 `@import` 隔离：规则正文写入 `~/.vigil/agents/claude-code.md`，
//    `~/.claude/CLAUDE.md` 仅写入 3 行 `@~/.vigil/agents/claude-code.md` 围栏。
// ============================================================================

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  findManagedFenceSpan,
  isManagedFencePinnedToTop,
  parsePlaybooksFromFenceContent,
  promoteManagedFenceToTop,
  removeManagedFence,
  upsertManagedFence,
} from '../domain/fence-codec.js';
import {
  ALL_HARNESS_PLAYBOOK_IDS,
  HARNESS_PACK_END,
  HARNESS_PACK_START,
  HARNESS_PACK_SUPPORTED_SOURCES,
  HARNESS_PACK_VERSION,
  HARNESS_PLAYBOOK_CATALOG,
  LEGACY_HARNESS_PACK_END,
  LEGACY_HARNESS_PACK_START,
  VIGIL_MANAGED_END,
  VIGIL_MANAGED_START,
  buildClaudeStandaloneEfficiencyFile,
  buildHarnessPackBlock,
  buildHarnessPlaybookRuleLine,
  buildVigilManagedFenceBlock,
  formatHarnessPackVersion,
  harnessPackDisplayPath,
  isHarnessPackSupported,
  normalizeHarnessPlaybooks,
  type BuildVigilManagedFenceOptions,
  type HarnessPackSourceId,
  type HarnessPlaybookMeta,
} from '../domain/harness-playbooks.js';
import type { HarnessPlaybookId, ManagedAgentSourceId } from '../domain/types.js';
import {
  readOptionalTextFile,
  removeOrWritePreservingSymlink,
  writeTextFilePreservingSymlink,
} from './config-file-editor.js';

export {
  ALL_HARNESS_PLAYBOOK_IDS,
  HARNESS_PACK_END,
  HARNESS_PACK_START,
  HARNESS_PACK_SUPPORTED_SOURCES,
  HARNESS_PACK_VERSION,
  HARNESS_PLAYBOOK_CATALOG,
  LEGACY_HARNESS_PACK_END,
  LEGACY_HARNESS_PACK_START,
  VIGIL_MANAGED_END,
  VIGIL_MANAGED_START,
  buildClaudeStandaloneEfficiencyFile,
  buildHarnessPackBlock,
  buildHarnessPlaybookRuleLine,
  buildVigilManagedFenceBlock,
  formatHarnessPackVersion,
  harnessPackDisplayPath,
  isHarnessPackSupported,
  normalizeHarnessPlaybooks,
  type BuildVigilManagedFenceOptions,
  type HarnessPackSourceId,
  type HarnessPlaybookMeta,
};

export interface HarnessPackPathOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly geminiConfigDir?: string;
  readonly claudeRoot?: string;
  readonly codexRoot?: string;
  readonly workBuddyRoot?: string;
  readonly piDir?: string;
  readonly dshRoot?: string;
  readonly copilotRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface InstallHarnessPackOptions extends HarnessPackPathOptions {
  readonly sourceId: ManagedAgentSourceId;
  readonly targetPath?: string;
  readonly uninstall?: boolean;
  readonly useClaudeImport?: boolean;
  readonly standaloneEfficiencyPath?: string;
  readonly handbookPointerPath?: string;
}

export interface InstallHarnessPackResult {
  readonly targetPath: string;
  readonly displayPath: string;
  readonly packVersion: string;
  readonly installed: boolean;
  readonly changed: boolean;
}

export interface SetHarnessPlaybookOptions extends HarnessPackPathOptions {
  readonly sourceId: ManagedAgentSourceId;
  readonly playbookId: HarnessPlaybookId;
  readonly enabled: boolean;
  readonly targetPath?: string;
  readonly useClaudeImport?: boolean;
  readonly standaloneEfficiencyPath?: string;
  readonly handbookPointerPath?: string;
}

export interface SetHarnessPlaybookResult extends InstallHarnessPackResult {
  readonly enabledPlaybooks: readonly HarnessPlaybookId[];
}

function resolveEnvOverride(
  env: NodeJS.ProcessEnv | undefined,
  key: string,
  allowProcessEnv: boolean,
): string | undefined {
  const source = env ?? (allowProcessEnv ? process.env : undefined);
  const raw = source?.[key]?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

export function defaultHarnessPackTargetPath(
  sourceId: HarnessPackSourceId,
  options: HarnessPackPathOptions = {},
): string {
  const homeDir = options.homeDir ?? homedir();
  const allowProcessEnv = options.homeDir === undefined;

  switch (sourceId) {
    case 'antigravity': {
      const root = options.geminiConfigDir ?? join(homeDir, '.gemini', 'config');
      return join(root, 'AGENTS.md');
    }
    case 'claude-code': {
      const root =
        options.claudeRoot ??
        resolveEnvOverride(options.env, 'CLAUDE_CONFIG_DIR', allowProcessEnv) ??
        join(homeDir, '.claude');
      return join(root, 'CLAUDE.md');
    }
    case 'codex': {
      const root =
        options.codexRoot ??
        resolveEnvOverride(options.env, 'CODEX_HOME', allowProcessEnv) ??
        join(homeDir, '.codex');
      return join(root, 'AGENTS.md');
    }
    case 'workbuddy': {
      const root =
        options.workBuddyRoot ??
        resolveEnvOverride(options.env, 'WORKBUDDY_HOME', allowProcessEnv) ??
        join(homeDir, '.workbuddy');
      return join(root, 'AGENTS.md');
    }
    case 'pi': {
      const root = options.piDir ?? join(homeDir, '.pi');
      return join(root, 'agent', 'AGENTS.md');
    }
    case 'dsh': {
      const root =
        options.dshRoot ??
        resolveEnvOverride(options.env, 'DSH_HOME', allowProcessEnv) ??
        join(homeDir, '.dsh');
      return join(root, 'AGENTS.md');
    }
    case 'copilot': {
      const root =
        options.copilotRoot ??
        resolveEnvOverride(options.env, 'COPILOT_HOME', allowProcessEnv) ??
        join(homeDir, '.copilot');
      return join(root, 'copilot-instructions.md');
    }
  }
}

export function defaultClaudeStandaloneEfficiencyPath(
  options: HarnessPackPathOptions = {},
): string {
  const homeDir = options.homeDir ?? homedir();
  const allowProcessEnv = options.homeDir === undefined;
  const vigilRoot =
    options.vigilRoot ??
    resolveEnvOverride(options.env, 'VIGIL_HOME', allowProcessEnv) ??
    join(homeDir, '.vigil');
  return join(vigilRoot, 'agents', 'claude-code.md');
}

function shouldUseClaudeImport(options: {
  readonly sourceId: HarnessPackSourceId;
  readonly targetPath?: string;
  readonly useClaudeImport?: boolean;
}): boolean {
  if (options.sourceId !== 'claude-code') return false;
  if (options.useClaudeImport !== undefined) return options.useClaudeImport;
  return options.targetPath === undefined;
}

function resolveClaudeImportRef(options: {
  readonly vigilRoot?: string;
  readonly standaloneEfficiencyPath?: string;
}): string {
  if (options.standaloneEfficiencyPath !== undefined) {
    return options.standaloneEfficiencyPath;
  }
  if (options.vigilRoot !== undefined) {
    return join(options.vigilRoot, 'agents', 'claude-code.md');
  }
  return '~/.vigil/agents/claude-code.md';
}

export function readInstalledHarnessPlaybooksSync(
  targetPath: string,
): readonly HarnessPlaybookId[] {
  try {
    const content = readFileSync(targetPath, 'utf8');
    return parsePlaybooksFromFenceContent(content);
  } catch {
    return [];
  }
}

export function isHarnessPackInstalledSync(targetPath: string): boolean {
  try {
    const content = readFileSync(targetPath, 'utf8');
    return findManagedFenceSpan(content) !== undefined;
  } catch {
    return false;
  }
}

export function isHarnessPackPinnedToTopSync(targetPath: string): boolean {
  try {
    const content = readFileSync(targetPath, 'utf8');
    return isManagedFencePinnedToTop(content);
  } catch {
    return false;
  }
}

async function uninstallBlockFromFile(params: {
  readonly targetPath: string;
  readonly displayPath: string;
  readonly existing: string | undefined;
  readonly standalonePath?: string;
}): Promise<InstallHarnessPackResult> {
  const { targetPath, displayPath, existing, standalonePath } = params;
  let changed = false;

  if (existing !== undefined) {
    const nextContent = removeManagedFence(existing);
    if (nextContent !== undefined && nextContent !== existing) {
      await removeOrWritePreservingSymlink(targetPath, nextContent, { removeIfEmpty: true });
      changed = true;
    }
  }

  if (standalonePath !== undefined) {
    const existingStandalone = await readOptionalTextFile(standalonePath);
    if (existingStandalone !== undefined) {
      await removeOrWritePreservingSymlink(standalonePath, '', { removeIfEmpty: true });
      changed = true;
    }
  }

  return {
    targetPath,
    displayPath,
    packVersion: formatHarnessPackVersion([]),
    installed: false,
    changed,
  };
}

async function installBlockToFile(params: {
  readonly targetPath: string;
  readonly displayPath: string;
  readonly packVersion: string;
  readonly existing: string | undefined;
  readonly block: string;
  readonly standalonePath?: string;
  readonly standaloneContent?: string;
}): Promise<InstallHarnessPackResult> {
  const {
    targetPath,
    displayPath,
    packVersion,
    existing,
    block,
    standalonePath,
    standaloneContent,
  } = params;

  let changed = false;

  if (standalonePath !== undefined && standaloneContent !== undefined) {
    const existingStandalone = await readOptionalTextFile(standalonePath);
    if (existingStandalone !== standaloneContent) {
      await writeTextFilePreservingSymlink(standalonePath, standaloneContent);
      changed = true;
    }
  }

  const nextContent = upsertManagedFence(existing, block);
  if (nextContent !== existing) {
    await writeTextFilePreservingSymlink(targetPath, nextContent);
    changed = true;
  }

  return {
    targetPath,
    displayPath,
    packVersion,
    installed: true,
    changed,
  };
}

export async function installHarnessPack(
  options: InstallHarnessPackOptions,
): Promise<InstallHarnessPackResult> {
  if (!isHarnessPackSupported(options.sourceId)) {
    throw new Error(`${options.sourceId} 暂不支持 Harness Efficacy Pack`);
  }

  const sourceId = options.sourceId;
  const targetPath = options.targetPath ?? defaultHarnessPackTargetPath(sourceId, options);
  const displayPath = harnessPackDisplayPath(sourceId) ?? targetPath;
  const existing = await readOptionalTextFile(targetPath);
  const useImport = shouldUseClaudeImport({
    sourceId,
    ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
    ...(options.useClaudeImport === undefined ? {} : { useClaudeImport: options.useClaudeImport }),
  });
  const standalonePath = useImport
    ? (options.standaloneEfficiencyPath ?? defaultClaudeStandaloneEfficiencyPath(options))
    : undefined;

  if (options.uninstall === true) {
    return uninstallBlockFromFile({
      targetPath,
      displayPath,
      existing,
      ...(standalonePath === undefined ? {} : { standalonePath }),
    });
  }

  const enabledPlaybooks = [...ALL_HARNESS_PLAYBOOK_IDS];
  const packVersion = formatHarnessPackVersion(enabledPlaybooks);
  const block = buildVigilManagedFenceBlock({
    sourceId,
    enabledPlaybooks,
    ...(useImport ? { importPath: resolveClaudeImportRef(options) } : {}),
    ...(options.handbookPointerPath === undefined
      ? {}
      : { handbookPointerPath: options.handbookPointerPath }),
  });
  const standaloneContent = useImport
    ? buildClaudeStandaloneEfficiencyFile(enabledPlaybooks)
    : undefined;

  return installBlockToFile({
    targetPath,
    displayPath,
    packVersion,
    existing,
    block,
    ...(standalonePath === undefined ? {} : { standalonePath }),
    ...(standaloneContent === undefined ? {} : { standaloneContent }),
  });
}

export async function setHarnessPlaybookEnabled(
  options: SetHarnessPlaybookOptions,
): Promise<SetHarnessPlaybookResult> {
  if (!isHarnessPackSupported(options.sourceId)) {
    throw new Error(`${options.sourceId} 暂不支持 Harness Efficacy Pack`);
  }
  if (!ALL_HARNESS_PLAYBOOK_IDS.includes(options.playbookId)) {
    throw new Error(`未知策略 ID：${String(options.playbookId)}`);
  }

  const sourceId = options.sourceId;
  const targetPath = options.targetPath ?? defaultHarnessPackTargetPath(sourceId, options);
  const displayPath = harnessPackDisplayPath(sourceId) ?? targetPath;
  const existing = await readOptionalTextFile(targetPath);
  const useImport = shouldUseClaudeImport({
    sourceId,
    ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
    ...(options.useClaudeImport === undefined ? {} : { useClaudeImport: options.useClaudeImport }),
  });
  const standalonePath = useImport
    ? (options.standaloneEfficiencyPath ?? defaultClaudeStandaloneEfficiencyPath(options))
    : undefined;

  const currentPlaybooks =
    existing === undefined ? [] : parsePlaybooksFromFenceContent(existing);
  const nextSet = new Set<HarnessPlaybookId>(currentPlaybooks);
  if (options.enabled) {
    nextSet.add(options.playbookId);
  } else {
    nextSet.delete(options.playbookId);
  }
  const nextPlaybooks = normalizeHarnessPlaybooks([...nextSet]);

  if (nextPlaybooks.length === 0) {
    const res = await uninstallBlockFromFile({
      targetPath,
      displayPath,
      existing,
      ...(standalonePath === undefined ? {} : { standalonePath }),
    });
    return {
      ...res,
      enabledPlaybooks: [],
    };
  }

  const packVersion = formatHarnessPackVersion(nextPlaybooks);
  const block = buildVigilManagedFenceBlock({
    sourceId,
    enabledPlaybooks: nextPlaybooks,
    ...(useImport ? { importPath: resolveClaudeImportRef(options) } : {}),
    ...(options.handbookPointerPath === undefined
      ? {}
      : { handbookPointerPath: options.handbookPointerPath }),
  });
  const standaloneContent = useImport
    ? buildClaudeStandaloneEfficiencyFile(nextPlaybooks)
    : undefined;

  const res = await installBlockToFile({
    targetPath,
    displayPath,
    packVersion,
    existing,
    block,
    ...(standalonePath === undefined ? {} : { standalonePath }),
    ...(standaloneContent === undefined ? {} : { standaloneContent }),
  });
  return {
    ...res,
    enabledPlaybooks: nextPlaybooks,
  };
}

export async function promoteHarnessPackToTop(
  options: {
    readonly sourceId: ManagedAgentSourceId;
    readonly targetPath?: string;
  } & HarnessPackPathOptions,
): Promise<SetHarnessPlaybookResult> {
  if (!isHarnessPackSupported(options.sourceId)) {
    throw new Error(`${options.sourceId} 暂不支持 Harness Efficacy Pack`);
  }

  const sourceId = options.sourceId;
  const targetPath = options.targetPath ?? defaultHarnessPackTargetPath(sourceId, options);
  const displayPath = harnessPackDisplayPath(sourceId) ?? targetPath;
  const existing = await readOptionalTextFile(targetPath);

  if (existing === undefined || findManagedFenceSpan(existing) === undefined) {
    return {
      targetPath,
      displayPath,
      packVersion: formatHarnessPackVersion([]),
      installed: false,
      changed: false,
      enabledPlaybooks: [],
    };
  }

  const nextContent = promoteManagedFenceToTop(existing);
  const changed = nextContent !== existing;
  if (changed) {
    await writeTextFilePreservingSymlink(targetPath, nextContent);
  }

  const enabledPlaybooks = parsePlaybooksFromFenceContent(nextContent);
  return {
    targetPath,
    displayPath,
    packVersion: formatHarnessPackVersion(enabledPlaybooks),
    installed: true,
    changed,
    enabledPlaybooks,
  };
}
