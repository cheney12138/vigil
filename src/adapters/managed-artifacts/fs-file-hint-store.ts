// ============================================================================
// FsFileHintStore — 项目级「文件触达实时递纸条」持久化存储
//
// 存储位置：~/.vigil/projects/<slug>/file-hints.json
// 约束：
// - 所有读盘严格 fail-open（路径为空、文件缺失、JSON 损坏均安全返回空列表/false/undefined）
// - 所有写盘复用 writeTextFilePreservingSymlinkSync 实现原子写
// ============================================================================

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  normalizeHintRelativePath,
  type FileHintCategory,
  type ProjectFileHintRule,
  type ProjectFileHintStoreDocument,
} from '../../domain/distillation/index.js';
import { writeTextFilePreservingSymlinkSync } from './fs-handbook-store.js';
import {
  resolveCanonicalProjectRootSync,
  vigilProjectFileHintsPath,
  vigilProjectsDir,
  type VigilPathOptions,
} from './paths.js';

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeCategory(value: unknown): FileHintCategory {
  if (
    value === 'troubleshooting_playbook' ||
    value === 'engineering_redline' ||
    value === 'handbook_rule'
  ) {
    return value;
  }
  return 'handbook_rule';
}

function normalizeRuleFiles(rawFiles: unknown): string[] {
  if (!Array.isArray(rawFiles)) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of rawFiles) {
    if (typeof item !== 'string') continue;
    const norm = normalizeHintRelativePath(item);
    if (norm.length > 0 && !seen.has(norm)) {
      seen.add(norm);
      normalized.push(norm);
    }
  }
  return normalized;
}

function parseValidFileHintRule(raw: unknown): ProjectFileHintRule | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const id = nonEmptyTrimmed(rec['id']);
  const assetId = nonEmptyTrimmed(rec['assetId']);
  const title = nonEmptyTrimmed(rec['title']);
  const reminder = nonEmptyTrimmed(rec['reminder']);
  const files = normalizeRuleFiles(rec['files']);

  if (
    id === undefined ||
    assetId === undefined ||
    title === undefined ||
    reminder === undefined ||
    files.length === 0
  ) {
    return undefined;
  }

  const antiPattern = nonEmptyTrimmed(rec['antiPattern']);
  const enabled = typeof rec['enabled'] === 'boolean' ? rec['enabled'] : true;
  const createdAt =
    typeof rec['createdAt'] === 'number' && Number.isFinite(rec['createdAt'])
      ? rec['createdAt']
      : 0;
  const updatedAt =
    typeof rec['updatedAt'] === 'number' && Number.isFinite(rec['updatedAt'])
      ? rec['updatedAt']
      : createdAt;

  return {
    id,
    assetId,
    title,
    category: normalizeCategory(rec['category']),
    files,
    reminder,
    ...(antiPattern !== undefined ? { antiPattern } : {}),
    enabled,
    createdAt,
    updatedAt,
  };
}

function readFileHintsFromFileSync(filePath: string): ProjectFileHintRule[] {
  if (!existsSync(filePath)) {
    return [];
  }
  try {
    const rawText = readFileSync(filePath, 'utf8').trim();
    if (rawText.length === 0) {
      return [];
    }
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [];
    }
    const doc = parsed as Record<string, unknown>;
    if (doc['version'] !== 1 || !Array.isArray(doc['rules'])) {
      return [];
    }

    const rules: ProjectFileHintRule[] = [];
    for (const entry of doc['rules']) {
      const valid = parseValidFileHintRule(entry);
      if (valid !== undefined) {
        rules.push(valid);
      }
    }
    return rules;
  } catch {
    return [];
  }
}

function writeFileHintsDocumentSync(
  filePath: string,
  rules: readonly ProjectFileHintRule[],
): void {
  const doc: ProjectFileHintStoreDocument = {
    version: 1,
    rules,
  };
  writeTextFilePreservingSymlinkSync(filePath, `${JSON.stringify(doc, null, 2)}\n`);
}

function removeFromHintFileSync(filePath: string, cleanAssetId: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }
  const existing = readFileHintsFromFileSync(filePath);
  if (existing.length === 0) {
    return false;
  }
  const nextRules = existing.filter(
    (rule) => rule.id !== cleanAssetId && rule.assetId !== cleanAssetId,
  );
  if (nextRules.length === existing.length) {
    return false;
  }
  writeFileHintsDocumentSync(filePath, nextRules);
  return true;
}

/**
 * 读取指定项目的文件触达提醒规则（严格 fail-open）。
 */
export function readProjectFileHintsSync(
  cwd: string | undefined,
  options?: VigilPathOptions,
): readonly ProjectFileHintRule[] {
  const cleanCwd = nonEmptyTrimmed(cwd);
  if (cleanCwd === undefined) {
    return [];
  }
  try {
    const canonicalRoot = resolveCanonicalProjectRootSync(cleanCwd);
    const filePath = vigilProjectFileHintsPath(canonicalRoot, options);
    return readFileHintsFromFileSync(filePath);
  } catch {
    return [];
  }
}

/**
 * 新增或原地更新项目文件触达提醒规则（原子写盘）。
 * 若规范化后的 files 为空或关键字段缺失，直接返回目标路径而不写入空规则。
 */
export function upsertProjectFileHintSync(
  cwd: string,
  rule: ProjectFileHintRule,
  options?: VigilPathOptions,
): string {
  const canonicalRoot = resolveCanonicalProjectRootSync(cwd);
  const targetPath = vigilProjectFileHintsPath(canonicalRoot, options);
  const normalizedFiles = normalizeRuleFiles(rule.files);
  const id = nonEmptyTrimmed(rule.id);
  const assetId = nonEmptyTrimmed(rule.assetId);
  const title = nonEmptyTrimmed(rule.title);
  const reminder = nonEmptyTrimmed(rule.reminder);

  if (
    normalizedFiles.length === 0 ||
    id === undefined ||
    assetId === undefined ||
    title === undefined ||
    reminder === undefined
  ) {
    return targetPath;
  }

  const antiPattern = nonEmptyTrimmed(rule.antiPattern);
  const now = Date.now();
  const createdAt = Number.isFinite(rule.createdAt) ? rule.createdAt : now;
  const updatedAt = Number.isFinite(rule.updatedAt) ? rule.updatedAt : createdAt;

  const normalizedRule: ProjectFileHintRule = {
    id,
    assetId,
    title,
    category: normalizeCategory(rule.category),
    files: normalizedFiles,
    reminder,
    ...(antiPattern !== undefined ? { antiPattern } : {}),
    enabled: rule.enabled,
    createdAt,
    updatedAt,
  };

  const existing = readFileHintsFromFileSync(targetPath);
  const nextRules: ProjectFileHintRule[] = [];
  let replaced = false;

  for (const entry of existing) {
    if (entry.id === normalizedRule.id || entry.assetId === normalizedRule.assetId) {
      if (!replaced) {
        nextRules.push(normalizedRule);
        replaced = true;
      }
      continue;
    }
    nextRules.push(entry);
  }

  if (!replaced) {
    nextRules.push(normalizedRule);
  }

  writeFileHintsDocumentSync(targetPath, nextRules);
  return targetPath;
}

/**
 * 从指定项目中移除匹配 `assetId`（或 `id`）的文件提醒规则。
 */
export function removeProjectFileHintSync(
  cwd: string,
  assetId: string,
  options?: VigilPathOptions,
): boolean {
  const cleanCwd = nonEmptyTrimmed(cwd);
  const cleanAssetId = nonEmptyTrimmed(assetId);
  if (cleanCwd === undefined || cleanAssetId === undefined) {
    return false;
  }
  try {
    const canonicalRoot = resolveCanonicalProjectRootSync(cleanCwd);
    const filePath = vigilProjectFileHintsPath(canonicalRoot, options);
    return removeFromHintFileSync(filePath, cleanAssetId);
  } catch {
    return false;
  }
}

/**
 * 跨项目扫描 `~/.vigil/projects/<slug>/file-hints.json`，移除匹配 `assetId` 的规则（fail-open）。
 */
export function removeFileHintByAssetIdAcrossProjectsSync(
  assetId: string,
  options?: VigilPathOptions,
): boolean {
  const cleanAssetId = nonEmptyTrimmed(assetId);
  if (cleanAssetId === undefined) {
    return false;
  }

  const projectsDir = vigilProjectsDir(options);
  if (!existsSync(projectsDir)) {
    return false;
  }

  let changed = false;
  try {
    const entries = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const hintPath = join(projectsDir, entry.name, 'file-hints.json');
      try {
        if (removeFromHintFileSync(hintPath, cleanAssetId)) {
          changed = true;
        }
      } catch {
        // Fail-open per project file
      }
    }
  } catch {
    return changed;
  }

  return changed;
}

/**
 * 跨项目扫描 `~/.vigil/projects/<slug>/file-hints.json`，查找匹配 `assetId` 的文件提醒规则（fail-open）。
 */
export function findFileHintRuleByAssetIdAcrossProjectsSync(
  assetId: string,
  options?: VigilPathOptions,
): ProjectFileHintRule | undefined {
  const cleanAssetId = nonEmptyTrimmed(assetId);
  if (cleanAssetId === undefined) {
    return undefined;
  }

  const projectsDir = vigilProjectsDir(options);
  if (!existsSync(projectsDir)) {
    return undefined;
  }

  try {
    const entries = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const hintPath = join(projectsDir, entry.name, 'file-hints.json');
      try {
        const rules = readFileHintsFromFileSync(hintPath);
        const match = rules.find(
          (rule) => rule.assetId === cleanAssetId || rule.id === cleanAssetId,
        );
        if (match !== undefined) {
          return match;
        }
      } catch {
        // Fail-open per project file
      }
    }
  } catch {
    return undefined;
  }

  return undefined;
}
