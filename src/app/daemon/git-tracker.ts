import type { WorkspaceGitInput, WorkspaceGroundTruth } from '../../domain/types.js';
import type { GroundTruthPort } from '../../ports/index.js';
import { errorMessage, nonEmpty, normalizeCwdKey } from './session-helpers.js';

const DEFAULT_MIN_REFRESH_MS = 3500;
const DEFAULT_NON_REPO_BACKOFF_MS = 30_000;

export interface GitWorkspaceTrackerOptions {
  readonly groundTruth: GroundTruthPort;
  readonly onUpdated: (cwdKey: string) => void;
  readonly now?: () => number;
  readonly minRefreshMs?: number;
  readonly nonRepoBackoffMs?: number;
  readonly onLog?: (message: string) => void;
}

export interface ObserveWorkspaceOptions {
  readonly waveKey?: string;
  readonly isBusy: boolean;
  readonly forceRefresh?: boolean;
}

interface TrackedWorkspaceEntry {
  cwd: string;
  readonly cwdKey: string;
  latest?: WorkspaceGroundTruth;
  baseline?: WorkspaceGroundTruth;
  baselineWaveKey?: string;
  pendingBaselineWaveKey?: string;
  fingerprint?: string;
  lastCheckedAt?: number;
  inFlight: boolean;
  refreshAgain: boolean;
}

function fingerprintGroundTruth(truth: WorkspaceGroundTruth): string {
  const deltas = [...(truth.fileDeltas ?? [])]
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    )
    .map((delta) => [
      delta.path,
      delta.status,
      delta.addedLines,
      delta.removedLines,
    ]);
  return JSON.stringify([
    truth.isGitRepo,
    truth.branch ?? '',
    truth.headCommit ?? '',
    truth.modifiedFiles,
    truth.untrackedFiles,
    deltas,
  ]);
}

function positiveOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Throttled, single-in-flight read-only Git workspace tracker for LiveDaemon.
 *
 * Maintains per-cwd latest snapshots and turn/wave baselines while preventing
 * redundant git subprocess storms via refresh throttling, non-repo backoff,
 * and structural fingerprint deduplication.
 */
export class GitWorkspaceTracker {
  private readonly groundTruth: GroundTruthPort;
  private readonly onUpdated: (cwdKey: string) => void;
  private readonly nowFn: () => number;
  private readonly minRefreshMs: number;
  private readonly nonRepoBackoffMs: number;
  private readonly onLog?: (message: string) => void;
  private readonly entries = new Map<string, TrackedWorkspaceEntry>();
  private stopped = false;

  constructor(options: GitWorkspaceTrackerOptions) {
    this.groundTruth = options.groundTruth;
    this.onUpdated = options.onUpdated;
    this.nowFn = options.now ?? (() => Date.now());
    this.minRefreshMs = positiveOrDefault(options.minRefreshMs, DEFAULT_MIN_REFRESH_MS);
    this.nonRepoBackoffMs = positiveOrDefault(
      options.nonRepoBackoffMs,
      DEFAULT_NON_REPO_BACKOFF_MS,
    );
    if (options.onLog !== undefined) {
      this.onLog = options.onLog;
    }
  }

  observeWorkspace(cwd: string, opts: ObserveWorkspaceOptions): void {
    if (this.stopped) {
      return;
    }
    const cwdKey = normalizeCwdKey(cwd);
    if (cwdKey.length === 0) {
      return;
    }

    let entry = this.entries.get(cwdKey);
    if (entry === undefined) {
      entry = {
        cwd,
        cwdKey,
        inFlight: false,
        refreshAgain: false,
      };
      this.entries.set(cwdKey, entry);
    } else {
      entry.cwd = cwd;
    }

    const waveKey = nonEmpty(opts.waveKey);
    if (waveKey !== undefined && waveKey !== entry.baselineWaveKey) {
      if (entry.latest?.isGitRepo === true) {
        entry.baseline = entry.latest;
        entry.baselineWaveKey = waveKey;
        entry.pendingBaselineWaveKey = undefined;
      } else {
        entry.pendingBaselineWaveKey = waveKey;
      }
    }

    if (entry.inFlight) {
      if (opts.forceRefresh === true) {
        entry.refreshAgain = true;
      }
      return;
    }

    const now = this.nowFn();
    if (
      entry.latest?.isGitRepo === false &&
      entry.lastCheckedAt !== undefined &&
      now - entry.lastCheckedAt < this.nonRepoBackoffMs
    ) {
      return;
    }

    if (
      opts.forceRefresh !== true &&
      entry.lastCheckedAt !== undefined &&
      now - entry.lastCheckedAt < this.minRefreshMs
    ) {
      return;
    }

    void this.runInspect(entry);
  }

  getGitTruthMap(): ReadonlyMap<string, WorkspaceGitInput> {
    const map = new Map<string, WorkspaceGitInput>();
    for (const [cwdKey, entry] of this.entries) {
      if (entry.latest === undefined) {
        continue;
      }
      map.set(cwdKey, {
        latest: entry.latest,
        ...(entry.baseline === undefined ? {} : { baseline: entry.baseline }),
        ...(entry.baselineWaveKey === undefined
          ? {}
          : { baselineWaveKey: entry.baselineWaveKey }),
      });
    }
    return map;
  }

  prune(activeCwdKeys: ReadonlySet<string>): void {
    for (const [cwdKey, entry] of this.entries) {
      if (!activeCwdKeys.has(cwdKey) && !entry.inFlight) {
        this.entries.delete(cwdKey);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  private async runInspect(entry: TrackedWorkspaceEntry): Promise<void> {
    entry.inFlight = true;
    entry.lastCheckedAt = this.nowFn();
    let changed = false;

    try {
      const snapshot = await this.groundTruth.inspect(entry.cwd);
      if (this.stopped) {
        return;
      }
      entry.latest = snapshot;
      if (
        snapshot.isGitRepo &&
        entry.pendingBaselineWaveKey !== undefined &&
        entry.pendingBaselineWaveKey !== entry.baselineWaveKey
      ) {
        entry.baseline = snapshot;
        entry.baselineWaveKey = entry.pendingBaselineWaveKey;
        entry.pendingBaselineWaveKey = undefined;
      }
      const nextFingerprint = fingerprintGroundTruth(snapshot);
      if (nextFingerprint !== entry.fingerprint) {
        entry.fingerprint = nextFingerprint;
        changed = true;
      }
    } catch (error) {
      this.onLog?.(`git inspect failed for ${entry.cwdKey}: ${errorMessage(error)}`);
    } finally {
      entry.inFlight = false;
      entry.lastCheckedAt = this.nowFn();
    }

    if (this.stopped) {
      return;
    }
    if (changed) {
      this.onUpdated(entry.cwdKey);
    }
    if (entry.refreshAgain) {
      entry.refreshAgain = false;
      if (entry.latest?.isGitRepo !== false) {
        void this.runInspect(entry);
      }
    }
  }
}
