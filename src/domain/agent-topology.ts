import { formatCompactDuration } from './command-slo.js';
import {
  cleanPromptText,
  clipText,
  sanitizeWorkerDisplayTitle,
} from './prompt-cleaner.js';
import type {
  AgentTopologyNode,
  AgentTopologyNodeAttribution,
  AgentTopologyNodeKind,
  AgentTopologyNodeStatus,
  AgentTopologySummary,
  AgentTopologyTree,
  DeliveryReceipt,
  EpisodePhase,
  FileConflictDetail,
  HealthLevel,
  LifecycleState,
  StalledActionability,
  SubagentActivity,
  SubagentReconciliationReport,
  TurnProjection,
} from './types.js';
import {
  estimateTelemetryCostUsd,
  lookupModelSpec,
  type TurnTelemetryWithCache,
} from './wave-telemetry.js';

/**
 * Pure 0-token Multi-Agent Causal Execution Tree, Critical-Path & Attribution
 * Engine (Layer 2 · Milestone 6).
 *
 * Strictly pure: no Node I/O, no clocks, no adapters, no LLMs.
 */

export interface TopologyWorkerInput {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly role?: 'orchestrator' | 'worker';
  readonly agentType: string;
  readonly label: string;
  readonly taskSnippet?: string;
  readonly liveState: LifecycleState;
  readonly isRunning: boolean;
  readonly health: HealthLevel;
  readonly phase: EpisodePhase;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly errorCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly touchedFiles: readonly string[];
  readonly stalledDetail?: string;
  readonly stalledActionability?: StalledActionability;
  readonly blockedMs?: number;
  readonly turn?: TurnProjection;
}

export interface TopologyNodeReconcileInput {
  readonly id: string;
  readonly parentId?: string;
  readonly kind: AgentTopologyNodeKind;
  readonly sessionId?: string;
  readonly agentType: string;
  readonly label: string;
  readonly status: AgentTopologyNodeStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly touchedFiles: readonly string[];
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly turn?: TurnProjection;
  readonly subagentActivity?: SubagentActivity;
  readonly orchestratorDeliveryReceipt?: DeliveryReceipt;
}

export interface BuildAgentTopologyTreeInput {
  readonly waveId: string;
  readonly nowMs: number;
  readonly waveEndedAt?: number;
  readonly waveTitle?: string;
  readonly orchestratorSessionId?: string;
  readonly orchestratorDeliveryReceipt?: DeliveryReceipt;
  readonly workers: readonly TopologyWorkerInput[];
  readonly inSessionSubagents?: readonly SubagentActivity[];
  readonly fileConflicts?: readonly FileConflictDetail[];
  readonly reconcileNode?: (input: TopologyNodeReconcileInput) => SubagentReconciliationReport;
  readonly buildRemediationPrompt?: (
    node: AgentTopologyNode,
    context?: { readonly waveTitle?: string },
  ) => string | undefined;
}

const GENERIC_SUBAGENT_NAMES = new Set(['并行子任务', '子任务']);
const UUID_36_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const OUTLIER_MIN_ELAPSED_MS = 60_000;
const OUTLIER_MIN_DURATION_SHARE = 0.45;
const OUTLIER_MIN_MEDIAN_RATIO = 1.8;
const MAX_TOPOLOGY_NODE_LABEL_CHARS = 40;
const MIN_COLLISION_PREFIX_CHARS = 10;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9]/u;
const IDENTIFIER_SLUG_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/iu;

function nonEmptyText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function subagentIdsOverlap(activityId: string, workerSessionId: string): boolean {
  const left = activityId.trim().toLowerCase();
  const right = workerSessionId.trim().toLowerCase();
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  if (left === right) {
    return true;
  }
  return Math.min(left.length, right.length) >= 8 && (left.startsWith(right) || right.startsWith(left));
}

function isBareUuidPlaceholder(activity: SubagentActivity): boolean {
  const name = activity.name.trim();
  const task = activity.taskSnippet.trim();
  if (UUID_36_RE.test(name)) {
    return task.length === 0 || task.toLowerCase() === name.toLowerCase();
  }
  if (name.length === 0 && UUID_36_RE.test(activity.id.trim())) {
    return task.length === 0;
  }
  return false;
}

function deduplicateWorkers(workers: readonly TopologyWorkerInput[]): TopologyWorkerInput[] {
  const seen = new Set<string>();
  const result: TopologyWorkerInput[] = [];
  for (const worker of workers) {
    const sid = worker.sessionId.trim();
    if (sid.length === 0 || seen.has(sid)) {
      continue;
    }
    seen.add(sid);
    result.push(worker);
  }
  return result.sort((left, right) => {
    if (left.startedAt !== right.startedAt) {
      return left.startedAt - right.startedAt;
    }
    return left.sessionId.localeCompare(right.sessionId);
  });
}

function deduplicateInSessionSubagents(
  activities: readonly SubagentActivity[] | undefined,
  workers: readonly TopologyWorkerInput[],
): SubagentActivity[] {
  if (activities === undefined || activities.length === 0) {
    return [];
  }

  const uniqueActivities: SubagentActivity[] = [];
  const seenActivityIds = new Set<string>();
  for (const activity of activities) {
    const id = activity.id.trim();
    if (id.length === 0 || seenActivityIds.has(id) || isBareUuidPlaceholder(activity)) {
      continue;
    }
    seenActivityIds.add(id);
    uniqueActivities.push(activity);
  }

  if (uniqueActivities.length === 0 || workers.length === 0) {
    return uniqueActivities;
  }

  const consumedWorkerIndices = new Set<number>();
  const droppedActivityIndices = new Set<number>();

  // Pass 1: 1-to-1 ID overlap match (exact or >=8 char prefix, case-insensitive).
  for (let aIdx = 0; aIdx < uniqueActivities.length; aIdx += 1) {
    const activity = uniqueActivities[aIdx];
    if (activity === undefined) continue;
    for (let wIdx = 0; wIdx < workers.length; wIdx += 1) {
      if (consumedWorkerIndices.has(wIdx)) continue;
      const worker = workers[wIdx];
      if (worker === undefined) continue;
      if (subagentIdsOverlap(activity.id, worker.sessionId)) {
        consumedWorkerIndices.add(wIdx);
        droppedActivityIndices.add(aIdx);
        break;
      }
    }
  }

  // Pass 2: 1-to-1 non-generic exact label match.
  for (let aIdx = 0; aIdx < uniqueActivities.length; aIdx += 1) {
    if (droppedActivityIndices.has(aIdx)) continue;
    const activity = uniqueActivities[aIdx];
    if (activity === undefined) continue;
    const activityName = activity.name.trim().toLowerCase();
    if (activityName.length === 0 || GENERIC_SUBAGENT_NAMES.has(activityName)) {
      continue;
    }
    for (let wIdx = 0; wIdx < workers.length; wIdx += 1) {
      if (consumedWorkerIndices.has(wIdx)) continue;
      const worker = workers[wIdx];
      if (worker === undefined) continue;
      const workerLabel = worker.label.trim().toLowerCase();
      if (workerLabel.length > 0 && activityName === workerLabel) {
        consumedWorkerIndices.add(wIdx);
        droppedActivityIndices.add(aIdx);
        break;
      }
    }
  }

  return uniqueActivities.filter((_, idx) => !droppedActivityIndices.has(idx));
}

function mapWorkerStatus(worker: TopologyWorkerInput): AgentTopologyNodeStatus {
  if (worker.liveState === 'stalled') {
    const actionability = worker.stalledActionability as string | undefined;
    if (actionability === 'wait_for_timeout' || actionability === 'soft_slow') {
      return 'slow';
    }
    return 'stalled';
  }
  if (worker.liveState === 'waiting_user') {
    return 'waiting_user';
  }
  if (worker.isRunning) {
    return 'running';
  }
  if (worker.liveState === 'aborted') {
    return 'aborted';
  }
  const receiptVerdict = worker.turn?.deliveryReceipt?.verdict;
  if (
    worker.health === 'alert' ||
    (worker.verifyFailCount > 0 && worker.verifyPassCount === 0 && receiptVerdict !== 'verified_pass')
  ) {
    return 'failed';
  }
  return 'done';
}

function mapSubagentStatus(status: SubagentActivity['status']): AgentTopologyNodeStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'fail':
      return 'failed';
    case 'done':
      return 'done';
  }
}

function isSoftActiveStatus(status: AgentTopologyNodeStatus): boolean {
  return (
    status === 'running' ||
    status === 'slow' ||
    status === 'waiting_user' ||
    status === 'stalled'
  );
}

function isTerminalStatus(status: AgentTopologyNodeStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'aborted';
}

function buildDefaultReconciliation(
  input: TopologyNodeReconcileInput,
): SubagentReconciliationReport {
  const mutatedSourceFiles = input.touchedFiles.length;
  if (isSoftActiveStatus(input.status)) {
    return {
      verdict: 'in_progress',
      summary: '执行中',
      claimedCompleted: false,
      mutatedSourceFiles,
      verifyPassCount: input.verifyPassCount,
      verifyFailCount: input.verifyFailCount,
    };
  }
  if (input.verifyPassCount > 0 && input.verifyFailCount === 0) {
    return {
      verdict: 'verified_pass',
      summary:
        mutatedSourceFiles > 0
          ? `改 ${mutatedSourceFiles} 文件 · 校验通过`
          : '校验通过',
      claimedCompleted: true,
      mutatedSourceFiles,
      verifyPassCount: input.verifyPassCount,
      verifyFailCount: input.verifyFailCount,
    };
  }
  if (mutatedSourceFiles === 0) {
    return {
      verdict: 'read_only',
      summary: '只读调研 · 无文件改动',
      claimedCompleted: true,
      mutatedSourceFiles: 0,
      verifyPassCount: input.verifyPassCount,
      verifyFailCount: input.verifyFailCount,
    };
  }
  return {
    verdict: 'unknown',
    summary: `改 ${mutatedSourceFiles} 文件 · 待核验`,
    claimedCompleted: input.status === 'done',
    mutatedSourceFiles,
    verifyPassCount: input.verifyPassCount,
    verifyFailCount: input.verifyFailCount,
  };
}

interface RawTopologyItem {
  readonly id: string;
  parentId: string | undefined;
  readonly kind: AgentTopologyNodeKind;
  readonly sessionId?: string;
  readonly agentType: string;
  label: string;
  readonly taskSnippet?: string;
  readonly status: AgentTopologyNodeStatus;
  readonly phase: EpisodePhase;
  readonly health: HealthLevel;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly errorCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly touchedFiles: readonly string[];
  readonly stalledDetail?: string;
  readonly worker?: TopologyWorkerInput;
  readonly subagentActivity?: SubagentActivity;
}

interface OrderedTopologyItem extends RawTopologyItem {
  readonly depth: number;
}

function compareRawItems(left: RawTopologyItem, right: RawTopologyItem): number {
  if (left.startedAt !== right.startedAt) {
    return left.startedAt - right.startedAt;
  }
  return left.id.localeCompare(right.id);
}

function normalizeLabelForCompare(label: string): string {
  return label.replace(/…+$/u, '').replace(/\s+/gu, ' ').trim();
}

function stripLeadingSeparators(text: string): string {
  return text.replace(/^[\s·•:：,，、;；\-—–|>》]+/u, '').trim();
}

function stripTrailingSeparators(text: string): string {
  return text.replace(/[\s·•:：,，、;；\-—–|>》…]+$/u, '').trim();
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let idx = 0;
  while (idx < limit) {
    const lc = left[idx];
    const rc = right[idx];
    if (lc === undefined || rc === undefined || lc.toLowerCase() !== rc.toLowerCase()) {
      break;
    }
    idx += 1;
  }
  return idx;
}

function hasSiblingLabelCollision(left: string, right: string): boolean {
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  if (left.toLowerCase() === right.toLowerCase()) {
    return true;
  }
  if (IDENTIFIER_SLUG_RE.test(left) && IDENTIFIER_SLUG_RE.test(right)) {
    return false;
  }
  const rawLen = commonPrefixLength(left, right);
  if (rawLen < MIN_COLLISION_PREFIX_CHARS) {
    return false;
  }
  const trimmedPrefix = stripTrailingSeparators(left.slice(0, rawLen));
  return trimmedPrefix.length >= MIN_COLLISION_PREFIX_CHARS;
}

function findBoundaryCommonPrefix(strings: readonly string[]): string {
  if (strings.length < 2) {
    return '';
  }
  const first = strings[0];
  if (first === undefined || first.length === 0) {
    return '';
  }
  let rawLen = first.length;
  for (let i = 1; i < strings.length; i += 1) {
    const current = strings[i];
    if (current === undefined) {
      return '';
    }
    rawLen = Math.min(rawLen, commonPrefixLength(first, current));
    if (rawLen === 0) {
      return '';
    }
  }

  let prefix = first.slice(0, rawLen);
  const lastChar = prefix[rawLen - 1] ?? '';
  const splitsAsciiWord =
    rawLen > 0 &&
    ASCII_WORD_CHAR_RE.test(lastChar) &&
    strings.some((s) => s.length > rawLen && ASCII_WORD_CHAR_RE.test(s[rawLen] ?? ''));
  if (splitsAsciiWord) {
    while (rawLen > 0 && ASCII_WORD_CHAR_RE.test(prefix[rawLen - 1] ?? '')) {
      rawLen -= 1;
    }
    prefix = first.slice(0, rawLen);
  } else if (
    /[A-Za-z]+\s+$/u.test(prefix) &&
    strings.some((s) => /^(?:\d+(?:\b|\s|[·•:：.\-]|$)|[A-Z](?:\s|[·•:：.\-]|$))/u.test(s.slice(rawLen)))
  ) {
    rawLen = prefix.replace(/[A-Za-z]+\s+$/u, '').length;
    prefix = first.slice(0, rawLen);
  } else if (
    /[#@]$/u.test(prefix) &&
    strings.some((s) => /^[A-Za-z0-9]/u.test(s.slice(rawLen)))
  ) {
    rawLen = prefix.replace(/(?:[A-Za-z]+\s+)?[#@]$/u, '').length;
    prefix = first.slice(0, rawLen);
  } else if (
    /[([{`（【「『]$/u.test(prefix) &&
    strings.some((s) => s.length > rawLen)
  ) {
    rawLen -= 1;
    prefix = first.slice(0, rawLen);
  } else if (
    prefix.endsWith('第') &&
    strings.some((s) => /^\d/u.test(s.slice(rawLen)))
  ) {
    rawLen -= 1;
    prefix = first.slice(0, rawLen);
  }
  return prefix;
}

function extractShortPrefixTag(prefix: string): string | undefined {
  const parts = prefix.split(/\s*(?:·|•|:|：|—|–|\||\/)\s*/u);
  const first = parts[0]?.trim() ?? '';
  if (first.length >= 2 && first.length <= 16 && first !== prefix) {
    return first;
  }
  return undefined;
}

function formatTopologyNodeLabel(text: string): string {
  const sanitized = sanitizeWorkerDisplayTitle(text, MAX_TOPOLOGY_NODE_LABEL_CHARS);
  if (sanitized.length > 0) {
    return sanitized;
  }
  return clipText(text, MAX_TOPOLOGY_NODE_LABEL_CHARS);
}

function disambiguateSiblingCluster(
  items: readonly RawTopologyItem[],
  clusterIndices: readonly number[],
): void {
  const labelKeys = clusterIndices.map((idx) => normalizeLabelForCompare(items[idx]?.label ?? ''));
  const sharedLabelBase = stripTrailingSeparators(findBoundaryCommonPrefix(labelKeys));

  const cleanedSnippetByIdx = new Map<number, string>();
  for (const idx of clusterIndices) {
    const rawSnippet = nonEmptyText(items[idx]?.taskSnippet);
    if (rawSnippet === undefined) {
      continue;
    }
    const cleaned = nonEmptyText(cleanPromptText(rawSnippet)) ?? rawSnippet.replace(/\s+/gu, ' ').trim();
    if (cleaned.length > 0) {
      cleanedSnippetByIdx.set(idx, cleaned);
    }
  }
  if (cleanedSnippetByIdx.size === 0) {
    return;
  }

  const allAlreadyDistinct =
    new Set(labelKeys.map((key) => key.toLowerCase())).size === clusterIndices.length &&
    clusterIndices.every((idx) => {
      const item = items[idx];
      if (item === undefined || item.label.endsWith('…')) {
        return false;
      }
      const labelKey = normalizeLabelForCompare(item.label);
      if (GENERIC_SUBAGENT_NAMES.has(labelKey)) {
        return false;
      }
      const snippet = cleanedSnippetByIdx.get(idx);
      if (snippet === undefined || snippet === item.label) {
        return true;
      }
      const isTruncatedSnippetPrefix =
        snippet.length > labelKey.length &&
        snippet.toLowerCase().startsWith(labelKey.toLowerCase());
      return !isTruncatedSnippetPrefix;
    });
  if (allAlreadyDistinct) {
    return;
  }

  const snippetValues = [...cleanedSnippetByIdx.values()];
  const snippetCommon = snippetValues.length >= 2 ? findBoundaryCommonPrefix(snippetValues) : '';

  const diffByIdx = new Map<number, string>();
  for (const [idx, snippet] of cleanedSnippetByIdx.entries()) {
    let rawDiff: string;
    if (snippetCommon.length > 0) {
      rawDiff = snippet.slice(snippetCommon.length);
    } else if (
      sharedLabelBase.length >= 4 &&
      snippet.toLowerCase().startsWith(sharedLabelBase.toLowerCase())
    ) {
      rawDiff = snippet.slice(sharedLabelBase.length);
    } else {
      rawDiff = snippet;
    }
    const diff = stripLeadingSeparators(rawDiff);
    if (diff.length > 0) {
      diffByIdx.set(idx, diff);
    }
  }

  if (diffByIdx.size === 0) {
    return;
  }
  const uniqueDiffCount = new Set([...diffByIdx.values()].map((d) => d.toLowerCase())).size;
  if (diffByIdx.size === clusterIndices.length && uniqueDiffCount <= 1) {
    return;
  }

  const prefixSource = stripTrailingSeparators(
    snippetCommon.length > 0 ? snippetCommon : sharedLabelBase,
  );
  const isGenericPrefix =
    prefixSource.length === 0 || GENERIC_SUBAGENT_NAMES.has(prefixSource);
  const maxDiffLen = Math.max(...[...diffByIdx.values()].map((d) => d.length));

  let prefixToUse = '';
  if (!isGenericPrefix) {
    if (prefixSource.length + 3 + maxDiffLen <= MAX_TOPOLOGY_NODE_LABEL_CHARS) {
      prefixToUse = prefixSource;
    } else {
      const shortTag = extractShortPrefixTag(prefixSource);
      if (
        shortTag !== undefined &&
        (shortTag.length + 3 + maxDiffLen <= MAX_TOPOLOGY_NODE_LABEL_CHARS ||
          MAX_TOPOLOGY_NODE_LABEL_CHARS - shortTag.length - 3 >= 18)
      ) {
        prefixToUse = shortTag;
      } else if (
        prefixSource.length <= 14 &&
        MAX_TOPOLOGY_NODE_LABEL_CHARS - prefixSource.length - 3 >= 18
      ) {
        prefixToUse = prefixSource;
      }
    }
  }

  for (const idx of clusterIndices) {
    const item = items[idx];
    const diff = diffByIdx.get(idx);
    if (item === undefined || diff === undefined || diff.length === 0) {
      continue;
    }
    const candidate = prefixToUse.length > 0 ? `${prefixToUse} · ${diff}` : diff;
    const formatted = formatTopologyNodeLabel(candidate);
    if (formatted.length > 0) {
      item.label = formatted;
    }
  }
}

function disambiguateSiblingLabels(items: readonly RawTopologyItem[]): void {
  const buckets = new Map<string, number[]>();
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (item === undefined) continue;
    const key = item.parentId ?? '__root__';
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(idx);
  }

  for (const bucket of buckets.values()) {
    if (bucket.length < 2) {
      continue;
    }
    const keys = bucket.map((idx) => normalizeLabelForCompare(items[idx]?.label ?? ''));
    const visited = new Set<number>();
    for (let i = 0; i < bucket.length; i += 1) {
      if (visited.has(i)) {
        continue;
      }
      const clusterPos: number[] = [i];
      visited.add(i);
      const queue: number[] = [i];
      while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined) continue;
        const currentKey = keys[current] ?? '';
        for (let j = 0; j < bucket.length; j += 1) {
          if (visited.has(j)) continue;
          if (hasSiblingLabelCollision(currentKey, keys[j] ?? '')) {
            visited.add(j);
            clusterPos.push(j);
            queue.push(j);
          }
        }
      }
      if (clusterPos.length >= 2) {
        const clusterIndices = clusterPos
          .map((pos) => bucket[pos])
          .filter((idx): idx is number => idx !== undefined);
        disambiguateSiblingCluster(items, clusterIndices);
      }
    }
  }
}

function computeBlockedMs(
  item: RawTopologyItem,
  elapsedMs: number,
  nowMs: number,
): number {
  const explicit = item.worker?.blockedMs;
  if (explicit !== undefined && Number.isFinite(explicit)) {
    return clamp(explicit, 0, elapsedMs);
  }
  if (item.status === 'stalled' || item.status === 'waiting_user') {
    const stepStartedAt = item.worker?.turn?.currentStepStartedAt;
    if (stepStartedAt !== undefined && Number.isFinite(stepStartedAt)) {
      return clamp(nowMs - stepStartedAt, 0, elapsedMs);
    }
    return elapsedMs;
  }
  return 0;
}

interface NodeTelemetryMetrics {
  readonly totalTokens?: number;
  readonly estimatedCostUsd?: number;
  readonly contextFillRatio?: number;
}

function extractNodeTelemetryMetrics(worker: TopologyWorkerInput | undefined): NodeTelemetryMetrics {
  const telemetry = worker?.turn?.telemetry as TurnTelemetryWithCache | undefined;
  if (telemetry === undefined) {
    return {};
  }
  const hasUsage = telemetry.totalTokens > 0 || telemetry.llmCalls > 0;
  const totalTokens = hasUsage ? telemetry.totalTokens : undefined;
  const spec = lookupModelSpec(telemetry.latestModel);
  const estimatedCostUsd =
    hasUsage && spec !== undefined
      ? round4(estimateTelemetryCostUsd(telemetry, spec))
      : undefined;

  const explicitWindow =
    telemetry.modelContextWindow !== undefined &&
    Number.isFinite(telemetry.modelContextWindow) &&
    telemetry.modelContextWindow > 0
      ? Math.round(telemetry.modelContextWindow)
      : undefined;
  const contextWindow = explicitWindow ?? spec?.contextWindow;
  const contextTokens = telemetry.latestContextTokens;
  const contextFillRatio =
    contextTokens !== undefined &&
    contextTokens > 0 &&
    contextWindow !== undefined &&
    contextWindow > 0
      ? clamp(round4(contextTokens / contextWindow), 0, 1)
      : undefined;

  return {
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
  };
}

function buildConflictIndex(
  fileConflicts: readonly FileConflictDetail[] | undefined,
): Map<string, string[]> {
  const bySession = new Map<string, Set<string>>();
  if (fileConflicts === undefined) {
    return new Map();
  }
  for (const conflict of fileConflicts) {
    const path = nonEmptyText(conflict.filePath) ?? nonEmptyText(conflict.fileName);
    if (path === undefined) {
      continue;
    }
    for (const sid of conflict.sessionIds) {
      const trimmedSid = sid.trim();
      if (trimmedSid.length === 0) {
        continue;
      }
      let set = bySession.get(trimmedSid);
      if (set === undefined) {
        set = new Set<string>();
        bySession.set(trimmedSid, set);
      }
      set.add(path);
    }
  }
  const sorted = new Map<string, string[]>();
  for (const [sid, set] of bySession.entries()) {
    sorted.set(sid, [...set].sort((a, b) => a.localeCompare(b)));
  }
  return sorted;
}

interface CriticalChainResult {
  readonly nodeIds: readonly string[];
  readonly spanMs: number;
  readonly maxFinishAt: number;
}

function computeCriticalPath(
  orderedItems: readonly OrderedTopologyItem[],
  elapsedById: ReadonlyMap<string, number>,
  endById: ReadonlyMap<string, number>,
): { readonly criticalPathNodeIds: readonly string[]; readonly criticalPathMs: number } {
  const childrenByParent = new Map<string, OrderedTopologyItem[]>();
  const topRoots: OrderedTopologyItem[] = [];

  for (const item of orderedItems) {
    if (item.parentId === undefined) {
      topRoots.push(item);
    } else {
      let list = childrenByParent.get(item.parentId);
      if (list === undefined) {
        list = [];
        childrenByParent.set(item.parentId, list);
      }
      list.push(item);
    }
  }

  const memo = new Map<string, CriticalChainResult>();
  const solve = (item: OrderedTopologyItem): CriticalChainResult => {
    const cached = memo.get(item.id);
    if (cached !== undefined) {
      return cached;
    }
    const elapsedMs = elapsedById.get(item.id) ?? 0;
    const endAt = endById.get(item.id) ?? item.startedAt;
    const children = childrenByParent.get(item.id) ?? [];

    if (children.length === 0) {
      const leaf: CriticalChainResult = {
        nodeIds: [item.id],
        spanMs: elapsedMs,
        maxFinishAt: endAt,
      };
      memo.set(item.id, leaf);
      return leaf;
    }

    let bestChild: CriticalChainResult | undefined;
    let bestChildItem: OrderedTopologyItem | undefined;
    for (const child of children) {
      const res = solve(child);
      if (
        bestChild === undefined ||
        bestChildItem === undefined ||
        res.spanMs > bestChild.spanMs ||
        (res.spanMs === bestChild.spanMs &&
          (res.maxFinishAt > bestChild.maxFinishAt ||
            (res.maxFinishAt === bestChild.maxFinishAt &&
              compareRawItems(child, bestChildItem) < 0)))
      ) {
        bestChild = res;
        bestChildItem = child;
      }
    }

    const maxFinishAt = Math.max(endAt, bestChild?.maxFinishAt ?? endAt);
    const spanMs = Math.max(elapsedMs, maxFinishAt - item.startedAt);
    const result: CriticalChainResult = {
      nodeIds: [item.id, ...(bestChild?.nodeIds ?? [])],
      spanMs,
      maxFinishAt,
    };
    memo.set(item.id, result);
    return result;
  };

  let overallBest: CriticalChainResult | undefined;
  let overallBestRoot: OrderedTopologyItem | undefined;
  for (const root of topRoots) {
    const res = solve(root);
    if (
      overallBest === undefined ||
      overallBestRoot === undefined ||
      res.spanMs > overallBest.spanMs ||
      (res.spanMs === overallBest.spanMs &&
        (res.maxFinishAt > overallBest.maxFinishAt ||
          (res.maxFinishAt === overallBest.maxFinishAt &&
            compareRawItems(root, overallBestRoot) < 0)))
    ) {
      overallBest = res;
      overallBestRoot = root;
    }
  }

  return {
    criticalPathNodeIds: overallBest?.nodeIds ?? [],
    criticalPathMs: overallBest?.spanMs ?? 0,
  };
}

function medianOfSorted(sorted: readonly number[]): number {
  const len = sorted.length;
  if (len === 0) {
    return 0;
  }
  const mid = Math.floor(len / 2);
  if (len % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return (left + right) / 2;
}

interface BottleneckSelection {
  readonly nodeId: string;
  readonly reason: string;
  readonly summary: string;
}

function detectBottleneck(
  candidates: readonly OrderedTopologyItem[],
  elapsedById: ReadonlyMap<string, number>,
  blockedById: ReadonlyMap<string, number>,
  durationShareById: ReadonlyMap<string, number>,
): BottleneckSelection | undefined {
  if (candidates.length < 2) {
    return undefined;
  }

  const siblingGroups = new Map<string, OrderedTopologyItem[]>();
  for (const candidate of candidates) {
    const key = candidate.parentId ?? '__root__';
    let group = siblingGroups.get(key);
    if (group === undefined) {
      group = [];
      siblingGroups.set(key, group);
    }
    group.push(candidate);
  }

  // Priority 1: Stalled candidate among >= 2 parallel peers in the same sibling group
  // (largest blockedMs, tie-break largest elapsedMs).
  const stalledCandidates = candidates.filter((item) => {
    if (item.status !== 'stalled') {
      return false;
    }
    const group = siblingGroups.get(item.parentId ?? '__root__');
    return group !== undefined && group.length >= 2;
  });
  if (stalledCandidates.length > 0) {
    const sortedStalled = [...stalledCandidates].sort((left, right) => {
      const leftBlocked = blockedById.get(left.id) ?? 0;
      const rightBlocked = blockedById.get(right.id) ?? 0;
      if (rightBlocked !== leftBlocked) {
        return rightBlocked - leftBlocked;
      }
      const leftElapsed = elapsedById.get(left.id) ?? 0;
      const rightElapsed = elapsedById.get(right.id) ?? 0;
      if (rightElapsed !== leftElapsed) {
        return rightElapsed - leftElapsed;
      }
      return compareRawItems(left, right);
    });
    const winner = sortedStalled[0];
    if (winner !== undefined) {
      const blockedMs = blockedById.get(winner.id) ?? 0;
      const durationLabel = formatCompactDuration(blockedMs);
      return {
        nodeId: winner.id,
        reason: `阻塞 ${durationLabel} · 拖慢整波进度`,
        summary: `${winner.label} 拖慢整波（阻塞 ${durationLabel}）`,
      };
    }
  }

  // Priority 2: Slow outlier among >= 2 siblings at the same level.
  const outlierWinners: Array<{
    readonly item: OrderedTopologyItem;
    readonly elapsedMs: number;
    readonly durationShare: number;
  }> = [];

  for (const group of siblingGroups.values()) {
    if (group.length < 2) {
      continue;
    }
    const sortedElapsed = group
      .map((item) => elapsedById.get(item.id) ?? 0)
      .sort((a, b) => a - b);
    const medianElapsed = medianOfSorted(sortedElapsed);
    if (medianElapsed <= 0) {
      continue;
    }
    for (const item of group) {
      const elapsedMs = elapsedById.get(item.id) ?? 0;
      const durationShare = durationShareById.get(item.id) ?? 0;
      if (
        elapsedMs >= OUTLIER_MIN_ELAPSED_MS &&
        durationShare >= OUTLIER_MIN_DURATION_SHARE &&
        elapsedMs >= OUTLIER_MIN_MEDIAN_RATIO * medianElapsed
      ) {
        outlierWinners.push({ item, elapsedMs, durationShare });
      }
    }
  }

  if (outlierWinners.length === 0) {
    return undefined;
  }

  outlierWinners.sort((left, right) => {
    if (right.elapsedMs !== left.elapsedMs) {
      return right.elapsedMs - left.elapsedMs;
    }
    if (right.durationShare !== left.durationShare) {
      return right.durationShare - left.durationShare;
    }
    return compareRawItems(left.item, right.item);
  });

  const winner = outlierWinners[0];
  if (winner === undefined) {
    return undefined;
  }
  const pct = Math.round(winner.durationShare * 100);
  return {
    nodeId: winner.item.id,
    reason: `耗时占比 ${pct}% · 明显慢于其他并行分支`,
    summary: `${winner.item.label} 拖慢整波（耗时占比 ${pct}%）`,
  };
}

/**
 * Builds a deterministic multi-agent causal execution tree with critical-path
 * analysis, bottleneck detection, token/cost attribution, and conflict mapping.
 *
 * Returns `undefined` when fewer than 2 deduplicated nodes participate (e.g.,
 * a single standalone session with no subagents).
 */
export function buildAgentTopologyTree(
  input: BuildAgentTopologyTreeInput,
): AgentTopologyTree | undefined {
  const dedupedWorkers = deduplicateWorkers(input.workers);
  const survivingSubagents = deduplicateInSessionSubagents(
    input.inSessionSubagents,
    dedupedWorkers,
  );

  if (dedupedWorkers.length + survivingSubagents.length < 2) {
    return undefined;
  }

  const workerById = new Map<string, TopologyWorkerInput>();
  for (const worker of dedupedWorkers) {
    workerById.set(worker.sessionId, worker);
  }

  // Root selection: explicit orchestratorSessionId -> role==='orchestrator' -> parentless worker -> earliest worker.
  const explicitOrchestrator =
    input.orchestratorSessionId !== undefined
      ? workerById.get(input.orchestratorSessionId.trim())
      : undefined;
  const roleOrchestrator =
    explicitOrchestrator === undefined
      ? dedupedWorkers.find((worker) => worker.role === 'orchestrator')
      : undefined;
  const hasExplicitOrchestrator =
    explicitOrchestrator !== undefined || roleOrchestrator !== undefined;

  let rootWorker: TopologyWorkerInput | undefined = explicitOrchestrator ?? roleOrchestrator;
  if (rootWorker === undefined && dedupedWorkers.length > 0) {
    rootWorker =
      dedupedWorkers.find((worker) => {
        const parentId = worker.parentSessionId?.trim();
        return (
          parentId === undefined ||
          parentId.length === 0 ||
          parentId === worker.sessionId ||
          !workerById.has(parentId)
        );
      }) ?? dedupedWorkers[0];
  }

  const rawItems: RawTopologyItem[] = [];
  for (const worker of dedupedWorkers) {
    const isRoot = rootWorker !== undefined && worker.sessionId === rootWorker.sessionId;
    const isOrchestrator =
      worker.role === 'orchestrator' ||
      (input.orchestratorSessionId !== undefined &&
        worker.sessionId === input.orchestratorSessionId.trim());
    const rawParent = worker.parentSessionId?.trim();
    let parentId: string | undefined;
    if (!isRoot) {
      if (rawParent !== undefined && rawParent.length > 0 && rawParent !== worker.sessionId && workerById.has(rawParent)) {
        parentId = rawParent;
      } else if (hasExplicitOrchestrator && rootWorker !== undefined) {
        parentId = rootWorker.sessionId;
      }
    }

    const taskSnippet = nonEmptyText(worker.taskSnippet);
    const stalledDetail = nonEmptyText(worker.stalledDetail);

    rawItems.push({
      id: worker.sessionId,
      parentId,
      kind: isOrchestrator ? 'orchestrator' : 'worker',
      sessionId: worker.sessionId,
      agentType: worker.agentType,
      label: nonEmptyText(worker.label) ?? worker.sessionId,
      ...(taskSnippet === undefined ? {} : { taskSnippet }),
      status: mapWorkerStatus(worker),
      phase: worker.phase,
      health: worker.health,
      startedAt: worker.startedAt,
      ...(worker.endedAt === undefined ? {} : { endedAt: worker.endedAt }),
      errorCount: worker.errorCount,
      verifyPassCount: worker.verifyPassCount,
      verifyFailCount: worker.verifyFailCount,
      touchedFiles: [...worker.touchedFiles],
      ...(stalledDetail === undefined ? {} : { stalledDetail }),
      worker,
    });
  }

  const fallbackRootId = rootWorker?.sessionId ?? (survivingSubagents[0] ? `subagent:${survivingSubagents[0].id}` : '');
  const rootAgentType = rootWorker?.agentType ?? 'subagent';

  for (const activity of survivingSubagents) {
    const id = `subagent:${activity.id}`;
    const isFallbackRoot = rootWorker === undefined && id === fallbackRootId;
    const taskSnippet = nonEmptyText(activity.taskSnippet);
    const status = mapSubagentStatus(activity.status);
    rawItems.push({
      id,
      parentId: isFallbackRoot ? undefined : fallbackRootId,
      kind: 'in_session_subagent',
      agentType: rootAgentType,
      label: nonEmptyText(activity.name) ?? '子任务',
      ...(taskSnippet === undefined ? {} : { taskSnippet }),
      status,
      phase:
        activity.status === 'fail'
          ? 'recovering'
          : activity.status === 'running'
            ? 'mutating'
            : 'exploring',
      health: activity.status === 'fail' ? 'alert' : 'healthy',
      startedAt: activity.startedAt,
      ...(activity.endedAt === undefined ? {} : { endedAt: activity.endedAt }),
      errorCount: activity.status === 'fail' ? 1 : 0,
      verifyPassCount: 0,
      verifyFailCount: activity.status === 'fail' ? 1 : 0,
      touchedFiles: [],
      subagentActivity: activity,
    });
  }

  const rawById = new Map<string, RawTopologyItem>();
  for (const item of rawItems) {
    rawById.set(item.id, item);
  }

  const rootNodeId = rootWorker?.sessionId ?? fallbackRootId;

  // Cycle protection: break any cycle edge by re-attaching to root (or undefined if peer mode).
  for (const item of rawItems) {
    if (item.id === rootNodeId) {
      item.parentId = undefined;
      continue;
    }
    const visited = new Set<string>([item.id]);
    let prev = item;
    let currId = item.parentId;
    while (currId !== undefined) {
      if (currId === rootNodeId) {
        break;
      }
      if (visited.has(currId)) {
        prev.parentId = hasExplicitOrchestrator ? rootNodeId : undefined;
        break;
      }
      visited.add(currId);
      const currItem = rawById.get(currId);
      if (currItem === undefined) {
        prev.parentId = hasExplicitOrchestrator ? rootNodeId : undefined;
        break;
      }
      prev = currItem;
      currId = currItem.parentId;
    }
  }

  // Deterministic pre-order traversal (children sorted by startedAt asc, id asc).
  disambiguateSiblingLabels(rawItems);
  const childrenMap = new Map<string | undefined, RawTopologyItem[]>();
  for (const item of rawItems) {
    const key = item.parentId;
    let bucket = childrenMap.get(key);
    if (bucket === undefined) {
      bucket = [];
      childrenMap.set(key, bucket);
    }
    bucket.push(item);
  }
  for (const bucket of childrenMap.values()) {
    bucket.sort(compareRawItems);
  }

  const orderedItems: OrderedTopologyItem[] = [];
  const emitted = new Set<string>();

  const visitSubtree = (item: RawTopologyItem, depth: number): void => {
    if (emitted.has(item.id)) {
      return;
    }
    emitted.add(item.id);
    orderedItems.push({ ...item, depth });
    const children = childrenMap.get(item.id) ?? [];
    for (const child of children) {
      visitSubtree(child, depth + 1);
    }
  };

  const rootItem = rawById.get(rootNodeId);
  if (rootItem !== undefined) {
    visitSubtree(rootItem, 0);
  }
  const topLevelPeers = childrenMap.get(undefined) ?? [];
  for (const peer of topLevelPeers) {
    visitSubtree(peer, 0);
  }
  // Defensive sweep: ensure any unexpected orphan is still visited once.
  for (const item of [...rawItems].sort(compareRawItems)) {
    if (!emitted.has(item.id)) {
      visitSubtree(item, 0);
    }
  }

  // Duration, blocked, active, and wave span computation.
  const elapsedById = new Map<string, number>();
  const endById = new Map<string, number>();
  const frozenEndById = new Map<string, number | undefined>();
  const blockedById = new Map<string, number>();
  const activeById = new Map<string, number>();
  const siblingElapsedSumByKey = new Map<string, number>();

  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = Number.NEGATIVE_INFINITY;
  let hasChildNodes = false;

  for (const item of orderedItems) {
    const effectiveEndAt = item.endedAt ?? input.waveEndedAt;
    const endAt = effectiveEndAt ?? input.nowMs;
    const elapsedMs = Math.max(0, endAt - item.startedAt);
    const blockedMs = computeBlockedMs(item, elapsedMs, endAt);
    const activeMs = Math.max(0, elapsedMs - blockedMs);

    elapsedById.set(item.id, elapsedMs);
    endById.set(item.id, endAt);
    frozenEndById.set(item.id, effectiveEndAt);
    blockedById.set(item.id, blockedMs);
    activeById.set(item.id, activeMs);

    if (item.startedAt < minStart) {
      minStart = item.startedAt;
    }
    if (endAt > maxEnd) {
      maxEnd = endAt;
    }
    const siblingKey = item.parentId ?? '__root__';
    siblingElapsedSumByKey.set(
      siblingKey,
      (siblingElapsedSumByKey.get(siblingKey) ?? 0) + elapsedMs,
    );
    if (item.depth >= 1) {
      hasChildNodes = true;
    }
  }

  const waveSpanMs =
    Number.isFinite(minStart) && Number.isFinite(maxEnd) ? Math.max(1, maxEnd - minStart) : 1;

  const durationShareById = new Map<string, number>();
  for (const item of orderedItems) {
    const elapsedMs = elapsedById.get(item.id) ?? 0;
    let share: number;
    if (hasChildNodes && item.depth === 0) {
      share = elapsedMs > 0 ? clamp(round4(elapsedMs / Math.max(waveSpanMs, elapsedMs)), 0, 1) : 0;
    } else {
      const siblingSum = siblingElapsedSumByKey.get(item.parentId ?? '__root__') ?? 0;
      share = siblingSum > 0 ? clamp(round4(elapsedMs / siblingSum), 0, 1) : 0;
    }
    durationShareById.set(item.id, share);
  }

  // Critical path & bottleneck detection.
  const { criticalPathNodeIds, criticalPathMs } = computeCriticalPath(
    orderedItems,
    elapsedById,
    endById,
  );
  const criticalSet = new Set(criticalPathNodeIds);

  const rootIsOrchestrator = rootItem?.kind === 'orchestrator';
  const bottleneckCandidates = rootIsOrchestrator
    ? orderedItems.filter((item) => item.depth >= 1)
    : orderedItems;
  const bottleneck = detectBottleneck(
    bottleneckCandidates,
    elapsedById,
    blockedById,
    durationShareById,
  );

  // Token / Cost / Context split.
  const telemetryById = new Map<string, NodeTelemetryMetrics>();
  let waveTotalTokens = 0;
  let waveTotalCost = 0;
  for (const item of orderedItems) {
    const metrics = extractNodeTelemetryMetrics(item.worker);
    telemetryById.set(item.id, metrics);
    if (metrics.totalTokens !== undefined) {
      waveTotalTokens += metrics.totalTokens;
    }
    if (metrics.estimatedCostUsd !== undefined) {
      waveTotalCost += metrics.estimatedCostUsd;
    }
  }

  const conflictsBySession = buildConflictIndex(input.fileConflicts);
  const contextArg =
    input.waveTitle === undefined ? undefined : { waveTitle: input.waveTitle };

  let maxDepth = 0;
  let runningNodes = 0;
  let stalledNodes = 0;
  let discrepancyNodes = 0;

  const nodes: AgentTopologyNode[] = orderedItems.map((item) => {
    if (item.depth > maxDepth) {
      maxDepth = item.depth;
    }
    if (isSoftActiveStatus(item.status)) {
      runningNodes += 1;
    }
    if (item.status === 'stalled') {
      stalledNodes += 1;
    }

    const elapsedMs = elapsedById.get(item.id) ?? 0;
    const blockedMs = blockedById.get(item.id) ?? 0;
    const activeMs = activeById.get(item.id) ?? 0;
    const durationShare = durationShareById.get(item.id) ?? 0;
    const metrics = telemetryById.get(item.id) ?? {};
    const tokenShare =
      metrics.totalTokens !== undefined && waveTotalTokens > 0
        ? clamp(round4(metrics.totalTokens / waveTotalTokens), 0, 1)
        : undefined;
    const costShare =
      metrics.estimatedCostUsd !== undefined && waveTotalCost > 0
        ? clamp(round4(metrics.estimatedCostUsd / waveTotalCost), 0, 1)
        : undefined;

    const isBottleneck = bottleneck?.nodeId === item.id;
    const attribution: AgentTopologyNodeAttribution = {
      elapsedMs,
      activeMs,
      blockedMs,
      durationShare,
      ...(metrics.totalTokens === undefined ? {} : { totalTokens: metrics.totalTokens }),
      ...(tokenShare === undefined ? {} : { tokenShare }),
      ...(metrics.estimatedCostUsd === undefined
        ? {}
        : { estimatedCostUsd: metrics.estimatedCostUsd }),
      ...(costShare === undefined ? {} : { costShare }),
      ...(metrics.contextFillRatio === undefined
        ? {}
        : { contextFillRatio: metrics.contextFillRatio }),
      isCriticalPath: criticalSet.has(item.id),
      isBottleneck,
      ...(isBottleneck && bottleneck !== undefined ? { bottleneckReason: bottleneck.reason } : {}),
    };

    const effectiveEndAt = frozenEndById.get(item.id);
    const clearStaleRuntimeDetail =
      input.waveEndedAt !== undefined || isTerminalStatus(item.status);
    const stalledDetail = clearStaleRuntimeDetail ? undefined : item.stalledDetail;

    const reconcileInput: TopologyNodeReconcileInput = {
      id: item.id,
      ...(item.parentId === undefined ? {} : { parentId: item.parentId }),
      kind: item.kind,
      ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
      agentType: item.agentType,
      label: item.label,
      status: item.status,
      startedAt: item.startedAt,
      ...(effectiveEndAt === undefined ? {} : { endedAt: effectiveEndAt }),
      touchedFiles: item.touchedFiles,
      verifyPassCount: item.verifyPassCount,
      verifyFailCount: item.verifyFailCount,
      ...(item.worker?.turn === undefined ? {} : { turn: item.worker.turn }),
      ...(item.subagentActivity === undefined
        ? {}
        : { subagentActivity: item.subagentActivity }),
      ...(input.orchestratorDeliveryReceipt === undefined
        ? {}
        : { orchestratorDeliveryReceipt: input.orchestratorDeliveryReceipt }),
    };

    const reconciliation =
      input.reconcileNode !== undefined
        ? input.reconcileNode(reconcileInput)
        : buildDefaultReconciliation(reconcileInput);

    if (
      reconciliation.verdict === 'unverified_claim' ||
      reconciliation.verdict === 'failing_claim'
    ) {
      discrepancyNodes += 1;
    }

    const conflictingFiles =
      item.sessionId !== undefined ? conflictsBySession.get(item.sessionId) : undefined;

    const baseNode: AgentTopologyNode = {
      id: item.id,
      ...(item.parentId === undefined ? {} : { parentId: item.parentId }),
      depth: item.depth,
      kind: item.kind,
      ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
      agentType: item.agentType,
      label: item.label,
      ...(item.taskSnippet === undefined ? {} : { taskSnippet: item.taskSnippet }),
      status: item.status,
      phase: item.phase,
      health: item.health,
      startedAt: item.startedAt,
      ...(effectiveEndAt === undefined ? {} : { endedAt: effectiveEndAt }),
      errorCount: item.errorCount,
      touchedFiles: item.touchedFiles,
      ...(conflictingFiles !== undefined && conflictingFiles.length > 0
        ? { conflictingFiles }
        : {}),
      ...(stalledDetail === undefined ? {} : { stalledDetail }),
      attribution,
      reconciliation,
    };

    const remediationPrompt =
      input.buildRemediationPrompt !== undefined
        ? nonEmptyText(input.buildRemediationPrompt(baseNode, contextArg))
        : undefined;

    return remediationPrompt === undefined
      ? baseNode
      : { ...baseNode, remediationPrompt };
  });

  const summary: AgentTopologySummary = {
    totalNodes: nodes.length,
    maxDepth,
    runningNodes,
    stalledNodes,
    discrepancyNodes,
    criticalPathNodeIds,
    criticalPathMs,
    ...(bottleneck === undefined
      ? {}
      : {
          bottleneckNodeId: bottleneck.nodeId,
          bottleneckSummary: bottleneck.summary,
        }),
  };

  return {
    waveId: input.waveId,
    rootNodeId,
    nodes,
    summary,
  };
}

/**
 * Pure helper that updates `conflictingFiles` and re-evaluates `remediationPrompt`
 * on an existing `AgentTopologyTree` after workspace-level file conflicts are computed.
 */
export function refreshTopologyFileConflicts(
  tree: AgentTopologyTree,
  fileConflicts: readonly FileConflictDetail[],
  buildRemediationPrompt?: (
    node: AgentTopologyNode,
    context?: { readonly waveTitle?: string },
  ) => string | undefined,
  waveTitle?: string,
): AgentTopologyTree {
  const conflictsBySession = buildConflictIndex(fileConflicts);
  const contextArg = waveTitle === undefined ? undefined : { waveTitle };

  const updatedNodes: AgentTopologyNode[] = tree.nodes.map((node) => {
    const conflictingFiles =
      node.sessionId !== undefined ? conflictsBySession.get(node.sessionId) : undefined;
    const { conflictingFiles: _prevConflicts, remediationPrompt: _prevPrompt, ...rest } = node;
    const nextWithoutPrompt: AgentTopologyNode = {
      ...rest,
      ...(conflictingFiles !== undefined && conflictingFiles.length > 0
        ? { conflictingFiles }
        : {}),
    };

    if (buildRemediationPrompt !== undefined) {
      const nextPrompt = nonEmptyText(buildRemediationPrompt(nextWithoutPrompt, contextArg));
      return nextPrompt === undefined
        ? nextWithoutPrompt
        : { ...nextWithoutPrompt, remediationPrompt: nextPrompt };
    }

    return node.remediationPrompt === undefined
      ? nextWithoutPrompt
      : { ...nextWithoutPrompt, remediationPrompt: node.remediationPrompt };
  });

  return {
    ...tree,
    nodes: updatedNodes,
  };
}
