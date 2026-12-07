import type { SessionDiskFootprint } from '../../domain/types.js';
import type {
  SessionFootprintProbeInput,
  SessionFootprintProbePort,
} from '../../ports/live.js';
import { errorMessage, nonEmpty } from './session-helpers.js';

const DEFAULT_THROTTLE_MS = 60_000;

export interface SessionFootprintTrackerOptions {
  readonly probe: SessionFootprintProbePort;
  readonly throttleMs?: number;
  readonly now?: () => number;
  readonly onUpdated?: (sessionId: string) => void;
  readonly onLog?: (message: string) => void;
}

export interface ObserveFootprintOptions {
  readonly forceRefresh?: boolean;
}

interface TrackedFootprintEntry {
  readonly sessionId: string;
  latestInput: SessionFootprintProbeInput;
  lastCheckedAt?: number;
  refreshAgain: boolean;
}

function positiveOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function hasMeaningfulFootprintChange(
  previous: SessionDiskFootprint | undefined,
  next: SessionDiskFootprint | undefined,
): boolean {
  if (previous === undefined && next === undefined) {
    return false;
  }
  if (previous === undefined || next === undefined) {
    return true;
  }
  return (
    previous.totalBytes !== next.totalBytes ||
    previous.tempFileCount !== next.tempFileCount ||
    previous.inspectPath !== next.inspectPath
  );
}

/**
 * Throttled, single-in-flight read-only session disk footprint tracker for LiveDaemon.
 *
 * Samples session file / artifact / trashable temp sizes at most once per
 * `throttleMs` (default 60s) unless `forceRefresh: true` (e.g. on settle),
 * preventing redundant FS walks while keeping WorkspaceSummary footprints fresh.
 */
export class SessionFootprintTracker {
  private readonly probe: SessionFootprintProbePort;
  private readonly throttleMs: number;
  private readonly nowFn: () => number;
  private readonly onUpdated?: (sessionId: string) => void;
  private readonly onLog?: (message: string) => void;
  private readonly entries = new Map<string, TrackedFootprintEntry>();
  private readonly bySessionId = new Map<string, SessionDiskFootprint>();
  private readonly inFlightSessions = new Set<string>();
  private stopped = false;

  constructor(options: SessionFootprintTrackerOptions) {
    this.probe = options.probe;
    this.throttleMs = positiveOrDefault(options.throttleMs, DEFAULT_THROTTLE_MS);
    this.nowFn = options.now ?? (() => Date.now());
    if (options.onUpdated !== undefined) {
      this.onUpdated = options.onUpdated;
    }
    if (options.onLog !== undefined) {
      this.onLog = options.onLog;
    }
  }

  observeSession(
    input: SessionFootprintProbeInput,
    options?: ObserveFootprintOptions,
  ): void {
    if (this.stopped) {
      return;
    }
    const sessionId = nonEmpty(input.sessionId);
    if (sessionId === undefined) {
      return;
    }

    let entry = this.entries.get(sessionId);
    if (entry === undefined) {
      entry = {
        sessionId,
        latestInput: { ...input, sessionId },
        refreshAgain: false,
      };
      this.entries.set(sessionId, entry);
    } else {
      entry.latestInput = { ...input, sessionId };
    }

    if (this.inFlightSessions.has(sessionId)) {
      if (options?.forceRefresh === true) {
        entry.refreshAgain = true;
      }
      return;
    }

    const now = this.nowFn();
    if (
      options?.forceRefresh !== true &&
      entry.lastCheckedAt !== undefined &&
      now - entry.lastCheckedAt < this.throttleMs
    ) {
      return;
    }

    void this.runProbe(entry);
  }

  getFootprintMap(): ReadonlyMap<string, SessionDiskFootprint> {
    return new Map(this.bySessionId);
  }

  prune(activeSessionIds: ReadonlySet<string>): void {
    for (const sessionId of [...this.entries.keys()]) {
      if (!activeSessionIds.has(sessionId)) {
        this.entries.delete(sessionId);
        this.bySessionId.delete(sessionId);
      }
    }
    for (const sessionId of [...this.bySessionId.keys()]) {
      if (!activeSessionIds.has(sessionId)) {
        this.bySessionId.delete(sessionId);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  private async runProbe(entry: TrackedFootprintEntry): Promise<void> {
    const { sessionId } = entry;
    this.inFlightSessions.add(sessionId);
    entry.lastCheckedAt = this.nowFn();
    const inputSnapshot = entry.latestInput;
    let changed = false;

    try {
      const footprint = await this.probe.probe(inputSnapshot);
      if (this.stopped || !this.entries.has(sessionId)) {
        return;
      }
      const previous = this.bySessionId.get(sessionId);
      changed = hasMeaningfulFootprintChange(previous, footprint);
      if (footprint === undefined) {
        this.bySessionId.delete(sessionId);
      } else {
        this.bySessionId.set(sessionId, footprint);
      }
    } catch (error) {
      this.onLog?.(`session footprint probe failed for ${sessionId}: ${errorMessage(error)}`);
    } finally {
      this.inFlightSessions.delete(sessionId);
      entry.lastCheckedAt = this.nowFn();
    }

    if (this.stopped || !this.entries.has(sessionId)) {
      return;
    }
    if (changed) {
      this.onUpdated?.(sessionId);
    }
    if (entry.refreshAgain) {
      entry.refreshAgain = false;
      void this.runProbe(entry);
    }
  }
}
