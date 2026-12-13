// ============================================================================
// ContextAblationFs — 本机 Skill/规则全盘扫描、跨宿主打开次数统计与可逆安全归档
//
// 职责边界（六边形适配器层）：
// - 仅引用 `../../domain/types.js`，不引用 `src/app/**` 或并行开发中的
//   `src/domain/context-ablation.ts`。
// - 扫描逻辑只读，绝对跳过系统内置只读目录（`antigravity/builtin/skills`、
//   `/builtin/skills/`）及 `node_modules` / `.git` / `ablation-archive`。
// - 日志打开次数统计只认显式读取工具调用与显式 `<skill name="...">` / Skill
//   工具调用，严禁对系统提示词 `<skills>` / `Available skills:` 做无脑子串匹配。
// - 归档与还原强制校验路径白名单、禁止 `..` 路径穿越、禁止覆盖已有文件。
// ============================================================================

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type {
  ContextAblationActionResult,
  ContextAssetKind,
  ContextAssetScope,
} from '../../domain/types.js';

// ============================================================================
// Public Contracts (Structurally compatible with domain Raw* types)
// ============================================================================

export interface FsAssetMount {
  readonly hostSource: string;
  readonly filePath: string;
  /** 实际挂载点路径：Skill 为宿主 skills 下的该 skill 目录/软链，rule 文件为文件本身 */
  readonly mountPath: string;
  readonly isSymlink: boolean;
  readonly linkTarget?: string;
  readonly isDirectory: boolean;
}

export interface FsScannedContextAsset {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly kind: ContextAssetKind;
  readonly scope: ContextAssetScope;
  readonly hostSource: string;
  readonly content: string;
  readonly byteSize: number;
  readonly estimatedTokens: number;
  readonly alwaysInPrompt: boolean;
  readonly indexEstimatedTokens: number;
  readonly openCount30d: number;
  readonly lastOpenedAt?: number;
  readonly canArchive: boolean;
  /** 实际归档目标路径：Skill 为其所在目录，独立 rule 文件为文件本身。 */
  readonly archiveTargetPath: string;
  readonly isDirectory: boolean;
  /** 用于日志打开次数匹配的规范路径（含 SKILL.md 及其所在目录的 realpath）。 */
  readonly matchPaths: readonly string[];
  readonly isSymlink?: boolean;
  readonly mountCount?: number;
  readonly mountedPaths?: readonly string[];
  readonly canonicalSourcePath?: string;
  readonly mounts: readonly FsAssetMount[];
}

export type FsArchivedMount =
  | {
      readonly kind: 'symlink';
      readonly originalPath: string;
      readonly linkTarget: string;
    }
  | {
      readonly kind: 'path';
      readonly originalPath: string;
      readonly archivePath: string;
      readonly isDirectory: boolean;
    };

export interface FsArchivedContextAsset {
  readonly id: string;
  readonly name: string;
  readonly archivePath: string;
  readonly originalPath: string;
  readonly kind: ContextAssetKind;
  readonly scope: ContextAssetScope;
  readonly hostSource: string;
  readonly byteSize: number;
  readonly estimatedTokens: number;
  readonly indexEstimatedTokens: number;
  readonly archivedAt: number;
  readonly isDirectory: boolean;
  readonly isSymlink?: boolean;
  readonly mountCount?: number;
  readonly mountedPaths?: readonly string[];
  readonly canonicalSourcePath?: string;
  readonly archivedMounts?: readonly FsArchivedMount[];
}

export interface ContextAblationFsOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly projectDirs?: readonly string[];
  readonly nowMs?: number;
}

export interface ScanRawContextAssetsResult {
  readonly assets: readonly FsScannedContextAsset[];
  readonly archivedAssets: readonly FsArchivedContextAsset[];
  readonly assetMap: ReadonlyMap<string, FsScannedContextAsset>;
}

export interface CountTranscriptOpensOptions {
  readonly homeDir?: string;
  readonly windowDays?: number;
  readonly nowMs?: number;
  readonly maxSessions?: number;
}

export interface TranscriptOpensCountResult {
  readonly scannedSessionsCount: number;
  readonly counts: ReadonlyMap<
    string,
    { readonly openCount30d: number; readonly lastOpenedAt?: number }
  >;
}

// ============================================================================
// Constants
// ============================================================================

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

const MAX_SKILL_SCAN_DEPTH = 4;
const MAX_RULE_SCAN_DEPTH = 2;
const MAX_SESSION_SCAN_DEPTH = 6;
const DEFAULT_WINDOW_DAYS = 30;
const DEFAULT_MAX_SESSIONS = 200;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const LARGE_FILE_THRESHOLD_BYTES = 20 * 1024 * 1024;
const LARGE_FILE_HEAD_BYTES = 2 * 1024 * 1024;
const LARGE_FILE_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_JSONL_LINE_CHARS = 2_000_000;

const IGNORED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'ablation-archive',
  'dist',
  '.DS_Store',
]);

const FORBIDDEN_DOC_BASENAMES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  '.cursorrules',
  'copilot-instructions.md',
]);

const DIRECT_READ_TOOL_NAMES = new Set([
  'read_file',
  'read',
  'view_file',
  'cat',
  'open',
  'get_file',
  'readfile',
  'read_slices',
  'quick_outline',
  'mcp_agy_fast_fast_read_slices',
  'mcp_agy_fast_fast_quick_outline',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'run_command',
  'exec_command',
  'execute_command',
  'shell',
  'sh',
  'zsh',
  'terminal',
  'exec',
  'local_shell',
  'local_shell_call',
]);

const SKILL_TOOL_NAMES = new Set([
  'skill',
  'load_skill',
  'use_skill',
  'invoke_skill',
  'read_skill',
]);

const SHELL_READ_CMD_RE = /\b(?:cat|head|tail|sed|less|more|bat|view|open|nl)\b/u;

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;

// ============================================================================
// Token Estimation & Frontmatter Parsing
// ============================================================================

/**
 * 中英混合确定性 Token 估算：
 * CJK 字符按 1.6、其余字符按 0.25（/ 4），向上取整，空串返回 0。
 */
export function estimateContextTokens(text: string): number {
  if (text.length === 0 || text.trim().length === 0) {
    return 0;
  }
  let cjkChars = 0;
  let otherChars = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return Math.ceil(cjkChars * 1.6 + otherChars / 4);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

interface SkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly hasFrontmatter: boolean;
}

function parseSkillFrontmatter(content: string): SkillFrontmatter {
  const normalized = content.replace(/^\uFEFF/u, '').trimStart();
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return { hasFrontmatter: false };
  }

  const yamlBlock = match[1] ?? '';
  const lines = yamlBlock.split(/\r?\n/u);
  let name: string | undefined;
  let description: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line);
    if (!kvMatch) continue;

    const key = kvMatch[1]!.toLowerCase();
    const rawVal = (kvMatch[2] ?? '').trim();

    if (key === 'name' && rawVal.length > 0 && rawVal !== '|' && rawVal !== '>') {
      name = unquoteYamlScalar(rawVal);
      continue;
    }

    if (key === 'description') {
      if (rawVal === '|' || rawVal === '|-' || rawVal === '>' || rawVal === '>-' || rawVal === '') {
        const blockLines: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const nextLine = lines[j]!;
          if (nextLine.trim().length === 0) {
            blockLines.push('');
            j += 1;
            continue;
          }
          if (!/^\s+/u.test(nextLine)) {
            break;
          }
          blockLines.push(nextLine.trim());
          j += 1;
        }
        const joined = blockLines.join(' ').trim();
        if (joined.length > 0) {
          description = joined;
        }
        i = j - 1;
      } else {
        description = unquoteYamlScalar(rawVal);
      }
    }
  }

  return {
    hasFrontmatter: true,
    ...(name !== undefined && name.length > 0 ? { name } : {}),
    ...(description !== undefined && description.length > 0 ? { description } : {}),
  };
}

function computeSkillIndexTokens(content: string, fm: SkillFrontmatter): number {
  if (content.trim().length === 0) {
    return 0;
  }
  const indexParts: string[] = [];
  if (fm.name !== undefined) indexParts.push(fm.name);
  if (fm.description !== undefined) indexParts.push(fm.description);

  const indexBasis =
    indexParts.length > 0 ? indexParts.join(' ') : content.slice(0, 300);
  return Math.max(15, estimateContextTokens(indexBasis));
}

// ============================================================================
// Path & Security Helpers
// ============================================================================

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveFsRoots(options?: ContextAblationFsOptions): {
  readonly homeDir: string;
  readonly vigilRoot: string;
  readonly archiveRoot: string;
} {
  const homeDir = resolve(nonEmptyTrimmed(options?.homeDir) ?? homedir());
  const vigilRoot = resolve(
    nonEmptyTrimmed(options?.vigilRoot) ?? join(homeDir, '.vigil'),
  );
  const archiveRoot = join(vigilRoot, 'ablation-archive');
  return { homeDir, vigilRoot, archiveRoot };
}

function normalizePosixSlashes(targetPath: string): string {
  return targetPath.replace(/\\/gu, '/');
}

function hasPathTraversalSegment(targetPath: string): boolean {
  const segments = targetPath.split(/[/\\]+/u);
  return segments.some((seg) => seg === '..');
}

function isForbiddenBuiltinSkillPath(targetPath: string): boolean {
  const normalized = normalizePosixSlashes(targetPath);
  return (
    normalized.includes('antigravity/builtin/skills') ||
    normalized.includes('/builtin/skills/') ||
    normalized.endsWith('/builtin/skills')
  );
}

function isForbiddenCoreDocPath(targetPath: string): boolean {
  return FORBIDDEN_DOC_BASENAMES.has(basename(targetPath));
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function resolveCanonicalPathSync(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function resolveCanonicalPathSyncCached(
  targetPath: string,
  cache: Map<string, string>,
): string {
  const resolved = resolve(targetPath);
  const hit = cache.get(resolved);
  if (hit !== undefined) {
    return hit;
  }
  const canonical = resolveCanonicalPathSync(resolved);
  cache.set(resolved, canonical);
  return canonical;
}
function isStrictSubpath(targetPath: string, rootDir: string): boolean {
  const absTarget = resolve(targetPath);
  const absRoot = resolve(rootDir);
  const rel = relative(absRoot, absTarget);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function computeAssetId(kind: ContextAssetKind, canonicalPath: string): string {
  return createHash('sha256')
    .update(`${kind}:${canonicalPath}`)
    .digest('hex')
    .slice(0, 16);
}

function buildMatchPaths(paths: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const resolved = resolve(p);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
    const canonical = resolveCanonicalPathSync(resolved);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

// ============================================================================
// Scanning Helpers
// ============================================================================

async function readTextIfRegularFile(filePath: string): Promise<string | undefined> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return undefined;
    return await readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

async function collectFilesRecursive(
  rootDir: string,
  maxDepth: number,
  predicate: (entryName: string, fullPath: string) => boolean,
  options?: { readonly skipDotDirs?: boolean },
): Promise<string[]> {
  const results: string[] = [];
  if (!existsSync(rootDir) || isForbiddenBuiltinSkillPath(rootDir)) {
    return results;
  }

  const visitedDirs = new Set<string>();

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (isForbiddenBuiltinSkillPath(currentDir)) return;
    const canonicalDir = await resolveCanonicalPath(currentDir);
    if (isForbiddenBuiltinSkillPath(canonicalDir)) return;
    if (visitedDirs.has(canonicalDir)) return;
    visitedDirs.add(canonicalDir);

    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
      const fullPath = join(currentDir, entry.name);
      if (isForbiddenBuiltinSkillPath(fullPath)) continue;

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const st = await stat(fullPath);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }

      if (options?.skipDotDirs === true && isDir && entry.name.startsWith('.')) {
        continue;
      }

      if (isFile && predicate(entry.name, fullPath)) {
        results.push(fullPath);
      } else if (isDir && depth < maxDepth) {
        await walk(fullPath, depth + 1);
      }
    }
  }

  await walk(rootDir, 0);
  return results;
}

// ============================================================================
// Archive Manifest Helpers
// ============================================================================

function manifestFilePath(archiveRoot: string): string {
  return join(archiveRoot, 'manifest.json');
}

function isValidArchivedMount(raw: unknown): raw is FsArchivedMount {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (r['kind'] === 'symlink') {
    return (
      typeof r['originalPath'] === 'string' &&
      r['originalPath'].length > 0 &&
      typeof r['linkTarget'] === 'string' &&
      r['linkTarget'].length > 0
    );
  }
  if (r['kind'] === 'path') {
    return (
      typeof r['originalPath'] === 'string' &&
      r['originalPath'].length > 0 &&
      typeof r['archivePath'] === 'string' &&
      r['archivePath'].length > 0 &&
      typeof r['isDirectory'] === 'boolean'
    );
  }
  return false;
}

function isValidArchivedEntry(raw: unknown): raw is FsArchivedContextAsset {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  const baseValid =
    typeof r['id'] === 'string' &&
    r['id'].length > 0 &&
    typeof r['name'] === 'string' &&
    typeof r['archivePath'] === 'string' &&
    typeof r['originalPath'] === 'string' &&
    (r['kind'] === 'skill' || r['kind'] === 'instruction_doc' || r['kind'] === 'rule_file') &&
    (r['scope'] === 'global' || r['scope'] === 'project') &&
    typeof r['hostSource'] === 'string' &&
    typeof r['byteSize'] === 'number' &&
    typeof r['estimatedTokens'] === 'number' &&
    typeof r['indexEstimatedTokens'] === 'number' &&
    typeof r['archivedAt'] === 'number' &&
    typeof r['isDirectory'] === 'boolean';
  if (!baseValid) return false;
  if (r['archivedMounts'] !== undefined) {
    if (!Array.isArray(r['archivedMounts'])) return false;
    if (!r['archivedMounts'].every(isValidArchivedMount)) return false;
  }
  return true;
}

async function readManifestEntries(archiveRoot: string): Promise<FsArchivedContextAsset[]> {
  const filePath = manifestFilePath(archiveRoot);
  const rawText = await readTextIfRegularFile(filePath);
  if (rawText === undefined) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return [];
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' &&
        parsed !== null &&
        Array.isArray((parsed as Record<string, unknown>)['entries'])
      ? ((parsed as Record<string, unknown>)['entries'] as unknown[])
      : [];

  const canonicalArchiveRoot = await resolveCanonicalPath(archiveRoot);
  const valid: FsArchivedContextAsset[] = [];

  for (const item of rawList) {
    if (!isValidArchivedEntry(item)) continue;
    if (hasPathTraversalSegment(item.archivePath) || hasPathTraversalSegment(item.originalPath)) {
      continue;
    }
    if (!existsSync(item.archivePath)) continue;
    const canonicalPayload = await resolveCanonicalPath(item.archivePath);
    if (!isStrictSubpath(canonicalPayload, canonicalArchiveRoot)) {
      continue;
    }
    if (item.archivedMounts !== undefined) {
      let mountsValid = true;
      for (const m of item.archivedMounts) {
        if (hasPathTraversalSegment(m.originalPath)) {
          mountsValid = false;
          break;
        }
        if (m.kind === 'path') {
          if (hasPathTraversalSegment(m.archivePath) || !existsSync(m.archivePath)) {
            mountsValid = false;
            break;
          }
          const canonicalMountPayload = await resolveCanonicalPath(m.archivePath);
          if (!isStrictSubpath(canonicalMountPayload, canonicalArchiveRoot)) {
            mountsValid = false;
            break;
          }
        }
      }
      if (!mountsValid) continue;
    }
    valid.push(item);
  }

  return valid;
}

async function writeManifestEntriesAtomic(
  archiveRoot: string,
  entries: readonly FsArchivedContextAsset[],
): Promise<void> {
  await mkdir(archiveRoot, { recursive: true });
  const target = manifestFilePath(archiveRoot);
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const payload = JSON.stringify({ version: 1, entries }, null, 2);
  try {
    await writeFile(tmpPath, payload, 'utf8');
    await rename(tmpPath, target);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

// ============================================================================
// 1. Scan Raw Context Assets
// ============================================================================

export async function scanRawContextAssets(
  options?: ContextAblationFsOptions,
): Promise<ScanRawContextAssetsResult> {
  const { homeDir, archiveRoot } = resolveFsRoots(options);
  const assets: FsScannedContextAsset[] = [];
  const assetMap = new Map<string, FsScannedContextAsset>();
  const assetIndexByCanonicalFile = new Map<string, number>();
  const assetIndexByGlobalSkillName = new Map<string, number>();

  async function detectMountInfo(spec: {
    readonly hostSource: string;
    readonly filePath: string;
    readonly archiveTargetPath: string;
    readonly isDirectory: boolean;
  }): Promise<FsAssetMount> {
    const resolvedMountPath = resolve(spec.archiveTargetPath);
    let isSymlink = false;
    let linkTarget: string | undefined;
    try {
      const st = await lstat(resolvedMountPath);
      if (st.isSymbolicLink()) {
        isSymlink = true;
        linkTarget = await readlink(resolvedMountPath);
      }
    } catch {
      // Ignore lstat/readlink errors; fall back to non-symlink
    }
    return {
      hostSource: spec.hostSource,
      filePath: resolve(spec.filePath),
      mountPath: resolvedMountPath,
      isSymlink,
      ...(linkTarget !== undefined ? { linkTarget } : {}),
      isDirectory: spec.isDirectory,
    };
  }

  function mergeIntoExistingAsset(
    existingIdx: number,
    mount: FsAssetMount,
    incomingFilePath: string,
    incomingCanonicalFile: string,
    kind: ContextAssetKind,
    globalSkillNameKey?: string,
    incomingMetrics?: {
      readonly content: string;
      readonly byteSize: number;
      readonly estimatedTokens: number;
      readonly indexEstimatedTokens: number;
    },
  ): void {
    const existing = assets[existingIdx]!;
    const hostParts = existing.hostSource.split(' · ').filter((h) => h.length > 0);
    if (!hostParts.includes(mount.hostSource)) {
      hostParts.push(mount.hostSource);
    }
    const mergedHostSource = hostParts.join(' · ');

    const mergedMounts = [...existing.mounts];
    if (!mergedMounts.some((m) => resolve(m.mountPath) === resolve(mount.mountPath))) {
      mergedMounts.push(mount);
    }

    const extraMatchPaths =
      kind === 'skill'
        ? [
            incomingFilePath,
            dirname(incomingFilePath),
            incomingCanonicalFile,
            dirname(incomingCanonicalFile),
          ]
        : [incomingFilePath, incomingCanonicalFile];
    const mergedMatchPaths = buildMatchPaths([...existing.matchPaths, ...extraMatchPaths]);
    const mergedIsSymlink = mergedMounts.some((m) => m.isSymlink);
    const mergedCanonicalSourcePath =
      existing.canonicalSourcePath ??
      (mount.isSymlink ? incomingCanonicalFile : undefined);

    const preferIncomingMetrics =
      incomingMetrics !== undefined && incomingMetrics.byteSize > existing.byteSize;

    const updated: FsScannedContextAsset = {
      ...existing,
      ...(preferIncomingMetrics
        ? {
            content: incomingMetrics.content,
            byteSize: incomingMetrics.byteSize,
            estimatedTokens: incomingMetrics.estimatedTokens,
            indexEstimatedTokens: incomingMetrics.indexEstimatedTokens,
          }
        : {}),
      hostSource: mergedHostSource,
      matchPaths: mergedMatchPaths,
      mounts: mergedMounts,
      isSymlink: mergedIsSymlink,
      mountCount: mergedMounts.length,
      mountedPaths: mergedMounts.map((m) => m.mountPath),
      ...(mergedCanonicalSourcePath !== undefined
        ? { canonicalSourcePath: mergedCanonicalSourcePath }
        : {}),
    };

    assets[existingIdx] = updated;
    assetMap.set(updated.id, updated);
    assetIndexByCanonicalFile.set(incomingCanonicalFile, existingIdx);
    if (globalSkillNameKey !== undefined && !assetIndexByGlobalSkillName.has(globalSkillNameKey)) {
      assetIndexByGlobalSkillName.set(globalSkillNameKey, existingIdx);
    }
  }

  async function tryRegisterFileAsset(spec: {
    readonly filePath: string;
    readonly kind: ContextAssetKind;
    readonly scope: ContextAssetScope;
    readonly hostSource: string;
    readonly canArchive: boolean;
    readonly isDirectory: boolean;
    readonly archiveTargetPath: string;
    readonly fallbackName: string;
  }): Promise<void> {
    if (isForbiddenBuiltinSkillPath(spec.filePath)) return;
    const canonicalFile = await resolveCanonicalPath(spec.filePath);
    if (isForbiddenBuiltinSkillPath(canonicalFile)) return;

    const existingByCanonical = assetIndexByCanonicalFile.get(canonicalFile);
    if (existingByCanonical !== undefined) {
      const mount = await detectMountInfo(spec);
      mergeIntoExistingAsset(
        existingByCanonical,
        mount,
        spec.filePath,
        canonicalFile,
        spec.kind,
      );
      return;
    }

    const content = await readTextIfRegularFile(spec.filePath);
    if (content === undefined) return;

    const byteSize = Buffer.byteLength(content, 'utf8');
    const estimatedTokens = estimateContextTokens(content);

    let name = spec.fallbackName;
    let alwaysInPrompt = true;
    let indexEstimatedTokens = estimatedTokens;

    if (spec.kind === 'skill') {
      const fm = parseSkillFrontmatter(content);
      if (fm.name !== undefined) {
        name = fm.name;
      }
      alwaysInPrompt = false;
      indexEstimatedTokens = computeSkillIndexTokens(content, fm);
    }

    let globalSkillNameKey: string | undefined;
    if (spec.kind === 'skill' && spec.scope === 'global') {
      globalSkillNameKey = name.trim().toLowerCase();
      const existingByName = assetIndexByGlobalSkillName.get(globalSkillNameKey);
      if (existingByName !== undefined) {
        const mount = await detectMountInfo(spec);
        mergeIntoExistingAsset(
          existingByName,
          mount,
          spec.filePath,
          canonicalFile,
          spec.kind,
          globalSkillNameKey,
          {
            content,
            byteSize,
            estimatedTokens,
            indexEstimatedTokens,
          },
        );
        return;
      }
    }

    const mount = await detectMountInfo(spec);
    const resolvedFilePath = resolve(spec.filePath);
    const id = computeAssetId(spec.kind, canonicalFile);
    const matchPaths =
      spec.kind === 'skill'
        ? buildMatchPaths([
            spec.filePath,
            dirname(spec.filePath),
            canonicalFile,
            dirname(canonicalFile),
          ])
        : buildMatchPaths([spec.filePath, canonicalFile]);

    const canonicalSourcePath =
      mount.isSymlink || canonicalFile !== resolvedFilePath ? canonicalFile : undefined;

    const item: FsScannedContextAsset = {
      id,
      name,
      path: resolvedFilePath,
      kind: spec.kind,
      scope: spec.scope,
      hostSource: spec.hostSource,
      content,
      byteSize,
      estimatedTokens,
      alwaysInPrompt,
      indexEstimatedTokens,
      openCount30d: 0,
      canArchive: spec.canArchive,
      archiveTargetPath: resolve(spec.archiveTargetPath),
      isDirectory: spec.isDirectory,
      matchPaths,
      isSymlink: mount.isSymlink,
      mountCount: 1,
      mountedPaths: [mount.mountPath],
      ...(canonicalSourcePath !== undefined ? { canonicalSourcePath } : {}),
      mounts: [mount],
    };

    const idx = assets.length;
    assets.push(item);
    assetMap.set(item.id, item);
    assetIndexByCanonicalFile.set(canonicalFile, idx);
    if (globalSkillNameKey !== undefined) {
      assetIndexByGlobalSkillName.set(globalSkillNameKey, idx);
    }
  }

  // 1a. Global Skills (5 hosts)
  const globalSkillRoots: ReadonlyArray<{ readonly dir: string; readonly hostSource: string }> = [
    { dir: join(homeDir, '.gemini', 'config', 'skills'), hostSource: 'antigravity' },
    { dir: join(homeDir, '.agents', 'skills'), hostSource: 'shared-agents' },
    { dir: join(homeDir, '.claude', 'skills'), hostSource: 'claude' },
    { dir: join(homeDir, '.codex', 'skills'), hostSource: 'codex' },
    { dir: join(homeDir, '.pi', 'agent', 'skills'), hostSource: 'pi' },
  ];

  for (const root of globalSkillRoots) {
    const skillFiles = await collectFilesRecursive(
      root.dir,
      MAX_SKILL_SCAN_DEPTH,
      (entryName) => entryName === 'SKILL.md',
      { skipDotDirs: true },
    );
    for (const skillFile of skillFiles) {
      const skillDir = dirname(skillFile);
      await tryRegisterFileAsset({
        filePath: skillFile,
        kind: 'skill',
        scope: 'global',
        hostSource: root.hostSource,
        canArchive: true,
        isDirectory: true,
        archiveTargetPath: skillDir,
        fallbackName: basename(skillDir),
      });
    }
  }

  // 1b. Global Instruction Docs (canArchive: false)
  const globalDocSpecs: ReadonlyArray<{ readonly path: string; readonly hostSource: string }> = [
    { path: join(homeDir, '.gemini', 'config', 'AGENTS.md'), hostSource: 'antigravity' },
    { path: join(homeDir, '.claude', 'CLAUDE.md'), hostSource: 'claude' },
    { path: join(homeDir, '.codex', 'AGENTS.md'), hostSource: 'codex' },
    { path: join(homeDir, '.pi', 'agent', 'AGENTS.md'), hostSource: 'pi' },
    { path: join(homeDir, '.workbuddy', 'AGENTS.md'), hostSource: 'workbuddy' },
    { path: join(homeDir, '.dsh', 'AGENTS.md'), hostSource: 'dsh' },
  ];

  for (const docSpec of globalDocSpecs) {
    await tryRegisterFileAsset({
      filePath: docSpec.path,
      kind: 'instruction_doc',
      scope: 'global',
      hostSource: docSpec.hostSource,
      canArchive: false,
      isDirectory: false,
      archiveTargetPath: docSpec.path,
      fallbackName: basename(docSpec.path),
    });
  }

  // 1c. Project-Level Instruction Docs, Rule Files & Skills
  const seenProjects = new Set<string>();
  for (const rawProjectDir of options?.projectDirs ?? []) {
    const trimmed = nonEmptyTrimmed(rawProjectDir);
    if (trimmed === undefined || !existsSync(trimmed)) continue;
    const canonicalProj = await resolveCanonicalPath(trimmed);
    if (seenProjects.has(canonicalProj)) continue;
    seenProjects.add(canonicalProj);

    const projectDocs: ReadonlyArray<{ readonly relPath: string; readonly hostSource: string }> = [
      { relPath: 'AGENTS.md', hostSource: 'project' },
      { relPath: 'CLAUDE.md', hostSource: 'claude' },
      { relPath: '.cursorrules', hostSource: 'cursor' },
      { relPath: join('.github', 'copilot-instructions.md'), hostSource: 'copilot' },
    ];

    for (const pDoc of projectDocs) {
      const fullPath = join(trimmed, pDoc.relPath);
      await tryRegisterFileAsset({
        filePath: fullPath,
        kind: 'instruction_doc',
        scope: 'project',
        hostSource: pDoc.hostSource,
        canArchive: false,
        isDirectory: false,
        archiveTargetPath: fullPath,
        fallbackName: basename(fullPath),
      });
    }

    // `.cursor/rules/*.{md,mdc}`
    const cursorRulesDir = join(trimmed, '.cursor', 'rules');
    const cursorRuleFiles = await collectFilesRecursive(
      cursorRulesDir,
      MAX_RULE_SCAN_DEPTH,
      (entryName) => entryName.endsWith('.md') || entryName.endsWith('.mdc'),
    );
    for (const ruleFile of cursorRuleFiles) {
      await tryRegisterFileAsset({
        filePath: ruleFile,
        kind: 'rule_file',
        scope: 'project',
        hostSource: 'cursor',
        canArchive: true,
        isDirectory: false,
        archiveTargetPath: ruleFile,
        fallbackName: basename(ruleFile),
      });
    }

    // Project Skills: `.agents/skills/**/SKILL.md` & `.claude/skills/**/SKILL.md`
    const projectSkillRoots: ReadonlyArray<{ readonly dir: string; readonly hostSource: string }> = [
      { dir: join(trimmed, '.agents', 'skills'), hostSource: 'shared-agents' },
      { dir: join(trimmed, '.claude', 'skills'), hostSource: 'claude' },
    ];
    for (const psRoot of projectSkillRoots) {
      const skillFiles = await collectFilesRecursive(
        psRoot.dir,
        MAX_SKILL_SCAN_DEPTH,
        (entryName) => entryName === 'SKILL.md',
        { skipDotDirs: true },
      );
      for (const skillFile of skillFiles) {
        const skillDir = dirname(skillFile);
        await tryRegisterFileAsset({
          filePath: skillFile,
          kind: 'skill',
          scope: 'project',
          hostSource: psRoot.hostSource,
          canArchive: true,
          isDirectory: true,
          archiveTargetPath: skillDir,
          fallbackName: basename(skillDir),
        });
      }
    }
  }

  const archivedAssets = await readManifestEntries(archiveRoot);

  return {
    assets,
    archivedAssets,
    assetMap,
  };
}

// ============================================================================
// 2. Cross-Host Transcript Asset Opens Counter
// ============================================================================

interface DiscoveredLogFile {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
}

async function discoverRecentTranscripts(
  homeDir: string,
  cutoffMs: number,
  maxSessions: number,
): Promise<DiscoveredLogFile[]> {
  const candidates: DiscoveredLogFile[] = [];

  async function pushIfRecent(filePath: string): Promise<void> {
    try {
      const st = await stat(filePath);
      if (!st.isFile()) return;
      if (st.mtimeMs < cutoffMs) return;
      candidates.push({ path: filePath, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // Ignore unreadable files
    }
  }

  // 1. Antigravity: ~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl
  const agyBrainDir = join(homeDir, '.gemini', 'antigravity', 'brain');
  if (existsSync(agyBrainDir)) {
    try {
      const convDirs = await readdir(agyBrainDir, { withFileTypes: true });
      for (const d of convDirs) {
        if (!d.isDirectory()) continue;
        const transcriptPath = join(
          agyBrainDir,
          d.name,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        await pushIfRecent(transcriptPath);
      }
    } catch {
      // Ignore
    }
  }

  // 2-4. Claude, Codex, Pi recursive *.jsonl
  const recursiveRoots = [
    join(homeDir, '.claude', 'projects'),
    join(homeDir, '.codex', 'sessions'),
    join(homeDir, '.pi', 'agent', 'sessions'),
  ];

  for (const rootDir of recursiveRoots) {
    const jsonlFiles = await collectFilesRecursive(
      rootDir,
      MAX_SESSION_SCAN_DEPTH,
      (entryName) => entryName.endsWith('.jsonl'),
    );
    for (const jsonlFile of jsonlFiles) {
      await pushIfRecent(jsonlFile);
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, maxSessions);
}

async function readJsonlLinesBounded(filePath: string, fileSize: number): Promise<string[]> {
  if (fileSize <= 0) return [];

  if (fileSize <= LARGE_FILE_THRESHOLD_BYTES) {
    const content = await readFile(filePath, 'utf8');
    return content.split(/\r?\n/u);
  }

  const fh = await open(filePath, 'r');
  try {
    const headBuf = Buffer.allocUnsafe(LARGE_FILE_HEAD_BYTES);
    const tailBuf = Buffer.allocUnsafe(LARGE_FILE_TAIL_BYTES);
    const headRes = await fh.read(headBuf, 0, LARGE_FILE_HEAD_BYTES, 0);
    const tailOffset = Math.max(0, fileSize - LARGE_FILE_TAIL_BYTES);
    const tailRes = await fh.read(tailBuf, 0, LARGE_FILE_TAIL_BYTES, tailOffset);

    const headText = headBuf.subarray(0, headRes.bytesRead).toString('utf8');
    const tailText = tailBuf.subarray(0, tailRes.bytesRead).toString('utf8');

    const headLines = headText.split(/\r?\n/u);
    if (headLines.length > 1) headLines.pop(); // drop possibly truncated last head line

    const tailLines = tailText.split(/\r?\n/u);
    if (tailOffset > 0 && tailLines.length > 1) tailLines.shift(); // drop possibly truncated first tail line

    return [...headLines, ...tailLines];
  } finally {
    await fh.close();
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function tryParseJsonObj(value: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(value);
  if (rec !== undefined) return rec;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return asRecord(JSON.parse(trimmed) as unknown);
  } catch {
    return undefined;
  }
}

function decodeAgyArgValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length < 2) return value;
  const first = trimmed[0];
  const looksLikeJson =
    first === '"' ||
    first === '{' ||
    first === '[' ||
    first === '-' ||
    (first !== undefined && /[0-9tfn]/iu.test(first));
  if (!looksLikeJson) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function decodeArgsRecord(raw: unknown): Record<string, unknown> {
  const obj = tryParseJsonObj(raw);
  if (obj === undefined) {
    return typeof raw === 'string' ? { input: raw } : {};
  }
  const decoded: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    decoded[k] = decodeAgyArgValue(v);
  }
  return decoded;
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase().replace(/[-.\s]+/gu, '_');
}

function expandHomeTilde(p: string, homeDir: string): string {
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return join(homeDir, p.slice(2));
  }
  return p;
}

function extractPathsFromDirectReadArgs(
  args: Record<string, unknown>,
  homeDir: string,
): string[] {
  const out: string[] = [];
  const keys = [
    'Path',
    'path',
    'file_path',
    'filePath',
    'AbsolutePath',
    'absolutePath',
    'targetPath',
    'target_path',
    'file',
    'filename',
  ];
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      out.push(expandHomeTilde(val.trim(), homeDir));
    }
  }

  for (const arrKey of ['outlines', 'paths']) {
    const arr = args[arrKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim().length > 0) {
          out.push(expandHomeTilde(item.trim(), homeDir));
        }
      }
    }
  }

  if (Array.isArray(args['slices'])) {
    for (const s of args['slices']) {
      const rec = asRecord(s);
      if (rec !== undefined && typeof rec['path'] === 'string' && rec['path'].trim().length > 0) {
        out.push(expandHomeTilde(rec['path'].trim(), homeDir));
      }
    }
  }

  if (Array.isArray(args['lineRanges'])) {
    for (const lr of args['lineRanges']) {
      if (typeof lr === 'string') {
        const colonIdx = lr.lastIndexOf(':');
        const pathPart = colonIdx > 0 ? lr.slice(0, colonIdx) : lr;
        if (pathPart.trim().length > 0) {
          out.push(expandHomeTilde(pathPart.trim(), homeDir));
        }
      }
    }
  }

  return out;
}

function extractPathsFromShellArgs(
  args: Record<string, unknown>,
  homeDir: string,
): string[] {
  let cmd = '';
  for (const key of ['CommandLine', 'command', 'cmd', 'input', 'script']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      cmd = val;
      break;
    }
    if (Array.isArray(val)) {
      cmd = val.filter((x): x is string => typeof x === 'string').join(' ');
      if (cmd.length > 0) break;
    }
  }
  if (cmd.length === 0 || !SHELL_READ_CMD_RE.test(cmd)) {
    return [];
  }

  const out: string[] = [];
  // Match quoted or unquoted path tokens starting with `/`, `~/`, or relative paths containing `/`
  const tokenRe = /(?:["']([^"'\n]+)["']|([^\s"'`;&|<>()]+))/gu;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cmd)) !== null) {
    const token = (m[1] ?? m[2] ?? '').trim();
    if (token.length === 0) continue;
    if (token.startsWith('~/') || token.startsWith('~\\') || token.startsWith('/')) {
      out.push(expandHomeTilde(token, homeDir));
    }
  }
  return out;
}

function stripSkillCatalogBlocks(text: string): string {
  return text
    .replace(/<skills>[\s\S]*?<\/skills>/giu, ' ')
    .replace(/<skills_instructions>[\s\S]*?<\/skills_instructions>/giu, ' ')
    .replace(/Available skills:\s*(?:\r?\n[ \t]*[-*][^\n]*)+/giu, ' ');
}

function extractExplicitSkillNamesFromText(text: string): string[] {
  if (!text.includes('<skill')) return [];
  const cleaned = stripSkillCatalogBlocks(text);
  const names: string[] = [];
  const tagRe = /<skill\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>/giu;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cleaned)) !== null) {
    const name = m[1]?.trim();
    if (name !== undefined && name.length > 0) {
      names.push(name);
    }
  }
  return names;
}

interface ExtractedSignal {
  readonly paths: readonly string[];
  readonly skillNames: readonly string[];
}

function extractSignalsFromToolCall(
  toolName: string,
  rawArgs: unknown,
  homeDir: string,
): ExtractedSignal {
  const norm = normalizeToolName(toolName);
  const args = decodeArgsRecord(rawArgs);

  if (DIRECT_READ_TOOL_NAMES.has(norm)) {
    return {
      paths: extractPathsFromDirectReadArgs(args, homeDir),
      skillNames: [],
    };
  }

  if (SHELL_TOOL_NAMES.has(norm)) {
    return {
      paths: extractPathsFromShellArgs(args, homeDir),
      skillNames: [],
    };
  }

  if (SKILL_TOOL_NAMES.has(norm)) {
    const paths = extractPathsFromDirectReadArgs(args, homeDir);
    const skillNames: string[] = [];
    for (const k of ['skill', 'skill_name', 'skillName', 'name']) {
      const val = args[k];
      if (typeof val === 'string' && val.trim().length > 0) {
        skillNames.push(val.trim());
      }
    }
    return { paths, skillNames };
  }

  return { paths: [], skillNames: [] };
}

interface IndexedAssetMatcher {
  readonly asset: FsScannedContextAsset;
  readonly matchPrefixes: readonly string[];
  readonly exactPaths: ReadonlySet<string>;
  readonly lowerName: string;
}

function buildAssetMatchers(assets: readonly FsScannedContextAsset[]): IndexedAssetMatcher[] {
  return assets.map((asset) => {
    const exactPaths = new Set<string>();
    const matchPrefixes: string[] = [];
    for (const mp of asset.matchPaths) {
      const resolved = resolve(mp);
      exactPaths.add(resolved);
      if (asset.isDirectory) {
        const normalizedPrefix = normalizePosixSlashes(resolved);
        matchPrefixes.push(
          normalizedPrefix.endsWith('/') ? normalizedPrefix : `${normalizedPrefix}/`,
        );
      }
    }
    return {
      asset,
      exactPaths,
      matchPrefixes,
      lowerName: asset.name.trim().toLowerCase(),
    };
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function buildAssetHintRegex(assets: readonly FsScannedContextAsset[]): RegExp {
  const parts = new Set<string>([
    'SKILL\\.md',
    '\\/skills\\/',
    '\\\\skills\\\\',
    'AGENTS\\.md',
    'CLAUDE\\.md',
    '\\.cursor',
    'copilot-instructions',
    '<skill',
    '(?:load|use|invoke|read)_skill',
    '"skill"',
  ]);
  for (const asset of assets) {
    const candidates = [
      asset.name,
      basename(asset.path),
      basename(asset.archiveTargetPath),
      ...asset.matchPaths.map((mp) => basename(mp)),
    ];
    for (const cand of candidates) {
      const trimmed = cand.trim();
      if (trimmed.length >= 2) {
        parts.add(escapeRegExp(trimmed));
      }
    }
  }
  return new RegExp(Array.from(parts).join('|'), 'iu');
}

function hasTranscriptCallEnvelopeHint(line: string): boolean {
  return (
    line.includes('"tool_calls"') ||
    line.includes('"functionCall"') ||
    line.includes('"function_call"') ||
    line.includes('"custom_tool_call"') ||
    line.includes('"local_shell_call"') ||
    line.includes('"tool_use"') ||
    line.includes('"toolCall"') ||
    line.includes('<skill') ||
    line.includes('<SKILL')
  );
}

function matchPathToAssets(
  rawPath: string,
  matchers: readonly IndexedAssetMatcher[],
  canonicalCache: Map<string, string>,
): FsScannedContextAsset[] {
  if (!isAbsolute(rawPath)) return [];
  const candidateResolved = resolve(rawPath);
  const candidateCanonical = resolveCanonicalPathSyncCached(candidateResolved, canonicalCache);
  const candidates =
    candidateCanonical === candidateResolved
      ? [candidateResolved]
      : [candidateResolved, candidateCanonical];

  const matched: FsScannedContextAsset[] = [];
  for (const m of matchers) {
    let hit = false;
    for (const cand of candidates) {
      if (m.exactPaths.has(cand)) {
        hit = true;
        break;
      }
      if (m.asset.isDirectory) {
        const candPosix = normalizePosixSlashes(cand);
        for (const prefix of m.matchPrefixes) {
          if (candPosix.startsWith(prefix)) {
            hit = true;
            break;
          }
        }
        if (hit) break;
      }
    }
    if (hit) {
      matched.push(m.asset);
    }
  }
  return matched;
}

function matchSkillNameToAssets(
  skillName: string,
  matchers: readonly IndexedAssetMatcher[],
): FsScannedContextAsset[] {
  const lower = skillName.trim().toLowerCase();
  if (lower.length === 0) return [];
  const matched: FsScannedContextAsset[] = [];
  for (const m of matchers) {
    if (m.asset.kind !== 'skill') continue;
    if (m.lowerName === lower || basename(m.asset.archiveTargetPath).toLowerCase() === lower) {
      matched.push(m.asset);
    }
  }
  return matched;
}

/**
 * 扫描近 `windowDays`（默认 30 天）跨宿主会话日志，统计每个上下文资产的真实打开次数。
 */
export async function countTranscriptAssetOpens(
  assets: readonly FsScannedContextAsset[],
  options?: CountTranscriptOpensOptions,
): Promise<TranscriptOpensCountResult> {
  const homeDir = resolve(nonEmptyTrimmed(options?.homeDir) ?? homedir());
  const windowDays =
    options?.windowDays !== undefined && options.windowDays > 0
      ? options.windowDays
      : DEFAULT_WINDOW_DAYS;
  const nowMs = options?.nowMs ?? Date.now();
  const maxSessions =
    options?.maxSessions !== undefined && options.maxSessions > 0
      ? Math.floor(options.maxSessions)
      : DEFAULT_MAX_SESSIONS;
  const cutoffMs = nowMs - windowDays * MS_PER_DAY;

  const openCounts = new Map<string, number>();
  const lastOpenedMap = new Map<string, number>();
  for (const asset of assets) {
    openCounts.set(asset.id, 0);
  }

  const logFiles = await discoverRecentTranscripts(homeDir, cutoffMs, maxSessions);
  if (assets.length === 0 || logFiles.length === 0) {
    const emptyCounts = new Map<
      string,
      { readonly openCount30d: number; readonly lastOpenedAt?: number }
    >();
    for (const asset of assets) {
      emptyCounts.set(asset.id, { openCount30d: 0 });
    }
    return {
      scannedSessionsCount: logFiles.length,
      counts: emptyCounts,
    };
  }

  const matchers = buildAssetMatchers(assets);
  const assetHintRe = buildAssetHintRegex(assets);
  const canonicalCache = new Map<string, string>();

  function recordHit(assetId: string, ts: number): void {
    openCounts.set(assetId, (openCounts.get(assetId) ?? 0) + 1);
    const prevTs = lastOpenedMap.get(assetId);
    if (prevTs === undefined || ts > prevTs) {
      lastOpenedMap.set(assetId, ts);
    }
  }

  function processSignal(signal: ExtractedSignal, ts: number): void {
    const hitInCall = new Set<string>();
    for (const p of signal.paths) {
      for (const a of matchPathToAssets(p, matchers, canonicalCache)) {
        hitInCall.add(a.id);
      }
    }
    for (const name of signal.skillNames) {
      for (const a of matchSkillNameToAssets(name, matchers)) {
        hitInCall.add(a.id);
      }
    }
    for (const id of hitInCall) {
      recordHit(id, ts);
    }
  }

  for (let fileIdx = 0; fileIdx < logFiles.length; fileIdx += 1) {
    if (fileIdx > 0 && fileIdx % 8 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const logFile = logFiles[fileIdx]!;
    let lines: string[];
    try {
      lines = await readJsonlLinesBounded(logFile.path, logFile.size);
    } catch {
      continue;
    }

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.length === 0 || line.length > MAX_JSONL_LINE_CHARS) continue;
      if (!hasTranscriptCallEnvelopeHint(line)) continue;
      if (!assetHintRe.test(line)) continue;

      let entry: Record<string, unknown> | undefined;
      try {
        entry = asRecord(JSON.parse(line) as unknown);
      } catch {
        continue;
      }
      if (entry === undefined) continue;

      const entryTs = parseTimestampMs(
        entry['created_at'] ?? entry['timestamp'] ?? entry['ts'],
        logFile.mtimeMs,
      );

      // A. Antigravity `tool_calls` array
      if (Array.isArray(entry['tool_calls'])) {
        for (const rawCall of entry['tool_calls']) {
          const call = asRecord(rawCall);
          if (call === undefined) continue;
          const toolName = typeof call['name'] === 'string' ? call['name'] : '';
          if (toolName.length === 0) continue;
          processSignal(extractSignalsFromToolCall(toolName, call['args'], homeDir), entryTs);
        }
      }

      // B. Top-level or nested Gemini `functionCall`
      const directFnCall = asRecord(entry['functionCall']);
      if (directFnCall !== undefined && typeof directFnCall['name'] === 'string') {
        processSignal(
          extractSignalsFromToolCall(directFnCall['name'], directFnCall['args'], homeDir),
          entryTs,
        );
      }

      // C. Codex `response_item` -> `payload.type === 'function_call' | 'custom_tool_call' | 'local_shell_call'`
      //    or direct top-level `function_call`
      const codexPayload =
        entry['type'] === 'response_item' ? asRecord(entry['payload']) : entry;
      if (codexPayload !== undefined) {
        const pType = codexPayload['type'];
        if (
          pType === 'function_call' ||
          pType === 'custom_tool_call' ||
          pType === 'local_shell_call'
        ) {
          const toolName =
            typeof codexPayload['name'] === 'string'
              ? codexPayload['name']
              : pType === 'local_shell_call'
                ? 'local_shell'
                : '';
          if (toolName.length > 0) {
            const payloadTs = parseTimestampMs(codexPayload['timestamp'], entryTs);
            const rawArgs =
              codexPayload['arguments'] ?? codexPayload['input'] ?? codexPayload['action'];
            processSignal(extractSignalsFromToolCall(toolName, rawArgs, homeDir), payloadTs);
          }
        }
      }

      // D. Claude (`message.content[]` or `content[]`) & Pi (`message.content[]`) blocks
      const messageObj = asRecord(entry['message']);
      const msgTs =
        messageObj !== undefined
          ? parseTimestampMs(messageObj['timestamp'], entryTs)
          : entryTs;
      const contentSources = [
        messageObj?.['content'],
        entry['content'],
        asRecord(entry['candidate'])?.['content'],
      ];

      for (const contentSource of contentSources) {
        if (typeof contentSource === 'string') {
          const explicitNames = extractExplicitSkillNamesFromText(contentSource);
          if (explicitNames.length > 0) {
            processSignal({ paths: [], skillNames: explicitNames }, msgTs);
          }
          continue;
        }
        if (!Array.isArray(contentSource)) continue;

        for (const rawBlock of contentSource) {
          const block = asRecord(rawBlock);
          if (block === undefined) continue;
          const bType = block['type'];

          if (bType === 'tool_use' || bType === 'toolCall') {
            const toolName = typeof block['name'] === 'string' ? block['name'] : '';
            if (toolName.length > 0) {
              const rawArgs = block['input'] ?? block['arguments'];
              processSignal(extractSignalsFromToolCall(toolName, rawArgs, homeDir), msgTs);
            }
            continue;
          }

          if (bType === 'functionCall' || asRecord(block['functionCall']) !== undefined) {
            const fn = asRecord(block['functionCall']) ?? block;
            const toolName = typeof fn['name'] === 'string' ? fn['name'] : '';
            if (toolName.length > 0) {
              processSignal(extractSignalsFromToolCall(toolName, fn['args'], homeDir), msgTs);
            }
            continue;
          }

          if (bType === 'text' && typeof block['text'] === 'string') {
            const explicitNames = extractExplicitSkillNamesFromText(block['text']);
            if (explicitNames.length > 0) {
              processSignal({ paths: [], skillNames: explicitNames }, msgTs);
            }
          }
        }
      }
    }
  }

  const counts = new Map<
    string,
    { readonly openCount30d: number; readonly lastOpenedAt?: number }
  >();
  for (const asset of assets) {
    const count = openCounts.get(asset.id) ?? 0;
    const lastTs = lastOpenedMap.get(asset.id);
    counts.set(asset.id, {
      openCount30d: count,
      ...(lastTs !== undefined ? { lastOpenedAt: lastTs } : {}),
    });
  }

  return {
    scannedSessionsCount: logFiles.length,
    counts,
  };
}

// ============================================================================
// 3. Reversible Safe Archive & Restore
// ============================================================================

async function movePathAtomic(srcPath: string, destPath: string): Promise<void> {
  try {
    await rename(srcPath, destPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') {
      throw error;
    }
    await cp(srcPath, destPath, { recursive: true, preserveTimestamps: true });
    await stat(destPath);
    await rm(srcPath, { recursive: true, force: true });
  }
}

function buildAllowedArchiveRoots(
  homeDir: string,
  projectDirs: readonly string[] | undefined,
): string[] {
  const roots = [
    join(homeDir, '.gemini', 'config', 'skills'),
    join(homeDir, '.agents', 'skills'),
    join(homeDir, '.claude', 'skills'),
    join(homeDir, '.codex', 'skills'),
    join(homeDir, '.pi', 'agent', 'skills'),
  ];
  for (const projDir of projectDirs ?? []) {
    const trimmed = nonEmptyTrimmed(projDir);
    if (trimmed === undefined) continue;
    roots.push(
      join(trimmed, '.cursor', 'rules'),
      join(trimmed, '.agents', 'skills'),
      join(trimmed, '.claude', 'skills'),
    );
  }
  return roots;
}

async function isUnderAnyAllowedRoot(
  canonicalTarget: string,
  allowedRoots: readonly string[],
): Promise<boolean> {
  for (const root of allowedRoots) {
    if (!existsSync(root)) continue;
    const canonicalRoot = await resolveCanonicalPath(root);
    if (isStrictSubpath(canonicalTarget, canonicalRoot)) {
      return true;
    }
  }
  return false;
}

async function isEqualOrUnderAnyAllowedRoot(
  canonicalDir: string,
  allowedRoots: readonly string[],
): Promise<boolean> {
  for (const root of allowedRoots) {
    if (!existsSync(root)) continue;
    const canonicalRoot = await resolveCanonicalPath(root);
    if (canonicalDir === canonicalRoot || isStrictSubpath(canonicalDir, canonicalRoot)) {
      return true;
    }
  }
  return false;
}

type ValidatedMountPlan =
  | {
      readonly isSymlink: true;
      readonly mountPath: string;
      readonly linkTarget: string;
    }
  | {
      readonly isSymlink: false;
      readonly mountPath: string;
      readonly isDirectory: boolean;
    };

export async function archiveContextAssetSafe(
  assetId: string,
  assetMap: ReadonlyMap<string, FsScannedContextAsset>,
  options?: ContextAblationFsOptions,
): Promise<ContextAblationActionResult> {
  const asset = assetMap.get(assetId);
  if (asset === undefined) {
    return {
      ok: false,
      action: 'archive',
      assetId,
      error: `未找到上下文资产: ${assetId}`,
    };
  }

  if (!asset.canArchive) {
    return {
      ok: false,
      action: 'archive',
      assetId,
      error: '项目根或全局主指令文档不可自动归档，请使用精准消融 Prompt 改写',
    };
  }

  const targetPath = asset.archiveTargetPath;
  if (
    targetPath.trim().length === 0 ||
    hasPathTraversalSegment(targetPath) ||
    hasPathTraversalSegment(asset.path)
  ) {
    return {
      ok: false,
      action: 'archive',
      assetId,
      error: '检测到非法路径或路径穿越字符，已拒绝归档',
    };
  }

  if (
    isForbiddenBuiltinSkillPath(targetPath) ||
    isForbiddenBuiltinSkillPath(asset.path) ||
    isForbiddenCoreDocPath(targetPath) ||
    isForbiddenCoreDocPath(asset.path)
  ) {
    return {
      ok: false,
      action: 'archive',
      assetId,
      error: '系统内置只读目录或核心指令文件禁止归档',
    };
  }

  // Respect explicit synthetic overrides on archiveTargetPath (e.g. unit tests cloning an asset)
  const rawMounts: readonly FsAssetMount[] =
    asset.mounts !== undefined &&
    asset.mounts.length > 0 &&
    (asset.mounts.length > 1 ||
      resolve(asset.mounts[0]!.mountPath) === resolve(targetPath))
      ? asset.mounts
      : [
          {
            hostSource: asset.hostSource,
            filePath: asset.path,
            mountPath: targetPath,
            isSymlink: asset.isSymlink === true,
            isDirectory: asset.isDirectory,
          },
        ];

  const { homeDir, archiveRoot } = resolveFsRoots(options);
  const allowedRoots = buildAllowedArchiveRoots(homeDir, options?.projectDirs);
  const canonicalArchiveRoot = await resolveCanonicalPath(archiveRoot);

  // Full pre-flight validation of ALL mounts before touching disk
  const mountPlans: ValidatedMountPlan[] = [];
  for (const mount of rawMounts) {
    if (
      mount.mountPath.trim().length === 0 ||
      hasPathTraversalSegment(mount.mountPath) ||
      hasPathTraversalSegment(mount.filePath)
    ) {
      return {
        ok: false,
        action: 'archive',
        assetId,
        error: '检测到非法路径或路径穿越字符，已拒绝归档',
      };
    }

    if (
      isForbiddenBuiltinSkillPath(mount.mountPath) ||
      isForbiddenBuiltinSkillPath(mount.filePath) ||
      isForbiddenCoreDocPath(mount.mountPath) ||
      isForbiddenCoreDocPath(mount.filePath)
    ) {
      return {
        ok: false,
        action: 'archive',
        assetId,
        error: '系统内置只读目录或核心指令文件禁止归档',
      };
    }

    const resolvedMountPath = resolve(mount.mountPath);
    let mountLstat;
    try {
      mountLstat = await lstat(resolvedMountPath);
    } catch {
      return {
        ok: false,
        action: 'archive',
        assetId,
        error: `目标路径不存在: ${mount.mountPath}`,
      };
    }

    if (mount.isSymlink) {
      if (!mountLstat.isSymbolicLink()) {
        return {
          ok: false,
          action: 'archive',
          assetId,
          error: `预期为符号链接但实际类型不匹配: ${mount.mountPath}`,
        };
      }
      let linkTarget = mount.linkTarget;
      if (linkTarget === undefined || linkTarget.length === 0) {
        try {
          linkTarget = await readlink(resolvedMountPath);
        } catch {
          return {
            ok: false,
            action: 'archive',
            assetId,
            error: `无法读取符号链接目标: ${mount.mountPath}`,
          };
        }
      }

      const canonicalParent = await resolveCanonicalPath(dirname(resolvedMountPath));
      if (
        isForbiddenBuiltinSkillPath(canonicalParent) ||
        isStrictSubpath(canonicalParent, canonicalArchiveRoot) ||
        !(await isEqualOrUnderAnyAllowedRoot(canonicalParent, allowedRoots))
      ) {
        return {
          ok: false,
          action: 'archive',
          assetId,
          error: `符号链接所在父目录不在允许归档的根目录白名单内: ${mount.mountPath}`,
        };
      }

      mountPlans.push({
        isSymlink: true,
        mountPath: resolvedMountPath,
        linkTarget,
      });
    } else {
      const canonicalTarget = await resolveCanonicalPath(resolvedMountPath);
      if (
        isForbiddenBuiltinSkillPath(canonicalTarget) ||
        isForbiddenCoreDocPath(canonicalTarget)
      ) {
        return {
          ok: false,
          action: 'archive',
          assetId,
          error: '规范路径指向系统内置只读目录或核心指令文件，已拒绝归档',
        };
      }

      if (!(await isUnderAnyAllowedRoot(canonicalTarget, allowedRoots))) {
        return {
          ok: false,
          action: 'archive',
          assetId,
          error: `目标路径不在允许归档的根目录白名单内: ${mount.mountPath}`,
        };
      }

      if (isStrictSubpath(canonicalTarget, canonicalArchiveRoot)) {
        return {
          ok: false,
          action: 'archive',
          assetId,
          error: '目标已位于归档目录内，无需重复归档',
        };
      }

      mountPlans.push({
        isSymlink: false,
        mountPath: resolvedMountPath,
        isDirectory: mount.isDirectory,
      });
    }
  }

  const archivedAt = options?.nowMs ?? Date.now();
  let bundleDir = join(archiveRoot, `${asset.id}-${archivedAt}`);
  if (existsSync(bundleDir)) {
    bundleDir = join(
      archiveRoot,
      `${asset.id}-${archivedAt}-${Math.random().toString(16).slice(2, 6)}`,
    );
  }
  const metaPath = join(bundleDir, 'meta.json');

  const completedOps: FsArchivedMount[] = [];

  async function rollbackCompletedArchiveOps(): Promise<void> {
    for (let i = completedOps.length - 1; i >= 0; i -= 1) {
      const op = completedOps[i]!;
      if (op.kind === 'symlink') {
        await mkdir(dirname(op.originalPath), { recursive: true }).catch(() => undefined);
        await symlink(op.linkTarget, op.originalPath).catch(() => undefined);
      } else {
        await movePathAtomic(op.archivePath, op.originalPath).catch(() => undefined);
      }
    }
    await rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
  }

  try {
    await mkdir(bundleDir, { recursive: true });
    for (let idx = 0; idx < mountPlans.length; idx += 1) {
      const plan = mountPlans[idx]!;
      if (plan.isSymlink) {
        await unlink(plan.mountPath);
        completedOps.push({
          kind: 'symlink',
          originalPath: plan.mountPath,
          linkTarget: plan.linkTarget,
        });
      } else {
        const destPath = join(bundleDir, `mount-${idx}`);
        await movePathAtomic(plan.mountPath, destPath);
        completedOps.push({
          kind: 'path',
          originalPath: plan.mountPath,
          archivePath: destPath,
          isDirectory: plan.isDirectory,
        });
      }
    }

    await writeFile(
      metaPath,
      JSON.stringify(
        {
          id: asset.id,
          name: asset.name,
          archivedAt,
          archivedMounts: completedOps,
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch (error) {
    await rollbackCompletedArchiveOps();
    return {
      ok: false,
      action: 'archive',
      assetId,
      error: `归档移动失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const primaryArchivePath =
    completedOps.length === 1 && completedOps[0]!.kind === 'path'
      ? completedOps[0]!.archivePath
      : metaPath;
  const mountedPaths = completedOps.map((op) => op.originalPath);
  const hasSymlinkMount = completedOps.some((op) => op.kind === 'symlink');

  const record: FsArchivedContextAsset = {
    id: asset.id,
    name: asset.name,
    archivePath: primaryArchivePath,
    originalPath: resolve(targetPath),
    kind: asset.kind,
    scope: asset.scope,
    hostSource: asset.hostSource,
    byteSize: asset.byteSize,
    estimatedTokens: asset.estimatedTokens,
    indexEstimatedTokens: asset.indexEstimatedTokens,
    archivedAt,
    isDirectory: asset.isDirectory,
    isSymlink: asset.isSymlink ?? hasSymlinkMount,
    mountCount: completedOps.length,
    mountedPaths,
    ...(asset.canonicalSourcePath !== undefined
      ? { canonicalSourcePath: asset.canonicalSourcePath }
      : {}),
    archivedMounts: completedOps,
  };

  try {
    const existing = await readManifestEntries(archiveRoot);
    const nextEntries = existing.filter((e) => e.id !== asset.id);
    nextEntries.push(record);
    await writeManifestEntriesAtomic(archiveRoot, nextEntries);
  } catch (error) {
    await rollbackCompletedArchiveOps();
    return {
      ok: false,
      action: 'archive',
      assetId,
      error: `归档清单写入失败，已回滚: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return {
    ok: true,
    action: 'archive',
    assetId,
    archivePath: primaryArchivePath,
  };
}

export async function restoreContextAssetSafe(
  assetId: string,
  options?: ContextAblationFsOptions,
): Promise<ContextAblationActionResult> {
  const { archiveRoot } = resolveFsRoots(options);
  const existing = await readManifestEntries(archiveRoot);
  const entry = existing.find((e) => e.id === assetId);

  if (entry === undefined) {
    return {
      ok: false,
      action: 'restore',
      assetId,
      error: `归档清单中未找到可还原的资产: ${assetId}`,
    };
  }

  if (
    hasPathTraversalSegment(entry.archivePath) ||
    hasPathTraversalSegment(entry.originalPath)
  ) {
    return {
      ok: false,
      action: 'restore',
      assetId,
      error: '归档清单中的路径包含非法穿越片段，已拒绝还原',
    };
  }

  const canonicalArchiveRoot = await resolveCanonicalPath(archiveRoot);
  const canonicalEntryArchivePath = await resolveCanonicalPath(entry.archivePath);
  if (!isStrictSubpath(canonicalEntryArchivePath, canonicalArchiveRoot)) {
    return {
      ok: false,
      action: 'restore',
      assetId,
      error: '归档载荷不在合法归档根目录内，已拒绝还原',
    };
  }

  const mountsToRestore: readonly FsArchivedMount[] =
    entry.archivedMounts !== undefined && entry.archivedMounts.length > 0
      ? entry.archivedMounts
      : [
          {
            kind: 'path',
            originalPath: entry.originalPath,
            archivePath: entry.archivePath,
            isDirectory: entry.isDirectory,
          },
        ];

  // Full pre-flight validation & conflict check across all mounts
  for (const m of mountsToRestore) {
    if (hasPathTraversalSegment(m.originalPath)) {
      return {
        ok: false,
        action: 'restore',
        assetId,
        error: '归档清单中的路径包含非法穿越片段，已拒绝还原',
      };
    }

    if (
      isForbiddenBuiltinSkillPath(m.originalPath) ||
      isForbiddenCoreDocPath(m.originalPath)
    ) {
      return {
        ok: false,
        action: 'restore',
        assetId,
        error: '目标还原路径受保护，禁止覆写系统内置目录或核心指令文件',
      };
    }

    if (m.kind === 'path') {
      if (hasPathTraversalSegment(m.archivePath)) {
        return {
          ok: false,
          action: 'restore',
          assetId,
          error: '归档清单中的路径包含非法穿越片段，已拒绝还原',
        };
      }
      const canonicalMountPayload = await resolveCanonicalPath(m.archivePath);
      if (!existsSync(m.archivePath) || !isStrictSubpath(canonicalMountPayload, canonicalArchiveRoot)) {
        return {
          ok: false,
          action: 'restore',
          assetId,
          error: '归档载荷不在合法归档根目录内，已拒绝还原',
        };
      }
    }

    // Never overwrite an existing file, directory, or symlink at originalPath
    let originalAlreadyExists = false;
    try {
      await lstat(m.originalPath);
      originalAlreadyExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        originalAlreadyExists = true;
      }
    }

    if (originalAlreadyExists) {
      return {
        ok: false,
        action: 'restore',
        assetId,
        error: `原路径已存在文件或目录，已安全拒绝覆盖: ${m.originalPath}`,
      };
    }
  }

  const restoredOps: FsArchivedMount[] = [];
  try {
    for (const m of mountsToRestore) {
      await mkdir(dirname(m.originalPath), { recursive: true });
      if (m.kind === 'symlink') {
        await symlink(m.linkTarget, m.originalPath);
      } else {
        await movePathAtomic(m.archivePath, m.originalPath);
      }
      restoredOps.push(m);
    }
  } catch (error) {
    for (let i = restoredOps.length - 1; i >= 0; i -= 1) {
      const op = restoredOps[i]!;
      if (op.kind === 'symlink') {
        await unlink(op.originalPath).catch(() => undefined);
      } else {
        await movePathAtomic(op.originalPath, op.archivePath).catch(() => undefined);
      }
    }
    return {
      ok: false,
      action: 'restore',
      assetId,
      error: `还原移动失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  // Clean up bundle meta.json and empty bundle wrapper directory if inside archiveRoot
  const bundleDir = dirname(entry.archivePath);
  const canonicalBundleDir = await resolveCanonicalPath(bundleDir);
  if (isStrictSubpath(canonicalBundleDir, canonicalArchiveRoot)) {
    await unlink(join(bundleDir, 'meta.json')).catch(() => undefined);
    await rmdir(bundleDir).catch(() => undefined);
  }

  const nextEntries = existing.filter((e) => e.id !== assetId);
  await writeManifestEntriesAtomic(archiveRoot, nextEntries);

  return {
    ok: true,
    action: 'restore',
    assetId,
    restoredPath: entry.originalPath,
  };
}
