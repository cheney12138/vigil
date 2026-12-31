import { classifyAction } from './action-classifier.js';
import { isSyntheticKeepaliveFact } from './cache-warmth.js';
import { isVerificationOutputFeature } from './code-change-analyzer.js';
import type {
  ActionCategory,
  Episode,
  EpisodePhase,
  EvidenceLevel,
  FactEvent,
  PlanStepItem,
  SessionSummary,
} from './types.js';

/**
 * Episode work state machine (Layer 2, pure deterministic projection).
 *
 * A *turn* is delimited by `user_prompt`. Inside a turn the projector slices the
 * work into episodes by action category so the timeline reads like a story:
 *
 *   exploring (inspect/probe) -> mutating -> verifying -> recovering -> ...
 *
 * Episode boundaries are drawn when the work phase changes, which keeps every
 * episode's evidence badge honest about *that* slice of the work:
 *
 *   failing_loop        verify failed and never passed in this episode
 *   verified_pass       at least one verify passed
 *   unverified_mutation mutations with zero runtime probe in this episode
 *   runtime_probed      runtime sampling/probing happened, nothing verified
 *   static_only         read-only exploration
 */

interface EpisodeDraft {
  readonly id: string;
  readonly turnIndex: number;
  phase: EpisodePhase;
  readonly startedAt: number;
  factIds: string[];
  actionCount: number;
  readonly toolsUsed: Map<string, number>;
  readonly touchedFiles: string[];
  readonly inspectedFiles: string[];
  readonly fileLastMutatedAt: Record<string, number>;
  probeCount: number;
  verifyPassCount: number;
  verifyFailCount: number;
  mutationCount: number;
}

interface CallRecord {
  readonly episode: EpisodeDraft;
  readonly category: ActionCategory;
}

export const DEFAULT_MAX_CLOSED_EPISODES = 40;

export interface EpisodeProjectorOptions {
  readonly maxClosedEpisodes?: number;
}

export interface EpisodeProjectorStep {
  readonly closedEpisode?: Episode;
  readonly currentEpisode?: Episode;
}

function addUnique(target: string[], value: string): void {
  if (value.length > 0 && !target.includes(value)) {
    target.push(value);
  }
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function computeEvidenceLevel(draft: EpisodeDraft): EvidenceLevel {
  if (draft.verifyFailCount > 0 && draft.verifyPassCount === 0) {
    return 'failing_loop';
  }
  if (draft.verifyPassCount > 0) {
    return 'verified_pass';
  }
  if (draft.mutationCount > 0 && draft.probeCount === 0) {
    return 'unverified_mutation';
  }
  if (draft.probeCount > 0) {
    return 'runtime_probed';
  }
  return 'static_only';
}

export class EpisodeProjector {
  private readonly maxClosedEpisodes: number;
  private readonly closed: Episode[] = [];
  private current: EpisodeDraft | undefined;
  private readonly callIndex = new Map<string, CallRecord>();
  private readonly episodeCallIds = new Map<string, string[]>();
  /** User prompt text per 0-based turn index (read by the turn projector). */
  private readonly turnPrompts = new Map<number, string>();
  /** Agent 本轮最终回复（仅非 `tool_use` 的最后一条非空 `assistant_note`）→ 0 Token 交付摘要源料。 */
  private readonly turnAssistantNotes = new Map<number, string>();
  /** Agent 本轮最新 0-Token 进度播报（包含 `stopReason='tool_use'` 的中途播报）。 */
  private readonly turnProgressNotes = new Map<number, string>();
  /** Agent 本轮最新 `update_steps` 检查清单。 */
  private readonly turnPlanSteps = new Map<number, readonly PlanStepItem[]>();
  private pendingFactIds: string[] = [];

  private turnIndex = 0;
  private turnPrompt = '';
  private firstPrompt: string | undefined;
  private promptCount = 0;
  private episodeSeqInTurn = 0;
  private pendingRecover = false;
  private archivedEpisodeCount = 0;
  private archivedTurnCount = 0;

  private totalFacts = 0;
  private totalActions = 0;
  private totalMutations = 0;
  private totalVerifies = 0;
  private verifyPassCount = 0;
  private verifyFailCount = 0;
  private probeCount = 0;
  private errorCount = 0;
  private compactionCount = 0;
  private unverifiedMutationsRemaining = 0;
  private readonly touchedFilesAll: string[] = [];
  private firstTs: number | undefined;
  private lastTs: number | undefined;

  constructor(options?: EpisodeProjectorOptions) {
    const rawLimit = options?.maxClosedEpisodes;
    if (rawLimit === Number.POSITIVE_INFINITY) {
      this.maxClosedEpisodes = Number.POSITIVE_INFINITY;
    } else if (rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit >= 1) {
      this.maxClosedEpisodes = Math.floor(rawLimit);
    } else {
      this.maxClosedEpisodes = DEFAULT_MAX_CLOSED_EPISODES;
    }
  }

  getEpisodes(): readonly Episode[] {
    return this.closed;
  }

  getArchivedEpisodeCount(): number {
    return this.archivedEpisodeCount;
  }

  getArchivedTurnCount(): number {
    return this.archivedTurnCount;
  }

  getFirstPrompt(): string | undefined {
    return this.firstPrompt;
  }

  getTurnPrompts(): ReadonlyMap<number, string> {
    return this.turnPrompts;
  }

  /** 每轮最后一条非空 assistant_note（原文，未净化；由 turn-projector 负责摘要）。 */
  getTurnAssistantNotes(): ReadonlyMap<number, string> {
    return this.turnAssistantNotes;
  }

  /** 每轮最新非空进度播报原文（含中途 `tool_use`；由 turn-projector 负责净化）。 */
  getTurnProgressNotes(): ReadonlyMap<number, string> {
    return this.turnProgressNotes;
  }

  /** 每轮最新 `update_steps` 检查清单。 */
  getTurnPlanSteps(): ReadonlyMap<number, readonly PlanStepItem[]> {
    return this.turnPlanSteps;
  }

  reset(): void {
    this.closed.length = 0;
    this.current = undefined;
    this.callIndex.clear();
    this.episodeCallIds.clear();
    this.turnPrompts.clear();
    this.turnAssistantNotes.clear();
    this.turnProgressNotes.clear();
    this.turnPlanSteps.clear();
    this.pendingFactIds = [];
    this.turnIndex = 0;
    this.turnPrompt = '';
    this.firstPrompt = undefined;
    this.promptCount = 0;
    this.episodeSeqInTurn = 0;
    this.pendingRecover = false;
    this.archivedEpisodeCount = 0;
    this.archivedTurnCount = 0;
    this.totalFacts = 0;
    this.totalActions = 0;
    this.totalMutations = 0;
    this.totalVerifies = 0;
    this.verifyPassCount = 0;
    this.verifyFailCount = 0;
    this.probeCount = 0;
    this.errorCount = 0;
    this.compactionCount = 0;
    this.unverifiedMutationsRemaining = 0;
    this.touchedFilesAll.length = 0;
    this.firstTs = undefined;
    this.lastTs = undefined;
  }

  getCurrentEpisode(): Episode | undefined {
    return this.current === undefined ? undefined : this.snapshot(this.current);
  }

  getCurrentTurnPrompt(): string {
    return this.turnPrompt;
  }

  getCurrentTurnIndex(): number {
    return this.turnIndex;
  }

  getSummary(): SessionSummary {
    const startedAt = this.firstTs ?? 0;
    const endedAt = this.lastTs ?? startedAt;
    return {
      totalTurns: this.promptCount,
      totalFacts: this.totalFacts,
      totalActions: this.totalActions,
      totalMutations: this.totalMutations,
      totalVerifies: this.totalVerifies,
      verifyPassCount: this.verifyPassCount,
      verifyFailCount: this.verifyFailCount,
      probeCount: this.probeCount,
      errorCount: this.errorCount,
      compactionCount: this.compactionCount,
      uniqueTouchedFiles: [...this.touchedFilesAll],
      durationMs: Math.max(0, endedAt - startedAt),
      unverifiedMutationsRemaining: this.unverifiedMutationsRemaining,
    };
  }

  apply(event: FactEvent): EpisodeProjectorStep {
    if (isSyntheticKeepaliveFact(event)) {
      return {
        closedEpisode: undefined,
        currentEpisode: this.current === undefined ? undefined : this.snapshot(this.current),
      };
    }
    this.totalFacts += 1;
    if (this.firstTs === undefined) {
      this.firstTs = event.ts;
    }
    this.lastTs = event.ts;

    let closedEpisode: Episode | undefined;

    switch (event.kind) {
      case 'user_prompt': {
        this.promptCount += 1;
        this.turnIndex = this.promptCount - 1;
        this.turnPrompt = event.text;
        if (
          this.firstPrompt === undefined ||
          (this.firstPrompt.trim().length === 0 && event.text.trim().length > 0)
        ) {
          this.firstPrompt = event.text;
        }
        this.turnPrompts.set(this.turnIndex, event.text);
        this.episodeSeqInTurn = 0;
        closedEpisode = this.closeCurrent(event.ts);
        this.pendingFactIds.push(event.id);
        break;
      }
      case 'action_started': {
        const category = this.normalizeCategory(event.category, event.tool, event.command);
        this.totalActions += 1;
        if (category === 'mutate') {
          this.totalMutations += 1;
          this.unverifiedMutationsRemaining += 1;
        }
        if (category === 'verify') {
          this.totalVerifies += 1;
        }
        if (category === 'probe') {
          this.probeCount += 1;
        }

        const phase = this.targetPhaseFor(category);
        if (this.current === undefined) {
          this.openEpisode(phase, event.ts);
        } else if (this.current.phase !== phase && this.current.actionCount > 0) {
          closedEpisode = this.closeCurrent(event.ts);
          this.openEpisode(phase, event.ts);
        }

        const draft = this.current;
        if (draft !== undefined) {
          draft.factIds.push(event.id);
          draft.actionCount += 1;
          bump(draft.toolsUsed, event.tool);
          if (category === 'mutate') {
            draft.mutationCount += 1;
            if (event.targetPath !== undefined) {
              addUnique(draft.touchedFiles, event.targetPath);
              addUnique(this.touchedFilesAll, event.targetPath);
              const prevTs = draft.fileLastMutatedAt[event.targetPath];
              draft.fileLastMutatedAt[event.targetPath] =
                prevTs === undefined ? event.ts : Math.max(prevTs, event.ts);
            }
          } else if (category === 'probe') {
            draft.probeCount += 1;
          } else if (category === 'inspect' && event.targetPath !== undefined) {
            addUnique(draft.inspectedFiles, event.targetPath);
          }
          this.callIndex.set(event.callId, { episode: draft, category });
          const trackedCalls = this.episodeCallIds.get(draft.id);
          if (trackedCalls === undefined) {
            this.episodeCallIds.set(draft.id, [event.callId]);
          } else {
            trackedCalls.push(event.callId);
          }
        }
        break;
      }
      case 'action_finished': {
        if (event.isError) {
          this.errorCount += 1;
        }
        const record = this.callIndex.get(event.callId);
        if (record !== undefined) {
          const promotedFromProbe =
            record.category === 'probe' &&
            !event.isError &&
            isVerificationOutputFeature(event.outputSummary);
          const effectiveCategory = promotedFromProbe ? 'verify' : record.category;
          if (promotedFromProbe) {
            this.totalVerifies += 1;
            this.probeCount = Math.max(0, this.probeCount - 1);
          }
          if (effectiveCategory === 'verify') {
            if (event.isError) {
              this.verifyFailCount += 1;
              this.pendingRecover = true;
            } else {
              this.verifyPassCount += 1;
              this.pendingRecover = false;
              this.unverifiedMutationsRemaining = 0;
            }
          }
          if (record.episode === this.current) {
            record.episode.factIds.push(event.id);
            if (promotedFromProbe) {
              record.episode.probeCount = Math.max(0, record.episode.probeCount - 1);
            }
            if (effectiveCategory === 'verify') {
              if (event.isError) {
                record.episode.verifyFailCount += 1;
              } else {
                record.episode.verifyPassCount += 1;
              }
            }
          } else {
            // 后台任务（如 AGY run_command 转 background task）常在原 episode 关闭后才收到
            // action_finished：把结果补挂回原已关闭的 episode，避免通过的编译/测试被静默丢弃。
            const closedIdx = this.closed.findIndex((ep) => ep.id === record.episode.id);
            if (closedIdx >= 0) {
              const prev = this.closed[closedIdx]!;
              const nextPass =
                effectiveCategory === 'verify' && !event.isError
                  ? prev.verifyPassCount + 1
                  : prev.verifyPassCount;
              const nextFail =
                effectiveCategory === 'verify' && event.isError
                  ? prev.verifyFailCount + 1
                  : prev.verifyFailCount;
              const nextProbe = promotedFromProbe
                ? Math.max(0, prev.probeCount - 1)
                : prev.probeCount;
              record.episode.factIds.push(event.id);
              record.episode.verifyPassCount = nextPass;
              record.episode.verifyFailCount = nextFail;
              record.episode.probeCount = nextProbe;
              this.closed[closedIdx] = {
                ...prev,
                factIds: [...prev.factIds, event.id],
                verifyPassCount: nextPass,
                verifyFailCount: nextFail,
                probeCount: nextProbe,
                evidenceLevel: computeEvidenceLevel(record.episode),
              };
            }
          }
        }
        break;
      }
      case 'assistant_note': {
        this.attach(event.id);
        if (event.text.trim().length > 0) {
          this.turnProgressNotes.set(this.turnIndex, event.text);
          // 只有非工具调用轮次的最终回复才作为交付摘要，避免中途进度播报覆写交付总结。
          if (event.stopReason !== 'tool_use') {
            this.turnAssistantNotes.set(this.turnIndex, event.text);
          }
        }
        if (
          event.stopReason === 'stop' ||
          event.stopReason === 'end_turn' ||
          event.stopReason === 'error' ||
          event.stopReason === 'aborted'
        ) {
          closedEpisode = this.closeCurrent(event.ts);
        }
        break;
      }
      case 'plan_updated': {
        this.attach(event.id);
        if (event.steps.length > 0) {
          this.turnPlanSteps.set(this.turnIndex, event.steps);
        }
        break;
      }
      case 'lifecycle': {
        this.attach(event.id);
        if (event.state === 'idle' || event.state === 'aborted') {
          closedEpisode = this.closeCurrent(event.ts);
        }
        break;
      }
      case 'compaction': {
        this.compactionCount += 1;
        this.attach(event.id);
        break;
      }
      default: {
        this.attach(event.id);
        break;
      }
    }

    const step: EpisodeProjectorStep = {
      closedEpisode,
      currentEpisode: this.current === undefined ? undefined : this.snapshot(this.current),
    };
    return step;
  }

  private attach(factId: string): void {
    if (this.current !== undefined) {
      this.current.factIds.push(factId);
    } else {
      this.pendingFactIds.push(factId);
    }
  }

  /**
   * Trust the fact's category when the adapter already classified the action;
   * `other` means "adapter had no idea", so try to derive it deterministically.
   */
  private normalizeCategory(
    category: ActionCategory | undefined,
    tool: string,
    command: string | undefined,
  ): ActionCategory {
    const explicit: readonly (ActionCategory | undefined)[] = ['inspect', 'probe', 'mutate', 'verify'];
    if (explicit.includes(category)) {
      return category as ActionCategory;
    }
    const args = command === undefined ? undefined : { command };
    return classifyAction(tool, args);
  }

  private targetPhaseFor(category: ActionCategory): EpisodePhase {
    // `recovering` persists until a verify actually passes - including across a
    // user_prompt boundary, because the failing loop was never closed.
    if (this.pendingRecover && category !== 'verify') {
      return 'recovering';
    }
    switch (category) {
      case 'mutate': {
        return 'mutating';
      }
      case 'verify': {
        return 'verifying';
      }
      case 'probe': {
        return this.current?.phase ?? 'exploring';
      }
      default: {
        return this.current?.phase ?? 'exploring';
      }
    }
  }

  private openEpisode(phase: EpisodePhase, startedAt: number): void {
    this.episodeSeqInTurn += 1;
    this.current = {
      id: `ep-${this.turnIndex}-${this.episodeSeqInTurn}`,
      turnIndex: this.turnIndex,
      phase,
      startedAt,
      factIds: [...this.pendingFactIds],
      actionCount: 0,
      toolsUsed: new Map<string, number>(),
      touchedFiles: [],
      inspectedFiles: [],
      fileLastMutatedAt: {},
      probeCount: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      mutationCount: 0,
    };
    this.pendingFactIds = [];
  }

  private closeCurrent(endedAt: number): Episode | undefined {
    const draft = this.current;
    if (draft === undefined) {
      return undefined;
    }
    this.current = undefined;
    if (draft.actionCount === 0) {
      // Nothing observable happened in this slice; drop it and keep its facts
      // for the next episode so no fact id is lost.
      this.pendingFactIds = [...draft.factIds, ...this.pendingFactIds];
      return undefined;
    }
    const episode = this.snapshot(draft, endedAt);
    this.closed.push(episode);
    this.evictClosedOverflow();
    return episode;
  }

  private evictClosedOverflow(): void {
    if (!Number.isFinite(this.maxClosedEpisodes)) {
      return;
    }
    while (this.closed.length > this.maxClosedEpisodes) {
      const evicted = this.closed.shift();
      if (evicted === undefined) {
        break;
      }
      this.archivedEpisodeCount += 1;
      const callIds = this.episodeCallIds.get(evicted.id);
      if (callIds !== undefined) {
        for (const callId of callIds) {
          this.callIndex.delete(callId);
        }
        this.episodeCallIds.delete(evicted.id);
      }
      const stillInWindow =
        this.current?.turnIndex === evicted.turnIndex ||
        this.closed.some((candidate) => candidate.turnIndex === evicted.turnIndex);
      if (!stillInWindow) {
        this.archivedTurnCount += 1;
        this.pruneTurnMapsUpTo(evicted.turnIndex);
      }
    }
  }

  private pruneTurnMapsUpTo(maxEvictedTurnIndex: number): void {
    for (const turnIdx of this.turnPrompts.keys()) {
      if (
        turnIdx <= maxEvictedTurnIndex &&
        turnIdx !== this.current?.turnIndex &&
        !this.closed.some((candidate) => candidate.turnIndex === turnIdx)
      ) {
        if (turnIdx !== maxEvictedTurnIndex && (this.turnPlanSteps.get(turnIdx)?.length ?? 0) > 0) {
          this.archivedTurnCount += 1;
        }
        this.turnPrompts.delete(turnIdx);
      }
    }
    for (const turnIdx of this.turnAssistantNotes.keys()) {
      if (turnIdx <= maxEvictedTurnIndex && !this.turnPrompts.has(turnIdx)) {
        this.turnAssistantNotes.delete(turnIdx);
      }
    }
    for (const turnIdx of this.turnProgressNotes.keys()) {
      if (turnIdx <= maxEvictedTurnIndex && !this.turnPrompts.has(turnIdx)) {
        this.turnProgressNotes.delete(turnIdx);
      }
    }
    for (const turnIdx of this.turnPlanSteps.keys()) {
      if (turnIdx <= maxEvictedTurnIndex && !this.turnPrompts.has(turnIdx)) {
        this.turnPlanSteps.delete(turnIdx);
      }
    }
  }

  private snapshot(draft: EpisodeDraft, endedAt?: number): Episode {
    return {
      id: draft.id,
      turnIndex: draft.turnIndex,
      phase: draft.phase,
      startedAt: draft.startedAt,
      endedAt,
      factIds: [...draft.factIds],
      actionCount: draft.actionCount,
      toolsUsed: Object.fromEntries(draft.toolsUsed),
      evidenceLevel: computeEvidenceLevel(draft),
      touchedFiles: [...draft.touchedFiles],
      inspectedFiles: [...draft.inspectedFiles],
      ...(Object.keys(draft.fileLastMutatedAt).length > 0
        ? { fileLastMutatedAt: { ...draft.fileLastMutatedAt } }
        : {}),
      probeCount: draft.probeCount,
      verifyPassCount: draft.verifyPassCount,
      verifyFailCount: draft.verifyFailCount,
      mutationCount: draft.mutationCount,
      ruleAlerts: [],
    };
  }
}
