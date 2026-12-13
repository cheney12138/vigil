import type {
  FlightAnchorEntry,
  FlightAnchorKind,
  FlightTimelineSnapshot,
} from './types.js';

// ============================================================================
// Pure Layer 2 Multi-Anchor Flight Recorder Kernel
//
// Zero Node I/O, zero clocks, zero randomness, 100% deterministic.
// ============================================================================

const DEFAULT_MAX_REGULAR_ANCHORS = 40;
const MAX_HANDOFF_SAMPLE_FILES = 6;

const RULE_ID_FALLBACK_LABELS: Readonly<Record<string, string>> = {
  shadow_loop_breaker: '死循环熔断',
  shadow_unverified_stop: '未验真拦截',
  shadow_evidence_tamper: '毁证据熔断',
};

const INTERNAL_RULE_ID_RE = /\bshadow_[a-z0-9_]+\b/giu;

function cleanLabelSegment(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const replaced = raw
    .trim()
    .replace(INTERNAL_RULE_ID_RE, (token) => RULE_ID_FALLBACK_LABELS[token.toLowerCase()] ?? '')
    .replace(/\s+/gu, ' ')
    .replace(/^[·:：\-\s]+|[·:：\-\s]+$/gu, '')
    .trim();
  return replaced.length > 0 ? replaced : undefined;
}

function formatAnchorKindName(kind: FlightAnchorKind): string {
  switch (kind) {
    case 'wave_start':
      return '波次开始';
    case 'pre_compact':
      return '压缩前';
    case 'pre_subagent_merge':
      return '子任务合流前';
    case 'pre_immune_action':
      return '安全熔断前';
  }
}

/**
 * Builds a concise human-readable Chinese label for a Flight Recorder anchor
 * without exposing internal rule IDs.
 */
export function buildFlightAnchorLabel(
  kind: FlightAnchorKind,
  context?: {
    readonly detail?: string;
    readonly contextFillRatio?: number;
    readonly subagentRole?: string;
    readonly ruleLabel?: string;
  },
): string {
  const detail = cleanLabelSegment(context?.detail);

  switch (kind) {
    case 'wave_start':
      return detail !== undefined ? `波次开始 · ${detail}` : '波次开始';

    case 'pre_compact': {
      const ratio = context?.contextFillRatio;
      if (ratio !== undefined && Number.isFinite(ratio)) {
        const clampedRatio = Math.max(0, Math.min(1, ratio));
        const pct = Math.round(clampedRatio * 100);
        return `压缩前 · 上下文 ${pct}%`;
      }
      return detail !== undefined ? `压缩前 · ${detail}` : '压缩前';
    }

    case 'pre_subagent_merge': {
      const role = cleanLabelSegment(context?.subagentRole) ?? detail;
      return role !== undefined ? `子任务合流前 · ${role}` : '子任务合流前';
    }

    case 'pre_immune_action': {
      const ruleLabel = cleanLabelSegment(context?.ruleLabel) ?? detail;
      if (ruleLabel === undefined) {
        return '安全熔断前';
      }
      return ruleLabel.endsWith('前') ? ruleLabel : `${ruleLabel}前`;
    }
  }
}

export interface RetainableAnchorRecord {
  readonly checkpointId: string;
  readonly anchorKind?: FlightAnchorKind;
  readonly capturedAt: number;
  readonly isSafetySnapshot?: boolean;
  readonly protectedByRollback?: boolean;
}

/**
 * Selects which checkpoint IDs should be retained during capacity pruning:
 * - Always retains all `isSafetySnapshot` and `protectedByRollback` records.
 * - Always retains the newest `wave_start` anchor (even if older than `maxRegularCount` other anchors).
 * - Fills remaining regular slots from newest to oldest (`capturedAt` descending, stable tie-breaker).
 */
export function selectRetainedAnchorIds(
  records: readonly RetainableAnchorRecord[],
  maxRegularCount = DEFAULT_MAX_REGULAR_ANCHORS,
): ReadonlySet<string> {
  const limit = Number.isFinite(maxRegularCount)
    ? Math.max(0, Math.floor(maxRegularCount))
    : DEFAULT_MAX_REGULAR_ANCHORS;

  const retained = new Set<string>();
  const indexed = records.map((record, idx) => ({ record, idx }));

  const protectedIds = new Set<string>();
  const regularCandidates: { readonly record: RetainableAnchorRecord; readonly idx: number }[] = [];

  for (const item of indexed) {
    if (
      item.record.isSafetySnapshot === true ||
      item.record.protectedByRollback === true
    ) {
      retained.add(item.record.checkpointId);
      protectedIds.add(item.record.checkpointId);
    } else {
      regularCandidates.push(item);
    }
  }

  const compareNewestFirst = (
    left: { readonly record: RetainableAnchorRecord; readonly idx: number },
    right: { readonly record: RetainableAnchorRecord; readonly idx: number },
  ): number => {
    if (left.record.capturedAt !== right.record.capturedAt) {
      return right.record.capturedAt - left.record.capturedAt;
    }
    return left.idx - right.idx;
  };

  regularCandidates.sort(compareNewestFirst);

  const waveStartSorted = indexed
    .filter((item) => item.record.anchorKind === 'wave_start')
    .sort(compareNewestFirst);
  const newestWaveStart = waveStartSorted[0];

  let remainingRegularSlots = limit;
  if (newestWaveStart !== undefined) {
    retained.add(newestWaveStart.record.checkpointId);
    if (!protectedIds.has(newestWaveStart.record.checkpointId)) {
      remainingRegularSlots = Math.max(0, limit - 1);
    }
  }

  for (const item of regularCandidates) {
    if (remainingRegularSlots <= 0) {
      break;
    }
    if (retained.has(item.record.checkpointId)) {
      continue;
    }
    retained.add(item.record.checkpointId);
    remainingRegularSlots -= 1;
  }

  return retained;
}

/**
 * Filters, sorts newest-first, limits, and assembles a `FlightTimelineSnapshot`.
 */
export function assembleFlightTimeline(input: {
  readonly cwd: string;
  readonly repoRoot?: string;
  readonly waveId?: string;
  readonly sessionId?: string;
  readonly records: readonly FlightAnchorEntry[];
  readonly limit?: number;
  readonly nowMs?: number;
}): FlightTimelineSnapshot {
  const filtered = input.records
    .filter((entry) => {
      if (input.waveId !== undefined && entry.waveId !== input.waveId) {
        return false;
      }
      if (input.sessionId !== undefined && entry.sessionId !== input.sessionId) {
        return false;
      }
      return true;
    })
    .map((entry, idx) => ({ entry, idx }))
    .sort((left, right) => {
      if (left.entry.capturedAt !== right.entry.capturedAt) {
        return right.entry.capturedAt - left.entry.capturedAt;
      }
      return left.idx - right.idx;
    })
    .map((item) => item.entry);

  const totalAnchors = filtered.length;
  const hasValidLimit =
    input.limit !== undefined &&
    Number.isFinite(input.limit) &&
    Math.floor(input.limit) > 0;
  const anchors = hasValidLimit
    ? filtered.slice(0, Math.floor(input.limit!))
    : filtered;

  const latestRollbackEntry = filtered.find(
    (entry) => entry.status === 'rolled_back' || entry.canUndoRollback === true,
  );
  const generatedAt = input.nowMs ?? (filtered[0]?.capturedAt ?? 0);

  return {
    cwd: input.cwd,
    ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
    ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    generatedAt,
    totalAnchors,
    anchors,
    ...(latestRollbackEntry !== undefined
      ? { latestRollbackAnchorId: latestRollbackEntry.checkpointId }
      : {}),
  };
}

function formatFileSample(files: readonly string[]): string {
  if (files.length === 0) {
    return '';
  }
  const shown = files.slice(0, MAX_HANDOFF_SAMPLE_FILES);
  const suffix =
    files.length > MAX_HANDOFF_SAMPLE_FILES
      ? ` 等共 ${files.length} 个文件`
      : '';
  return `（${shown.join('、')}${suffix}）`;
}

/**
 * Builds a deterministic Chinese post-rollback handoff summary suitable for
 * clipboard paste into a clean new agent conversation.
 */
export function buildPostRollbackHandoffSummary(input: {
  readonly anchor: FlightAnchorEntry;
  readonly restoredFiles: readonly string[];
  readonly removedNewFiles: readonly string[];
  readonly reason?: string;
}): string {
  const anchorLabel = cleanLabelSegment(input.anchor.label) ?? formatAnchorKindName(input.anchor.anchorKind);
  const restoredCount = input.restoredFiles.length;
  const removedCount = input.removedNewFiles.length;
  const reason = input.reason?.trim();

  const lines: string[] = [
    `[净身续跑交接] 已安全回滚至健康锚点：${anchorLabel}`,
  ];

  if (reason !== undefined && reason.length > 0) {
    lines.push(`回滚原因：${reason}`);
  }

  if (restoredCount === 0 && removedCount === 0) {
    lines.push('工作区差异：已与该健康锚点一致（无文件改动或清理）。');
  } else {
    if (restoredCount > 0) {
      lines.push(
        `已恢复文件 ${restoredCount} 个${formatFileSample(input.restoredFiles)}`,
      );
    }
    if (removedCount > 0) {
      lines.push(
        `已清理新增文件 ${removedCount} 个${formatFileSample(input.removedNewFiles)}`,
      );
    }
  }

  lines.push(
    '当前工作区处于干净可验证基线（系统已留存回滚前安全快照，支持随时撤销回滚），请基于当前文件状态继续后续任务，无需重复先前失败路径。',
  );

  return lines.join('\n');
}
