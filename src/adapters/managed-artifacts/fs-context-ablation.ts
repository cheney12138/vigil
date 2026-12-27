// ============================================================================
// FsContextAblationAdapter — ContextAblationPort 的本地文件系统实现
//
// 职责：
// - 封装 `scanRawContextAssets`、`countTranscriptAssetOpens` 与 domain 纯函数
//   `buildContextAblationSnapshot`，输出完整的上下文与 Skill 消融审计快照；
// - 封装 `archiveContextAssetSafe` / `restoreContextAssetSafe`，在操作成功后
//   自动刷新快照并返回给调用方（IPC / CLI / 灵动岛）。
// ============================================================================

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  buildContextAblationSnapshot,
  extractContextReferences,
  type RawScannedContextAsset,
} from '../../domain/context-ablation.js';
import type {
  ContextAblationActionResult,
  ContextAblationSnapshot,
  DeadContextReference,
} from '../../domain/types.js';
import type { ContextAblationPort } from '../../ports/index.js';
import {
  archiveContextAssetSafe,
  countTranscriptAssetOpens,
  restoreContextAssetSafe,
  scanRawContextAssets,
  type ContextAblationFsOptions,
  type FsScannedContextAsset,
} from './context-ablation-fs.js';

const DEFAULT_WINDOW_DAYS = 30;
const MIN_WINDOW_DAYS = 1;
const MAX_WINDOW_DAYS = 365;
const DEFAULT_CACHE_TTL_MS = 60_000;

export interface FsContextAblationAdapterOptions {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly defaultProjectDirs?: readonly string[];
  readonly getProjectDirs?: () => readonly string[];
  readonly now?: () => number;
  readonly maxSessions?: number;
  readonly cacheTtlMs?: number;
}

function clampWindowDays(windowDays: number | undefined): number {
  if (typeof windowDays !== 'number' || !Number.isFinite(windowDays)) {
    return DEFAULT_WINDOW_DAYS;
  }
  return Math.min(MAX_WINDOW_DAYS, Math.max(MIN_WINDOW_DAYS, Math.round(windowDays)));
}

function mergeProjectDirs(
  ...groups: ReadonlyArray<readonly string[] | undefined>
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of groups) {
    if (group === undefined) {
      continue;
    }
    for (const raw of group) {
      const trimmed = raw.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) {
        continue;
      }
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function buildScanCacheKey(windowDays: number, projectDirs: readonly string[]): string {
  const sortedDirs = [...projectDirs].sort((a, b) => a.localeCompare(b));
  return `${windowDays}\0${sortedDirs.join('\0')}`;
}

interface ProjectRefManifest {
  readonly hasPackageJson: boolean;
  readonly packageScripts: ReadonlySet<string>;
  readonly hasMakefile: boolean;
  readonly makefileTargets: ReadonlySet<string>;
}

const HOST_HIDDEN_MARKER_DIRS: ReadonlySet<string> = new Set([
  '.claude',
  '.agents',
  '.gemini',
  '.codex',
  '.cursor',
  '.pi',
  '.workbuddy',
  '.dsh',
]);

const MAKEFILE_NAMES: readonly string[] = ['Makefile', 'makefile', 'GNUmakefile'];
const MAKEFILE_TARGET_RE = /^([A-Za-z0-9._-]+(?:\s+[A-Za-z0-9._-]+)*)\s*:(?![=])/u;

function resolveAssetProjectRoot(
  assetPath: string,
  projectDirs: readonly string[],
): string | undefined {
  const resolvedAsset = resolve(assetPath);
  let bestMatch: string | undefined;
  for (const rawDir of projectDirs) {
    const resolvedDir = resolve(rawDir);
    if (
      resolvedAsset === resolvedDir ||
      resolvedAsset.startsWith(`${resolvedDir}/`)
    ) {
      if (bestMatch === undefined || resolvedDir.length > bestMatch.length) {
        bestMatch = resolvedDir;
      }
    }
  }
  if (bestMatch !== undefined) {
    return bestMatch;
  }

  let current = dirname(resolvedAsset);
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      existsSync(resolve(current, '.git')) ||
      existsSync(resolve(current, 'package.json')) ||
      MAKEFILE_NAMES.some((name) => existsSync(resolve(current, name)))
    ) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    const seg = current.slice(parent.length + 1);
    if (HOST_HIDDEN_MARKER_DIRS.has(seg)) {
      return parent;
    }
    current = parent;
  }
  return undefined;
}

function parseMakefileTargets(content: string): ReadonlySet<string> {
  const targets = new Set<string>();
  const lines = content.replace(/\r\n?/gu, '\n').split('\n');
  for (const line of lines) {
    if (line.length === 0 || line[0] === ' ' || line[0] === '\t' || line[0] === '#') {
      continue;
    }
    if (line[0] === '.') {
      continue;
    }
    const match = MAKEFILE_TARGET_RE.exec(line);
    if (match?.[1] === undefined) {
      continue;
    }
    for (const target of match[1].split(/\s+/u)) {
      if (target.length > 0 && !target.includes('%') && !target.startsWith('$')) {
        targets.add(target);
      }
    }
  }
  return targets;
}

function loadProjectRefManifest(
  projectRoot: string,
  cache: Map<string, ProjectRefManifest>,
): ProjectRefManifest {
  const cached = cache.get(projectRoot);
  if (cached !== undefined) {
    return cached;
  }

  let hasPackageJson = false;
  const packageScripts = new Set<string>();
  const pkgPath = resolve(projectRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
      hasPackageJson = true;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'scripts' in parsed &&
        parsed.scripts !== null &&
        typeof parsed.scripts === 'object'
      ) {
        for (const key of Object.keys(parsed.scripts)) {
          packageScripts.add(key);
        }
      }
    } catch {
      // Unparseable package.json: treat as unavailable so we don't emit false positives.
      hasPackageJson = false;
    }
  }

  let hasMakefile = false;
  let makefileTargets: ReadonlySet<string> = new Set();
  for (const name of MAKEFILE_NAMES) {
    const mfPath = resolve(projectRoot, name);
    if (!existsSync(mfPath)) {
      continue;
    }
    try {
      makefileTargets = parseMakefileTargets(readFileSync(mfPath, 'utf8'));
      hasMakefile = true;
      break;
    } catch {
      // Ignore unreadable Makefile.
    }
  }

  const manifest: ProjectRefManifest = {
    hasPackageJson,
    packageScripts,
    hasMakefile,
    makefileTargets,
  };
  cache.set(projectRoot, manifest);
  return manifest;
}

/**
 * Verifies extracted backtick file paths and script references for a
 * project-scoped context asset against the local filesystem, `package.json`,
 * and `Makefile`. Global assets are skipped to avoid cross-repo false positives.
 */
export function auditAssetDeadReferences(
  asset: Pick<FsScannedContextAsset, 'path' | 'scope' | 'content'>,
  projectDirs: readonly string[],
  manifestCache: Map<string, ProjectRefManifest> = new Map(),
): readonly DeadContextReference[] {
  if (asset.scope !== 'project') {
    return [];
  }
  const projectRoot = resolveAssetProjectRoot(asset.path, projectDirs);
  if (projectRoot === undefined) {
    return [];
  }

  const refs = extractContextReferences(asset.content);
  if (refs.length === 0) {
    return [];
  }

  const manifest = loadProjectRefManifest(projectRoot, manifestCache);
  const assetDir = dirname(resolve(asset.path));
  const dead: DeadContextReference[] = [];

  for (const ref of refs) {
    if (ref.kind === 'script_command') {
      if (ref.runner === 'script_file') {
        const existsAtRoot = existsSync(resolve(projectRoot, ref.normalizedTarget));
        const existsAtAssetDir =
          assetDir !== projectRoot && existsSync(resolve(assetDir, ref.normalizedTarget));
        if (!existsAtRoot && !existsAtAssetDir) {
          dead.push({
            kind: 'script_command',
            rawText: ref.rawText,
            line: ref.line,
            reason: `脚本文件已不存在：${ref.normalizedTarget}`,
          });
        }
      } else if (ref.runner === 'make') {
        if (manifest.hasMakefile && !manifest.makefileTargets.has(ref.normalizedTarget)) {
          dead.push({
            kind: 'script_command',
            rawText: ref.rawText,
            line: ref.line,
            reason: `Makefile 中无此目标：${ref.normalizedTarget}`,
          });
        }
      } else if (
        (ref.runner === 'npm' || ref.runner === 'pnpm' || ref.runner === 'yarn') &&
        manifest.hasPackageJson &&
        !manifest.packageScripts.has(ref.normalizedTarget)
      ) {
        dead.push({
          kind: 'script_command',
          rawText: ref.rawText,
          line: ref.line,
          reason: `package.json 中无此脚本：${ref.normalizedTarget}`,
        });
      }
      continue;
    }

    const existsAtRoot = existsSync(resolve(projectRoot, ref.normalizedTarget));
    const existsAtAssetDir =
      assetDir !== projectRoot && existsSync(resolve(assetDir, ref.normalizedTarget));
    if (!existsAtRoot && !existsAtAssetDir) {
      dead.push({
        kind: 'file_path',
        rawText: ref.rawText,
        line: ref.line,
        reason: `路径已不存在：${ref.normalizedTarget}`,
      });
    }
  }

  return dead;
}

interface CachedScanEntry {
  readonly key: string;
  readonly cachedAtMs: number;
  readonly snapshot: ContextAblationSnapshot;
}

/**
 * Local filesystem adapter implementing `ContextAblationPort`.
 */
export class FsContextAblationAdapter implements ContextAblationPort {
  private readonly options: FsContextAblationAdapterOptions;
  private readonly cacheTtlMs: number;
  private lastAssetMap: ReadonlyMap<string, FsScannedContextAsset> = new Map();
  private lastWindowDays = DEFAULT_WINDOW_DAYS;
  private lastProjectDirs: readonly string[] = [];
  private cachedScan: CachedScanEntry | undefined;
  private inFlightScans = new Map<string, Promise<ContextAblationSnapshot>>();
  private scanEpoch = 0;

  constructor(options: FsContextAblationAdapterOptions = {}) {
    this.options = options;
    this.cacheTtlMs =
      typeof options.cacheTtlMs === 'number' &&
      Number.isFinite(options.cacheTtlMs) &&
      options.cacheTtlMs >= 0
        ? options.cacheTtlMs
        : DEFAULT_CACHE_TTL_MS;
  }

  invalidateCache(): void {
    this.cachedScan = undefined;
    this.inFlightScans.clear();
    this.scanEpoch += 1;
  }

  async scan(options?: {
    readonly windowDays?: number;
    readonly projectDirs?: readonly string[];
    readonly force?: boolean;
  }): Promise<ContextAblationSnapshot> {
    const windowDays = clampWindowDays(options?.windowDays);
    const projectDirs = mergeProjectDirs(
      options?.projectDirs,
      this.options.defaultProjectDirs,
      this.options.getProjectDirs?.(),
    );
    const nowMs = this.options.now?.() ?? Date.now();
    const cacheKey = buildScanCacheKey(windowDays, projectDirs);

    if (options?.force === true) {
      this.invalidateCache();
    } else {
      if (
        this.cacheTtlMs > 0 &&
        this.cachedScan !== undefined &&
        this.cachedScan.key === cacheKey &&
        nowMs >= this.cachedScan.cachedAtMs &&
        nowMs - this.cachedScan.cachedAtMs < this.cacheTtlMs
      ) {
        return this.cachedScan.snapshot;
      }

      const existingInFlight = this.inFlightScans.get(cacheKey);
      if (existingInFlight !== undefined) {
        return existingInFlight;
      }
    }

    const startEpoch = this.scanEpoch;
    const scanPromise = this.executeScan(windowDays, projectDirs, nowMs, cacheKey, startEpoch);
    this.inFlightScans.set(cacheKey, scanPromise);
    try {
      return await scanPromise;
    } finally {
      if (this.inFlightScans.get(cacheKey) === scanPromise) {
        this.inFlightScans.delete(cacheKey);
      }
    }
  }

  private async executeScan(
    windowDays: number,
    projectDirs: readonly string[],
    nowMs: number,
    cacheKey: string,
    startEpoch: number,
  ): Promise<ContextAblationSnapshot> {
    const fsOptions = this.buildFsOptions(projectDirs, nowMs);

    const scanned = await scanRawContextAssets(fsOptions);
    const opens = await countTranscriptAssetOpens(scanned.assets, {
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
      windowDays,
      nowMs,
      ...(this.options.maxSessions !== undefined ? { maxSessions: this.options.maxSessions } : {}),
    });

    const manifestCache = new Map<string, ProjectRefManifest>();
    const mergedAssets: RawScannedContextAsset[] = scanned.assets.map((asset) => {
      const hit = opens.counts.get(asset.id);
      const openCount30d = hit?.openCount30d ?? 0;
      const lastOpenedAt = hit?.lastOpenedAt;
      const deadReferences = auditAssetDeadReferences(asset, projectDirs, manifestCache);
      return {
        id: asset.id,
        name: asset.name,
        path: asset.path,
        kind: asset.kind,
        scope: asset.scope,
        hostSource: asset.hostSource,
        content: asset.content,
        byteSize: asset.byteSize,
        estimatedTokens: asset.estimatedTokens,
        alwaysInPrompt: asset.alwaysInPrompt,
        indexEstimatedTokens: asset.indexEstimatedTokens,
        openCount30d,
        ...(lastOpenedAt !== undefined ? { lastOpenedAt } : {}),
        canArchive: asset.canArchive,
        ...(asset.isSymlink !== undefined ? { isSymlink: asset.isSymlink } : {}),
        ...(asset.mountCount !== undefined ? { mountCount: asset.mountCount } : {}),
        ...(asset.mountedPaths !== undefined ? { mountedPaths: asset.mountedPaths } : {}),
        ...(asset.canonicalSourcePath !== undefined
          ? { canonicalSourcePath: asset.canonicalSourcePath }
          : {}),
        ...(deadReferences.length > 0 ? { deadReferences } : {}),
      };
    });

    const snapshot = buildContextAblationSnapshot({
      scannedAt: nowMs,
      windowDays,
      scannedSessionsCount: opens.scannedSessionsCount,
      assets: mergedAssets,
      archivedAssets: scanned.archivedAssets,
    });

    this.lastAssetMap = scanned.assetMap;
    this.lastWindowDays = windowDays;
    this.lastProjectDirs = projectDirs;

    if (this.scanEpoch === startEpoch && this.cacheTtlMs > 0) {
      this.cachedScan = {
        key: cacheKey,
        cachedAtMs: nowMs,
        snapshot,
      };
    }

    return snapshot;
  }

  async archiveAsset(assetId: string): Promise<ContextAblationActionResult> {
    const cleanId = assetId.trim();
    const projectDirs = mergeProjectDirs(
      this.lastProjectDirs,
      this.options.defaultProjectDirs,
      this.options.getProjectDirs?.(),
    );
    const nowMs = this.options.now?.() ?? Date.now();
    const fsOptions = this.buildFsOptions(projectDirs, nowMs);

    if (!this.lastAssetMap.has(cleanId)) {
      const refreshed = await scanRawContextAssets(fsOptions);
      this.lastAssetMap = refreshed.assetMap;
      this.lastProjectDirs = projectDirs;
    }

    const res = await archiveContextAssetSafe(cleanId, this.lastAssetMap, fsOptions);
    if (!res.ok) {
      return res;
    }

    this.invalidateCache();
    const snapshot = await this.scan({
      windowDays: this.lastWindowDays,
      projectDirs,
      force: true,
    });
    return {
      ...res,
      snapshot,
    };
  }

  async restoreAsset(assetId: string): Promise<ContextAblationActionResult> {
    const cleanId = assetId.trim();
    const projectDirs = mergeProjectDirs(
      this.lastProjectDirs,
      this.options.defaultProjectDirs,
      this.options.getProjectDirs?.(),
    );
    const nowMs = this.options.now?.() ?? Date.now();
    const fsOptions = this.buildFsOptions(projectDirs, nowMs);

    const res = await restoreContextAssetSafe(cleanId, fsOptions);
    if (!res.ok) {
      return res;
    }

    this.invalidateCache();
    const snapshot = await this.scan({
      windowDays: this.lastWindowDays,
      projectDirs,
      force: true,
    });
    return {
      ...res,
      snapshot,
    };
  }

  private buildFsOptions(
    projectDirs: readonly string[],
    nowMs: number,
  ): ContextAblationFsOptions {
    return {
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
      ...(this.options.vigilRoot !== undefined ? { vigilRoot: this.options.vigilRoot } : {}),
      ...(projectDirs.length > 0 ? { projectDirs } : {}),
      nowMs,
    };
  }
}

export function createFsContextAblationAdapter(
  options?: FsContextAblationAdapterOptions,
): FsContextAblationAdapter {
  return new FsContextAblationAdapter(options);
}
