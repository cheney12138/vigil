import { readImmuneRuleModesSync } from '../../adapters/headless-steering/fs-steering-store.js';
import { createImmuneTraceStore } from '../../adapters/smartflow/immune-trace-store.js';
import {
  buildSessionHygieneAuditSnapshot,
  evaluateHygieneCounterfactual,
} from '../../domain/hygiene-session-audit.js';
import {
  computeChecklistUnresolvedHash,
  evaluateShadowChecklistIncomplete,
  isChecklistLedgerStaleForTurn,
} from '../../domain/checklist-ledger.js';
import {
  evaluateShadowCounterfactual,
  evaluateShadowUnverifiedStop,
  recordShadowLoopOutcome,
  type ShadowLoopLedgerState,
} from '../../domain/immune-shadow-evaluator.js';
import {
  buildDeterministicTraceId,
  buildImmuneAuditSummarySnapshot,
} from '../../domain/immune-trace.js';
import { DEFAULT_SESSION_HYGIENE_THRESHOLDS } from '../../domain/session-hygiene.js';
import { evaluateTopologyShadowTraces } from '../../domain/subagent-reconciler.js';
import type {
  ActionStartedFact,
  AgentTopologyNode,
  ChecklistLedgerState,
  Episode,
  FactEvent,
  ImmuneAuditSummarySnapshot,
  ImmuneMetricScalar,
  ImmuneTraceRecord,
  ImmuneUserFeedback,
  RuleAlert,
  SessionHygieneAuditSnapshot,
  SessionHygieneReport,
  WorkWave,
  WorkspaceSummary,
} from '../../domain/types.js';
import type { ImmuneTraceStorePort, LiveSessionSnapshot } from '../../ports/index.js';
import { isFileMutationToolName } from '../policy-pretool-guard.js';

const MAX_SEEN_CACHE_ENTRIES = 2000;
const MAX_LOOP_SESSION_STATES = 256;
const RECENT_UNVERIFIED_STOP_DEDUP_MS = 15_000;
const SHADOW_LOOP_DEDUP_WINDOW_MS = 5 * 60_000;
const INCONCLUSIVE_SETTLE_MIN_AGE_MS = 60_000;
const DEFAULT_ORPHAN_COUNTERFACTUAL_MIN_AGE_MS = 30 * 60_000;
const DAY_MS = 86_400_000;

export interface ImmuneTraceCoordinatorOptions {
  readonly store?: ImmuneTraceStorePort;
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
  readonly now?: () => number;
  readonly onLog?: (message: string) => void;
}

export interface EvaluateSettledWaveShadowStopInput {
  readonly sessionId: string;
  readonly waveId: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly facts: readonly FactEvent[];
  readonly isUserAborted?: boolean;
  readonly isSubagent?: boolean;
  readonly nowMs?: number;
}

export interface SettlePendingCounterfactualsInput {
  readonly sessionId: string;
  readonly facts: readonly FactEvent[];
  readonly nextUserPromptText?: string;
  readonly waveSettled?: boolean;
  readonly nowMs?: number;
  readonly orphanMinAgeMs?: number;
}

export interface SettleAgedPendingCounterfactualsInput {
  readonly factsBySessionId?: ReadonlyMap<string, readonly FactEvent[]>;
  readonly busySessionIds?: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly limit?: number;
  readonly orphanMinAgeMs?: number;
}

export interface EvaluateStreamShadowLoopInput {
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly facts: readonly FactEvent[];
  readonly nowMs?: number;
}

interface SessionStreamLoopState {
  lastProcessedFactId?: string;
  loopState?: ShadowLoopLedgerState;
}

function sliceLatestTurnFacts(facts: readonly FactEvent[]): readonly FactEvent[] {
  for (let index = facts.length - 1; index >= 0; index -= 1) {
    if (facts[index]?.kind === 'user_prompt') {
      return facts.slice(index);
    }
  }
  return facts;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildHygieneMetrics(
  hygiene: SessionHygieneReport,
): Readonly<Record<string, ImmuneMetricScalar>> {
  const metrics: Record<string, ImmuneMetricScalar> = {
    hygieneLevel: hygiene.level,
    compactionCount: hygiene.compactionCount,
    turnCount: hygiene.turnCount,
    sessionAgeHours: Number(hygiene.sessionAgeHours.toFixed(2)),
  };
  if (hygiene.decision !== undefined) {
    metrics.recommendedAction = hygiene.decision.recommendedAction;
    if (
      typeof hygiene.decision.effectiveWindowTokens === 'number' &&
      Number.isFinite(hygiene.decision.effectiveWindowTokens)
    ) {
      metrics.effectiveWindowTokens = hygiene.decision.effectiveWindowTokens;
    }
  }
  if (hygiene.reasons.length > 0) {
    metrics.reasonCodes = hygiene.reasons.map((r) => r.code).join(',');
  } else if (hygiene.decision?.primaryReasonCode !== undefined) {
    metrics.reasonCodes = hygiene.decision.primaryReasonCode;
  }
  if (typeof hygiene.latestContextTokens === 'number' && Number.isFinite(hygiene.latestContextTokens)) {
    metrics.latestContextTokens = hygiene.latestContextTokens;
  }
  if (typeof hygiene.contextWindowTokens === 'number' && Number.isFinite(hygiene.contextWindowTokens)) {
    metrics.contextWindowTokens = hygiene.contextWindowTokens;
  }
  if (typeof hygiene.contextFillRatio === 'number' && Number.isFinite(hygiene.contextFillRatio)) {
    metrics.contextFillRatio = Number(hygiene.contextFillRatio.toFixed(4));
  }
  if (
    typeof hygiene.postCompactionFloorTokens === 'number' &&
    Number.isFinite(hygiene.postCompactionFloorTokens)
  ) {
    metrics.postCompactionFloorTokens = hygiene.postCompactionFloorTokens;
  }
  if (
    typeof hygiene.postCompactionFloorRatio === 'number' &&
    Number.isFinite(hygiene.postCompactionFloorRatio)
  ) {
    metrics.postCompactionFloorRatio = Number(hygiene.postCompactionFloorRatio.toFixed(4));
  }
  if (
    typeof hygiene.compactionRetentionRatio === 'number' &&
    Number.isFinite(hygiene.compactionRetentionRatio)
  ) {
    metrics.compactionRetentionRatio = Number(hygiene.compactionRetentionRatio.toFixed(4));
  }
  if (typeof hygiene.prefixRetentionRatio === 'number' && Number.isFinite(hygiene.prefixRetentionRatio)) {
    metrics.prefixRetentionRatio = Number(hygiene.prefixRetentionRatio.toFixed(4));
  }
  if (typeof hygiene.recentCacheHitRatio === 'number' && Number.isFinite(hygiene.recentCacheHitRatio)) {
    metrics.recentCacheHitRatio = Number(hygiene.recentCacheHitRatio.toFixed(4));
  }
  if (typeof hygiene.recentUncachedTokens === 'number' && Number.isFinite(hygiene.recentUncachedTokens)) {
    metrics.recentUncachedTokens = hygiene.recentUncachedTokens;
  }
  if (
    typeof hygiene.activeWindowImageCount === 'number' &&
    Number.isFinite(hygiene.activeWindowImageCount)
  ) {
    metrics.activeWindowImageCount = hygiene.activeWindowImageCount;
  }
  if (typeof hygiene.recentMedianLatencyMs === 'number' && Number.isFinite(hygiene.recentMedianLatencyMs)) {
    metrics.recentMedianLatencyMs = Math.round(hygiene.recentMedianLatencyMs);
  }
  if (
    typeof hygiene.latencyDegradationRatio === 'number' &&
    Number.isFinite(hygiene.latencyDegradationRatio)
  ) {
    metrics.latencyDegradationRatio = Number(hygiene.latencyDegradationRatio.toFixed(2));
  }
  if (typeof hygiene.totalFootprintBytes === 'number' && Number.isFinite(hygiene.totalFootprintBytes)) {
    metrics.totalFootprintBytes = hygiene.totalFootprintBytes;
  }
  return metrics;
}

function buildHygieneThresholds(
  hygiene: SessionHygieneReport,
): Readonly<Record<string, ImmuneMetricScalar>> {
  return {
    rolloverContextFillRatio: DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverContextFillRatio,
    rolloverPostCompactionFloorRatio:
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverPostCompactionFloorRatio,
    rolloverLatencyRatio: DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverLatencyRatio,
    rolloverLatencyMinRecentMs: DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverLatencyMinRecentMs,
    rolloverCompactionCountWithFloor:
      DEFAULT_SESSION_HYGIENE_THRESHOLDS.rolloverCompactionCountWithFloor,
    reasonCount: hygiene.reasons.length,
  };
}

/**
 * Coordinates daemon-side trace-first immune ledger recording, non-Stop-Hook
 * unverified-stop fallback, asynchronous counterfactual settlement, and IPC queries.
 *
 * All external store interactions are strictly fail-open so ledger I/O errors
 * never interrupt live monitoring or snapshot broadcasts.
 */
export class ImmuneTraceCoordinator {
  private readonly store: ImmuneTraceStorePort;
  private readonly homeDir?: string;
  private readonly guardConfigPath?: string;
  private readonly now: () => number;
  private readonly onLog?: (message: string) => void;
  private readonly recordedTraceIds = new Set<string>();
  private readonly evaluatedWaveIds = new Set<string>();
  private readonly recentUnverifiedStopBySession = new Map<string, number>();
  private readonly streamLoopStateBySession = new Map<string, SessionStreamLoopState>();

  constructor(options: ImmuneTraceCoordinatorOptions = {}) {
    this.store = options.store ?? createImmuneTraceStore();
    if (options.homeDir !== undefined) {
      this.homeDir = options.homeDir;
    }
    if (options.guardConfigPath !== undefined) {
      this.guardConfigPath = options.guardConfigPath;
    }
    this.now = options.now ?? (() => Date.now());
    if (options.onLog !== undefined) {
      this.onLog = options.onLog;
    }
  }

  /**
   * Records deterministic `anomaly` traces on first sight and attaches `traceId`
   * to `RuleAlert` entries inside a single `LiveSessionSnapshot`.
   */
  decorateSessionWithAlertTraces(session: LiveSessionSnapshot): LiveSessionSnapshot {
    const proj = session.projection;
    if (proj.alerts.length === 0 && proj.episodes.every((ep) => ep.ruleAlerts.length === 0)) {
      return session;
    }

    let alertsChanged = false;
    const nextAlerts: RuleAlert[] = [];
    for (const alert of proj.alerts) {
      const decorated = this.decorateAlert(session, alert);
      if (decorated !== alert) {
        alertsChanged = true;
      }
      nextAlerts.push(decorated);
    }

    let episodesChanged = false;
    const nextEpisodes: Episode[] = [];
    for (const episode of proj.episodes) {
      if (episode.ruleAlerts.length === 0) {
        nextEpisodes.push(episode);
        continue;
      }
      let epAlertsChanged = false;
      const nextEpAlerts: RuleAlert[] = [];
      for (const alert of episode.ruleAlerts) {
        const decorated = this.decorateAlert(session, alert);
        if (decorated !== alert) {
          epAlertsChanged = true;
        }
        nextEpAlerts.push(decorated);
      }
      if (epAlertsChanged) {
        episodesChanged = true;
        nextEpisodes.push({
          ...episode,
          ruleAlerts: nextEpAlerts,
        });
      } else {
        nextEpisodes.push(episode);
      }
    }

    if (!alertsChanged && !episodesChanged) {
      return session;
    }

    return {
      ...session,
      projection: {
        ...proj,
        ...(alertsChanged ? { alerts: nextAlerts } : {}),
        ...(episodesChanged ? { episodes: nextEpisodes } : {}),
      },
    };
  }

  /**
   * Records deterministic `anomaly` traces on first sight and attaches `traceId`
   * to every `RuleAlert` across all `LiveSessionSnapshot` items.
   */
  decorateSessionsWithAlertTraces(
    sessions: readonly LiveSessionSnapshot[],
  ): readonly LiveSessionSnapshot[] {
    if (sessions.length === 0) {
      return sessions;
    }
    let changed = false;
    const out = sessions.map((session) => {
      const decorated = this.decorateSessionWithAlertTraces(session);
      if (decorated !== session) {
        changed = true;
      }
      return decorated;
    });
    return changed ? out : sessions;
  }

  /**
   * Records deterministic `hygiene` traces when `decision` yields an unsuppressed
   * actionable recommendation (`recommendedAction !== 'none' && !suppressedReason`),
   * falling back to `level === 'rollover_recommended'` for legacy reports without `decision`.
   */
  decorateWorkspacesWithHygieneTraces(
    workspaces: readonly WorkspaceSummary[],
  ): readonly WorkspaceSummary[] {
    if (workspaces.length === 0) {
      return workspaces;
    }

    const nowMs = this.now();
    let anyWorkspaceChanged = false;

    const nextWorkspaces = workspaces.map((workspace) => {
      let anyWaveChanged = false;
      const nextWaves: WorkWave[] = workspace.waves.map((wave) => {
        const hygiene = wave.sessionHygiene;
        if (hygiene === undefined) {
          return wave;
        }
        const decision = hygiene.decision;
        const shouldRecord =
          decision !== undefined
            ? decision.recommendedAction !== 'none' && !decision.suppressedReason
            : hygiene.level === 'rollover_recommended';
        if (!shouldRecord) {
          return wave;
        }
        const primaryCode =
          decision?.primaryReasonCode ??
          hygiene.reasons[0]?.code ??
          'session_hygiene_rollover';
        const traceId =
          nonEmpty(hygiene.traceId) ??
          buildDeterministicTraceId([
            'hygiene',
            hygiene.sessionId,
            String(hygiene.turnCount),
            primaryCode,
          ]);

        if (!this.recordedTraceIds.has(traceId)) {
          this.markSeen(this.recordedTraceIds, traceId);
          const timestamp =
            typeof wave.endedAt === 'number' && Number.isFinite(wave.endedAt) && wave.endedAt > 0
              ? wave.endedAt
              : typeof wave.startedAt === 'number' &&
                  Number.isFinite(wave.startedAt) &&
                  wave.startedAt > 0
                ? wave.startedAt
                : nowMs;
          const agent =
            nonEmpty(wave.orchestratorAgentType) ??
            nonEmpty(wave.agentTypes[0]) ??
            nonEmpty(workspace.agentTypes[0]) ??
            'unknown';
          const projectKey = nonEmpty(workspace.cwd);
          const summary =
            nonEmpty(decision?.copy.explanation) ??
            nonEmpty(hygiene.summary) ??
            nonEmpty(hygiene.headline) ??
            primaryCode;
          const guidanceTier = decision?.guidanceTier;
          const thresholds: Readonly<Record<string, ImmuneMetricScalar>> =
            decision?.evidence.thresholds !== undefined
              ? { ...decision.evidence.thresholds }
              : buildHygieneThresholds(hygiene);

          this.safeRecord({
            traceId,
            timestamp,
            sessionId: hygiene.sessionId,
            waveId: wave.id,
            agent,
            ...(projectKey !== undefined ? { projectKey } : {}),
            ruleId: primaryCode,
            category: 'hygiene',
            mode: 'alert',
            evidence: {
              citedFactIds: [],
              summary,
              metrics: buildHygieneMetrics(hygiene),
              thresholds,
              ...(guidanceTier !== undefined ? { guidanceTier } : {}),
            },
            counterfactual: {
              status: 'pending',
              outcomeCode: 'pending',
            },
            userFeedback: 'none',
          });
        }

        if (hygiene.traceId === traceId) {
          return wave;
        }
        anyWaveChanged = true;
        return {
          ...wave,
          sessionHygiene: {
            ...hygiene,
            traceId,
          },
        };
      });

      if (!anyWaveChanged) {
        return workspace;
      }
      anyWorkspaceChanged = true;
      return {
        ...workspace,
        waves: nextWaves,
      };
    });

    return anyWorkspaceChanged ? nextWorkspaces : workspaces;
  }

  /**
   * Evaluates M6 multi-agent causal topology trees in each wave for
   * `shadow_subagent_unverified_claim` and `shadow_subagent_silent_stall`
   * shadow traces, records unseen traces fail-openly, and attaches `traceId`
   * onto `node.reconciliation.traceId`.
   */
  decorateWorkspacesWithTopologyTraces(
    workspaces: readonly WorkspaceSummary[],
  ): readonly WorkspaceSummary[] {
    if (workspaces.length === 0) {
      return workspaces;
    }

    try {
      const nowMs = this.now();
      let anyWorkspaceChanged = false;

      const nextWorkspaces = workspaces.map((workspace) => {
        let anyWaveChanged = false;
        const nextWaves: WorkWave[] = workspace.waves.map((wave) => {
          const topology = wave.topology;
          if (topology === undefined || topology.nodes.length === 0) {
            return wave;
          }

          const agent =
            nonEmpty(wave.orchestratorAgentType) ??
            nonEmpty(wave.agentTypes[0]) ??
            nonEmpty(workspace.agentTypes[0]) ??
            'unknown';
          const projectKey = nonEmpty(workspace.projectName);
          const emittedTraces = evaluateTopologyShadowTraces(topology, {
            waveId: wave.id,
            sessionId: wave.primarySessionId,
            agent,
            ...(projectKey !== undefined ? { projectKey } : {}),
            timestamp: nowMs,
          });

          if (emittedTraces.length === 0) {
            return wave;
          }

          const emittedTraceIds = new Set<string>();
          for (const trace of emittedTraces) {
            emittedTraceIds.add(trace.traceId);
            if (!this.recordedTraceIds.has(trace.traceId)) {
              this.markSeen(this.recordedTraceIds, trace.traceId);
              this.safeRecord(trace);
            }
          }

          let nodesChanged = false;
          const nextNodes: AgentTopologyNode[] = topology.nodes.map((node) => {
            if (node.kind === 'orchestrator') {
              return node;
            }

            let resolvedTraceId: string | undefined;
            if (
              node.reconciliation.verdict === 'unverified_claim' ||
              node.reconciliation.verdict === 'failing_claim'
            ) {
              const claimTraceId = buildDeterministicTraceId([
                'shadow_subagent_unverified_claim',
                wave.id,
                node.id,
                node.reconciliation.verdict,
              ]);
              if (emittedTraceIds.has(claimTraceId)) {
                resolvedTraceId = claimTraceId;
              }
            }

            if (
              resolvedTraceId === undefined &&
              node.status === 'stalled' &&
              node.attribution.isBottleneck
            ) {
              const stallTraceId = buildDeterministicTraceId([
                'shadow_subagent_silent_stall',
                wave.id,
                node.id,
              ]);
              if (emittedTraceIds.has(stallTraceId)) {
                resolvedTraceId = stallTraceId;
              }
            }

            if (resolvedTraceId === undefined || node.reconciliation.traceId === resolvedTraceId) {
              return node;
            }

            nodesChanged = true;
            return {
              ...node,
              reconciliation: {
                ...node.reconciliation,
                traceId: resolvedTraceId,
              },
            };
          });

          if (!nodesChanged) {
            return wave;
          }

          anyWaveChanged = true;
          return {
            ...wave,
            topology: {
              ...topology,
              nodes: nextNodes,
            },
          };
        });

        if (!anyWaveChanged) {
          return workspace;
        }
        anyWorkspaceChanged = true;
        return {
          ...workspace,
          waves: nextWaves,
        };
      });

      return anyWorkspaceChanged ? nextWorkspaces : workspaces;
    } catch (error) {
      this.logError('decorateWorkspacesWithTopologyTraces', error);
      return workspaces;
    }
  }

  /**
   * Evaluates a settled turn/wave for `shadow_unverified_stop` (for hosts without
   * a Stop Hook such as `antigravity` or `pi`), deduplicated per `waveId` and
   * within a 15-second window per `sessionId`.
   */
  evaluateSettledWaveShadowStop(
    input: EvaluateSettledWaveShadowStopInput,
  ): ImmuneTraceRecord | null {
    try {
      if (input.isSubagent === true) {
        return null;
      }
      if (this.evaluatedWaveIds.has(input.waveId)) {
        return null;
      }
      this.markSeen(this.evaluatedWaveIds, input.waveId);

      if (input.isUserAborted === true) {
        return null;
      }

      const nowMs = input.nowMs ?? this.now();
      if (this.hasRecentShadowUnverifiedStop(input.sessionId, nowMs)) {
        return null;
      }

      const turnFacts = sliceLatestTurnFacts(input.facts);
      const mutatedFiles: string[] = [];
      const verifyCommands: string[] = [];
      const citedFactIds: string[] = [];
      const mutatedCallIds = new Set<string>();

      for (const fact of turnFacts) {
        if (fact.kind !== 'action_started') {
          continue;
        }
        const isMutation = fact.category === 'mutate' || isFileMutationToolName(fact.tool);
        const target = nonEmpty(fact.targetPath);
        if (isMutation && target !== undefined) {
          if (!mutatedFiles.includes(target)) {
            mutatedFiles.push(target);
          }
          mutatedCallIds.add(fact.callId);
          if (!citedFactIds.includes(fact.id)) {
            citedFactIds.push(fact.id);
          }
        }
        const cmd = nonEmpty(fact.command);
        if (cmd !== undefined) {
          verifyCommands.push(cmd);
        }
      }

      if (mutatedFiles.length === 0) {
        return null;
      }

      for (const fact of turnFacts) {
        if (fact.kind === 'action_finished' && mutatedCallIds.has(fact.callId)) {
          if (!citedFactIds.includes(fact.id)) {
            citedFactIds.push(fact.id);
          }
        }
      }

      const shadowTrace = evaluateShadowUnverifiedStop({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
        mutatedFiles,
        verifyCommands,
        citedFactIds: citedFactIds.slice(0, 12),
        ...(input.isUserAborted !== undefined ? { isUserAborted: input.isUserAborted } : {}),
        nowMs,
      });

      if (shadowTrace === null) {
        return null;
      }

      this.recentUnverifiedStopBySession.set(input.sessionId, nowMs);
      this.markSeen(this.recordedTraceIds, shadowTrace.traceId);
      this.safeRecord(shadowTrace);
      return shadowTrace;
    } catch (error) {
      this.logError('evaluateSettledWaveShadowStop', error);
      return null;
    }
  }

  /**
   * Evaluates a settled wave for `shadow_checklist_incomplete` (for hosts without
   * a Stop Hook such as Antigravity, Copilot, DSH, WorkBuddy, or Pi fallback),
   * deduplicated per `(waveId, unresolvedHash)`.
   */
  evaluateSettledWaveChecklistIncomplete(input: {
    readonly sessionId: string;
    readonly waveId: string;
    readonly agent: string;
    readonly projectKey?: string;
    readonly ledger: ChecklistLedgerState | undefined;
    readonly currentTurnIndex?: number;
    readonly isUserAborted?: boolean;
    readonly isSubagent?: boolean;
    readonly nowMs?: number;
  }): ImmuneTraceRecord | null {
    try {
      if (input.isSubagent === true || input.isUserAborted === true || input.ledger === undefined) {
        return null;
      }
      const unresolvedHash = computeChecklistUnresolvedHash(input.ledger);
      const dedupKey = `checklist:${input.waveId}:${unresolvedHash}`;
      if (this.evaluatedWaveIds.has(dedupKey)) {
        return null;
      }
      const nowMs = input.nowMs ?? this.now();
      if (
        isChecklistLedgerStaleForTurn(input.ledger, {
          ...(input.currentTurnIndex === undefined
            ? {}
            : { currentTurnIndex: input.currentTurnIndex }),
          referenceTsMs: nowMs,
        })
      ) {
        return null;
      }
      const shadowTrace = evaluateShadowChecklistIncomplete({
        sessionId: input.sessionId,
        waveId: input.waveId,
        agent: input.agent,
        ...(input.projectKey === undefined ? {} : { projectKey: input.projectKey }),
        ledger: input.ledger,
        ...(input.currentTurnIndex === undefined
          ? {}
          : { currentTurnIndex: input.currentTurnIndex }),
        isUserAborted: false,
        nowMs,
      });
      if (shadowTrace === null) {
        return null;
      }
      this.markSeen(this.evaluatedWaveIds, dedupKey);
      this.markSeen(this.recordedTraceIds, shadowTrace.traceId);
      this.safeRecord(shadowTrace);
      return shadowTrace;
    } catch (error) {
      this.logError('evaluateSettledWaveChecklistIncomplete', error);
      return null;
    }
  }

  /**
   * Asynchronously settles `pending` counterfactual traces for `sessionId`
   * using subsequent facts and optional next user prompt text.
   */
  settlePendingCounterfactuals(input: SettlePendingCounterfactualsInput): number {
    try {
      const nowMs = input.nowMs ?? this.now();
      const pending = this.store.listPendingCounterfactuals({
        sessionId: input.sessionId,
        limit: 20,
      });
      if (pending.length === 0) {
        return 0;
      }

      const explicitPrompt = nonEmpty(input.nextUserPromptText);
      let settledCount = 0;

      for (const trace of pending) {
        if (trace.category === 'hygiene') {
          const result = evaluateHygieneCounterfactual(trace, input.facts, nowMs);
          if (result.status === 'confirmed_waste' || result.status === 'self_recovered') {
            if (this.store.updateCounterfactual(trace.traceId, result)) {
              settledCount += 1;
            }
          }
          continue;
        }

        let latestFollowUpPrompt = explicitPrompt;
        if (latestFollowUpPrompt === undefined) {
          for (let index = input.facts.length - 1; index >= 0; index -= 1) {
            const fact = input.facts[index];
            if (
              fact !== undefined &&
              fact.kind === 'user_prompt' &&
              fact.ts > trace.timestamp &&
              fact.text.trim().length > 0
            ) {
              latestFollowUpPrompt = fact.text.trim();
              break;
            }
          }
        }

        const result = evaluateShadowCounterfactual({
          trace,
          subsequentFacts: input.facts,
          ...(latestFollowUpPrompt !== undefined
            ? { nextUserPromptText: latestFollowUpPrompt }
            : {}),
          evaluatedAt: nowMs,
        });

        if (result.status === 'confirmed_waste' || result.status === 'self_recovered') {
          if (this.store.updateCounterfactual(trace.traceId, result)) {
            settledCount += 1;
          }
          continue;
        }

        if (result.status === 'inconclusive') {
          const hasNewPrompt = latestFollowUpPrompt !== undefined;
          const orphanMinAgeMs =
            input.orphanMinAgeMs ?? DEFAULT_ORPHAN_COUNTERFACTUAL_MIN_AGE_MS;
          const agedOutAsOrphan = nowMs - trace.timestamp >= orphanMinAgeMs;

          if (hasNewPrompt || agedOutAsOrphan) {
            if (this.store.updateCounterfactual(trace.traceId, result)) {
              settledCount += 1;
            }
          }
        }
      }

      return settledCount;
    } catch (error) {
      this.logError('settlePendingCounterfactuals', error);
      return 0;
    }
  }

  /**
   * Periodically sweeps aged `pending` counterfactual traces across sessions,
   * skipping actively busy sessions and settling orphan/idle traces so they
   * do not linger indefinitely as `pending`.
   */
  settleAgedPendingCounterfactuals(
    input?: SettleAgedPendingCounterfactualsInput,
  ): number {
    try {
      const nowMs = input?.nowMs ?? this.now();
      const orphanMinAgeMs =
        input?.orphanMinAgeMs ?? DEFAULT_ORPHAN_COUNTERFACTUAL_MIN_AGE_MS;
      const limit = input?.limit ?? 50;
      const pending = this.store.listPendingCounterfactuals({
        olderThanMs: nowMs - Math.min(INCONCLUSIVE_SETTLE_MIN_AGE_MS, orphanMinAgeMs),
        limit,
      });
      if (pending.length === 0) {
        return 0;
      }

      let settledCount = 0;

      for (const trace of pending) {
        if (input?.busySessionIds?.has(trace.sessionId)) {
          continue;
        }

        const sessionFacts = input?.factsBySessionId?.get(trace.sessionId);
        if (sessionFacts !== undefined) {
          if (trace.category === 'hygiene') {
            const result = evaluateHygieneCounterfactual(trace, sessionFacts, nowMs);
            if (result.status === 'confirmed_waste' || result.status === 'self_recovered') {
              if (this.store.updateCounterfactual(trace.traceId, result)) {
                settledCount += 1;
              }
            } else if (nowMs - trace.timestamp >= orphanMinAgeMs) {
              if (
                this.store.updateCounterfactual(trace.traceId, {
                  status: 'inconclusive',
                  outcomeCode: 'pending',
                  evaluatedAt: nowMs,
                  note: '会话已结束或离线，无后续验证事实，自动归档为无法判定',
                })
              ) {
                settledCount += 1;
              }
            }
            continue;
          }

          let latestFollowUpPrompt: string | undefined;
          for (let index = sessionFacts.length - 1; index >= 0; index -= 1) {
            const fact = sessionFacts[index];
            if (
              fact !== undefined &&
              fact.kind === 'user_prompt' &&
              fact.ts > trace.timestamp &&
              fact.text.trim().length > 0
            ) {
              latestFollowUpPrompt = fact.text.trim();
              break;
            }
          }

          const result = evaluateShadowCounterfactual({
            trace,
            subsequentFacts: sessionFacts,
            ...(latestFollowUpPrompt !== undefined
              ? { nextUserPromptText: latestFollowUpPrompt }
              : {}),
            evaluatedAt: nowMs,
          });
          if (result.status === 'confirmed_waste' || result.status === 'self_recovered') {
            if (this.store.updateCounterfactual(trace.traceId, result)) {
              settledCount += 1;
            }
          } else if (
            result.status === 'inconclusive' &&
            (latestFollowUpPrompt !== undefined || nowMs - trace.timestamp >= orphanMinAgeMs)
          ) {
            if (this.store.updateCounterfactual(trace.traceId, result)) {
              settledCount += 1;
            }
          }
          continue;
        }

        if (nowMs - trace.timestamp >= orphanMinAgeMs) {
          if (
            this.store.updateCounterfactual(trace.traceId, {
              status: 'inconclusive',
              ...(trace.category === 'hygiene' ? { outcomeCode: 'pending' as const } : {}),
              evaluatedAt: nowMs,
              note: '会话已结束或离线，无后续验证事实，自动归档为无法判定',
            })
          ) {
            settledCount += 1;
          }
        }
      }

      return settledCount;
    } catch (error) {
      this.logError('settleAgedPendingCounterfactuals', error);
      return 0;
    }
  }

  /**
   * Stream-based fallback for `shadow_loop_breaker` on non-hook hosts (Pi / WorkBuddy / DSH)
   * and as a transcript safety net for Antigravity, deduplicated against hook-recorded traces.
   */
  evaluateStreamShadowLoop(
    input: EvaluateStreamShadowLoopInput,
  ): readonly ImmuneTraceRecord[] {
    try {
      if (input.facts.length === 0) {
        return [];
      }

      const nowMs = input.nowMs ?? this.now();
      const startedByCallId = new Map<string, ActionStartedFact>();
      for (const fact of input.facts) {
        if (fact.kind === 'action_started') {
          startedByCallId.set(fact.callId, fact);
        }
      }

      const prevState = this.streamLoopStateBySession.get(input.sessionId);
      let factsToProcess: readonly FactEvent[];
      if (prevState?.lastProcessedFactId !== undefined) {
        const lastIndex = input.facts.findIndex(
          (fact) => fact.id === prevState.lastProcessedFactId,
        );
        factsToProcess =
          lastIndex >= 0
            ? input.facts.slice(lastIndex + 1)
            : sliceLatestTurnFacts(input.facts);
      } else {
        factsToProcess = sliceLatestTurnFacts(input.facts);
      }

      let loopState = prevState?.loopState;
      const emitted: ImmuneTraceRecord[] = [];

      for (const fact of factsToProcess) {
        if (fact.kind !== 'action_finished') {
          continue;
        }
        const started = startedByCallId.get(fact.callId);
        if (
          !fact.isError &&
          started !== undefined &&
          (started.category === 'mutate' || isFileMutationToolName(started.tool))
        ) {
          loopState = recordShadowLoopOutcome({
            ...(loopState === undefined ? {} : { state: loopState }),
            kind: 'file_mutated',
            nowMs: fact.ts || nowMs,
            sessionId: input.sessionId,
            ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
            agent: input.agent,
            ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
          }).nextState;
          continue;
        }
        const command = nonEmpty(started?.command);
        if (command === undefined) {
          continue;
        }

        const errorText = nonEmpty(fact.errorSummary) ?? nonEmpty(fact.outputSummary);
        const outcome = recordShadowLoopOutcome({
          ...(loopState === undefined ? {} : { state: loopState }),
          kind: fact.isError ? 'shell_error' : 'shell_success',
          command,
          ...(errorText !== undefined ? { errorText } : {}),
          factId: fact.id,
          nowMs: fact.ts || nowMs,
          sessionId: input.sessionId,
          ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
          agent: input.agent,
          ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
        });
        loopState = outcome.nextState;

        if (outcome.shadowTrace !== undefined) {
          const trace = outcome.shadowTrace;
          if (
            !this.recordedTraceIds.has(trace.traceId) &&
            !this.hasRecentShadowLoop(
              input.sessionId,
              trace.evidence.commandNormalized,
              trace.evidence.errorFingerprint,
              trace.timestamp,
            )
          ) {
            this.markSeen(this.recordedTraceIds, trace.traceId);
            this.safeRecord(trace);
            emitted.push(trace);
          }
        }
      }

      const latestFactId = input.facts[input.facts.length - 1]?.id;
      this.setStreamLoopSessionState(input.sessionId, {
        ...(latestFactId !== undefined ? { lastProcessedFactId: latestFactId } : {}),
        ...(loopState !== undefined ? { loopState } : {}),
      });

      return emitted;
    } catch (error) {
      this.logError('evaluateStreamShadowLoop', error);
      return [];
    }
  }

  getLatestActiveImmuneTrace(
    sessionId: string,
    sinceMs?: number,
  ): ImmuneTraceRecord | undefined {
    try {
      const cleanSessionId = nonEmpty(sessionId);
      if (cleanSessionId === undefined) {
        return undefined;
      }
      const recent = this.store.listRecent({
        sessionId: cleanSessionId,
        category: 'immune_active',
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        limit: 1,
      });
      return recent[0];
    } catch (error) {
      this.logError('getLatestActiveImmuneTrace', error);
      return undefined;
    }
  }

  getTrace(traceId: string): ImmuneTraceRecord | undefined {
    try {
      const cleanId = nonEmpty(traceId);
      if (cleanId === undefined) {
        return undefined;
      }
      return this.store.getById(cleanId);
    } catch (error) {
      this.logError('getTrace', error);
      return undefined;
    }
  }

  submitFeedback(
    traceId: string,
    feedback: ImmuneUserFeedback,
    note?: string,
  ): { readonly ok: boolean; readonly message: string } {
    try {
      const cleanId = nonEmpty(traceId);
      if (cleanId === undefined) {
        return { ok: false, message: '缺少有效的 traceId' };
      }
      const updated = this.store.updateUserFeedback(cleanId, feedback, note, this.now());
      if (updated && feedback === 'false_positive') {
        const trace = this.store.getById(cleanId);
        if (trace?.category === 'hygiene' && trace.counterfactual.status === 'pending') {
          this.store.updateCounterfactual(cleanId, {
            status: 'inconclusive',
            outcomeCode: 'false_positive',
            evaluatedAt: this.now(),
            note: '用户标为误报（false_positive）',
          });
        }
      }
      return updated
        ? { ok: true, message: '已保存免疫追溯反馈' }
        : { ok: false, message: `未找到对应的免疫追溯记录：${cleanId}` };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logError('submitFeedback', error);
      return { ok: false, message: detail };
    }
  }

  getAuditSummary(sinceDays?: number): ImmuneAuditSummarySnapshot {
    const nowMs = this.now();
    const hasSinceDays =
      typeof sinceDays === 'number' && Number.isFinite(sinceDays) && sinceDays > 0;
    const sinceMs = hasSinceDays ? nowMs - Math.round(sinceDays * DAY_MS) : undefined;
    const activeModes = readImmuneRuleModesSync({
      ...(this.homeDir === undefined ? {} : { homeDir: this.homeDir }),
      ...(this.guardConfigPath === undefined ? {} : { guardConfigPath: this.guardConfigPath }),
    });

    try {
      const traces = this.store.listRecent({
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        limit: 2000,
      });
      if (traces.length > 0) {
        return buildImmuneAuditSummarySnapshot(traces, {
          nowMs,
          ...(sinceMs !== undefined ? { sinceMs } : {}),
          activeModes,
        });
      }
      const rules = this.store.summarizeByRule(sinceMs !== undefined ? { sinceMs } : undefined);
      const totalTraces = rules.reduce((sum, rule) => sum + rule.totalHits, 0);
      return {
        generatedAt: nowMs,
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        totalTraces,
        rules,
        activeModes,
      };
    } catch (error) {
      this.logError('getAuditSummary', error);
      return {
        generatedAt: nowMs,
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        totalTraces: 0,
        rules: [],
        activeModes,
      };
    }
  }

  getHygieneSessionAudit(sinceDays?: number): SessionHygieneAuditSnapshot {
    const nowMs = this.now();
    const effectiveDays =
      typeof sinceDays === 'number' && Number.isFinite(sinceDays) && sinceDays > 0
        ? Math.max(1, Math.round(sinceDays))
        : 14;
    const sinceMs = nowMs - effectiveDays * DAY_MS;

    try {
      const traces = this.store.listRecent({
        category: 'hygiene',
        sinceMs,
        limit: 2000,
      });
      return buildSessionHygieneAuditSnapshot(traces, {
        sinceDays: effectiveDays,
        generatedAt: nowMs,
      });
    } catch (error) {
      this.logError('getHygieneSessionAudit', error);
      return {
        generatedAt: nowMs,
        sinceDays: effectiveDays,
        totalSessions: 0,
        totalAlerts: 0,
        adoptedCount: 0,
        ignoredDegradedCount: 0,
        ignoredRecoveredCount: 0,
        falsePositiveCount: 0,
        adoptionRate: null,
        falsePositiveRate: null,
        sessions: [],
      };
    }
  }

  private decorateAlert(session: LiveSessionSnapshot, alert: RuleAlert): RuleAlert {
    const traceId =
      nonEmpty(alert.traceId) ??
      buildDeterministicTraceId(['anomaly', session.sessionId, alert.id]);

    if (!this.recordedTraceIds.has(traceId)) {
      this.markSeen(this.recordedTraceIds, traceId);
      const nowMs = this.now();
      const timestamp =
        typeof alert.detectedAt === 'number' &&
        Number.isFinite(alert.detectedAt) &&
        alert.detectedAt > 0
          ? alert.detectedAt
          : nowMs;
      const projectKey = nonEmpty(session.cwd);
      const summary = nonEmpty(alert.detail) ?? nonEmpty(alert.title) ?? alert.code;

      this.safeRecord({
        traceId,
        timestamp,
        sessionId: session.sessionId,
        agent: nonEmpty(session.agentType) ?? 'unknown',
        ...(projectKey !== undefined ? { projectKey } : {}),
        ruleId: alert.code,
        category: 'anomaly',
        mode: 'alert',
        evidence: {
          citedFactIds: [...alert.factIds],
          summary,
          metrics: {
            metricValue: alert.metricValue,
          },
          thresholds: {
            threshold: alert.threshold,
          },
        },
        counterfactual: {
          status: 'inconclusive',
          evaluatedAt: nowMs,
          note: 'alert_only',
        },
        userFeedback: 'none',
      });
    }

    if (alert.traceId === traceId) {
      return alert;
    }
    return {
      ...alert,
      traceId,
    };
  }

  private hasRecentShadowUnverifiedStop(sessionId: string, nowMs: number): boolean {
    const lastTs = this.recentUnverifiedStopBySession.get(sessionId);
    if (
      lastTs !== undefined &&
      nowMs >= lastTs &&
      nowMs - lastTs <= RECENT_UNVERIFIED_STOP_DEDUP_MS
    ) {
      return true;
    }

    const recent = this.store.listRecent({
      sessionId,
      ruleId: 'shadow_unverified_stop',
      sinceMs: Math.max(0, nowMs - RECENT_UNVERIFIED_STOP_DEDUP_MS),
      limit: 1,
    });
    if (recent.length > 0) {
      this.recentUnverifiedStopBySession.set(sessionId, recent[0]!.timestamp);
      return true;
    }
    return false;
  }

  private hasRecentShadowLoop(
    sessionId: string,
    commandNormalized: string | undefined,
    errorFingerprint: string | undefined,
    ts: number,
  ): boolean {
    if (commandNormalized === undefined || errorFingerprint === undefined) {
      return false;
    }
    const recent = this.store.listRecent({
      sessionId,
      ruleId: 'shadow_loop_breaker',
      sinceMs: Math.max(0, ts - SHADOW_LOOP_DEDUP_WINDOW_MS),
      limit: 10,
    });
    return recent.some(
      (entry) =>
        entry.evidence.commandNormalized === commandNormalized &&
        entry.evidence.errorFingerprint === errorFingerprint,
    );
  }

  private setStreamLoopSessionState(sessionId: string, state: SessionStreamLoopState): void {
    if (this.streamLoopStateBySession.has(sessionId)) {
      this.streamLoopStateBySession.delete(sessionId);
    } else if (this.streamLoopStateBySession.size >= MAX_LOOP_SESSION_STATES) {
      const oldestKey = this.streamLoopStateBySession.keys().next().value;
      if (oldestKey !== undefined) {
        this.streamLoopStateBySession.delete(oldestKey);
      }
    }
    this.streamLoopStateBySession.set(sessionId, state);
  }

  private safeRecord(entry: ImmuneTraceRecord): void {
    try {
      this.store.record(entry);
    } catch (error) {
      this.logError('record', error);
    }
  }

  private markSeen(set: Set<string>, key: string): void {
    if (set.has(key)) {
      return;
    }
    if (set.size >= MAX_SEEN_CACHE_ENTRIES) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) {
        set.delete(oldest);
      }
    }
    set.add(key);
  }

  private logError(op: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.onLog?.(`immuneTraceCoordinator.${op} failed: ${message}`);
  }
}
