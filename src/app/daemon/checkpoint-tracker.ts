import { isAbsolute, resolve as resolvePath } from 'node:path';

import { assembleFlightTimeline, buildFlightAnchorLabel } from '../../domain/flight-recorder.js';
import type {
  FlightAnchorDiffResult,
  FlightAnchorEntry,
  FlightAnchorFactRange,
  FlightAnchorKind,
  FlightAnchorTopologySummary,
  FlightTimelineSnapshot,
  WaveCheckpointBaselineQuality,
  WaveCheckpointInfo,
  WaveCheckpointStatus,
  WorkWave,
  WorkspaceCheckpointInput,
} from '../../domain/types.js';
import type {
  WaveCheckpointCaptureOptions,
  WaveCheckpointCaptureResult,
  WaveCheckpointPersistedSummary,
  WaveCheckpointPort,
  WaveCheckpointRollbackResult,
} from '../../ports/index.js';
import { errorMessage, nonEmpty, normalizeCwdKey } from './session-helpers.js';

const MAX_TRACKED_WAVES_PER_CWD = 10;
const ANCHOR_DEBOUNCE_MS = 1800;
const MAX_DEBOUNCE_ENTRIES = 512;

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
  anchorCount: number;
  latestAnchorKind?: FlightAnchorKind;
  latestAnchorLabel?: string;
  inFlight: boolean;
  capturePromise?: Promise<void>;
}

interface TrackedCwdCheckpoints {
  cwd: string;
  readonly cwdKey: string;
  repoRootKey?: string;
  latestWaveId?: string;
  readonly waves: Map<string, TrackedWaveCheckpoint>;
}

function isSameOrNestedWorkspaceKey(leftKey: string, rightKey: string): boolean {
  if (leftKey.length === 0 || rightKey.length === 0) {
    return false;
  }
  return (
    leftKey === rightKey ||
    (leftKey.length > 1 &&
      rightKey.length > 1 &&
      (leftKey.startsWith(`${rightKey}/`) || rightKey.startsWith(`${leftKey}/`)))
  );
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

function buildTopologySummaryFromWave(
  wave: WorkWave,
): FlightAnchorTopologySummary | undefined {
  const topology = wave.topology;
  if (topology === undefined || topology.nodes.length === 0) {
    return undefined;
  }
  const blockedNodes = topology.nodes.filter(
    (node) =>
      node.status === 'stalled' || node.status === 'waiting_user' || node.status === 'failed',
  ).length;
  const activeNodeLabels = topology.nodes
    .filter(
      (node) =>
        node.status === 'running' ||
        node.status === 'slow' ||
        node.status === 'waiting_user' ||
        node.status === 'stalled',
    )
    .map((node) => node.label.trim())
    .filter((label) => label.length > 0)
    .slice(0, 6);
  return {
    totalNodes: topology.summary.totalNodes,
    runningNodes: topology.summary.runningNodes,
    blockedNodes,
    activeNodeLabels,
  };
}

function buildFactRangeFromWave(wave: WorkWave): FlightAnchorFactRange | undefined {
  if (wave.actionCount <= 0 && !Number.isFinite(wave.startedAt)) {
    return undefined;
  }
  return {
    factCount: Math.max(0, wave.actionCount),
    ...(Number.isFinite(wave.startedAt) && wave.startedAt > 0
      ? { firstTimestamp: wave.startedAt }
      : {}),
    ...(wave.endedAt !== undefined && Number.isFinite(wave.endedAt) && wave.endedAt > 0
      ? { lastTimestamp: wave.endedAt }
      : {}),
  };
}

function summaryToFlightAnchorEntry(summary: WaveCheckpointPersistedSummary): FlightAnchorEntry {
  const anchorKind: FlightAnchorKind = summary.anchorKind ?? 'wave_start';
  const label = nonEmpty(summary.label) ?? buildFlightAnchorLabel(anchorKind);
  return {
    checkpointId: summary.checkpointId,
    waveId: summary.waveId,
    ...(summary.sessionId !== undefined ? { sessionId: summary.sessionId } : {}),
    anchorKind,
    label,
    capturedAt: summary.capturedAt,
    treeSha: summary.treeSha ?? '',
    status: summary.status,
    ...(summary.noCodeDiff !== undefined ? { noCodeDiff: summary.noCodeDiff } : {}),
    canUndoRollback: summary.canUndoRollback,
    ...(summary.safetyCheckpointId !== undefined
      ? { safetyCheckpointId: summary.safetyCheckpointId }
      : {}),
    ...(summary.factRange !== undefined ? { factRange: summary.factRange } : {}),
    ...(summary.topologySummary !== undefined
      ? { topologySummary: summary.topologySummary }
      : {}),
    ...(summary.diffFromPrev !== undefined ? { diffFromPrev: summary.diffFromPrev } : {}),
  };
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
  private readonly lastAnchorCaptureAt = new Map<string, number>();
  private stopped = false;

  constructor(options: WaveCheckpointTrackerOptions) {
    this.checkpointPort = options.checkpointPort;
    this.onUpdated = options.onUpdated;
    this.nowFn = options.now ?? (() => Date.now());
    if (options.onLog !== undefined) {
      this.onLog = options.onLog;
    }
  }

  observeWorkspaceWave(
    cwd: string,
    wave: WorkWave | undefined,
    factRangeOverride?: FlightAnchorFactRange,
  ): void {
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
      const hadObservedFiles = existing.lastObservedFiles.length > 0;
      existing.lastObservedFiles = observedFiles;
      if (existing.status === 'ready' || existing.status === 'undone') {
        if (observedFiles.length > 0) {
          existing.rollbackFiles = observedFiles;
        } else if (existing.status === 'ready' && hadObservedFiles) {
          existing.rollbackFiles = [];
        }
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
      anchorCount: 0,
      inFlight: true,
    };
    this.insertWaveEntry(cwdEntry, tracked);
    const primarySessionId = nonEmpty(wave.primarySessionId) ?? sessionIds[0];
    const factRange = factRangeOverride ?? buildFactRangeFromWave(wave);
    const topologySummary = buildTopologySummaryFromWave(wave);
    this.startCapture(cwdEntry, tracked, {
      anchorKind: 'wave_start',
      label: buildFlightAnchorLabel('wave_start'),
      ...(primarySessionId !== undefined ? { sessionId: primarySessionId } : {}),
      ...(factRange !== undefined ? { factRange } : {}),
      ...(topologySummary !== undefined ? { topologySummary } : {}),
    });
  }

  ensureCheckpoint(
    cwd: string,
    waveId: string,
    options?: {
      readonly sessionId?: string;
      readonly factRange?: FlightAnchorFactRange;
      readonly topologySummary?: FlightAnchorTopologySummary;
    },
  ): void {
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

    const sessionIds = extractSessionIdsFromWaveId(cleanWaveId);
    const cleanSessionId = nonEmpty(options?.sessionId) ?? sessionIds[0];
    const tracked: TrackedWaveCheckpoint = {
      waveId: cleanWaveId,
      cwd,
      status: 'capturing',
      baselineQuality: 'pre_mutation',
      sessionIds:
        cleanSessionId !== undefined && !sessionIds.includes(cleanSessionId)
          ? [cleanSessionId, ...sessionIds]
          : sessionIds,
      lastObservedFiles: [],
      rollbackFiles: [],
      canUndoRollback: false,
      anchorCount: 0,
      inFlight: true,
    };
    this.insertWaveEntry(cwdEntry, tracked);
    this.startCapture(cwdEntry, tracked, {
      anchorKind: 'wave_start',
      label: buildFlightAnchorLabel('wave_start'),
      ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
      ...(options?.factRange !== undefined ? { factRange: options.factRange } : {}),
      ...(options?.topologySummary !== undefined
        ? { topologySummary: options.topologySummary }
        : {}),
    });
  }

  async captureAnchor(input: {
    readonly cwd: string;
    readonly waveId: string;
    readonly sessionId?: string;
    readonly anchorKind: FlightAnchorKind;
    readonly label: string;
    readonly factRange?: FlightAnchorFactRange;
    readonly topologySummary?: FlightAnchorTopologySummary;
    readonly dedupeUnchangedTree?: boolean;
  }): Promise<WaveCheckpointCaptureResult | null> {
    if (this.stopped) {
      return null;
    }
    const cwdKey = normalizeCwdKey(input.cwd);
    const cleanWaveId = nonEmpty(input.waveId);
    if (cwdKey.length === 0 || cleanWaveId === undefined) {
      return null;
    }

    const now = this.nowFn();
    if (input.anchorKind !== 'wave_start') {
      const debounceKey = `${cwdKey}\0${cleanWaveId}\0${input.anchorKind}`;
      const prevAt = this.lastAnchorCaptureAt.get(debounceKey);
      if (prevAt !== undefined && now >= prevAt && now - prevAt < ANCHOR_DEBOUNCE_MS) {
        return null;
      }
      this.recordAnchorDebounce(debounceKey, now);
    }

    const cleanSessionId = nonEmpty(input.sessionId);
    const cleanLabel = nonEmpty(input.label) ?? buildFlightAnchorLabel(input.anchorKind);

    try {
      const result = await this.checkpointPort.capture(input.cwd, cleanWaveId, {
        anchorKind: input.anchorKind,
        label: cleanLabel,
        ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
        ...(input.factRange !== undefined ? { factRange: input.factRange } : {}),
        ...(input.topologySummary !== undefined
          ? { topologySummary: input.topologySummary }
          : {}),
        ...(input.dedupeUnchangedTree !== undefined
          ? { dedupeUnchangedTree: input.dedupeUnchangedTree }
          : {}),
      });
      if (this.stopped || result === null) {
        return result;
      }

      const cwdEntry = this.getOrCreateCwdEntry(input.cwd, cwdKey);
      const repoRootKey = normalizeCwdKey(result.repoRoot);
      if (repoRootKey.length > 0) {
        cwdEntry.repoRootKey = repoRootKey;
      }
      let tracked = cwdEntry.waves.get(cleanWaveId);
      if (tracked === undefined && cleanSessionId !== undefined) {
        for (const candidate of cwdEntry.waves.values()) {
          if (candidate.sessionIds.includes(cleanSessionId)) {
            tracked = candidate;
            break;
          }
        }
      }

      const resolvedKind = result.anchorKind ?? input.anchorKind;
      const resolvedLabel = nonEmpty(result.label) ?? cleanLabel;

      if (tracked === undefined) {
        const extractedSessions = extractSessionIdsFromWaveId(cleanWaveId);
        const sessionIds =
          cleanSessionId !== undefined && !extractedSessions.includes(cleanSessionId)
            ? [cleanSessionId, ...extractedSessions]
            : extractedSessions;
        tracked = {
          waveId: cleanWaveId,
          cwd: input.cwd,
          status: 'ready',
          baselineQuality: resolvedKind === 'wave_start' ? 'pre_mutation' : 'post_mutation',
          sessionIds,
          checkpointId: result.checkpointId,
          capturedAt: result.capturedAt,
          lastObservedFiles: [],
          rollbackFiles: [],
          canUndoRollback: false,
          anchorCount: 1,
          latestAnchorKind: resolvedKind,
          latestAnchorLabel: resolvedLabel,
          inFlight: false,
        };
        this.insertWaveEntry(cwdEntry, tracked);
        if (cwdEntry.latestWaveId === undefined) {
          cwdEntry.latestWaveId = cleanWaveId;
        }
      } else {
        tracked.anchorCount = Math.max(1, tracked.anchorCount + 1);
        tracked.latestAnchorKind = resolvedKind;
        tracked.latestAnchorLabel = resolvedLabel;
        if (tracked.checkpointId === undefined || resolvedKind === 'wave_start') {
          tracked.checkpointId = result.checkpointId;
          tracked.capturedAt = result.capturedAt;
          if (tracked.status === 'capturing' || tracked.status === 'unavailable') {
            tracked.status = 'ready';
          }
        }
      }

      if (!this.stopped) {
        this.onUpdated(cwdEntry.cwdKey);
      }
      return result;
    } catch (error) {
      this.onLog?.(
        `flight anchor capture (${input.anchorKind}) failed for ${cwdKey} (${cleanWaveId}): ${errorMessage(error)}`,
      );
      return null;
    }
  }

  async listFlightTimeline(req: {
    readonly cwd: string;
    readonly waveId?: string;
    readonly sessionId?: string;
    readonly limit?: number;
  }): Promise<FlightTimelineSnapshot> {
    const nowMs = this.nowFn();
    const cleanWaveId = nonEmpty(req.waveId);
    const cleanSessionId = nonEmpty(req.sessionId);
    if (this.checkpointPort.listForRepo === undefined) {
      return assembleFlightTimeline({
        cwd: req.cwd,
        ...(cleanWaveId !== undefined ? { waveId: cleanWaveId } : {}),
        ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
        records: [],
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
        nowMs,
      });
    }
    try {
      const summaries = await this.checkpointPort.listForRepo(req.cwd);
      const records = summaries.map(summaryToFlightAnchorEntry);
      return assembleFlightTimeline({
        cwd: req.cwd,
        ...(cleanWaveId !== undefined ? { waveId: cleanWaveId } : {}),
        ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
        records,
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
        nowMs,
      });
    } catch (error) {
      this.onLog?.(
        `listFlightTimeline failed for ${req.cwd}: ${errorMessage(error)}`,
      );
      return assembleFlightTimeline({
        cwd: req.cwd,
        ...(cleanWaveId !== undefined ? { waveId: cleanWaveId } : {}),
        ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
        records: [],
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
        nowMs,
      });
    }
  }

  async diffFlightAnchor(req: {
    readonly cwd: string;
    readonly checkpointId: string;
    readonly compareToCheckpointId?: string;
  }): Promise<FlightAnchorDiffResult> {
    const compareTarget: 'working_tree' | 'previous_anchor' =
      nonEmpty(req.compareToCheckpointId) !== undefined ? 'previous_anchor' : 'working_tree';
    if (this.checkpointPort.diffFromAnchor === undefined) {
      return {
        ok: false,
        checkpointId: req.checkpointId,
        compareTarget,
        totalChangedFiles: 0,
        files: [],
        truncated: false,
        summary: '当前检查点适配器不支持锚点差异预览',
        error: 'NOT_SUPPORTED',
      };
    }
    try {
      return await this.checkpointPort.diffFromAnchor(
        req.cwd,
        req.checkpointId,
        req.compareToCheckpointId !== undefined
          ? { compareToCheckpointId: req.compareToCheckpointId }
          : undefined,
      );
    } catch (error) {
      return {
        ok: false,
        checkpointId: req.checkpointId,
        compareTarget,
        totalChangedFiles: 0,
        files: [],
        truncated: false,
        summary: '计算锚点差异失败',
        error: errorMessage(error),
      };
    }
  }

  async resolveAnchorSessionIds(
    cwd: string,
    checkpointId: string,
    waveId?: string,
  ): Promise<readonly string[]> {
    const out: string[] = [];
    const add = (value: string | undefined): void => {
      const clean = nonEmpty(value);
      if (clean !== undefined && !out.includes(clean)) {
        out.push(clean);
      }
    };
    const cwdKey = normalizeCwdKey(cwd);
    const cwdEntry = cwdKey.length > 0 ? this.entries.get(cwdKey) : undefined;
    const requestedWaveId = nonEmpty(waveId) ?? '';
    const tracked = this.findTrackedWave(cwdEntry, requestedWaveId, checkpointId);
    if (tracked !== undefined) {
      for (const sid of tracked.sessionIds) {
        add(sid);
      }
      for (const sid of extractSessionIdsFromWaveId(tracked.waveId)) {
        add(sid);
      }
    }
    if (requestedWaveId.length > 0) {
      for (const sid of extractSessionIdsFromWaveId(requestedWaveId)) {
        add(sid);
      }
    }
    if (out.length === 0 && this.checkpointPort.listForRepo !== undefined) {
      try {
        const summaries = await this.checkpointPort.listForRepo(cwd);
        const matched = summaries.find((item) => item.checkpointId === checkpointId);
        if (matched !== undefined) {
          add(matched.sessionId);
          for (const sid of extractSessionIdsFromWaveId(matched.waveId)) {
            add(sid);
          }
        }
      } catch {
        /* ignore fallback lookup errors */
      }
    }
    return out;
  }

  collectSiblingObservedFiles(params: {
    readonly cwd: string;
    readonly excludeWaveId?: string;
    readonly excludeCheckpointId?: string;
    readonly excludeSessionIds?: readonly string[];
  }): readonly string[] {
    const targetCwdKey = normalizeCwdKey(params.cwd);
    if (targetCwdKey.length === 0) {
      return [];
    }
    const targetRepoRootKey = this.entries.get(targetCwdKey)?.repoRootKey;
    const excludeWaveId = nonEmpty(params.excludeWaveId);
    const excludeCheckpointId = nonEmpty(params.excludeCheckpointId);
    const excludeSessionSet = new Set(
      (params.excludeSessionIds ?? [])
        .map((id) => nonEmpty(id))
        .filter((id): id is string => id !== undefined),
    );

    const collected: string[] = [];
    const addFile = (rawPath: string, trackedCwd: string): void => {
      const trimmed = nonEmpty(rawPath);
      if (trimmed === undefined) {
        return;
      }
      const trackedKey = normalizeCwdKey(trackedCwd);
      const resolved =
        isAbsolute(trimmed) || trackedKey === targetCwdKey || trackedCwd.trim().length === 0
          ? trimmed
          : resolvePath(trackedCwd, trimmed);
      if (!collected.includes(resolved)) {
        collected.push(resolved);
      }
    };

    for (const entry of this.entries.values()) {
      const sameWorkspace =
        isSameOrNestedWorkspaceKey(entry.cwdKey, targetCwdKey) ||
        (targetRepoRootKey !== undefined &&
          entry.repoRootKey !== undefined &&
          entry.repoRootKey === targetRepoRootKey);
      if (!sameWorkspace) {
        continue;
      }

      for (const tracked of entry.waves.values()) {
        if (tracked.status === 'rolled_back') {
          continue;
        }
        if (excludeWaveId !== undefined && tracked.waveId === excludeWaveId) {
          continue;
        }
        if (
          excludeCheckpointId !== undefined &&
          tracked.checkpointId === excludeCheckpointId
        ) {
          continue;
        }
        const trackedSessions =
          tracked.sessionIds.length > 0
            ? tracked.sessionIds
            : extractSessionIdsFromWaveId(tracked.waveId);
        if (
          excludeSessionSet.size > 0 &&
          trackedSessions.some((sid) => excludeSessionSet.has(sid))
        ) {
          continue;
        }
        for (const filePath of tracked.lastObservedFiles) {
          addFile(filePath, tracked.cwd);
        }
      }
    }

    return collected;
  }

  async rollbackToFlightAnchor(req: {
    readonly cwd: string;
    readonly checkpointId: string;
    readonly waveId?: string;
    readonly filePaths?: readonly string[];
    readonly reason?: string;
    readonly allowPeerOverlap?: boolean;
    readonly protectedPeerPaths?: readonly string[];
  }): Promise<{
    readonly result: WaveCheckpointRollbackResult;
    readonly timeline?: FlightTimelineSnapshot;
  }> {
    const cwdKey = normalizeCwdKey(req.cwd);
    const cwdEntry = cwdKey.length > 0 ? this.entries.get(cwdKey) : undefined;
    const requestedWaveId = nonEmpty(req.waveId) ?? '';
    const tracked = this.findTrackedWave(cwdEntry, requestedWaveId, req.checkpointId);
    if (tracked?.capturePromise !== undefined) {
      await tracked.capturePromise;
    }

    const excludeSessionIds: string[] = [];
    for (const sid of [
      ...(tracked?.sessionIds ?? []),
      ...extractSessionIdsFromWaveId(tracked?.waveId ?? requestedWaveId),
    ]) {
      const clean = nonEmpty(sid);
      if (clean !== undefined && !excludeSessionIds.includes(clean)) {
        excludeSessionIds.push(clean);
      }
    }

    const siblingObservedFiles = this.collectSiblingObservedFiles({
      cwd: req.cwd,
      ...(tracked?.waveId !== undefined
        ? { excludeWaveId: tracked.waveId }
        : requestedWaveId.length > 0
          ? { excludeWaveId: requestedWaveId }
          : {}),
      excludeCheckpointId: req.checkpointId,
      excludeSessionIds,
    });
    const protectedPeerPaths: string[] = [];
    for (const candidate of [...(req.protectedPeerPaths ?? []), ...siblingObservedFiles]) {
      const clean = nonEmpty(candidate);
      if (clean !== undefined && !protectedPeerPaths.includes(clean)) {
        protectedPeerPaths.push(clean);
      }
    }
    const sessionTouchedPaths = tracked?.lastObservedFiles ?? [];

    let result: WaveCheckpointRollbackResult;
    if (this.checkpointPort.rollbackToAnchor !== undefined) {
      const hasFilePaths = req.filePaths !== undefined && req.filePaths.length > 0;
      const hasAnyOption =
        hasFilePaths ||
        sessionTouchedPaths.length > 0 ||
        protectedPeerPaths.length > 0 ||
        req.allowPeerOverlap !== undefined;
      result = await this.checkpointPort.rollbackToAnchor(
        req.cwd,
        req.checkpointId,
        hasAnyOption
          ? {
              ...(hasFilePaths ? { filePaths: req.filePaths } : {}),
              ...(sessionTouchedPaths.length > 0 ? { sessionTouchedPaths } : {}),
              ...(protectedPeerPaths.length > 0 ? { protectedPeerPaths } : {}),
              ...(req.allowPeerOverlap !== undefined
                ? { allowPeerOverlap: req.allowPeerOverlap }
                : {}),
            }
          : undefined,
      );
    } else {
      result = await this.checkpointPort.rollback({
        checkpointId: req.checkpointId,
        cwd: req.cwd,
        filePaths: req.filePaths ?? tracked?.lastObservedFiles ?? [],
      });
    }

    const timeline = await this.listFlightTimeline({ cwd: req.cwd });
    const matchedAnchor = timeline.anchors.find(
      (anchor) => anchor.checkpointId === req.checkpointId,
    );
    const effectiveWaveId =
      nonEmpty(req.waveId) ?? matchedAnchor?.waveId ?? tracked?.waveId ?? cwdEntry?.latestWaveId;

    if (
      result.safetyCheckpointId !== undefined ||
      result.restoredFiles.length > 0 ||
      result.removedNewFiles.length > 0
    ) {
      const targetCwdEntry =
        cwdEntry ?? (cwdKey.length > 0 ? this.getOrCreateCwdEntry(req.cwd, cwdKey) : undefined);
      if (targetCwdEntry !== undefined) {
        const resolvedWaveId = effectiveWaveId ?? `wave:anchor:${req.checkpointId}`;
        const targetTracked =
          tracked ??
          this.createTrackedFromMutation(req.cwd, resolvedWaveId, req.checkpointId);
        if (tracked === undefined) {
          this.insertWaveEntry(targetCwdEntry, targetTracked);
          if (targetCwdEntry.latestWaveId === undefined) {
            targetCwdEntry.latestWaveId = resolvedWaveId;
          }
        }
        targetTracked.status = 'rolled_back';
        targetTracked.canUndoRollback = true;
        targetTracked.lastActionAt = this.nowFn();
        targetTracked.lastActionSummary = result.summary;
        targetTracked.rollbackFiles = [...result.restoredFiles, ...result.removedNewFiles];
        if (matchedAnchor !== undefined) {
          targetTracked.anchorCount = Math.max(
            targetTracked.anchorCount,
            timeline.anchors.filter((a) => a.waveId === resolvedWaveId).length || 1,
          );
          targetTracked.latestAnchorKind = matchedAnchor.anchorKind;
          targetTracked.latestAnchorLabel = matchedAnchor.label;
        } else if (targetTracked.anchorCount <= 0) {
          targetTracked.anchorCount = 1;
        }
        if (!this.stopped) {
          this.onUpdated(targetCwdEntry.cwdKey);
        }
      }
    }

    return {
      result,
      timeline,
    };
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

  prune(activeCwdKeys: ReadonlySet<string>): void {
    const prunedCwdKeys = new Set<string>();
    for (const [cwdKey, cwdEntry] of this.entries) {
      if (activeCwdKeys.has(cwdKey)) {
        continue;
      }
      let hasInFlight = false;
      for (const wave of cwdEntry.waves.values()) {
        if (wave.inFlight) {
          hasInFlight = true;
          break;
        }
      }
      if (hasInFlight) {
        continue;
      }
      this.entries.delete(cwdKey);
      this.hydratedCwds.delete(cwdKey);
      prunedCwdKeys.add(cwdKey);
    }
    if (prunedCwdKeys.size > 0) {
      for (const key of this.lastAnchorCaptureAt.keys()) {
        const sepIdx = key.indexOf('\0');
        const keyCwd = sepIdx >= 0 ? key.slice(0, sepIdx) : key;
        if (prunedCwdKeys.has(keyCwd)) {
          this.lastAnchorCaptureAt.delete(key);
        }
      }
    }
    for (const cwdKey of this.hydratedCwds) {
      if (!activeCwdKeys.has(cwdKey) && !this.entries.has(cwdKey)) {
        this.hydratedCwds.delete(cwdKey);
      }
    }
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
      ...(tracked.anchorCount > 0 ? { anchorCount: tracked.anchorCount } : {}),
      ...(tracked.latestAnchorKind === undefined
        ? {}
        : { latestAnchorKind: tracked.latestAnchorKind }),
      ...(tracked.latestAnchorLabel === undefined
        ? {}
        : { latestAnchorLabel: tracked.latestAnchorLabel }),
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
            anchorCount: donor.anchorCount,
            ...(donor.latestAnchorKind === undefined
              ? {}
              : { latestAnchorKind: donor.latestAnchorKind }),
            ...(donor.latestAnchorLabel === undefined
              ? {}
              : { latestAnchorLabel: donor.latestAnchorLabel }),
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
          anchorCount: donor.anchorCount,
          ...(donor.latestAnchorKind === undefined
            ? {}
            : { latestAnchorKind: donor.latestAnchorKind }),
          ...(donor.latestAnchorLabel === undefined
            ? {}
            : { latestAnchorLabel: donor.latestAnchorLabel }),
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
          inherited.anchorCount = Math.max(inherited.anchorCount, donor.anchorCount);
          if (donor.latestAnchorKind !== undefined) {
            inherited.latestAnchorKind = donor.latestAnchorKind;
          }
          if (donor.latestAnchorLabel !== undefined) {
            inherited.latestAnchorLabel = donor.latestAnchorLabel;
          }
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
    if (this.checkpointPort.listForRepo === undefined || this.stopped) {
      return;
    }
    try {
      const summaries = await this.checkpointPort.listForRepo(cwd);
      if (this.stopped || summaries.length === 0) {
        return;
      }
      const cwdEntry = this.getOrCreateCwdEntry(cwd, cwdKey);
      const remainingSlots = Math.max(0, MAX_TRACKED_WAVES_PER_CWD - cwdEntry.waves.size);
      if (remainingSlots === 0) {
        return;
      }

      const sortedNewestFirst = [...summaries].sort((left, right) => right.capturedAt - left.capturedAt);
      const waveGroups = new Map<string, WaveCheckpointPersistedSummary[]>();
      for (const item of sortedNewestFirst) {
        const cleanWaveId = nonEmpty(item.waveId);
        const cleanCheckpointId = nonEmpty(item.checkpointId);
        if (cleanWaveId === undefined || cleanCheckpointId === undefined) {
          continue;
        }
        const existingGroup = waveGroups.get(cleanWaveId);
        if (existingGroup === undefined) {
          waveGroups.set(cleanWaveId, [item]);
        } else {
          existingGroup.push(item);
        }
      }

      const existingCheckpointIds = new Set<string>();
      let existingChanged = false;
      for (const existing of cwdEntry.waves.values()) {
        if (existing.checkpointId !== undefined) {
          existingCheckpointIds.add(existing.checkpointId);
        }
        const group = waveGroups.get(existing.waveId);
        if (group !== undefined && group.length > 0) {
          const newest = group[0]!;
          const newestKind = newest.anchorKind ?? 'wave_start';
          const newestLabel = nonEmpty(newest.label) ?? buildFlightAnchorLabel(newestKind);
          if (group.length > existing.anchorCount) {
            existing.anchorCount = group.length;
            existingChanged = true;
          }
          if (existing.latestAnchorKind === undefined) {
            existing.latestAnchorKind = newestKind;
            existing.latestAnchorLabel = newestLabel;
            existingChanged = true;
          }
        }
      }

      const toHydrate: Array<{
        readonly waveId: string;
        readonly representative: WaveCheckpointPersistedSummary;
        readonly anchorCount: number;
        readonly latestAnchorKind: FlightAnchorKind;
        readonly latestAnchorLabel: string;
      }> = [];
      for (const [cleanWaveId, group] of waveGroups) {
        if (toHydrate.length >= remainingSlots) {
          break;
        }
        const newest = group[0]!;
        const waveStartAnchor = group.find(
          (entry) => (entry.anchorKind ?? 'wave_start') === 'wave_start',
        );
        const representative = waveStartAnchor ?? newest;
        const cleanCheckpointId = nonEmpty(representative.checkpointId)!;
        if (cwdEntry.waves.has(cleanWaveId) || existingCheckpointIds.has(cleanCheckpointId)) {
          continue;
        }
        existingCheckpointIds.add(cleanCheckpointId);
        const latestKind: FlightAnchorKind = newest.anchorKind ?? 'wave_start';
        const latestLabel = nonEmpty(newest.label) ?? buildFlightAnchorLabel(latestKind);
        toHydrate.push({
          waveId: cleanWaveId,
          representative,
          anchorCount: group.length,
          latestAnchorKind: latestKind,
          latestAnchorLabel: latestLabel,
        });
      }

      if (toHydrate.length === 0) {
        if (existingChanged && !this.stopped) {
          this.onUpdated(cwdKey);
        }
        return;
      }
      // Insert oldest-first so newer entries stay at the tail of insertion order.
      toHydrate.reverse();
      let hydratedCount = 0;
      for (const bundle of toHydrate) {
        const cleanWaveId = bundle.waveId;
        const item = bundle.representative;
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
          anchorCount: bundle.anchorCount,
          latestAnchorKind: bundle.latestAnchorKind,
          latestAnchorLabel: bundle.latestAnchorLabel,
          inFlight: false,
        };
        this.insertWaveEntry(cwdEntry, tracked);
        if (cwdEntry.latestWaveId === undefined) {
          cwdEntry.latestWaveId = cleanWaveId;
        }
        hydratedCount += 1;
      }
      if ((hydratedCount > 0 || existingChanged) && !this.stopped) {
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
      anchorCount: 1,
      latestAnchorKind: 'wave_start',
      latestAnchorLabel: buildFlightAnchorLabel('wave_start'),
      inFlight: false,
    };
  }

  private recordAnchorDebounce(key: string, ts: number): void {
    if (this.lastAnchorCaptureAt.size >= MAX_DEBOUNCE_ENTRIES) {
      const oldestKey = this.lastAnchorCaptureAt.keys().next().value;
      if (oldestKey !== undefined) {
        this.lastAnchorCaptureAt.delete(oldestKey);
      }
    }
    this.lastAnchorCaptureAt.set(key, ts);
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
    captureOptions?: WaveCheckpointCaptureOptions,
  ): void {
    const promise = (async () => {
      try {
        const resolvedOptions: WaveCheckpointCaptureOptions = {
          anchorKind: 'wave_start',
          label: buildFlightAnchorLabel('wave_start'),
          ...captureOptions,
        };
        const result = await this.checkpointPort.capture(
          tracked.cwd,
          tracked.waveId,
          resolvedOptions,
        );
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
        const repoRootKey = normalizeCwdKey(result.repoRoot);
        if (repoRootKey.length > 0) {
          cwdEntry.repoRootKey = repoRootKey;
        }
        tracked.anchorCount = Math.max(1, tracked.anchorCount);
        if (tracked.latestAnchorKind === undefined) {
          tracked.latestAnchorKind = result.anchorKind ?? 'wave_start';
          tracked.latestAnchorLabel =
            nonEmpty(result.label) ?? buildFlightAnchorLabel(tracked.latestAnchorKind);
        }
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
