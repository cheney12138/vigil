import type {
  WaveCheckpointBaselineQuality,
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
  waveId: string;
  cwd: string;
  status: 'capturing' | WaveCheckpointStatus;
  baselineQuality: WaveCheckpointBaselineQuality;
  sessionIds: readonly string[];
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
  const rawPaths = [
    ...(wave.codeChanges?.map((change) => change.path) ?? []),
    ...wave.touchedFiles,
  ];
  const deduped: string[] = [];
  for (const raw of rawPaths) {
    const normalized = normalizeObservedPath(raw, cwd);
    if (normalized !== undefined && !deduped.includes(normalized)) {
      deduped.push(normalized);
    }
  }
  return deduped;
}

function parseTurnWaveId(waveId: string):
  | {
      readonly kind: 'single' | 'orchestrated';
      readonly sessionId: string;
      readonly turnId: string;
    }
  | undefined {
  let kind: 'single' | 'orchestrated';
  let rest: string;
  if (waveId.startsWith('wave:single:')) {
    kind = 'single';
    rest = waveId.slice('wave:single:'.length);
  } else if (waveId.startsWith('wave:orchestrated:')) {
    kind = 'orchestrated';
    rest = waveId.slice('wave:orchestrated:'.length);
  } else {
    return undefined;
  }
  const sepIdx = rest.lastIndexOf(':');
  if (sepIdx <= 0 || sepIdx === rest.length - 1) {
    return undefined;
  }
  return {
    kind,
    sessionId: rest.slice(0, sepIdx),
    turnId: rest.slice(sepIdx + 1),
  };
}

function extractSessionIdsFromWaveId(waveId: string): readonly string[] {
  const parsed = parseTurnWaveId(waveId);
  if (parsed !== undefined) {
    return [parsed.sessionId];
  }
  if (waveId.startsWith('wave:parallel:')) {
    const out: string[] = [];
    for (const part of waveId.slice('wave:parallel:'.length).split('+')) {
      const clean = nonEmpty(part);
      if (clean !== undefined && !out.includes(clean)) {
        out.push(clean);
      }
    }
    return out;
  }
  return [];
}

function extractWaveSessionIds(wave: WorkWave): readonly string[] {
  const out: string[] = [];
  const add = (value: string | undefined): void => {
    const clean = nonEmpty(value);
    if (clean !== undefined && !out.includes(clean)) {
      out.push(clean);
    }
  };
  for (const worker of wave.workers) {
    add(worker.sessionId);
  }
  add(wave.primarySessionId);
  for (const id of extractSessionIdsFromWaveId(wave.id)) {
    add(id);
  }
  return out;
}

function isInheritableStatus(status: TrackedWaveCheckpoint['status']): boolean {
  return status === 'capturing' || status === 'ready' || status === 'undone';
}

/**
 * Per-workspace Wave checkpoint lifecycle tracker for LiveDaemon.
 *
 * Captures a zero-pollution baseline once per unique `waveId` (never overwriting
 * an existing wave baseline on subsequent refreshes), inherits pre-mutation baselines
 * across dynamic wave ID transitions, surfaces `WaveCheckpointInfo` for `buildWorkWaves`,
 * exposes `hasActiveCheckpoint(cwd)` for P6 reversibility escalation, and coordinates
 * scoped rollback + lossless undo.
 */
export class WaveCheckpointTracker {
  private readonly checkpointPort: WaveCheckpointPort;
  private readonly onUpdated: (cwdKey: string) => void;
  private readonly nowFn: () => number;
  private readonly onLog?: (message: string) => void;
  private readonly entries = new Map<string, TrackedCwdCheckpoints>();
  private readonly hydratedCwds = new Set<string>();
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

    if (!this.hydratedCwds.has(cwdKey) && this.checkpointPort.listForRepo !== undefined) {
      this.hydratedCwds.add(cwdKey);
      void this.hydrateCwd(cwd, cwdKey);
    }

    const observedFiles = extractWaveFiles(wave, cwd);
    const sessionIds = extractWaveSessionIds(wave);
    const existing = cwdEntry.waves.get(wave.id);
    if (existing !== undefined) {
      existing.cwd = cwd;
      if (sessionIds.length > 0) {
        existing.sessionIds = sessionIds;
      }
      existing.lastObservedFiles = observedFiles;
      if (
        (existing.status === 'ready' || existing.status === 'undone') &&
        observedFiles.length > 0
      ) {
        existing.rollbackFiles = observedFiles;
      }
      return;
    }

    const inherited = this.tryInheritBaseline(cwdEntry, cwd, wave, sessionIds, observedFiles);
    if (inherited !== undefined) {
      return;
    }

    const hasObservedMutations =
      wave.mutationCount > 0 || (wave.codeChanges !== undefined && wave.codeChanges.length > 0);
    const tracked: TrackedWaveCheckpoint = {
      waveId: wave.id,
      cwd,
      status: 'capturing',
      baselineQuality: hasObservedMutations ? 'post_mutation' : 'pre_mutation',
      sessionIds,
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
      baselineQuality: 'pre_mutation',
      sessionIds: extractSessionIdsFromWaveId(cleanWaveId),
      lastObservedFiles: [],
      rollbackFiles: [],
      canUndoRollback: false,
      inFlight: true,
    };
    this.insertWaveEntry(cwdEntry, tracked);
    this.startCapture(cwdEntry, tracked);
  }

  hasInFlightCapture(cwd: string): boolean {
    const cwdKey = normalizeCwdKey(cwd);
    if (cwdKey.length === 0) {
      return false;
    }
    const cwdEntry = this.entries.get(cwdKey);
    if (cwdEntry === undefined) {
      return false;
    }
    for (const tracked of cwdEntry.waves.values()) {
      if (tracked.inFlight && tracked.capturePromise !== undefined) {
        return true;
      }
    }
    return false;
  }

  async waitForActiveCheckpoint(cwd: string, timeoutMs = 1500): Promise<boolean> {
    const cwdKey = normalizeCwdKey(cwd);
    if (cwdKey.length === 0) {
      return false;
    }
    const cwdEntry = this.entries.get(cwdKey);
    if (cwdEntry === undefined) {
      return false;
    }
    const pendingPromises: Promise<void>[] = [];
    for (const tracked of cwdEntry.waves.values()) {
      if (tracked.inFlight && tracked.capturePromise !== undefined) {
        pendingPromises.push(tracked.capturePromise);
      }
    }
    if (pendingPromises.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pendingPromises).then(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, timeoutMs));
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
    return this.hasActiveCheckpoint(cwd);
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
    return (
      tracked !== undefined &&
      (tracked.status === 'ready' || tracked.status === 'undone') &&
      tracked.baselineQuality !== 'post_mutation'
    );
  }

  getCheckpointInputMap(): ReadonlyMap<string, WorkspaceCheckpointInput> {
    const map = new Map<string, WorkspaceCheckpointInput>();
    for (const [cwdKey, cwdEntry] of this.entries) {
      if (cwdEntry.latestWaveId === undefined) {
        continue;
      }
      const input = this.toWorkspaceCheckpointInput(cwdEntry.waves.get(cwdEntry.latestWaveId));
      if (input !== undefined) {
        map.set(cwdKey, input);
      }
    }
    return map;
  }

  getCheckpointInputByWaveIdMap(): ReadonlyMap<string, WorkspaceCheckpointInput> {
    const map = new Map<string, WorkspaceCheckpointInput>();
    for (const cwdEntry of this.entries.values()) {
      for (const tracked of cwdEntry.waves.values()) {
        const input = this.toWorkspaceCheckpointInput(tracked);
        if (input !== undefined) {
          map.set(tracked.waveId, input);
        }
      }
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

    let targetFiles: readonly string[];
    if (params.filePaths === undefined || params.filePaths.length === 0) {
      targetFiles = tracked?.lastObservedFiles ?? [];
    } else if (
      params.filePaths.length === 50 &&
      tracked !== undefined &&
      tracked.lastObservedFiles.length > 50
    ) {
      const observedSet = new Set(tracked.lastObservedFiles);
      const allInObserved = params.filePaths.every((filePath) => observedSet.has(filePath));
      targetFiles = allInObserved ? tracked.lastObservedFiles : params.filePaths;
    } else {
      targetFiles = params.filePaths;
    }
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

    if (result.ok || result.safetyCheckpointId !== undefined) {
      const targetCwdEntry =
        cwdEntry ?? (cwdKey.length > 0 ? this.getOrCreateCwdEntry(params.cwd, cwdKey) : undefined);
      if (targetCwdEntry !== undefined) {
        const targetTracked =
          tracked ?? this.createTrackedFromMutation(params.cwd, params.waveId, checkpointId);
        if (tracked === undefined) {
          this.insertWaveEntry(targetCwdEntry, targetTracked);
          if (targetCwdEntry.latestWaveId === undefined) {
            targetCwdEntry.latestWaveId = params.waveId;
          }
        }
        targetTracked.status = 'rolled_back';
        targetTracked.canUndoRollback = true;
        targetTracked.lastActionAt = this.nowFn();
        targetTracked.lastActionSummary = result.summary;
        targetTracked.rollbackFiles = [...result.restoredFiles, ...result.removedNewFiles];
        if (!this.stopped) {
          this.onUpdated(targetCwdEntry.cwdKey);
        }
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

    if (result.ok) {
      const targetCwdEntry =
        cwdEntry ?? (cwdKey.length > 0 ? this.getOrCreateCwdEntry(params.cwd, cwdKey) : undefined);
      if (targetCwdEntry !== undefined) {
        const targetTracked =
          tracked ?? this.createTrackedFromMutation(params.cwd, params.waveId, checkpointId);
        if (tracked === undefined) {
          this.insertWaveEntry(targetCwdEntry, targetTracked);
          if (targetCwdEntry.latestWaveId === undefined) {
            targetCwdEntry.latestWaveId = params.waveId;
          }
        }
        targetTracked.status = 'undone';
        targetTracked.canUndoRollback = false;
        targetTracked.lastActionAt = this.nowFn();
        targetTracked.lastActionSummary = result.summary;
        if (targetTracked.lastObservedFiles.length > 0) {
          targetTracked.rollbackFiles = targetTracked.lastObservedFiles;
        } else {
          const undoneFiles = [...result.restoredFiles, ...result.removedNewFiles];
          if (undoneFiles.length > 0) {
            targetTracked.rollbackFiles = undoneFiles;
          }
        }
        if (!this.stopped) {
          this.onUpdated(targetCwdEntry.cwdKey);
        }
      }
    }

    return result;
  }

  stop(): void {
    this.stopped = true;
  }

  private toWorkspaceCheckpointInput(
    tracked: TrackedWaveCheckpoint | undefined,
  ): WorkspaceCheckpointInput | undefined {
    if (
      tracked === undefined ||
      tracked.status === 'capturing' ||
      tracked.status === 'unavailable' ||
      tracked.checkpointId === undefined ||
      tracked.capturedAt === undefined
    ) {
      return undefined;
    }
    const checkpoint: WaveCheckpointInfo = {
      checkpointId: tracked.checkpointId,
      waveId: tracked.waveId,
      status: tracked.status,
      capturedAt: tracked.capturedAt,
      rollbackFileCount: tracked.rollbackFiles.length,
      rollbackFiles: tracked.rollbackFiles,
      canUndoRollback: tracked.canUndoRollback,
      ...(tracked.baselineQuality === 'post_mutation'
        ? { baselineQuality: tracked.baselineQuality }
        : {}),
      ...(tracked.lastActionAt === undefined ? {} : { lastActionAt: tracked.lastActionAt }),
      ...(tracked.lastActionSummary === undefined
        ? {}
        : { lastActionSummary: tracked.lastActionSummary }),
    };
    return {
      waveId: tracked.waveId,
      checkpoint,
    };
  }

  private tryInheritBaseline(
    cwdEntry: TrackedCwdCheckpoints,
    cwd: string,
    wave: WorkWave,
    sessionIds: readonly string[],
    observedFiles: readonly string[],
  ): TrackedWaveCheckpoint | undefined {
    const parsed = parseTurnWaveId(wave.id);
    if (parsed !== undefined && parsed.turnId !== 'latest') {
      const altKind = parsed.kind === 'single' ? 'orchestrated' : 'single';
      const candidateKeys = [
        `wave:${parsed.kind}:${parsed.sessionId}:latest`,
        `wave:${altKind}:${parsed.sessionId}:latest`,
      ];
      for (const placeholderKey of candidateKeys) {
        const placeholder = cwdEntry.waves.get(placeholderKey);
        if (placeholder !== undefined && isInheritableStatus(placeholder.status)) {
          cwdEntry.waves.delete(placeholderKey);
          placeholder.waveId = wave.id;
          placeholder.cwd = cwd;
          if (sessionIds.length > 0) {
            placeholder.sessionIds = sessionIds;
          }
          placeholder.lastObservedFiles = observedFiles;
          if (observedFiles.length > 0) {
            placeholder.rollbackFiles = observedFiles;
          }
          this.insertWaveEntry(cwdEntry, placeholder);
          if ((placeholder.status === 'ready' || placeholder.status === 'undone') && !this.stopped) {
            this.onUpdated(cwdEntry.cwdKey);
          }
          return placeholder;
        }
      }
    }

    if (wave.id.startsWith('wave:parallel:') && sessionIds.length > 0) {
      const targetSet = new Set(sessionIds);
      const candidates: TrackedWaveCheckpoint[] = [];
      for (const candidate of cwdEntry.waves.values()) {
        if (
          isInheritableStatus(candidate.status) &&
          candidate.sessionIds.length > 0 &&
          candidate.sessionIds.every((sid) => targetSet.has(sid))
        ) {
          candidates.push(candidate);
        }
      }
      if (candidates.length > 0) {
        candidates.sort((left, right) => {
          const leftClean = left.baselineQuality === 'pre_mutation' ? 0 : 1;
          const rightClean = right.baselineQuality === 'pre_mutation' ? 0 : 1;
          if (leftClean !== rightClean) {
            return leftClean - rightClean;
          }
          const leftAt = left.capturedAt ?? Number.MAX_SAFE_INTEGER;
          const rightAt = right.capturedAt ?? Number.MAX_SAFE_INTEGER;
          if (leftAt !== rightAt) {
            return leftAt - rightAt;
          }
          const leftInFlight = left.inFlight ? 1 : 0;
          const rightInFlight = right.inFlight ? 1 : 0;
          return leftInFlight - rightInFlight;
        });
        const donor = candidates[0]!;
        if (donor.waveId.endsWith(':latest')) {
          cwdEntry.waves.delete(donor.waveId);
        }
        if (donor.status === 'ready' || donor.status === 'undone') {
          const inherited: TrackedWaveCheckpoint = {
            waveId: wave.id,
            cwd,
            status: donor.status,
            baselineQuality: donor.baselineQuality,
            sessionIds,
            ...(donor.checkpointId === undefined ? {} : { checkpointId: donor.checkpointId }),
            ...(donor.capturedAt === undefined ? {} : { capturedAt: donor.capturedAt }),
            lastObservedFiles: observedFiles,
            rollbackFiles: observedFiles.length > 0 ? observedFiles : donor.rollbackFiles,
            canUndoRollback: false,
            inFlight: false,
          };
          this.insertWaveEntry(cwdEntry, inherited);
          if (!this.stopped) {
            this.onUpdated(cwdEntry.cwdKey);
          }
          return inherited;
        }

        const inherited: TrackedWaveCheckpoint = {
          waveId: wave.id,
          cwd,
          status: 'capturing',
          baselineQuality: donor.baselineQuality,
          sessionIds,
          lastObservedFiles: observedFiles,
          rollbackFiles: observedFiles,
          canUndoRollback: false,
          inFlight: true,
        };
        const syncFromDonor = (): void => {
          if (this.stopped) {
            return;
          }
          if (donor.status === 'unavailable' || donor.status === 'rolled_back') {
            inherited.status = 'unavailable';
            return;
          }
          if (donor.checkpointId !== undefined) {
            inherited.checkpointId = donor.checkpointId;
          }
          if (donor.capturedAt !== undefined) {
            inherited.capturedAt = donor.capturedAt;
          }
          inherited.baselineQuality = donor.baselineQuality;
          inherited.status = donor.status;
          if (inherited.lastObservedFiles.length > 0) {
            inherited.rollbackFiles = inherited.lastObservedFiles;
          } else if (donor.rollbackFiles.length > 0) {
            inherited.rollbackFiles = donor.rollbackFiles;
          }
          this.onUpdated(cwdEntry.cwdKey);
        };
        if (donor.capturePromise !== undefined) {
          inherited.capturePromise = donor.capturePromise.then(syncFromDonor).finally(() => {
            inherited.inFlight = false;
            inherited.capturePromise = undefined;
          });
        } else {
          syncFromDonor();
          inherited.inFlight = false;
        }
        this.insertWaveEntry(cwdEntry, inherited);
        return inherited;
      }
    }

    return undefined;
  }

  private async hydrateCwd(cwd: string, cwdKey: string): Promise<void> {
    const listForRepo = this.checkpointPort.listForRepo;
    if (listForRepo === undefined || this.stopped) {
      return;
    }
    try {
      const summaries = await listForRepo(cwd);
      if (this.stopped || summaries.length === 0) {
        return;
      }
      const cwdEntry = this.getOrCreateCwdEntry(cwd, cwdKey);
      const remainingSlots = Math.max(0, MAX_TRACKED_WAVES_PER_CWD - cwdEntry.waves.size);
      if (remainingSlots === 0) {
        return;
      }

      const sortedNewestFirst = [...summaries].sort((left, right) => right.capturedAt - left.capturedAt);
      const existingCheckpointIds = new Set<string>();
      for (const existing of cwdEntry.waves.values()) {
        if (existing.checkpointId !== undefined) {
          existingCheckpointIds.add(existing.checkpointId);
        }
      }

      const toHydrate: typeof sortedNewestFirst = [];
      for (const item of sortedNewestFirst) {
        if (toHydrate.length >= remainingSlots) {
          break;
        }
        const cleanWaveId = nonEmpty(item.waveId);
        const cleanCheckpointId = nonEmpty(item.checkpointId);
        if (cleanWaveId === undefined || cleanCheckpointId === undefined) {
          continue;
        }
        if (cwdEntry.waves.has(cleanWaveId) || existingCheckpointIds.has(cleanCheckpointId)) {
          continue;
        }
        existingCheckpointIds.add(cleanCheckpointId);
        toHydrate.push(item);
      }

      if (toHydrate.length === 0) {
        return;
      }
      // Insert oldest-first so newer entries stay at the tail of insertion order.
      toHydrate.reverse();
      let hydratedCount = 0;
      for (const item of toHydrate) {
        const cleanWaveId = nonEmpty(item.waveId)!;
        const cleanCheckpointId = nonEmpty(item.checkpointId)!;
        const tracked: TrackedWaveCheckpoint = {
          waveId: cleanWaveId,
          cwd: nonEmpty(item.cwd) ?? cwd,
          status: item.status,
          baselineQuality: 'pre_mutation',
          sessionIds: extractSessionIdsFromWaveId(cleanWaveId),
          checkpointId: cleanCheckpointId,
          capturedAt: item.capturedAt,
          lastObservedFiles: item.rollbackFiles,
          rollbackFiles: item.rollbackFiles,
          canUndoRollback: item.canUndoRollback,
          ...(item.lastActionAt === undefined ? {} : { lastActionAt: item.lastActionAt }),
          inFlight: false,
        };
        this.insertWaveEntry(cwdEntry, tracked);
        if (cwdEntry.latestWaveId === undefined) {
          cwdEntry.latestWaveId = cleanWaveId;
        }
        hydratedCount += 1;
      }
      if (hydratedCount > 0 && !this.stopped) {
        this.onUpdated(cwdKey);
      }
    } catch (error) {
      this.onLog?.(`wave checkpoint hydration failed for ${cwdKey}: ${errorMessage(error)}`);
    }
  }

  private createTrackedFromMutation(
    cwd: string,
    waveId: string,
    checkpointId: string,
  ): TrackedWaveCheckpoint {
    return {
      waveId,
      cwd,
      status: 'ready',
      baselineQuality: 'pre_mutation',
      sessionIds: extractSessionIdsFromWaveId(waveId),
      checkpointId,
      capturedAt: this.nowFn(),
      lastObservedFiles: [],
      rollbackFiles: [],
      canUndoRollback: false,
      inFlight: false,
    };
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
      let evictKey: string | undefined;
      for (const [key, item] of cwdEntry.waves) {
        if (key === tracked.waveId || key === cwdEntry.latestWaveId || item.inFlight) {
          continue;
        }
        evictKey = key;
        break;
      }
      if (evictKey === undefined) {
        break;
      }
      cwdEntry.waves.delete(evictKey);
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
