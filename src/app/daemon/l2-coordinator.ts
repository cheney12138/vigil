import {
  clampDailyAutoDiagnoseLimit,
  DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
} from '../../domain/llm-config.js';
import type {
  Episode,
  L2DiagnosisRequest,
  RuleAlert,
  SemanticAnnotation,
  SessionProjection,
  TurnProjection,
} from '../../domain/types.js';
import type {
  LlmUsageSummary,
  SemanticDiagnoserPort,
  UsageLedgerPort,
} from '../../ports/index.js';
import {
  errorMessage,
  nonEmpty,
  RECENT_FACT_LIMIT,
  selectRepresentativeFacts,
  type SessionRecord,
} from './session-helpers.js';

export type L2AutoMode = 'manual_only' | 'alerts_only' | 'all_turns';

const RUNNING_TURN_PREVIEW_MIN_ACTIONS = 6;

const TRIGGER_RANK: Readonly<Record<L2DiagnosisRequest['reason'], number>> = {
  alert_review: 0,
  manual_request: 1,
  episode_closed: 2,
};

function isAutoBypassReason(reason: L2DiagnosisRequest['reason']): boolean {
  return reason === 'alert_review' || reason === 'episode_closed';
}

function localDateKey(nowMs: number): string {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export interface L2CoordinatorOptions {
  readonly diagnoser: SemanticDiagnoserPort;
  readonly usageLedger?: UsageLedgerPort;
  readonly lookupCachedAnnotation?: (
    sessionId: string,
    turnId: string,
    contentHash: string,
  ) => SemanticAnnotation | undefined;
  readonly l2AutoMode: L2AutoMode;
  readonly maxL2PerSession: number;
  readonly maxTurnsAutoDiagnose: number;
  readonly getDailyAutoDiagnoseLimit?: () => number;
  readonly nowMs?: () => number;
  readonly onSessionUpdated: (record: SessionRecord) => void;
  readonly log: (message: string) => void;
}

/**
 * Layer 3 语义诊断调度与统计协调器：
 * 负责自动策略门控（`manual_only` / `alerts_only` / `all_turns`）、每日旁路限流配额、手动按需诊断、
 * 按 Turn contentHash 的零成本本地缓存回填、内核 `attachAnnotation`（`verifyAnnotation` 反查防幻觉）
 * 以及并发去重与用量汇总。
 */
export class L2Coordinator {
  private readonly options: L2CoordinatorOptions;
  private readonly autoDiagnoseCountsByDate = new Map<string, number>();
  private lastQuotaLoggedDateKey: string | undefined;

  constructor(options: L2CoordinatorOptions) {
    this.options = options;
  }

  getDailyAutoDiagnoseStatus(): {
    readonly usedToday: number;
    readonly limit: number;
    readonly dateKey: string;
  } {
    const nowMs = this.currentNowMs();
    const dateKey = localDateKey(nowMs);
    return {
      usedToday: this.getTodayUsedAutoDiagnoseCount(nowMs, dateKey),
      limit: this.resolveDailyAutoDiagnoseLimit(),
      dateKey,
    };
  }

  private currentNowMs(): number {
    const raw = this.options.nowMs?.();
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : Date.now();
  }

  private resolveDailyAutoDiagnoseLimit(): number {
    return clampDailyAutoDiagnoseLimit(
      this.options.getDailyAutoDiagnoseLimit?.(),
      DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
    );
  }

  private getTodayUsedAutoDiagnoseCount(nowMs: number, dateKey: string): number {
    const inMemory = this.autoDiagnoseCountsByDate.get(dateKey) ?? 0;
    const audit = this.options.usageLedger?.getAuditSnapshot?.({ limit: 1, nowMs });
    let ledgerCount = 0;
    for (const cat of audit?.today?.byCategory ?? []) {
      if (cat.reason === 'alert_review' || cat.reason === 'episode_closed') {
        ledgerCount += (cat.remoteCalls ?? 0) + (cat.degradedCalls ?? 0);
      }
    }
    return Math.max(ledgerCount, inMemory);
  }

  private recordAutoDiagnoseUsage(nowMs: number): void {
    const dateKey = localDateKey(nowMs);
    this.autoDiagnoseCountsByDate.set(dateKey, (this.autoDiagnoseCountsByDate.get(dateKey) ?? 0) + 1);
    if (this.autoDiagnoseCountsByDate.size > 7) {
      for (const existingKey of this.autoDiagnoseCountsByDate.keys()) {
        if (existingKey !== dateKey) {
          this.autoDiagnoseCountsByDate.delete(existingKey);
          if (this.autoDiagnoseCountsByDate.size <= 7) {
            break;
          }
        }
      }
    }
  }

  private canRunAutoDiagnose(): boolean {
    const nowMs = this.currentNowMs();
    const dateKey = localDateKey(nowMs);
    const limit = this.resolveDailyAutoDiagnoseLimit();
    const usedToday = this.getTodayUsedAutoDiagnoseCount(nowMs, dateKey);
    if (limit <= 0 || usedToday >= limit) {
      if (this.lastQuotaLoggedDateKey !== dateKey) {
        this.lastQuotaLoggedDateKey = dateKey;
        if (limit <= 0) {
          this.options.log(
            '旁路自动诊断已暂停（每日上限为 0；手动点击与项目深度复盘不受影响）',
          );
        } else {
          this.options.log(
            `旁路自动诊断已达今日上限（${usedToday}/${limit}），跳过自动触发（手动点击与项目深度复盘不受影响）`,
          );
        }
      }
      return false;
    }
    return true;
  }

  /**
   * Explicit on-demand diagnosis (CLI / SwiftUI button).
   * Never blocked by the automatic budget (the human asked for it), and bypasses
   * the local cache so the user always gets a fresh narrative.
   */
  async requestDiagnose(
    record: SessionRecord | undefined,
    sessionId: string,
    episodeId?: string,
    turnId?: string,
  ): Promise<void> {
    if (record === undefined) {
      this.options.log(`requestDiagnose: 未找到会话 ${sessionId}`);
      return;
    }
    const projection = record.engine.getProjection();
    const turns = projection.turns ?? [];

    // Prefer Turn-level diagnosis whenever Turn projections are available.
    if (turns.length > 0) {
      const targetTurn =
        turnId !== undefined
          ? turns.find((candidate) => candidate.id === turnId)
          : episodeId !== undefined
            ? turns.find((candidate) => candidate.episodeIds.includes(episodeId))
            : turns[turns.length - 1];
      if (targetTurn !== undefined) {
        const trigger = this.buildTurnDiagnosisRequest(
          record,
          projection,
          targetTurn,
          'manual_request',
        );
        if (trigger !== undefined) {
          await this.runDiagnose(record, trigger);
          return;
        }
      }
    }

    const episodes = projection.episodes;
    const target =
      episodeId === undefined
        ? episodes[episodes.length - 1]
        : episodes.find((episode) => episode.id === episodeId);
    if (target === undefined) {
      this.options.log(
        `requestDiagnose: 会话 ${sessionId} 没有可诊断的阶段${episodeId === undefined ? '' : `（${episodeId}）`}`,
      );
      return;
    }
    const trigger: L2DiagnosisRequest = {
      sessionId: record.sessionId,
      userPrompt: projection.currentTurnPrompt,
      episode: target,
      recentFacts: record.facts.slice(-RECENT_FACT_LIMIT),
      alerts: projection.alerts.filter((alert) => alert.episodeId === target.id),
      reason: 'manual_request',
    };
    await this.runDiagnose(record, trigger);
  }

  getUsageSummary(): LlmUsageSummary | undefined {
    if (this.options.usageLedger !== undefined) {
      return this.options.usageLedger.getSummary();
    }
    const diagnoser = this.options.diagnoser as SemanticDiagnoserPort & {
      getUsageSummary?: () => LlmUsageSummary | undefined;
    };
    return typeof diagnoser.getUsageSummary === 'function' ? diagnoser.getUsageSummary() : undefined;
  }

  /**
   * Zero-token cache hydration: if the user previously requested an AI summary for
   * a turn with the exact same `contentHash`, re-attach it locally without calling the LLM.
   */
  hydrateCachedTurnAnnotations(record: SessionRecord): void {
    const lookup = this.options.lookupCachedAnnotation;
    if (lookup === undefined) {
      return;
    }
    const projection = record.engine.getProjection();
    const recentTurns = (projection.turns ?? []).slice(-this.options.maxTurnsAutoDiagnose);
    for (const turn of recentTurns) {
      if (turn.actionCount === 0) continue;
      const signature = `${turn.id}::${turn.contentHash}`;
      if (record.diagnosedTurnSignatures.has(signature)) continue;
      const cached = lookup(record.sessionId, turn.id, turn.contentHash);
      if (cached === undefined) continue;
      record.engine.attachAnnotation({
        ...cached,
        id: `llm:${record.sessionId}:${turn.id}`,
        targetEpisodeId: turn.representativeEpisodeId,
        targetTurnId: turn.id,
        contentHash: turn.contentHash,
        cacheHit: true,
      });
      record.diagnosedTurnSignatures.add(signature);
    }
  }

  schedule(record: SessionRecord): void {
    if (record.draining) {
      return;
    }
    record.draining = true;
    // Never block the ingestion loop; the diagnosis is best-effort decoration.
    queueMicrotask(() => {
      void this.drain(record);
    });
  }

  private async drain(record: SessionRecord): Promise<void> {
    try {
      for (;;) {
        const trigger = this.nextTrigger(record);
        if (trigger === undefined) {
          return;
        }
        await this.runDiagnose(record, trigger);
      }
    } finally {
      record.draining = false;
    }
  }

  private nextTrigger(record: SessionRecord): L2DiagnosisRequest | undefined {
    if (this.options.l2AutoMode === 'manual_only') {
      return undefined;
    }
    if (record.l2Issued >= this.options.maxL2PerSession) {
      return undefined;
    }
    const projection = record.engine.getProjection();

    // v0.2: Schedule L2 at Turn granularity for the latest N turns only.
    // Cuts LLM invocations by ~80% and aligns narratives 1:1 with Notch Turn cards.
    const candidate =
      (projection.turns ?? []).length > 0
        ? this.nextTurnTrigger(record, projection)
        : this.nextLegacyTrigger(record, projection);
    if (candidate === undefined) {
      return undefined;
    }
    if (isAutoBypassReason(candidate.reason) && !this.canRunAutoDiagnose()) {
      return undefined;
    }
    return candidate;
  }

  private nextLegacyTrigger(
    record: SessionRecord,
    projection: SessionProjection,
  ): L2DiagnosisRequest | undefined {
    // Legacy / mock-engine fallback: episode-level triggers.
    const candidates = projection.pendingL2Triggers.filter(
      (trigger) =>
        !record.diagnosedEpisodes.has(trigger.episode.id) &&
        !record.inFlightEpisodes.has(trigger.episode.id),
    );
    if (candidates.length === 0) {
      return undefined;
    }
    const ordered = [...candidates].sort((left, right) => {
      const leftActiveAlert = left.reason === 'alert_review' && left.alerts.some((a) => !a.resolved);
      const rightActiveAlert = right.reason === 'alert_review' && right.alerts.some((a) => !a.resolved);
      if (leftActiveAlert !== rightActiveAlert) {
        return leftActiveAlert ? -1 : 1;
      }
      if (right.episode.startedAt !== left.episode.startedAt) {
        return right.episode.startedAt - left.episode.startedAt;
      }
      return (TRIGGER_RANK[left.reason] ?? 3) - (TRIGGER_RANK[right.reason] ?? 3);
    });
    return ordered[0];
  }

  /**
   * 自动 L2 只认「真异常」：`error_loop` 这一条。
   *
   * `duplicate_read` / `scope_drift` / `file_churn` / `unverified_mutation_streak`
   * 这四条启发式规则误报太多，v0.8 起完全静默：不亮灯、不弹纠偏卡、不自动烧 L2 Token。
   * 返回确定性指纹，用于在同一 Turn 后续动作不断刷新 contentHash 时防止重复触发 `alert_review`。
   */
  private unresolvedRedAlertKey(
    turn: TurnProjection,
    alerts: readonly RuleAlert[],
  ): string | undefined {
    if (alerts.length === 0) {
      return undefined;
    }
    const episodeSet = new Set(turn.episodeIds);
    const keys = new Set<string>();
    for (const alert of alerts) {
      if (
        !alert.resolved &&
        alert.severity === 'alert' &&
        alert.code === 'error_loop' &&
        episodeSet.has(alert.episodeId)
      ) {
        keys.add(`${alert.code}:${alert.episodeId}`);
      }
    }
    if (keys.size === 0) {
      return undefined;
    }
    return [...keys].sort().join('|');
  }

  private nextTurnTrigger(
    record: SessionRecord,
    projection: SessionProjection,
  ): L2DiagnosisRequest | undefined {
    const recentTurns = projection.turns.slice(-this.options.maxTurnsAutoDiagnose);
    const eligible: Array<{
      readonly turn: TurnProjection;
      readonly reason: L2DiagnosisRequest['reason'];
      readonly isRedAlert: boolean;
    }> = [];

    for (const turn of recentTurns) {
      if (turn.actionCount === 0) {
        continue;
      }
      if (record.inFlightEpisodes.has(turn.id)) {
        continue;
      }
      const signature = `${turn.id}::${turn.contentHash}`;
      if (record.diagnosedTurnSignatures.has(signature)) {
        continue;
      }

      const redAlertKey = this.unresolvedRedAlertKey(turn, projection.alerts);
      const isRedAlert = redAlertKey !== undefined;

      // `alerts_only` mode: 0 background tokens on healthy/watch turns.
      // Only deterministic red `error_loop` anomalies auto-invoke L2 (at most once per unresolved alert key per turn).
      if (this.options.l2AutoMode === 'alerts_only') {
        if (
          redAlertKey !== undefined &&
          !record.autoDiagnosedAlertKeys.has(`${turn.id}::${redAlertKey}`)
        ) {
          eligible.push({ turn, reason: 'alert_review', isRedAlert: true });
        }
        continue;
      }

      if (turn.activeAlertCount > 0) {
        eligible.push({ turn, reason: 'alert_review', isRedAlert });
      } else if (!turn.isRunning) {
        eligible.push({ turn, reason: 'episode_closed', isRedAlert: false });
      } else if (
        turn.actionCount >= RUNNING_TURN_PREVIEW_MIN_ACTIONS &&
        !record.previewedRunningTurns.has(turn.id)
      ) {
        eligible.push({ turn, reason: 'episode_closed', isRedAlert: false });
      }
    }

    if (eligible.length === 0) {
      return undefined;
    }

    eligible.sort((left, right) => {
      if (left.isRedAlert !== right.isRedAlert) {
        return left.isRedAlert ? -1 : 1;
      }
      const leftAlert = left.turn.activeAlertCount > 0;
      const rightAlert = right.turn.activeAlertCount > 0;
      if (leftAlert !== rightAlert) {
        return leftAlert ? -1 : 1;
      }
      return right.turn.turnIndex - left.turn.turnIndex;
    });

    const chosen = eligible[0];
    if (chosen === undefined) {
      return undefined;
    }
    return this.buildTurnDiagnosisRequest(record, projection, chosen.turn, chosen.reason);
  }

  private buildTurnDiagnosisRequest(
    record: SessionRecord,
    projection: SessionProjection,
    turn: TurnProjection,
    reason: L2DiagnosisRequest['reason'],
  ): L2DiagnosisRequest | undefined {
    const episodeById = new Map<string, Episode>(
      projection.episodes.map((episode) => [episode.id, episode]),
    );
    const representative =
      episodeById.get(turn.representativeEpisodeId) ??
      episodeById.get(turn.episodeIds[turn.episodeIds.length - 1] ?? '');
    if (representative === undefined) {
      return undefined;
    }

    const turnFactIds = new Set<string>();
    for (const epId of turn.episodeIds) {
      const ep = episodeById.get(epId);
      if (ep !== undefined) {
        for (const factId of ep.factIds) {
          turnFactIds.add(factId);
        }
      }
    }
    const turnFacts = record.facts.filter((fact) => turnFactIds.has(fact.id));
    const recentFacts = selectRepresentativeFacts(
      turnFacts.length > 0 ? turnFacts : record.facts,
      RECENT_FACT_LIMIT,
    );

    const turnEpisodeSet = new Set(turn.episodeIds);
    const alerts = projection.alerts.filter((alert) => turnEpisodeSet.has(alert.episodeId));

    return {
      sessionId: record.sessionId,
      userPrompt: nonEmpty(turn.userPrompt) ?? projection.currentTurnPrompt,
      episode: representative,
      turn,
      recentFacts,
      alerts,
      reason,
    };
  }

  private async runDiagnose(record: SessionRecord, trigger: L2DiagnosisRequest): Promise<void> {
    if (isAutoBypassReason(trigger.reason) && !this.canRunAutoDiagnose()) {
      return;
    }
    const flightKey = trigger.turn?.id ?? trigger.episode.id;
    if (record.inFlightEpisodes.has(flightKey)) {
      return;
    }
    record.inFlightEpisodes.add(flightKey);
    let wasLocalCacheHit = false;
    try {
      const annotation = await this.options.diagnoser.diagnose(trigger);
      wasLocalCacheHit = annotation.cacheHit === true;
      const stored = record.engine.attachAnnotation(annotation);
      if (stored.verificationStatus === 'rejected_hallucination') {
        this.options.log(
          `L2 批注被内核驳回（${stored.targetTurnId ?? stored.targetEpisodeId}）：${stored.rejectionReason ?? '引用的 fact 与 L2 证据矛盾'}`,
        );
      }
    } catch (error) {
      this.options.log(
        `L2 诊断失败（${this.options.diagnoser.name} / ${flightKey}）：${errorMessage(error)}`,
      );
    } finally {
      record.inFlightEpisodes.delete(flightKey);
      // Local disk cache hits cost 0 remote tokens and do not burn the per-session remote budget.
      if (!wasLocalCacheHit) {
        record.l2Issued += 1;
        if (isAutoBypassReason(trigger.reason)) {
          this.recordAutoDiagnoseUsage(this.currentNowMs());
        }
      }
      if (trigger.turn !== undefined) {
        record.diagnosedTurnSignatures.add(`${trigger.turn.id}::${trigger.turn.contentHash}`);
        if (trigger.reason === 'alert_review') {
          const alertKey = this.unresolvedRedAlertKey(trigger.turn, trigger.alerts);
          if (alertKey !== undefined) {
            record.autoDiagnosedAlertKeys.add(`${trigger.turn.id}::${alertKey}`);
          }
        }
        if (trigger.turn.isRunning) {
          record.previewedRunningTurns.add(trigger.turn.id);
        }
        for (const epId of trigger.turn.episodeIds) {
          record.diagnosedEpisodes.add(epId);
        }
      } else {
        record.diagnosedEpisodes.add(trigger.episode.id);
      }
    }
    // The headline & usage telemetry bar may now update.
    this.options.onSessionUpdated(record);
  }
}
