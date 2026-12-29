import type { FsPolicyEvaluator } from '../../adapters/policy/fs-policy-loader.js';
import type { WorkWave, WorkspacePolicyEvaluation } from '../../domain/types.js';
import { errorMessage, normalizeCwdKey } from './session-helpers.js';

const DEFAULT_MIN_REFRESH_MS = 2500;

export interface PolicyWorkspaceTrackerOptions {
  readonly evaluator: FsPolicyEvaluator;
  readonly onUpdated: (cwdKey: string) => void;
  readonly onEvaluationRecorded?: (cwd: string, evaluation: WorkspacePolicyEvaluation) => void;
  readonly now?: () => number;
  readonly minRefreshMs?: number;
  readonly onLog?: (message: string) => void;
}

interface TrackedPolicyEntry {
  cwd: string;
  readonly cwdKey: string;
  latestWave: WorkWave;
  evaluation?: WorkspacePolicyEvaluation;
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

function fingerprintEvaluation(evaluation: WorkspacePolicyEvaluation): string {
  return JSON.stringify([
    evaluation.waveId,
    evaluation.ruleCount,
    evaluation.codeViolations,
    evaluation.contractGaps,
    evaluation.contractExemptFiles ?? [],
  ]);
}

/**
 * Throttled, single-in-flight declarative policy evaluator tracker for LiveDaemon.
 *
 * Evaluates each workspace's latest WorkWave against `.agentpulse/rules.json`
 * (global + repo) with fingerprint deduplication so unchanged evaluations never
 * trigger redundant IPC broadcasts.
 */
export class PolicyWorkspaceTracker {
  private readonly evaluator: FsPolicyEvaluator;
  private readonly onUpdated: (cwdKey: string) => void;
  private readonly onEvaluationRecorded?: (
    cwd: string,
    evaluation: WorkspacePolicyEvaluation,
  ) => void;
  private readonly nowFn: () => number;
  private readonly minRefreshMs: number;
  private readonly onLog?: (message: string) => void;
  private readonly entries = new Map<string, TrackedPolicyEntry>();
  private stopped = false;

  constructor(options: PolicyWorkspaceTrackerOptions) {
    this.evaluator = options.evaluator;
    this.onUpdated = options.onUpdated;
    if (options.onEvaluationRecorded !== undefined) {
      this.onEvaluationRecorded = options.onEvaluationRecorded;
    }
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
    if (this.stopped || wave === undefined) {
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
        latestWave: wave,
        inFlight: false,
        refreshAgain: false,
      };
      this.entries.set(cwdKey, entry);
    } else {
      entry.cwd = cwd;
      entry.latestWave = wave;
    }

    if (entry.inFlight) {
      if (forceRefresh) {
        entry.refreshAgain = true;
      }
      return;
    }

    const now = this.nowFn();
    if (
      !forceRefresh &&
      entry.lastCheckedAt !== undefined &&
      now - entry.lastCheckedAt < this.minRefreshMs
    ) {
      return;
    }

    void this.runEvaluate(entry);
  }

  getPolicyEvaluationMap(): ReadonlyMap<string, WorkspacePolicyEvaluation> {
    const map = new Map<string, WorkspacePolicyEvaluation>();
    for (const [cwdKey, entry] of this.entries) {
      if (entry.evaluation !== undefined) {
        map.set(cwdKey, entry.evaluation);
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

  private async runEvaluate(entry: TrackedPolicyEntry): Promise<void> {
    entry.inFlight = true;
    entry.lastCheckedAt = this.nowFn();
    const waveSnapshot = entry.latestWave;
    const cwdSnapshot = entry.cwd;
    let changed = false;

    try {
      const evaluation = await this.evaluator.evaluateWave(cwdSnapshot, waveSnapshot);
      if (this.stopped) {
        return;
      }
      if (evaluation === undefined) {
        if (entry.fingerprint === undefined) {
          entry.fingerprint = 'none';
        } else if (entry.fingerprint !== 'none') {
          entry.fingerprint = 'none';
          entry.evaluation = undefined;
          changed = true;
        }
      } else {
        const nextFingerprint = fingerprintEvaluation(evaluation);
        if (nextFingerprint !== entry.fingerprint) {
          entry.fingerprint = nextFingerprint;
          entry.evaluation = evaluation;
          changed = true;
        }
      }
    } catch (error) {
      this.onLog?.(`policy evaluate failed for ${entry.cwdKey}: ${errorMessage(error)}`);
    } finally {
      entry.inFlight = false;
      entry.lastCheckedAt = this.nowFn();
    }

    if (this.stopped) {
      return;
    }
    if (changed) {
      if (
        entry.evaluation !== undefined &&
        (entry.evaluation.codeViolations.length > 0 || entry.evaluation.contractGaps.length > 0)
      ) {
        this.onEvaluationRecorded?.(cwdSnapshot, entry.evaluation);
      }
      this.onUpdated(entry.cwdKey);
    }
    if (entry.refreshAgain) {
      entry.refreshAgain = false;
      void this.runEvaluate(entry);
    }
  }
}
