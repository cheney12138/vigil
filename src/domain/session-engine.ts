import {
  AnomalyEngine,
  extractExploredDirsFromFact,
  verifyAnnotation,
} from './anomaly-engine.js';
import type { AnomalyThresholds } from './anomaly-engine.js';
import { DEFAULT_MAX_CLOSED_EPISODES, EpisodeProjector } from './episode-projector.js';
import { isSyntheticKeepaliveFact } from './cache-warmth.js';
import { applyChecklistUpdate } from './checklist-ledger.js';
import { LifecycleFSM } from './lifecycle-fsm.js';
import { buildSteeringGuidance } from './steering-guidance.js';
import { extractSessionHygieneTelemetry, foldHygieneBaseline } from './session-hygiene.js';
import { buildTurnProjections } from './turn-projector.js';
import type {
  ArchivedHygieneBaseline,
  ChecklistLedgerState,
  Episode,
  FactEvent,
  L2DiagnosisRequest,
  RuleAlert,
  SemanticAnnotation,
  SessionProjection,
  TurnProjection,
} from './types.js';

export const DEFAULT_MAX_ACTIVE_LEDGER_FACTS = 600;
export const DEFAULT_ANOMALY_WINDOW_SIZE = 200;
const MAX_ARCHIVED_EXPLORED_DIRS = 200;
const MAX_ARCHIVED_FACT_IDS = 4096;
const MAX_ANNOTATIONS = 200;
const MAX_PINNED_FACTS = 256;
const BATCH_EVICT_HYSTERESIS = 64;

export interface SessionEngineOptions {
  readonly thresholds?: Partial<AnomalyThresholds>;
  readonly maxActiveLedgerFacts?: number;
  readonly maxClosedEpisodes?: number;
  readonly anomalyWindowSize?: number;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (value === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  if (Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return fallback;
}

function withRuleAlerts(episode: Episode, alerts: readonly RuleAlert[]): Episode {
  const mine = alerts.filter((alert) => alert.episodeId === episode.id);
  if (mine.length === 0 && episode.ruleAlerts.length === 0) {
    return episode;
  }
  return { ...episode, ruleAlerts: mine };
}

/**
 * Append-only ledger + projection aggregator (Composition of the pure kernel).
 *
 * Layer 1 facts go in; a complete, immutable `SessionProjection` comes out.
 * Nothing here calls an LLM: health, alerts and evidence badges are 100% derived
 * from the fact ledger plus the deterministic state machines.
 *
 * Long sessions use a bounded active sliding window (`maxActiveLedgerFacts`,
 * `maxClosedEpisodes`) with immutable baseline folding so memory and per-append
 * latency stay O(W) while preserving session metadata, hygiene telemetry,
 * explored scope directories, and annotation provenance.
 */
export class SessionEngine {
  private readonly maxActiveLedgerFacts: number;
  private readonly maxClosedEpisodes: number;
  private readonly anomalyWindowSize: number;
  private readonly ledger: FactEvent[] = [];
  private readonly factsById = new Map<string, FactEvent>();
  private readonly pinnedFactsById = new Map<string, FactEvent>();
  private readonly citedFactIds = new Set<string>();
  private readonly archivedFactIds = new Set<string>();
  private readonly archivedFactIdRing: string[] = [];
  private readonly archivedExploredDirs = new Set<string>();
  private readonly fsm = new LifecycleFSM();
  private readonly projector: EpisodeProjector;
  private readonly anomalyEngine: AnomalyEngine;
  private readonly annotations: SemanticAnnotation[] = [];
  private readonly turnLastErrorMessages = new Map<number, string>();
  private checklistLedger: ChecklistLedgerState | undefined;
  private sawUserPromptSinceLastPlan = false;
  private archivedHygieneBaseline: ArchivedHygieneBaseline | undefined;
  private archivedFactCount = 0;
  private evictedPromptCount = 0;
  private latestUserPromptIndex = -1;
  private firstPrompt: string | undefined;
  private sessionId = 'unknown-session';
  private agentType = 'unknown';
  private cwd = '';
  private batchDepth = 0;
  private ledgerVersion = 0;
  private cachedProjectionVersion = -1;
  private cachedProjection: SessionProjection | undefined;

  constructor(options?: SessionEngineOptions) {
    this.maxActiveLedgerFacts = normalizeLimit(
      options?.maxActiveLedgerFacts,
      DEFAULT_MAX_ACTIVE_LEDGER_FACTS,
    );
    this.maxClosedEpisodes = normalizeLimit(
      options?.maxClosedEpisodes,
      DEFAULT_MAX_CLOSED_EPISODES,
    );
    this.anomalyWindowSize = normalizeLimit(
      options?.anomalyWindowSize,
      DEFAULT_ANOMALY_WINDOW_SIZE,
    );
    this.projector = new EpisodeProjector({ maxClosedEpisodes: this.maxClosedEpisodes });
    this.anomalyEngine = new AnomalyEngine(options);
  }

  // --- write side ----------------------------------------------------------

  append(event: FactEvent): void {
    if (event === null || typeof event !== 'object' || typeof event.id !== 'string' || event.id.length === 0) {
      return;
    }
    if (
      this.factsById.has(event.id) ||
      this.pinnedFactsById.has(event.id) ||
      this.archivedFactIds.has(event.id)
    ) {
      return;
    }

    const fact = Object.freeze({ ...event }) as FactEvent;
    this.ledger.push(fact);
    this.factsById.set(fact.id, fact);

    const isSyntheticKeepalive = isSyntheticKeepaliveFact(fact);

    if (fact.kind === 'session_meta') {
      this.sessionId = fact.sessionId;
      this.agentType = fact.agentType;
      this.cwd = fact.cwd;
    } else if (fact.kind === 'user_prompt' && !isSyntheticKeepalive) {
      this.latestUserPromptIndex = this.ledger.length - 1;
      if (
        this.firstPrompt === undefined ||
        (this.firstPrompt.trim().length === 0 && fact.text.trim().length > 0)
      ) {
        this.firstPrompt = fact.text;
      }
    }

    if (!isSyntheticKeepalive) {
      this.fsm.apply(fact);
      this.projector.apply(fact);
      const turnIndex = this.projector.getCurrentTurnIndex();
      if (fact.kind === 'user_prompt') {
        this.sawUserPromptSinceLastPlan = true;
      } else if (fact.kind === 'plan_updated') {
        this.checklistLedger = applyChecklistUpdate({
          ...(this.checklistLedger === undefined ? {} : { prev: this.checklistLedger }),
          steps: fact.steps,
          ...(fact.stepIds === undefined ? {} : { stepIds: fact.stepIds }),
          ...(fact.deletedStepIds === undefined ? {} : { deletedStepIds: fact.deletedStepIds }),
          turnIndex,
          nowMs: fact.ts,
          ...(fact.sourceTool === undefined ? {} : { sourceTool: fact.sourceTool }),
          factId: fact.id,
          isAfterNewUserPrompt: this.sawUserPromptSinceLastPlan,
        });
        this.sawUserPromptSinceLastPlan = false;
      }
      if (fact.kind === 'user_prompt' || fact.kind === 'action_started') {
        this.turnLastErrorMessages.delete(turnIndex);
      } else if (fact.kind === 'assistant_note') {
        if (fact.stopReason === 'error') {
          const errMsg = fact.errorMessage?.trim();
          if (errMsg !== undefined && errMsg.length > 0) {
            this.turnLastErrorMessages.set(turnIndex, errMsg);
          }
        } else {
          this.turnLastErrorMessages.delete(turnIndex);
        }
      }
      if (this.turnLastErrorMessages.size > 64) {
        const minRetainedTurn = this.projector.getArchivedTurnCount();
        for (const idx of this.turnLastErrorMessages.keys()) {
          if (idx < minRetainedTurn) {
            this.turnLastErrorMessages.delete(idx);
          }
        }
      }
    }
    this.ledgerVersion += 1;
    this.cachedProjection = undefined;

    if (this.batchDepth === 0) {
      this.evictPrefixIfNeeded();
      this.reevaluate(true);
    } else if (
      Number.isFinite(this.maxActiveLedgerFacts) &&
      this.ledger.length >= this.maxActiveLedgerFacts + BATCH_EVICT_HYSTERESIS
    ) {
      this.evictPrefixIfNeeded();
    }
  }

  appendAll(events: readonly FactEvent[]): void {
    this.batchDepth += 1;
    try {
      for (const event of events) {
        this.append(event);
      }
    } finally {
      this.batchDepth -= 1;
    }
    if (this.batchDepth === 0) {
      this.evictPrefixIfNeeded();
      this.reevaluate(false);
    }
  }

  attachAnnotation(annotation: SemanticAnnotation): SemanticAnnotation {
    for (const factId of annotation.citedFactIds) {
      const existingFact = this.factsById.get(factId) ?? this.pinnedFactsById.get(factId);
      if (existingFact !== undefined) {
        if (this.pinnedFactsById.has(factId)) {
          this.pinnedFactsById.delete(factId);
        }
        this.pinnedFactsById.set(factId, existingFact);
        this.citedFactIds.add(factId);
      }
    }
    const verified = verifyAnnotation(
      annotation,
      this.factsById,
      this.allEpisodes(),
      this.cachedProjection?.turns ?? this.currentTurns(),
      this.archivedFactIds,
    );
    const existingIndex = this.annotations.findIndex((candidate) => candidate.id === verified.id);
    if (existingIndex >= 0) {
      this.annotations[existingIndex] = verified;
    } else {
      this.annotations.push(verified);
      while (this.annotations.length > MAX_ANNOTATIONS) {
        this.annotations.shift();
      }
    }
    this.prunePinnedFacts();
    this.ledgerVersion += 1;
    this.cachedProjection = undefined;
    return verified;
  }

  reset(): void {
    this.ledger.length = 0;
    this.factsById.clear();
    this.pinnedFactsById.clear();
    this.citedFactIds.clear();
    this.archivedFactIds.clear();
    this.archivedFactIdRing.length = 0;
    this.archivedExploredDirs.clear();
    this.annotations.length = 0;
    this.turnLastErrorMessages.clear();
    this.checklistLedger = undefined;
    this.sawUserPromptSinceLastPlan = false;
    this.fsm.reset();
    this.projector.reset();
    this.anomalyEngine.reset();
    this.archivedHygieneBaseline = undefined;
    this.archivedFactCount = 0;
    this.evictedPromptCount = 0;
    this.latestUserPromptIndex = -1;
    this.firstPrompt = undefined;
    this.sessionId = 'unknown-session';
    this.agentType = 'unknown';
    this.cwd = '';
    this.ledgerVersion += 1;
    this.cachedProjectionVersion = -1;
    this.cachedProjection = undefined;
  }

  // --- read side -----------------------------------------------------------

  getFactById(factId: string): FactEvent | undefined {
    return this.factsById.get(factId) ?? this.pinnedFactsById.get(factId);
  }

  getFacts(): readonly FactEvent[] {
    return this.ledger;
  }

  getArchivedFactCount(): number {
    return this.archivedFactCount;
  }

  getArchivedEpisodeCount(): number {
    return this.projector.getArchivedEpisodeCount();
  }

  getFirstPrompt(): string | undefined {
    return this.firstPrompt;
  }

  getEpisodes(): readonly Episode[] {
    const alerts = this.anomalyEngine.getAlerts();
    return this.allEpisodes().map((episode) => withRuleAlerts(episode, alerts));
  }

  /** Consume the L2 request queue (used by app layer after it acts on them). */
  consumePendingL2Triggers(): readonly L2DiagnosisRequest[] {
    const triggers = this.anomalyEngine.consumePendingTriggers();
    if (triggers.length > 0) {
      this.ledgerVersion += 1;
      this.cachedProjection = undefined;
    }
    return triggers;
  }

  getProjection(): SessionProjection {
    if (this.cachedProjection !== undefined && this.cachedProjectionVersion === this.ledgerVersion) {
      return this.cachedProjection;
    }
    const alerts = this.anomalyEngine.getAlerts();
    const rawEpisodes = this.allEpisodes();
    const episodes = rawEpisodes.map((episode) => withRuleAlerts(episode, alerts));
    const turns = this.currentTurns(alerts, rawEpisodes);
    const steeringGuidance = buildSteeringGuidance({
      turns,
      alerts,
      annotations: this.annotations,
    });
    const archivedTurnCount = this.projector.getArchivedTurnCount();
    const hygieneBaseline: ArchivedHygieneBaseline | undefined =
      this.archivedHygieneBaseline !== undefined
        ? { ...this.archivedHygieneBaseline, archivedTurnCount }
        : archivedTurnCount > 0
          ? {
              archivedTurnCount,
              archivedCompactionCount: 0,
              earlyLatencySamples: [],
              archivedTotalFacts: 0,
            }
          : undefined;
    const hygieneTelemetry = extractSessionHygieneTelemetry({
      facts: this.ledger,
      turns,
      alerts,
      ...(hygieneBaseline === undefined ? {} : { baseline: hygieneBaseline }),
    });
    const projection: SessionProjection = {
      sessionId: this.sessionId,
      agentType: this.agentType,
      cwd: this.cwd,
      lifecycleState: this.fsm.getState(),
      health: this.anomalyEngine.getHealth(),
      currentTurnPrompt: this.projector.getCurrentTurnPrompt(),
      ...(this.firstPrompt === undefined ? {} : { firstPrompt: this.firstPrompt }),
      episodes,
      turns,
      alerts,
      ...(steeringGuidance === undefined ? {} : { steeringGuidance }),
      annotations: this.annotations.map((annotation) => ({
        ...annotation,
        citedFactIds: [...annotation.citedFactIds],
      })),
      summary: this.projector.getSummary(),
      hygieneTelemetry,
      ...(this.checklistLedger === undefined ? {} : { checklistLedger: this.checklistLedger }),
      pendingL2Triggers: this.anomalyEngine.getPendingTriggers(),
    };
    this.cachedProjection = projection;
    this.cachedProjectionVersion = this.ledgerVersion;
    return projection;
  }

  // --- internals -----------------------------------------------------------

  private evictPrefixIfNeeded(): void {
    if (!Number.isFinite(this.maxActiveLedgerFacts) || this.ledger.length <= this.maxActiveLedgerFacts) {
      return;
    }
    if (this.latestUserPromptIndex >= 0 && this.ledger[this.latestUserPromptIndex]?.kind !== 'user_prompt') {
      this.latestUserPromptIndex = this.findLastUserPromptIndex();
    }

    if (this.latestUserPromptIndex > 0) {
      const currentTurnLength = this.ledger.length - this.latestUserPromptIndex;
      if (currentTurnLength <= this.maxActiveLedgerFacts) {
        const overflow = this.ledger.length - this.maxActiveLedgerFacts;
        const evicted = this.ledger.splice(0, overflow);
        this.latestUserPromptIndex -= overflow;
        this.archiveEvictedFacts(evicted);
        return;
      }
      const prior = this.ledger.splice(0, this.latestUserPromptIndex);
      this.latestUserPromptIndex = 0;
      this.archiveEvictedFacts(prior);
    }

    if (this.ledger.length <= this.maxActiveLedgerFacts) {
      return;
    }

    if (this.latestUserPromptIndex === 0 && this.maxActiveLedgerFacts >= 2) {
      const keepTail = this.maxActiveLedgerFacts - 1;
      const evictMiddleCount = this.ledger.length - 1 - keepTail;
      if (evictMiddleCount > 0) {
        const openingPrompt = this.ledger[0];
        if (openingPrompt !== undefined && this.archivedHygieneBaseline?.skipFactId !== openingPrompt.id) {
          this.archivedHygieneBaseline = foldHygieneBaseline(
            this.archivedHygieneBaseline,
            [openingPrompt],
            {
              archivedTurnCount: this.projector.getArchivedTurnCount(),
              skipFactId: openingPrompt.id,
            },
          );
        }
        const evictedMiddle = this.ledger.splice(1, evictMiddleCount);
        this.archiveEvictedFacts(evictedMiddle);
      }
      return;
    }

    const overflow = this.ledger.length - this.maxActiveLedgerFacts;
    const evicted = this.ledger.splice(0, overflow);
    this.archiveEvictedFacts(evicted);
  }

  private findLastUserPromptIndex(): number {
    for (let index = this.ledger.length - 1; index >= 0; index -= 1) {
      const candidate = this.ledger[index];
      if (candidate?.kind === 'user_prompt' && !isSyntheticKeepaliveFact(candidate)) {
        return index;
      }
    }
    return -1;
  }

  private archiveEvictedFacts(evicted: readonly FactEvent[]): void {
    if (evicted.length === 0) {
      return;
    }
    this.archivedHygieneBaseline = foldHygieneBaseline(this.archivedHygieneBaseline, evicted, {
      archivedTurnCount: this.projector.getArchivedTurnCount(),
    });
    for (const fact of evicted) {
      this.archivedFactCount += 1;
      if (fact.kind === 'user_prompt' && !isSyntheticKeepaliveFact(fact)) {
        this.evictedPromptCount += 1;
      }
      if (this.archivedExploredDirs.size < MAX_ARCHIVED_EXPLORED_DIRS) {
        for (const dir of extractExploredDirsFromFact(fact)) {
          this.archivedExploredDirs.add(dir);
          if (this.archivedExploredDirs.size >= MAX_ARCHIVED_EXPLORED_DIRS) {
            break;
          }
        }
      }
      if (this.citedFactIds.has(fact.id)) {
        if (this.pinnedFactsById.has(fact.id)) {
          this.pinnedFactsById.delete(fact.id);
        }
        this.pinnedFactsById.set(fact.id, fact);
      }
      this.factsById.delete(fact.id);
      if (!this.archivedFactIds.has(fact.id)) {
        this.archivedFactIds.add(fact.id);
        this.archivedFactIdRing.push(fact.id);
        while (this.archivedFactIdRing.length > MAX_ARCHIVED_FACT_IDS) {
          const oldest = this.archivedFactIdRing.shift();
          if (oldest !== undefined && !this.pinnedFactsById.has(oldest)) {
            this.archivedFactIds.delete(oldest);
          }
        }
      }
    }
    this.prunePinnedFacts();
  }

  private prunePinnedFacts(): void {
    if (
      this.pinnedFactsById.size <= MAX_PINNED_FACTS &&
      this.citedFactIds.size <= MAX_PINNED_FACTS * 2
    ) {
      return;
    }
    const activeCitedIds = new Set<string>();
    for (const annotation of this.annotations) {
      for (const factId of annotation.citedFactIds) {
        activeCitedIds.add(factId);
      }
    }
    if (this.citedFactIds.size > MAX_PINNED_FACTS * 2) {
      for (const factId of this.citedFactIds) {
        if (!activeCitedIds.has(factId) && !this.pinnedFactsById.has(factId)) {
          this.citedFactIds.delete(factId);
        }
      }
    }
    if (this.pinnedFactsById.size > MAX_PINNED_FACTS) {
      for (const [factId, fact] of this.pinnedFactsById) {
        if (this.pinnedFactsById.size <= MAX_PINNED_FACTS) break;
        if (
          !activeCitedIds.has(factId) &&
          fact.kind !== 'session_meta' &&
          fact.kind !== 'user_prompt'
        ) {
          this.pinnedFactsById.delete(factId);
          this.citedFactIds.delete(factId);
        }
      }
      for (const factId of this.pinnedFactsById.keys()) {
        if (this.pinnedFactsById.size <= MAX_PINNED_FACTS) break;
        if (!activeCitedIds.has(factId)) {
          this.pinnedFactsById.delete(factId);
          this.citedFactIds.delete(factId);
        }
      }
      for (const factId of this.pinnedFactsById.keys()) {
        if (this.pinnedFactsById.size <= MAX_PINNED_FACTS) break;
        this.pinnedFactsById.delete(factId);
        this.citedFactIds.delete(factId);
      }
    }
  }

  private allEpisodes(): Episode[] {
    const episodes = [...this.projector.getEpisodes()];
    const current = this.projector.getCurrentEpisode();
    if (current !== undefined) {
      episodes.push(current);
    }
    return episodes;
  }

  private currentTurns(
    alerts: readonly RuleAlert[] = this.anomalyEngine.getAlerts(),
    episodes: readonly Episode[] = this.allEpisodes(),
  ): TurnProjection[] {
    const turns = buildTurnProjections(
      episodes,
      this.projector.getTurnPrompts(),
      alerts,
      this.fsm.getState(),
      {
        turnAssistantNotes: this.projector.getTurnAssistantNotes(),
        turnProgressNotes: this.projector.getTurnProgressNotes(),
        turnPlanSteps: this.projector.getTurnPlanSteps(),
        facts: this.ledger,
        baseTurnIndex: this.evictedPromptCount,
        cwd: this.cwd,
      },
    );
    if (this.turnLastErrorMessages.size === 0) {
      return turns;
    }
    return turns.map((turn) => {
      const lastErrorMessage = this.turnLastErrorMessages.get(turn.turnIndex);
      return lastErrorMessage === undefined ? turn : { ...turn, lastErrorMessage };
    });
  }

  private reevaluate(useWindow: boolean): void {
    this.anomalyEngine.evaluate({
      sessionId: this.sessionId,
      userPrompt: this.projector.getCurrentTurnPrompt(),
      facts: this.ledger,
      episodes: this.allEpisodes(),
      ...(useWindow && Number.isFinite(this.anomalyWindowSize)
        ? { recentWindowSize: this.anomalyWindowSize }
        : {}),
      ...(this.archivedExploredDirs.size > 0
        ? { archivedExploredDirs: this.archivedExploredDirs }
        : {}),
    });
  }
}
