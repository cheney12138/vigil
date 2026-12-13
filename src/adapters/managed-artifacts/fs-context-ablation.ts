// ============================================================================
// FsContextAblationAdapter — ContextAblationPort 的本地文件系统实现
//
// 职责：
// - 封装 `scanRawContextAssets`、`countTranscriptAssetOpens` 与 domain 纯函数
//   `buildContextAblationSnapshot`，输出完整的上下文与 Skill 消融审计快照；
// - 封装 `archiveContextAssetSafe` / `restoreContextAssetSafe`，在操作成功后
//   自动刷新快照并返回给调用方（IPC / CLI / 灵动岛）。
// ============================================================================

import {
  buildContextAblationSnapshot,
  type RawScannedContextAsset,
} from '../../domain/context-ablation.js';
import type {
  ContextAblationActionResult,
  ContextAblationSnapshot,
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

  private invalidateCache(): void {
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

    const mergedAssets: RawScannedContextAsset[] = scanned.assets.map((asset) => {
      const hit = opens.counts.get(asset.id);
      const openCount30d = hit?.openCount30d ?? 0;
      const lastOpenedAt = hit?.lastOpenedAt;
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
