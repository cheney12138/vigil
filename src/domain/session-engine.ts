import type { SessionEnginePort } from '../ports/index.js';
import { AnomalyEngine, verifyAnnotation } from './anomaly-engine.js';
import type { AnomalyThresholds } from './anomaly-engine.js';
import { EpisodeProjector } from './episode-projector.js';
import { LifecycleFSM } from './lifecycle-fsm.js';
import { buildSteeringGuidance } from './steering-guidance.js';
import { extractSessionHygieneTelemetry } from './session-hygiene.js';
import { buildTurnProjections } from './turn-projector.js';
import type {
  Episode,
  FactEvent,
  L2DiagnosisRequest,
  RuleAlert,
  SemanticAnnotation,
  SessionProjection,
  TurnProjection,
} from './types.js';

export interface SessionEngineOptions {
  readonly thresholds?: Partial<AnomalyThresholds>;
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
 */
export class SessionEngine implements SessionEnginePort {
  private readonly ledger: FactEvent[] = [];
  private readonly factsById = new Map<string, FactEvent>();
  private readonly fsm = new LifecycleFSM();
  private readonly projector = new EpisodeProjector();
  private readonly anomalyEngine: AnomalyEngine;
  private readonly annotations: SemanticAnnotation[] = [];
  private readonly turnLastErrorMessages = new Map<number, string>();
  private sessionId = 'unknown-session';
  private agentType = 'unknown';
  private cwd = '';
  private batchDepth = 0;
  private cachedProjection: SessionProjection | undefined;

  constructor(options?: SessionEngineOptions) {
    this.anomalyEngine = new AnomalyEngine(options);
  }

  // --- write side ----------------------------------------------------------

  append(event: FactEvent): void {
    if (event === null || typeof event !== 'object' || typeof event.id !== 'string' || event.id.length === 0) {
      return;
    }
    if (this.factsById.has(event.id)) {
      return;
    }

    const fact = Object.freeze({ ...event }) as FactEvent;
    this.ledger.push(fact);
    this.factsById.set(fact.id, fact);

    if (fact.kind === 'session_meta') {
      this.sessionId = fact.sessionId;
      this.agentType = fact.agentType;
      this.cwd = fact.cwd;
    }

    this.fsm.apply(fact);
    this.projector.apply(fact);
    const turnIndex = this.projector.getCurrentTurnIndex();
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
    this.cachedProjection = undefined;

    if (this.batchDepth === 0) {
      this.reevaluate();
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
      this.reevaluate();
    }
  }

  attachAnnotation(annotation: SemanticAnnotation): SemanticAnnotation {
    const verified = verifyAnnotation(
      annotation,
      this.factsById,
      this.allEpisodes(),
      this.currentTurns(),
    );
    const existingIndex = this.annotations.findIndex((candidate) => candidate.id === verified.id);
    if (existingIndex >= 0) {
      this.annotations[existingIndex] = verified;
    } else {
      this.annotations.push(verified);
    }
    this.cachedProjection = undefined;
    return verified;
  }

  reset(): void {
    this.ledger.length = 0;
    this.factsById.clear();
    this.annotations.length = 0;
    this.turnLastErrorMessages.clear();
    this.fsm.reset();
    this.projector.reset();
    this.anomalyEngine.reset();
    this.sessionId = 'unknown-session';
    this.agentType = 'unknown';
    this.cwd = '';
    this.cachedProjection = undefined;
  }

  // --- read side -----------------------------------------------------------

  getFactById(factId: string): FactEvent | undefined {
    return this.factsById.get(factId);
  }

  getFacts(): readonly FactEvent[] {
    return this.ledger;
  }

  getEpisodes(): readonly Episode[] {
    const alerts = this.anomalyEngine.getAlerts();
    return this.allEpisodes().map((episode) => withRuleAlerts(episode, alerts));
  }

  /** Consume the L2 request queue (used by app layer after it acts on them). */
  consumePendingL2Triggers(): readonly L2DiagnosisRequest[] {
    const triggers = this.anomalyEngine.consumePendingTriggers();
    if (triggers.length > 0) {
      this.cachedProjection = undefined;
    }
    return triggers;
  }

  getProjection(): SessionProjection {
    if (this.cachedProjection !== undefined) {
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
    const hygieneTelemetry = extractSessionHygieneTelemetry({
      facts: this.ledger,
      turns,
      alerts,
    });
    const projection: SessionProjection = {
      sessionId: this.sessionId,
      agentType: this.agentType,
      cwd: this.cwd,
      lifecycleState: this.fsm.getState(),
      health: this.anomalyEngine.getHealth(),
      currentTurnPrompt: this.projector.getCurrentTurnPrompt(),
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
      pendingL2Triggers: this.anomalyEngine.getPendingTriggers(),
    };
    this.cachedProjection = projection;
    return projection;
  }

  // --- internals -----------------------------------------------------------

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

  private reevaluate(): void {
    this.anomalyEngine.evaluate({
      sessionId: this.sessionId,
      userPrompt: this.projector.getCurrentTurnPrompt(),
      facts: this.ledger,
      episodes: this.allEpisodes(),
    });
  }
}
