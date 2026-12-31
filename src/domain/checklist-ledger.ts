import { isSyntheticKeepaliveFact } from './cache-warmth.js';
import { buildDeterministicTraceId } from './immune-trace.js';
import type {
  ChecklistCompletionAudit,
  ChecklistDroppedReason,
  ChecklistItemConfirmation,
  ChecklistLedgerItem,
  ChecklistLedgerState,
  ChecklistRawStatus,
  FactEvent,
  ImmuneTraceRecord,
  PlanStepItem,
  PlanStepStatus,
} from './types.js';

export const DEFAULT_CHECKLIST_LEDGER_TTL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_CHECKLIST_SIMILARITY_THRESHOLD = 0.65;
export const MAX_CHECKLIST_LEDGER_ITEMS = 32;
export const CHECKLIST_CARRYOVER_MAX_TURN_GAP = 2;
export const CHECKLIST_CARRYOVER_MAX_AGE_MS = 20 * 60 * 1000;
const MAX_CITED_FACT_IDS = 16;

const STEP_PREFIX_RE =
  /^(?:\s*(?:step\s*\d+\s*[:：.\-)]\s*|第?\s*\d+\s*[步项、.．:：)\]]\s*|\d+\s*[.)、]\s*|\[[ xX\-✓✗]\]\s*|[-*•·]\s*))+/iu;

/**
 * Pure deterministic 32-bit FNV-1a hex hash (zero Node I/O, purity-safe).
 */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function normalizeChecklistTitle(raw: string): string {
  const stripped = raw.replace(STEP_PREFIX_RE, '');
  return stripped.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function buildCharBigrams(text: string): ReadonlySet<string> {
  const compact = text.replace(/\s+/gu, '');
  const grams = new Set<string>();
  if (compact.length === 0) {
    return grams;
  }
  if (compact.length === 1) {
    grams.add(compact);
    return grams;
  }
  for (let i = 0; i < compact.length - 1; i += 1) {
    grams.add(compact.slice(i, i + 2));
  }
  return grams;
}

function setIntersectionSize(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) {
      intersection += 1;
    }
  }
  return intersection;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  const intersection = setIntersectionSize(a, b);
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function diceSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  const intersection = setIntersectionSize(a, b);
  return (2 * intersection) / (a.size + b.size);
}

function lcsLength(a: string, b: string): number {
  const long = a.length >= b.length ? a : b;
  const short = a.length >= b.length ? b : a;
  let prev = new Array<number>(short.length + 1).fill(0);
  let curr = new Array<number>(short.length + 1).fill(0);
  for (let i = 1; i <= long.length; i += 1) {
    const chA = long.charCodeAt(i - 1);
    for (let j = 1; j <= short.length; j += 1) {
      if (chA === short.charCodeAt(j - 1)) {
        curr[j] = (prev[j - 1] ?? 0) + 1;
      } else {
        const up = prev[j] ?? 0;
        const left = curr[j - 1] ?? 0;
        curr[j] = up >= left ? up : left;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[short.length] ?? 0;
}

/**
 * Deterministic 0-token title similarity score in [0, 1] used to pair
 * minor title rewordings across full-list checklist updates without false positives.
 */
export function checklistTitleSimilarity(rawA: string, rawB: string): number {
  const a = normalizeChecklistTitle(rawA);
  const b = normalizeChecklistTitle(rawB);
  if (a.length === 0 || b.length === 0) {
    return 0;
  }
  if (a === b) {
    return 1;
  }

  let best = 0;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 4 && longer.includes(shorter)) {
    best = Math.max(best, Math.max(0.72, shorter.length / longer.length));
  }

  const compactA = a.replace(/\s+/gu, '');
  const compactB = b.replace(/\s+/gu, '');
  const shorterCompact = compactA.length <= compactB.length ? compactA : compactB;
  const longerCompact = compactA.length <= compactB.length ? compactB : compactA;

  const bigramsA = buildCharBigrams(compactA);
  const bigramsB = buildCharBigrams(compactB);
  const bigramScore = jaccardSimilarity(bigramsA, bigramsB);
  best = Math.max(best, bigramScore);

  if (bigramsA.size > 0 && bigramsB.size > 0 && shorterCompact.length >= 4) {
    best = Math.max(best, diceSimilarity(bigramsA, bigramsB));
  }

  if (shorterCompact.length >= 4 && longerCompact.length <= 128) {
    const lcs = lcsLength(shorterCompact, longerCompact);
    if (lcs / shorterCompact.length >= 0.85 && lcs / longerCompact.length >= 0.60) {
      best = Math.max(best, Math.max(0.75, lcs / longerCompact.length));
    }
  }

  const tokensA = new Set(a.split(/[\s/._\-:,;()（）【】[\]]+/u).filter((t) => t.length >= 2));
  const tokensB = new Set(b.split(/[\s/._\-:,;()（）【】[\]]+/u).filter((t) => t.length >= 2));
  if (tokensA.size >= 2 && tokensB.size >= 2) {
    best = Math.max(best, jaccardSimilarity(tokensA, tokensB));
  }

  return best;
}

export function isChecklistItemResolved(item: ChecklistLedgerItem): boolean {
  return (
    item.rawStatus === 'done' ||
    item.confirmation === 'waived' ||
    item.confirmation === 'confirmed_done'
  );
}

/**
 * Empty checklist is vacuously settled (never triggers false positives).
 */
export function isChecklistLedgerSettled(ledger: ChecklistLedgerState | undefined): boolean {
  if (ledger === undefined || ledger.items.length === 0) {
    return true;
  }
  return ledger.items.every(isChecklistItemResolved);
}

/**
 * Determines whether a checklist ledger is stale carryover from an earlier completed turn
 * and must not bleed onto a newer unrelated wave that declares no plan steps of its own.
 */
export function isChecklistLedgerStaleForTurn(
  ledger: ChecklistLedgerState | undefined,
  options: {
    readonly currentTurnIndex?: number;
    readonly referenceTsMs?: number;
    readonly hasOwnPlanSteps?: boolean;
    readonly maxTurnGap?: number;
    readonly maxAgeMs?: number;
  },
): boolean {
  if (ledger === undefined || ledger.items.length === 0) {
    return true;
  }
  if (options.hasOwnPlanSteps === true) {
    return false;
  }
  const maxTurnGap = options.maxTurnGap ?? CHECKLIST_CARRYOVER_MAX_TURN_GAP;
  const maxAgeMs = options.maxAgeMs ?? CHECKLIST_CARRYOVER_MAX_AGE_MS;

  // 1) Absolute age check always applies when the wave declares no plan steps of its own,
  //    including after daemon restarts where local turnIndex resets below persisted lastPlanTurnIndex.
  if (
    options.referenceTsMs !== undefined &&
    options.referenceTsMs - ledger.updatedAt > maxAgeMs
  ) {
    return true;
  }

  // 2) An already 100%-completed checklist from an earlier turn must never bleed onto a newer wave
  //    (including across daemon restarts where currentTurnIndex reset below lastPlanTurnIndex).
  if (isChecklistLedgerSettled(ledger)) {
    if (
      options.currentTurnIndex !== undefined &&
      ledger.lastPlanTurnIndex !== options.currentTurnIndex
    ) {
      return true;
    }
    if (
      options.referenceTsMs !== undefined &&
      options.referenceTsMs > ledger.updatedAt
    ) {
      return true;
    }
  }

  // 3) Unsettled carryover within the same turn timeline: enforce maxTurnGap.
  if (
    options.currentTurnIndex !== undefined &&
    ledger.lastPlanTurnIndex < options.currentTurnIndex
  ) {
    const turnGap = options.currentTurnIndex - ledger.lastPlanTurnIndex;
    if (turnGap > maxTurnGap) {
      return true;
    }
  }
  return false;
}

function stableItemIdForStep(step: PlanStepItem, ordinal: number, usedIds: ReadonlySet<string>): string {
  const hostId = typeof step.id === 'string' ? step.id.trim() : '';
  if (hostId.length > 0) {
    return `task:${hostId}`;
  }
  const norm = normalizeChecklistTitle(step.title);
  const base = `norm:${fnv1aHex(norm.length > 0 ? norm : `step-${ordinal}`)}`;
  if (!usedIds.has(base)) {
    return base;
  }
  let suffix = 2;
  while (usedIds.has(`${base}#${suffix}`)) {
    suffix += 1;
  }
  return `${base}#${suffix}`;
}

function confirmationForRawStatus(
  rawStatus: ChecklistRawStatus,
  prevConfirmation: ChecklistItemConfirmation,
): ChecklistItemConfirmation {
  if (rawStatus === 'done') {
    return 'confirmed_done';
  }
  if (prevConfirmation === 'waived') {
    return 'waived';
  }
  return 'unconfirmed';
}

function appendUniqueBounded(
  prev: readonly string[],
  addition: string | undefined,
  maxItems: number,
): readonly string[] {
  if (addition === undefined || addition.trim().length === 0) {
    return prev;
  }
  const clean = addition.trim();
  if (prev.includes(clean)) {
    return prev;
  }
  const next = [...prev, clean];
  return next.length > maxItems ? next.slice(next.length - maxItems) : next;
}

function boundLedgerItems(items: readonly ChecklistLedgerItem[]): readonly ChecklistLedgerItem[] {
  if (items.length <= MAX_CHECKLIST_LEDGER_ITEMS) {
    return items;
  }
  const unresolved = items.filter((item) => !isChecklistItemResolved(item));
  const resolved = items.filter(isChecklistItemResolved);
  const keepResolvedBudget = Math.max(0, MAX_CHECKLIST_LEDGER_ITEMS - unresolved.length);
  const keptResolved = resolved.slice(Math.max(0, resolved.length - keepResolvedBudget));
  const keptIds = new Set([...unresolved, ...keptResolved].map((item) => item.itemId));
  return items.filter((item) => keptIds.has(item.itemId)).slice(0, MAX_CHECKLIST_LEDGER_ITEMS);
}

export interface ApplyChecklistUpdateInput {
  readonly prev?: ChecklistLedgerState;
  readonly steps: readonly PlanStepItem[];
  readonly stepIds?: readonly string[];
  readonly deletedStepIds?: readonly string[];
  readonly turnIndex: number;
  readonly nowMs: number;
  readonly sourceTool?: string;
  readonly factId?: string;
  readonly isAfterNewUserPrompt?: boolean;
  readonly ttlMs?: number;
}

function buildFreshChecklistLedger(
  cleanedSteps: readonly PlanStepItem[],
  input: ApplyChecklistUpdateInput,
): ChecklistLedgerState {
  const usedIds = new Set<string>();
  const items: ChecklistLedgerItem[] = cleanedSteps.map((step, idx) => {
    const itemId = stableItemIdForStep(step, idx, usedIds);
    usedIds.add(itemId);
    const confirmation: ChecklistItemConfirmation =
      step.status === 'done' ? 'confirmed_done' : 'unconfirmed';
    return {
      itemId,
      title: step.title,
      rawStatus: step.status,
      confirmation,
      ...(input.sourceTool !== undefined ? { sourceTool: input.sourceTool } : {}),
      firstSeenTurnIndex: input.turnIndex,
      lastSeenTurnIndex: input.turnIndex,
      firstSeenAt: input.nowMs,
      lastUpdatedAt: input.nowMs,
      ...(input.factId !== undefined ? { citedFactId: input.factId } : {}),
    };
  });
  const seedKey = `${input.turnIndex}|${input.nowMs}|${items.map((i) => i.itemId).join(',')}`;
  return {
    ledgerId: `cl-${fnv1aHex(seedKey)}`,
    items: boundLedgerItems(items),
    updatedAt: input.nowMs,
    lastPlanTurnIndex: input.turnIndex,
    autoBlockCount: 0,
    sourceTools: appendUniqueBounded([], input.sourceTool, 8),
    citedFactIds: appendUniqueBounded([], input.factId, MAX_CITED_FACT_IDS),
  };
}

/**
 * Pure monotonic high-water checklist update:
 * - Starts a fresh cycle if previous ledger is absent, expired, or 100% settled;
 * - Also starts a fresh cycle when a new user prompt introduces a disjoint >=2-step plan;
 * - Otherwise merges incoming steps into existing ledger via ID -> exact normalized title -> similarity;
 * - Unmatched unresolved old items are preserved as `dropped` rather than silently evaporated;
 * - Unmatched already-resolved (`done`/`waived`) old items stay resolved (zero false positive).
 */
export function applyChecklistUpdate(input: ApplyChecklistUpdateInput): ChecklistLedgerState {
  const ttlMs = input.ttlMs ?? DEFAULT_CHECKLIST_LEDGER_TTL_MS;
  const cleanedSteps: PlanStepItem[] = [];
  for (let i = 0; i < input.steps.length; i += 1) {
    const step = input.steps[i]!;
    const title = step.title.trim();
    if (title.length === 0) {
      continue;
    }
    const rawId = step.id ?? input.stepIds?.[i];
    const cleanId = typeof rawId === 'string' ? rawId.trim() : '';
    cleanedSteps.push({
      ...(cleanId.length > 0 ? { id: cleanId } : {}),
      title,
      status: step.status,
    });
  }

  const deletedIdSet = new Set<string>();
  for (const rawId of input.deletedStepIds ?? []) {
    const clean = rawId.trim();
    if (clean.length > 0) {
      deletedIdSet.add(clean);
      deletedIdSet.add(`task:${clean}`);
    }
  }

  const prev = input.prev;
  const isExpired =
    prev !== undefined && ttlMs > 0 && input.nowMs - prev.updatedAt > ttlMs;
  const shouldStartFresh =
    prev === undefined || isExpired || isChecklistLedgerSettled(prev);

  if (shouldStartFresh) {
    return buildFreshChecklistLedger(cleanedSteps, input);
  }

  const existingItems = [...prev.items];
  const matchedExistingIndices = new Set<number>();
  const matchedStepToExisting = new Map<number, number>();

  // Pass 1: exact host taskId match (`task:<id>`)
  for (let stepIdx = 0; stepIdx < cleanedSteps.length; stepIdx += 1) {
    const hostId = cleanedSteps[stepIdx]!.id;
    if (hostId === undefined || hostId.length === 0) continue;
    const expectedItemId = `task:${hostId}`;
    const foundIdx = existingItems.findIndex(
      (item, idx) => !matchedExistingIndices.has(idx) && item.itemId === expectedItemId,
    );
    if (foundIdx >= 0) {
      matchedExistingIndices.add(foundIdx);
      matchedStepToExisting.set(stepIdx, foundIdx);
    }
  }

  // Pass 2: exact normalized title match
  for (let stepIdx = 0; stepIdx < cleanedSteps.length; stepIdx += 1) {
    if (matchedStepToExisting.has(stepIdx)) continue;
    const normStep = normalizeChecklistTitle(cleanedSteps[stepIdx]!.title);
    if (normStep.length === 0) continue;
    const foundIdx = existingItems.findIndex(
      (item, idx) =>
        !matchedExistingIndices.has(idx) && normalizeChecklistTitle(item.title) === normStep,
    );
    if (foundIdx >= 0) {
      matchedExistingIndices.add(foundIdx);
      matchedStepToExisting.set(stepIdx, foundIdx);
    }
  }

  // Pass 3: deterministic high-similarity match (rewording guard)
  for (let stepIdx = 0; stepIdx < cleanedSteps.length; stepIdx += 1) {
    if (matchedStepToExisting.has(stepIdx)) continue;
    let bestIdx = -1;
    let bestScore = DEFAULT_CHECKLIST_SIMILARITY_THRESHOLD;
    for (let existingIdx = 0; existingIdx < existingItems.length; existingIdx += 1) {
      if (matchedExistingIndices.has(existingIdx)) continue;
      const score = checklistTitleSimilarity(
        existingItems[existingIdx]!.title,
        cleanedSteps[stepIdx]!.title,
      );
      if (score >= bestScore) {
        bestScore = score;
        bestIdx = existingIdx;
      }
    }
    if (bestIdx >= 0) {
      matchedExistingIndices.add(bestIdx);
      matchedStepToExisting.set(stepIdx, bestIdx);
    }
  }

  const replacedByNewPlan =
    cleanedSteps.length >= 2 &&
    matchedExistingIndices.size === 0 &&
    deletedIdSet.size === 0 &&
    input.isAfterNewUserPrompt === true;

  if (replacedByNewPlan) {
    return buildFreshChecklistLedger(cleanedSteps, input);
  }

  const updatedByExistingIndex = new Map<number, ChecklistLedgerItem>();
  for (const [stepIdx, existingIdx] of matchedStepToExisting.entries()) {
    const step = cleanedSteps[stepIdx]!;
    const existing = existingItems[existingIdx]!;
    const nextRawStatus: ChecklistRawStatus = step.status;
    const nextConfirmation = confirmationForRawStatus(nextRawStatus, existing.confirmation);
    const { droppedReason: _clearedDroppedReason, ...existingWithoutDropped } = existing;
    updatedByExistingIndex.set(existingIdx, {
      ...existingWithoutDropped,
      title: step.title,
      rawStatus: nextRawStatus,
      confirmation: nextConfirmation,
      ...(input.sourceTool !== undefined ? { sourceTool: input.sourceTool } : {}),
      lastSeenTurnIndex: input.turnIndex,
      lastUpdatedAt: input.nowMs,
      ...(input.factId !== undefined ? { citedFactId: input.factId } : {}),
    });
  }

  const nextItems: ChecklistLedgerItem[] = [];
  const usedIds = new Set<string>(existingItems.map((i) => i.itemId));

  // Keep existing items in original order (marking vanished unresolved items as `dropped`)
  for (let existingIdx = 0; existingIdx < existingItems.length; existingIdx += 1) {
    const updated = updatedByExistingIndex.get(existingIdx);
    if (updated !== undefined) {
      // Strip undefined droppedReason cleanly
      const { droppedReason: _dropped, ...rest } = updated;
      nextItems.push(updated.droppedReason === undefined ? rest : updated);
      continue;
    }

    const existing = existingItems[existingIdx]!;
    const isExplicitlyDeleted = deletedIdSet.has(existing.itemId);

    if (isChecklistItemResolved(existing)) {
      // Already done or waived: never mark as dropped when pruned from a later list
      nextItems.push(existing);
      continue;
    }

    if (isExplicitlyDeleted) {
      nextItems.push({
        ...existing,
        rawStatus: 'dropped',
        droppedReason: 'task_deleted',
        lastUpdatedAt: input.nowMs,
        ...(input.factId !== undefined ? { citedFactId: input.factId } : {}),
      });
      continue;
    }

    if (cleanedSteps.length > 0) {
      const droppedReason: ChecklistDroppedReason =
        existing.rawStatus === 'dropped' && existing.droppedReason !== undefined
          ? existing.droppedReason
          : 'removed_in_update';
      nextItems.push({
        ...existing,
        rawStatus: 'dropped',
        droppedReason,
        lastUpdatedAt: input.nowMs,
        ...(input.factId !== undefined ? { citedFactId: input.factId } : {}),
      });
      continue;
    }

    nextItems.push(existing);
  }

  // Append brand-new unmatched steps
  for (let stepIdx = 0; stepIdx < cleanedSteps.length; stepIdx += 1) {
    if (matchedStepToExisting.has(stepIdx)) continue;
    const step = cleanedSteps[stepIdx]!;
    const itemId = stableItemIdForStep(step, nextItems.length, usedIds);
    usedIds.add(itemId);
    const confirmation: ChecklistItemConfirmation =
      step.status === 'done' ? 'confirmed_done' : 'unconfirmed';
    nextItems.push({
      itemId,
      title: step.title,
      rawStatus: step.status,
      confirmation,
      ...(input.sourceTool !== undefined ? { sourceTool: input.sourceTool } : {}),
      firstSeenTurnIndex: input.turnIndex,
      lastSeenTurnIndex: input.turnIndex,
      firstSeenAt: input.nowMs,
      lastUpdatedAt: input.nowMs,
      ...(input.factId !== undefined ? { citedFactId: input.factId } : {}),
    });
  }

  return {
    ledgerId: prev.ledgerId,
    items: boundLedgerItems(nextItems),
    updatedAt: Math.max(prev.updatedAt, input.nowMs),
    lastPlanTurnIndex: Math.max(prev.lastPlanTurnIndex, input.turnIndex),
    autoBlockCount: prev.autoBlockCount,
    ...(prev.lastBlockedUnresolvedHash !== undefined
      ? { lastBlockedUnresolvedHash: prev.lastBlockedUnresolvedHash }
      : {}),
    sourceTools: appendUniqueBounded(prev.sourceTools, input.sourceTool, 8),
    citedFactIds: appendUniqueBounded(prev.citedFactIds, input.factId, MAX_CITED_FACT_IDS),
  };
}

export function applyChecklistWaive(
  ledger: ChecklistLedgerState,
  input: {
    readonly itemIds?: readonly string[];
    readonly waiveAll?: boolean;
    readonly nowMs: number;
    readonly note?: string;
  },
): ChecklistLedgerState {
  const targetSet =
    input.itemIds !== undefined ? new Set(input.itemIds.map((id) => id.trim())) : undefined;
  const trimmedNote = input.note?.trim();
  let changed = false;

  const nextItems = ledger.items.map((item) => {
    if (isChecklistItemResolved(item)) {
      return item;
    }
    const shouldWaive =
      input.waiveAll === true || (targetSet !== undefined && targetSet.has(item.itemId));
    if (!shouldWaive) {
      return item;
    }
    changed = true;
    return {
      ...item,
      confirmation: 'waived' as const,
      waivedAt: input.nowMs,
      lastUpdatedAt: Math.max(item.lastUpdatedAt, input.nowMs),
      ...(trimmedNote !== undefined && trimmedNote.length > 0 ? { waivedNote: trimmedNote } : {}),
    };
  });

  if (!changed) {
    return ledger;
  }
  return {
    ...ledger,
    items: nextItems,
    updatedAt: Math.max(ledger.updatedAt, input.nowMs),
  };
}

function ledgerMinFirstSeenTurnIndex(ledger: ChecklistLedgerState): number {
  let min = Number.POSITIVE_INFINITY;
  for (const item of ledger.items) {
    if (item.firstSeenTurnIndex < min) {
      min = item.firstSeenTurnIndex;
    }
  }
  return Number.isFinite(min) ? min : ledger.lastPlanTurnIndex;
}

function ledgerMinFirstSeenAt(ledger: ChecklistLedgerState): number {
  let min = Number.POSITIVE_INFINITY;
  for (const item of ledger.items) {
    if (item.firstSeenAt < min) {
      min = item.firstSeenAt;
    }
  }
  return Number.isFinite(min) ? min : ledger.updatedAt;
}

function ledgersShareAnyItem(a: ChecklistLedgerState, b: ChecklistLedgerState): boolean {
  const aIds = new Set(a.items.map((item) => item.itemId));
  for (const item of b.items) {
    if (aIds.has(item.itemId)) {
      return true;
    }
  }
  for (const itemA of a.items) {
    for (const itemB of b.items) {
      if (
        checklistTitleSimilarity(itemA.title, itemB.title) >=
        DEFAULT_CHECKLIST_SIMILARITY_THRESHOLD
      ) {
        return true;
      }
    }
  }
  return false;
}

function pruneCrossCycleStaleItems(
  primary: ChecklistLedgerState,
  secondary: ChecklistLedgerState,
  mergedItems: readonly ChecklistLedgerItem[],
): readonly ChecklistLedgerItem[] {
  if (
    primary.ledgerId !== secondary.ledgerId ||
    primary.items.length >= MAX_CHECKLIST_LEDGER_ITEMS ||
    secondary.items.length >= MAX_CHECKLIST_LEDGER_ITEMS
  ) {
    return mergedItems;
  }

  // 1) Timestamp-based self-healing (immune to turnIndex resets across /compact or restarts):
  //    if one snapshot carries a strictly newer birth timestamp than the other, prune any
  //    unmatched pre-birth historical items whose lastUpdatedAt predates the newer cycle's birth.
  const minAtPrimary = ledgerMinFirstSeenAt(primary);
  const minAtSecondary = ledgerMinFirstSeenAt(secondary);
  if (minAtPrimary !== minAtSecondary) {
    const cleanByTime = minAtPrimary > minAtSecondary ? primary : secondary;
    const cleanIds = new Set(cleanByTime.items.map((item) => item.itemId));
    const cleanMinAt = ledgerMinFirstSeenAt(cleanByTime);
    const hasPreBirthStale = mergedItems.some(
      (item) => !cleanIds.has(item.itemId) && item.lastUpdatedAt < cleanMinAt,
    );
    if (hasPreBirthStale) {
      return mergedItems.filter(
        (item) => cleanIds.has(item.itemId) || item.lastUpdatedAt >= cleanMinAt,
      );
    }
  }

  const minTurnPrimary = ledgerMinFirstSeenTurnIndex(primary);
  const minTurnSecondary = ledgerMinFirstSeenTurnIndex(secondary);
  if (minTurnPrimary === minTurnSecondary) {
    return mergedItems;
  }

  const clean = minTurnPrimary > minTurnSecondary ? primary : secondary;
  const cleanIds = new Set(clean.items.map((item) => item.itemId));
  const cleanMinTurn = ledgerMinFirstSeenTurnIndex(clean);
  const cleanMinAt = ledgerMinFirstSeenAt(clean);

  // Self-heal historically polluted same-ledgerId snapshots that merged pre-birth items from earlier plans.
  return mergedItems.filter(
    (item) =>
      cleanIds.has(item.itemId) ||
      item.lastSeenTurnIndex >= cleanMinTurn ||
      item.firstSeenAt >= cleanMinAt,
  );
}

/**
 * Monotonic merge between Hook guard-state ledger and Daemon projection ledger:
 * - Never stitches two distinct plan cycles (`ledgerId` mismatch after settle, TTL expiry, or disjoint fresh multi-step cycle);
 * - Self-heals pre-birth stale items if a previously merged snapshot carries items older than the current ledger cycle;
 * - Always preserves user `waived` confirmations from either side (union) within the same plan cycle;
 * - Preserves max `autoBlockCount` and newest status/title per item.
 */
export function mergeChecklistLedgers(
  a: ChecklistLedgerState | undefined,
  b: ChecklistLedgerState | undefined,
): ChecklistLedgerState | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a.items.length === 0) return b;
  if (b.items.length === 0) return a;

  if (a.ledgerId !== b.ledgerId) {
    const byTimeNewer = a.updatedAt >= b.updatedAt ? a : b;
    const byTimeOlder = a.updatedAt >= b.updatedAt ? b : a;
    if (
      (isChecklistLedgerSettled(byTimeOlder) && byTimeNewer.updatedAt > byTimeOlder.updatedAt) ||
      byTimeNewer.updatedAt - byTimeOlder.updatedAt > DEFAULT_CHECKLIST_LEDGER_TTL_MS
    ) {
      return byTimeNewer;
    }

    // Time-based disjoint cycle guard (immune to turnIndex rollback across /compact or daemon restarts):
    // a newer plan that started strictly after the older ledger's last update and shares zero items
    // is an independent cycle even if the older ledger retains a stale `dropped` item or higher legacy turnIndex.
    if (
      (byTimeNewer.items.length >= 2 || isChecklistLedgerSettled(byTimeNewer)) &&
      ledgerMinFirstSeenAt(byTimeNewer) > byTimeOlder.updatedAt &&
      !ledgersShareAnyItem(byTimeOlder, byTimeNewer)
    ) {
      return byTimeNewer;
    }

    const byTurnNewer = a.lastPlanTurnIndex >= b.lastPlanTurnIndex ? a : b;
    const byTurnOlder = a.lastPlanTurnIndex >= b.lastPlanTurnIndex ? b : a;
    if (
      byTurnNewer.lastPlanTurnIndex > byTurnOlder.lastPlanTurnIndex &&
      byTurnNewer.items.length >= 2 &&
      ledgerMinFirstSeenTurnIndex(byTurnNewer) > byTurnOlder.lastPlanTurnIndex &&
      !ledgersShareAnyItem(byTurnOlder, byTurnNewer)
    ) {
      return byTurnNewer;
    }
  }

  const primary = a.updatedAt >= b.updatedAt ? a : b;
  const secondary = a.updatedAt >= b.updatedAt ? b : a;
  const byId = new Map<string, ChecklistLedgerItem>();

  for (const item of secondary.items) {
    byId.set(item.itemId, item);
  }
  for (const item of primary.items) {
    const existing = byId.get(item.itemId);
    if (existing === undefined) {
      byId.set(item.itemId, item);
      continue;
    }
    const newerItem = item.lastUpdatedAt >= existing.lastUpdatedAt ? item : existing;
    const olderItem = item.lastUpdatedAt >= existing.lastUpdatedAt ? existing : item;
    const mergedConfirmation: ChecklistItemConfirmation =
      newerItem.rawStatus === 'done'
        ? 'confirmed_done'
        : newerItem.confirmation === 'waived' || olderItem.confirmation === 'waived'
          ? 'waived'
          : newerItem.confirmation;
    const waivedAt =
      newerItem.waivedAt !== undefined && olderItem.waivedAt !== undefined
        ? Math.max(newerItem.waivedAt, olderItem.waivedAt)
        : (newerItem.waivedAt ?? olderItem.waivedAt);
    const waivedNote = newerItem.waivedNote ?? olderItem.waivedNote;

    byId.set(item.itemId, {
      ...newerItem,
      confirmation: mergedConfirmation,
      firstSeenTurnIndex: Math.min(newerItem.firstSeenTurnIndex, olderItem.firstSeenTurnIndex),
      lastSeenTurnIndex: Math.max(newerItem.lastSeenTurnIndex, olderItem.lastSeenTurnIndex),
      firstSeenAt: Math.min(newerItem.firstSeenAt, olderItem.firstSeenAt),
      lastUpdatedAt: Math.max(newerItem.lastUpdatedAt, olderItem.lastUpdatedAt),
      ...(waivedAt !== undefined ? { waivedAt } : {}),
      ...(waivedNote !== undefined ? { waivedNote } : {}),
    });
  }

  const mergedSourceTools = [...new Set([...secondary.sourceTools, ...primary.sourceTools])].slice(
    0,
    8,
  );
  const mergedCitedFactIds = [
    ...new Set([...secondary.citedFactIds, ...primary.citedFactIds]),
  ].slice(-MAX_CITED_FACT_IDS);
  const autoBlockCount = Math.max(a.autoBlockCount, b.autoBlockCount);
  const lastBlockedUnresolvedHash =
    primary.lastBlockedUnresolvedHash ?? secondary.lastBlockedUnresolvedHash;

  const mergedValues = [...byId.values()];
  const finalItems = pruneCrossCycleStaleItems(primary, secondary, mergedValues);
  const prunedAny = finalItems.length < mergedValues.length;
  const boundedItems = boundLedgerItems(finalItems);
  const resolvedLastPlanTurnIndex = prunedAny
    ? boundedItems.reduce((acc, item) => Math.max(acc, item.lastSeenTurnIndex), 0)
    : Math.max(a.lastPlanTurnIndex, b.lastPlanTurnIndex);

  return {
    ledgerId: primary.ledgerId,
    items: boundedItems,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
    lastPlanTurnIndex: resolvedLastPlanTurnIndex,
    autoBlockCount,
    ...(lastBlockedUnresolvedHash !== undefined ? { lastBlockedUnresolvedHash } : {}),
    sourceTools: mergedSourceTools,
    citedFactIds: mergedCitedFactIds,
  };
}

export function computeChecklistUnresolvedHash(ledger: ChecklistLedgerState): string {
  const signature = ledger.items
    .filter((item) => !isChecklistItemResolved(item))
    .map((item) => `${item.itemId}:${item.rawStatus}`)
    .sort()
    .join('|');
  return fnv1aHex(signature);
}

function itemStatusTagChinese(item: ChecklistLedgerItem): string {
  switch (item.rawStatus) {
    case 'dropped':
      switch (item.droppedReason) {
        case 'task_deleted':
          return '已删去';
        case 'replaced_by_new_plan':
          return '已被新计划替换';
        case 'missing_in_followup_turn':
          return '插话打断后遗漏';
        default:
          return '已删去';
      }
    case 'failed':
      return '失败';
    case 'skipped':
      return '已跳过';
    case 'in_progress':
      return '进行中未完成';
    case 'pending':
      return '未开始';
    case 'done':
      return '已完成';
  }
}

export function buildChecklistFollowUpPrompt(
  items: readonly ChecklistLedgerItem[],
  highWaterTotal: number,
  resolvedCount: number,
): string | undefined {
  const unresolved = items.filter((item) => !isChecklistItemResolved(item));
  if (unresolved.length === 0) {
    return undefined;
  }

  const allReplacedByNewPlan =
    unresolved.every(
      (item) => item.rawStatus === 'dropped' && item.droppedReason === 'replaced_by_new_plan',
    );

  const lines = unresolved.slice(0, 8).map((item) => {
    const tag = itemStatusTagChinese(item);
    return `- [${tag}] ${item.title}`;
  });
  if (unresolved.length > 8) {
    lines.push(`- 其余 ${unresolved.length - 8} 项未完成任务`);
  }

  if (allReplacedByNewPlan) {
    return (
      `此前计划中有 ${unresolved.length} 项在切换到新计划后仍未完成（总进度 ${resolvedCount}/${highWaterTotal}）：\n` +
      `${lines.join('\n')}\n` +
      '请确认这些旧项是已取消/被新需求替代，还是因中途插话遗漏需要继续补完。'
    );
  }

  return (
    `本波已声明 ${highWaterTotal} 项计划，目前完成 ${resolvedCount} 项，还有 ${unresolved.length} 项未完成：\n` +
    `${lines.join('\n')}\n` +
    '请继续补完上述遗漏/未完成项并更新清单状态为 done；若某项确已取消或不再适用，请明确说明原因。'
  );
}

export function buildChecklistStopFeedbackPrompt(audit: ChecklistCompletionAudit): string {
  const unresolved = audit.items.filter((item) => !isChecklistItemResolved(item));
  const allReplacedByNewPlan =
    unresolved.length > 0 &&
    unresolved.every(
      (item) => item.rawStatus === 'dropped' && item.droppedReason === 'replaced_by_new_plan',
    );
  const bulletLines = unresolved.slice(0, 8).map((item) => {
    const tag = itemStatusTagChinese(item);
    return `- [${tag}] ${item.title}`;
  });
  if (unresolved.length > 8) {
    bulletLines.push(`- 其余 ${unresolved.length - 8} 项未完成任务`);
  }

  if (allReplacedByNewPlan) {
    return (
      `[Vigil 清单完备性闸门 · shadow_checklist_incomplete] 此前声明的历史计划仍有 ${unresolved.length} 项在切换新计划后未完成：\n` +
      `${bulletLines.join('\n')}\n` +
      '请确认这些历史条目是已被新需求替代/取消，还是因中途插话被打断而遗漏；如仍需完成请继续补完，如已取消请向用户明确说明。（若确需直接结束，下次停机将自动放行交由用户确认）'
    );
  }

  return (
    `[Vigil 清单完备性闸门 · shadow_checklist_incomplete] 本波已声明 ${audit.highWaterTotal} 项计划，目前完成 ${audit.resolvedCount} 项，仍有 ${audit.unresolvedCount} 项未完成：\n` +
    `${bulletLines.join('\n')}\n` +
    '请先完成上述遗漏项并更新清单状态为 done；若某项确已取消或不再适用，请在回复中明确向用户说明原因。（若确需直接结束，下次停机将自动放行交由用户确认）'
  );
}

export function buildChecklistCompletionAudit(
  ledger: ChecklistLedgerState | undefined,
  options?: {
    readonly isUserAborted?: boolean;
    readonly currentTurnIndex?: number;
    readonly traceId?: string;
  },
): ChecklistCompletionAudit | undefined {
  if (ledger === undefined || ledger.items.length === 0) {
    return undefined;
  }

  const annotatedItems: ChecklistLedgerItem[] = ledger.items.map((item) => {
    if (
      options?.currentTurnIndex !== undefined &&
      !isChecklistItemResolved(item) &&
      item.rawStatus !== 'dropped' &&
      item.lastSeenTurnIndex < options.currentTurnIndex
    ) {
      return {
        ...item,
        droppedReason: item.droppedReason ?? 'missing_in_followup_turn',
      };
    }
    return item;
  });

  let resolvedCount = 0;
  let unfinishedCount = 0;
  let failedCount = 0;
  let unconfirmedSkippedCount = 0;
  let droppedCount = 0;
  let waivedCount = 0;

  for (const item of annotatedItems) {
    if (item.confirmation === 'waived') {
      waivedCount += 1;
      resolvedCount += 1;
      continue;
    }
    if (isChecklistItemResolved(item)) {
      resolvedCount += 1;
      continue;
    }
    switch (item.rawStatus) {
      case 'dropped':
        droppedCount += 1;
        break;
      case 'failed':
        failedCount += 1;
        break;
      case 'skipped':
        unconfirmedSkippedCount += 1;
        break;
      case 'pending':
      case 'in_progress':
        unfinishedCount += 1;
        break;
      default:
        break;
    }
  }

  const highWaterTotal = annotatedItems.length;
  const unresolvedCount = Math.max(0, highWaterTotal - resolvedCount);
  const isGateViolated = options?.isUserAborted !== true && unresolvedCount > 0;

  const detailParts: string[] = [];
  if (unfinishedCount > 0) detailParts.push(`${unfinishedCount} 项未完成`);
  if (droppedCount > 0) detailParts.push(`${droppedCount} 项已删去`);
  if (failedCount > 0) detailParts.push(`${failedCount} 项失败`);
  if (unconfirmedSkippedCount > 0) detailParts.push(`${unconfirmedSkippedCount} 项已跳过`);

  const summary =
    unresolvedCount === 0
      ? waivedCount > 0
        ? `清单已完成 ${resolvedCount}/${highWaterTotal}（含 ${waivedCount} 项已忽略）`
        : `清单全部完成 ${resolvedCount}/${highWaterTotal}`
      : `还有 ${unresolvedCount} 项计划未完成（${resolvedCount}/${highWaterTotal}${detailParts.length > 0 ? ` · ${detailParts.join('、')}` : ''}）`;

  const followUpPrompt = buildChecklistFollowUpPrompt(
    annotatedItems,
    highWaterTotal,
    resolvedCount,
  );

  return {
    highWaterTotal,
    resolvedCount,
    unresolvedCount,
    unfinishedCount,
    failedCount,
    unconfirmedSkippedCount,
    droppedCount,
    waivedCount,
    autoBlockCount: ledger.autoBlockCount,
    isGateViolated,
    items: annotatedItems,
    summary,
    ...(followUpPrompt !== undefined ? { followUpPrompt } : {}),
    ...(options?.traceId !== undefined ? { traceId: options.traceId } : {}),
  };
}

export function toProjectedPlanSteps(
  audit: ChecklistCompletionAudit | undefined,
): readonly PlanStepItem[] | undefined {
  if (audit === undefined || audit.items.length === 0) {
    return undefined;
  }
  return audit.items.map((item): PlanStepItem => {
    let status: PlanStepStatus;
    if (item.confirmation === 'waived') {
      status = 'done';
    } else if (item.rawStatus === 'dropped') {
      status = 'pending';
    } else {
      status = item.rawStatus;
    }
    return {
      title: item.title,
      status,
    };
  });
}

export function evaluateShadowChecklistIncomplete(input: {
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly ledger: ChecklistLedgerState | undefined;
  readonly currentTurnIndex?: number;
  readonly isUserAborted?: boolean;
  readonly nowMs: number;
  readonly maxAutoBlocksPerWave?: number;
}): ImmuneTraceRecord | null {
  if (input.isUserAborted === true) {
    return null;
  }
  const audit = buildChecklistCompletionAudit(input.ledger, {
    ...(input.isUserAborted === undefined ? {} : { isUserAborted: input.isUserAborted }),
    ...(input.currentTurnIndex === undefined ? {} : { currentTurnIndex: input.currentTurnIndex }),
  });
  if (audit === undefined || !audit.isGateViolated || input.ledger === undefined) {
    return null;
  }

  const unresolvedTitles = audit.items
    .filter((item) => !isChecklistItemResolved(item))
    .map((item) => item.title)
    .slice(0, 8);
  const unresolvedHash = computeChecklistUnresolvedHash(input.ledger);

  return {
    traceId: buildDeterministicTraceId([
      input.sessionId,
      'shadow_checklist_incomplete',
      input.ledger.ledgerId,
      unresolvedHash,
      String(input.nowMs),
    ]),
    timestamp: input.nowMs,
    sessionId: input.sessionId,
    ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
    agent: input.agent,
    ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
    ruleId: 'shadow_checklist_incomplete',
    category: 'immune_shadow',
    mode: 'shadow',
    evidence: {
      citedFactIds: input.ledger.citedFactIds.slice(-12),
      summary: audit.summary,
      metrics: {
        highWaterTotal: audit.highWaterTotal,
        resolvedCount: audit.resolvedCount,
        unresolvedCount: audit.unresolvedCount,
        unfinishedCount: audit.unfinishedCount,
        failedCount: audit.failedCount,
        unconfirmedSkippedCount: audit.unconfirmedSkippedCount,
        droppedCount: audit.droppedCount,
        waivedCount: audit.waivedCount,
        autoBlockCount: audit.autoBlockCount,
        unresolvedTitles: unresolvedTitles.join(' | '),
      },
      thresholds: {
        minResolvedRatio: 1,
        maxAutoBlocksPerWave: input.maxAutoBlocksPerWave ?? 1,
      },
    },
    counterfactual: {
      status: 'pending',
    },
    userFeedback: 'none',
  };
}

/**
 * Stateless helper to project the current high-water ChecklistLedgerState from Layer 1 facts.
 */
export function projectChecklistLedgerFromFacts(
  facts: readonly FactEvent[],
  options?: {
    readonly ttlMs?: number;
    readonly waivesByItemId?: ReadonlyMap<string, { readonly waivedAt: number; readonly note?: string }>;
  },
): { readonly ledger?: ChecklistLedgerState; readonly currentTurnIndex: number } {
  let turnIndex = 0;
  let sawPromptSinceLastPlan = false;
  let ledger: ChecklistLedgerState | undefined;

  for (const fact of facts) {
    if (isSyntheticKeepaliveFact(fact)) {
      continue;
    }
    if (fact.kind === 'user_prompt') {
      turnIndex += 1;
      sawPromptSinceLastPlan = true;
      continue;
    }
    if (fact.kind === 'plan_updated') {
      ledger = applyChecklistUpdate({
        ...(ledger === undefined ? {} : { prev: ledger }),
        steps: fact.steps,
        ...(fact.stepIds === undefined ? {} : { stepIds: fact.stepIds }),
        ...(fact.deletedStepIds === undefined ? {} : { deletedStepIds: fact.deletedStepIds }),
        turnIndex,
        nowMs: fact.ts,
        ...(fact.sourceTool === undefined ? {} : { sourceTool: fact.sourceTool }),
        factId: fact.id,
        isAfterNewUserPrompt: sawPromptSinceLastPlan,
        ...(options?.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      });
      sawPromptSinceLastPlan = false;
    }
  }

  if (ledger !== undefined && options?.waivesByItemId !== undefined && options.waivesByItemId.size > 0) {
    for (const [itemId, waive] of options.waivesByItemId.entries()) {
      ledger = applyChecklistWaive(ledger, {
        itemIds: [itemId],
        nowMs: waive.waivedAt,
        ...(waive.note === undefined ? {} : { note: waive.note }),
      });
    }
  }

  return {
    ...(ledger === undefined ? {} : { ledger }),
    currentTurnIndex: turnIndex,
  };
}
