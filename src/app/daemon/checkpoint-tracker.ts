import type {
  WaveCheckpointInfo,
  WaveCheckpointStatus,
  WorkWave,
  WorkspaceCheckpointInput,
} from '../../domain/types.js';
import type {
  WaveCheckpointPort,
  WaveCheckpointRollbackResult,
} from '../../ports/index.js';
import { errorMessage, nonEmpty, normalizeCwdKey } from './session-helpers.js';

const MAX_TRACKED_WAVES_PER_CWD = 10;

export interface WaveCheckpointTrackerOptions {
  readonly checkpointPort: WaveCheckpointPort;
  readonly onUpdated: (cwdKey: string) => void;
  readonly now?: () => number;
  readonly onLog?: (message: string) => void;
}

interface TrackedWaveCheckpoint {
  readonly waveId: string;
  cwd: string;
  status: 'capturing' | WaveCheckpointStatus;
  checkpointId?: string;
  capturedAt?: number;
  lastObservedFiles: readonly string[];
  rollbackFiles: readonly string[];
  canUndoRollback: boolean;
  lastActionAt?: number;
  lastActionSummary?: string;
  inFlight: boolean;
  capturePromise?: Promise<void>;
}

interface TrackedCwdCheckpoints {
  cwd: string;
  readonly cwdKey: string;
  latestWaveId?: string;
  readonly waves: Map<string, TrackedWaveCheckpoint>;
}

function normalizeObservedPath(rawPath: string, cwd: string): string | undefined {
  let cleaned = rawPath.replace(/\\/gu, '/').replace(/\/+/gu, '/').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  const normCwd = normalizeCwdKey(cwd);
  if (normCwd.length > 0) {
    const prefix = normCwd === '/' ? '/' : `${normCwd}/`;
    if (cleaned.startsWith(prefix)) {
      cleaned = cleaned.slice(prefix.length);
    }
  }
  cleaned = cleaned.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
  if (cleaned.length === 0 || cleaned === '.') {
    return undefined;
  }
  return cleaned;
}

function extractWaveFiles(wave: WorkWave, cwd: string): readonly string[] {
  const rawPaths =
    wave.codeChanges !== undefined && wave.codeChanges.length > 0
      ? wave.codeChanges.map((change) => change.path)
      : wave.touchedFiles;
  const deduped: string[] = [];
  for (const raw of rawPaths) {
    const normalized = normalizeObservedPath(raw, cwd);
    if (normalized !== undefined && !deduped.includes(normalized)) {
      deduped.push(normalized);
    }
  }
  return deduped;
}

/**
 * Per-workspace Wave checkpoint lifecycle tracker for LiveDaemon.
 *
 * Captures a zero-pollution baseline once per unique `waveId` (never overwriting
 * an existing wave baseline on subsequent refreshes), surfaces `WaveCheckpointInfo`
 * for `buildWorkWaves`, exposes `hasActiveCheckpoint(cwd)` for P6 reversibility
 * escalation, and coordinates scoped rollback + lossless undo.
 */
export class WaveCheckpointTracker {
  private readonly checkpointPort: WaveCheckpointPort;
  private readonly onUpdated: (cwdKey: string) => void;
  private readonly nowFn: () => number;
  private readonly onLog?: (message: string) => void;
  private readonly entries = new Map<string, TrackedCwdCheckpoints>();
  private stopped = false;

  constructor(options: WaveCheckpointTrackerOptions) {
    this.checkpointPort = options.checkpointPort;
    this.onUpdated = options.onUpdated;
    this.nowFn = options.now ?? (() => Date.now());
    if (options.onLog !== undefined) {
      this.onLog = options.onLog;
    }
  }

  observeWorkspaceWave(cwd: string, wave: WorkWave | undefined): void {
    if (this.stopped || wave === undefined) {
      return;
    }
    const cwdKey = normalizeCwdKey(cwd);
    if (cwdKey.length === 0) {
      return;
    }

    const cwdEntry = this.getOrCreateCwdEntry(cwd, cwdKey);
    cwdEntry.latestWaveId = wave.id;

    const observedFiles = extractWaveFiles(wave, cwd);
    const existing = cwdEntry.waves.get(wave.id);
    if (existing !== undefined) {
      existing.cwd = cwd;
      existing.lastObservedFiles = observedFiles;
      if (
        (existing.status === 'ready' || existing.status === 'undone') &&
        observedFiles.length > 0
      ) {
        existing.rollbackFiles = observedFiles;
      }
      return;
    }

    const tracked: TrackedWaveCheckpoint = {
      waveId: wave.id,
      cwd,
      status: 'capturing',
      lastObservedFiles: observedFiles,
      rollbackFiles: observedFiles,
      canUndoRollback: false,
      inFlight: true,
    };
    this.insertWaveEntry(cwdEntry, tracked);
    this.startCapture(cwdEntry, tracked);
  }

  ensureCheckpoint(cwd: string, waveId: string): void {
    if (this.stopped) {
      return;
    }
    const cwdKey = normalizeCwdKey(cwd);
    const cleanWaveId = nonEmpty(waveId);
    if (cwdKey.length === 0 || cleanWaveId === undefined) {
      return;
    }

    const cwdEntry = this.getOrCreateCwdEntry(cwd, cwdKey);
    if (cwdEntry.latestWaveId === undefined) {
      cwdEntry.latestWaveId = cleanWaveId;
    }
    if (cwdEntry.waves.has(cleanWaveId)) {
      return;
    }

    const tracked: TrackedWaveCheckpoint = {
      waveId: cleanWaveId,
      cwd,
      status: 'capturing',
      lastObservedFiles: [],
      rollbackFiles: [],
      canUndoRollback: false,
      inFlight: true,
    };
    this.insertWaveEntry(cwdEntry, tracked);
    this.startCapture(cwdEntry, tracked);
  }

  hasActiveCheckpoint(cwd: string): boolean {
    const cwdKey = normalizeCwdKey(cwd);
    if (cwdKey.length === 0) {
      return false;
    }
    const cwdEntry = this.entries.get(cwdKey);
    if (cwdEntry === undefined || cwdEntry.latestWaveId === undefined) {
      return false;
    }
    const tracked = cwdEntry.waves.get(cwdEntry.latestWaveId);
    return tracked !== undefined && (tracked.status === 'ready' || tracked.status === 'undone');
  }

  getCheckpointInputMap(): ReadonlyMap<string, WorkspaceCheckpointInput> {
    const map = new Map<string, WorkspaceCheckpointInput>();
    for (const [cwdKey, cwdEntry] of this.entries) {
      if (cwdEntry.latestWaveId === undefined) {
        continue;
      }
      const tracked = cwdEntry.waves.get(cwdEntry.latestWaveId);
      if (
        tracked === undefined ||
        tracked.status === 'capturing' ||
        tracked.status === 'unavailable' ||
        tracked.checkpointId === undefined ||
        tracked.capturedAt === undefined
      ) {
        continue;
      }
      const checkpoint: WaveCheckpointInfo = {
        checkpointId: tracked.checkpointId,
        waveId: tracked.waveId,
        status: tracked.status,
        capturedAt: tracked.capturedAt,
        rollbackFileCount: tracked.rollbackFiles.length,
        rollbackFiles: tracked.rollbackFiles,
        canUndoRollback: tracked.canUndoRollback,
        ...(tracked.lastActionAt === undefined ? {} : { lastActionAt: tracked.lastActionAt }),
        ...(tracked.lastActionSummary === undefined
          ? {}
          : { lastActionSummary: tracked.lastActionSummary }),
      };
      map.set(cwdKey, {
        waveId: tracked.waveId,
        checkpoint,
      });
    }
    return map;
  }

  async rollbackWave(params: {
    readonly cwd: string;
    readonly waveId: string;
    readonly checkpointId?: string;
    readonly filePaths?: readonly string[];
  }): Promise<WaveCheckpointRollbackResult> {
    const cwdKey = normalizeCwdKey(params.cwd);
    const cwdEntry = cwdKey.length > 0 ? this.entries.get(cwdKey) : undefined;
    const tracked = this.findTrackedWave(cwdEntry, params.waveId, params.checkpointId);

    if (tracked?.capturePromise !== undefined) {
      await tracked.capturePromise;
    }

    const checkpointId = tracked?.checkpointId ?? nonEmpty(params.checkpointId);
    if (checkpointId === undefined) {
      return {
        ok: false,
        checkpointId: '',
        restoredFiles: [],
        removedNewFiles: [],
        summary: '当前波次暂无可用快照',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    const targetFiles =
      params.filePaths !== undefined && params.filePaths.length > 0
        ? params.filePaths
        : (tracked?.lastObservedFiles ?? []);
    if (targetFiles.length === 0) {
      return {
        ok: false,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '本轮无可回退的工作区文件',
        error: 'NO_VALID_FILES',
      };
    }

    const result = await this.checkpointPort.rollback({
      checkpointId,
      cwd: params.cwd,
      filePaths: targetFiles,
    });

    if (result.ok && tracked !== undefined && cwdEntry !== undefined) {
      tracked.status = 'rolled_back';
      tracked.canUndoRollback = true;
      tracked.lastActionAt = this.nowFn();
      tracked.lastActionSummary = result.summary;
      tracked.rollbackFiles = [...result.restoredFiles, ...result.removedNewFiles];
      if (!this.stopped) {
        this.onUpdated(cwdEntry.cwdKey);
      }
    }

    return result;
  }

  async undoWaveRollback(params: {
    readonly cwd: string;
    readonly waveId: string;
    readonly checkpointId?: string;
  }): Promise<WaveCheckpointRollbackResult> {
    const cwdKey = normalizeCwdKey(params.cwd);
    const cwdEntry = cwdKey.length > 0 ? this.entries.get(cwdKey) : undefined;
    const tracked = this.findTrackedWave(cwdEntry, params.waveId, params.checkpointId);

    if (tracked?.capturePromise !== undefined) {
      await tracked.capturePromise;
    }

    const checkpointId = tracked?.checkpointId ?? nonEmpty(params.checkpointId);
    if (checkpointId === undefined) {
      return {
        ok: false,
        checkpointId: '',
        restoredFiles: [],
        removedNewFiles: [],
        summary: '未找到可撤销的回退记录',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    const result = await this.checkpointPort.undoRollback(checkpointId, params.cwd);

    if (result.ok && tracked !== undefined && cwdEntry !== undefined) {
      tracked.status = 'undone';
      tracked.canUndoRollback = false;
      tracked.lastActionAt = this.nowFn();
      tracked.lastActionSummary = result.summary;
      if (tracked.lastObservedFiles.length > 0) {
        tracked.rollbackFiles = tracked.lastObservedFiles;
      }
      if (!this.stopped) {
        this.onUpdated(cwdEntry.cwdKey);
      }
    }

    return result;
  }

  stop(): void {
    this.stopped = true;
  }

  private getOrCreateCwdEntry(cwd: string, cwdKey: string): TrackedCwdCheckpoints {
    let cwdEntry = this.entries.get(cwdKey);
    if (cwdEntry === undefined) {
      cwdEntry = {
        cwd,
        cwdKey,
        waves: new Map<string, TrackedWaveCheckpoint>(),
      };
      this.entries.set(cwdKey, cwdEntry);
    } else {
      cwdEntry.cwd = cwd;
    }
    return cwdEntry;
  }

  private insertWaveEntry(
    cwdEntry: TrackedCwdCheckpoints,
    tracked: TrackedWaveCheckpoint,
  ): void {
    cwdEntry.waves.set(tracked.waveId, tracked);
    while (cwdEntry.waves.size > MAX_TRACKED_WAVES_PER_CWD) {
      const oldestKey = cwdEntry.waves.keys().next().value;
      if (oldestKey === undefined || oldestKey === tracked.waveId) {
        break;
      }
      cwdEntry.waves.delete(oldestKey);
    }
  }

  private findTrackedWave(
    cwdEntry: TrackedCwdCheckpoints | undefined,
    waveId: string,
    checkpointId?: string,
  ): TrackedWaveCheckpoint | undefined {
    if (cwdEntry === undefined) {
      return undefined;
    }
    const cleanCkptId = nonEmpty(checkpointId);
    if (cleanCkptId !== undefined) {
      for (const item of cwdEntry.waves.values()) {
        if (item.checkpointId === cleanCkptId) {
          return item;
        }
      }
    }
    return cwdEntry.waves.get(waveId);
  }

  private startCapture(
    cwdEntry: TrackedCwdCheckpoints,
    tracked: TrackedWaveCheckpoint,
  ): void {
    const promise = (async () => {
      try {
        const result = await this.checkpointPort.capture(tracked.cwd, tracked.waveId);
        if (this.stopped) {
          return;
        }
        if (result === null) {
          tracked.status = 'unavailable';
          return;
        }
        tracked.checkpointId = result.checkpointId;
        tracked.capturedAt = result.capturedAt;
        tracked.status = 'ready';
        this.onUpdated(cwdEntry.cwdKey);
      } catch (error) {
        tracked.status = 'unavailable';
        this.onLog?.(
          `wave checkpoint capture failed for ${cwdEntry.cwdKey} (${tracked.waveId}): ${errorMessage(error)}`,
        );
      } finally {
        tracked.inFlight = false;
        tracked.capturePromise = undefined;
      }
    })();
    tracked.capturePromise = promise;
  }
}
