import { createHash } from 'node:crypto';

import type { WorkWave, WorkspaceSilentRiskInput } from '../../domain/types.js';
import type { WaveDiffFetcherPort } from '../../ports/index.js';
import { errorMessage, normalizeCwdKey } from './session-helpers.js';

const DEFAULT_MIN_REFRESH_MS = 3_000;

export interface SilentRiskTrackerOptions {
  readonly fetcher: WaveDiffFetcherPort;
  readonly onUpdated: (cwdKey: string) => void;
  readonly now?: () => number;
  readonly minRefreshMs?: number;
  readonly onLog?: (message: string) => void;
}

interface TrackedSilentRiskEntry {
  cwd: string;
  readonly cwdKey: string;
  latestWave: WorkWave;
  latestSignature: string;
  lastDispatchedSignature?: string;
  riskInput?: WorkspaceSilentRiskInput;
  fingerprint?: string;
  lastCheckedAt?: number;
  inFlight: boolean;
  refreshAgain: boolean;
}

function positiveOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function buildWaveCodeSignature(wave: WorkWave): string {
  const changes = (wave.codeChanges ?? []).map((change) => [
    change.path,
    change.addedLines,
    change.removedLines,
    change.editCount,
  ]);
  return JSON.stringify([wave.id, changes]);
}

function fingerprintSilentRiskInput(input: WorkspaceSilentRiskInput): string {
  const diffs = input.fileDiffs.map((diff) => {
    const semanticHash =
      diff.semanticFindings !== undefined && diff.semanticFindings.length > 0
        ? createHash('sha256')
            .update(
              JSON.stringify(
                diff.semanticFindings.map((f) => [f.code, f.label, f.line ?? 0]),
              ),
            )
            .digest('hex')
            .slice(0, 16)
        : '';
    return [
      diff.filePath,
      diff.unifiedDiff.length,
      createHash('sha256').update(diff.unifiedDiff).digest('hex').slice(0, 16),
      diff.semanticTestAudited === true,
      diff.semanticFindings?.length ?? 0,
      semanticHash,
      diff.contractChanges?.length ?? 0,
      diff.symbolReferences?.length ?? 0,
    ];
  });
  return JSON.stringify([input.waveId, diffs]);
}

/**
 * Throttled, single-in-flight wave-scoped diff tracker for LiveDaemon.
 *
 * Fetches read-only unified diffs strictly for the latest WorkWave's `codeChanges`
 * with fingerprint deduplication so unchanged diffs never trigger redundant IPC broadcasts.
 */
export class SilentRiskTracker {
  private readonly fetcher: WaveDiffFetcherPort;
  private readonly onUpdated: (cwdKey: string) => void;
  private readonly nowFn: () => number;
  private readonly minRefreshMs: number;
  private readonly onLog?: (message: string) => void;
  private readonly entries = new Map<string, TrackedSilentRiskEntry>();
  private stopped = false;

  constructor(options: SilentRiskTrackerOptions) {
    this.fetcher = options.fetcher;
    this.onUpdated = options.onUpdated;
    this.nowFn = options.now ?? (() => Date.now());
    this.minRefreshMs = positiveOrDefault(options.minRefreshMs, DEFAULT_MIN_REFRESH_MS);
    if (options.onLog !== undefined) {
      this.onLog = options.onLog;
    }
  }

  observeWorkspaceWave(
    cwd: string,
    wave: WorkWave | undefined,
    forceRefresh = false,
  ): void {
    if (this.stopped || wave === undefined || (wave.codeChanges?.length ?? 0) === 0) {
      return;
    }
    const cwdKey = normalizeCwdKey(cwd);
    if (cwdKey.length === 0) {
      return;
    }

    const signature = buildWaveCodeSignature(wave);
    let entry = this.entries.get(cwdKey);
    if (entry === undefined) {
      entry = {
        cwd,
        cwdKey,
        latestWave: wave,
        latestSignature: signature,
        inFlight: false,
        refreshAgain: false,
      };
      this.entries.set(cwdKey, entry);
    } else {
      entry.cwd = cwd;
      entry.latestWave = wave;
      entry.latestSignature = signature;
    }

    const signatureChanged = entry.lastDispatchedSignature !== signature;

    if (entry.inFlight) {
      if (forceRefresh || signatureChanged) {
        entry.refreshAgain = true;
      }
      return;
    }

    const now = this.nowFn();
    if (
      !forceRefresh &&
      !signatureChanged &&
      entry.lastCheckedAt !== undefined &&
      now - entry.lastCheckedAt < this.minRefreshMs
    ) {
      return;
    }

    void this.runFetch(entry);
  }

  getSilentRiskInputMap(): ReadonlyMap<string, WorkspaceSilentRiskInput> {
    const map = new Map<string, WorkspaceSilentRiskInput>();
    for (const [cwdKey, entry] of this.entries) {
      if (entry.riskInput !== undefined) {
        map.set(cwdKey, entry.riskInput);
      }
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

  private async runFetch(entry: TrackedSilentRiskEntry): Promise<void> {
    entry.inFlight = true;
    entry.lastCheckedAt = this.nowFn();
    const waveSnapshot = entry.latestWave;
    const cwdSnapshot = entry.cwd;
    entry.lastDispatchedSignature = entry.latestSignature;
    const filePaths = (waveSnapshot.codeChanges ?? []).map((change) => change.path);
    let changed = false;

    try {
      const fileDiffs = await this.fetcher.fetchWaveDiffs({
        cwd: cwdSnapshot,
        filePaths,
      });
      if (this.stopped) {
        return;
      }

      if (fileDiffs.length === 0) {
        if (entry.fingerprint === undefined) {
          entry.fingerprint = 'none';
        } else if (entry.fingerprint !== 'none') {
          entry.fingerprint = 'none';
          entry.riskInput = undefined;
          changed = true;
        }
      } else {
        const nextInput: WorkspaceSilentRiskInput = {
          waveId: waveSnapshot.id,
          fileDiffs,
        };
        const nextFingerprint = fingerprintSilentRiskInput(nextInput);
        if (nextFingerprint !== entry.fingerprint) {
          entry.fingerprint = nextFingerprint;
          entry.riskInput = nextInput;
          changed = true;
        }
      }
    } catch (error) {
      this.onLog?.(`wave diff fetch failed for ${entry.cwdKey}: ${errorMessage(error)}`);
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
      void this.runFetch(entry);
    }
  }
}
