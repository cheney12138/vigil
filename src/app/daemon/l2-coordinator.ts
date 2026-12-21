import {
  clampDailyAutoDiagnoseLimit,
  DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT,
} from '../../domain/llm-config.js';
import type { SemanticAnnotation } from '../../domain/types.js';
import type {
  LlmUsageSummary,
  SemanticDiagnoserPort,
  UsageLedgerPort,
} from '../../ports/index.js';
import type { SessionRecord } from './session-helpers.js';

export type L2AutoMode = 'manual_only' | 'alerts_only' | 'all_turns';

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
 * Layer 3 旁路实时点评协调器（已下线实时旁路 AI 点评）：
 * 保留既有契约与用量统计只读查询；所有自动旁路调度、缓存回填与按需实时诊断
 * 均已停用且不再发起外部 LLM 请求，彻底让位给自动项目深度复盘与蒸馏工坊。
 */
export class L2Coordinator {
  private readonly options: L2CoordinatorOptions;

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
      usedToday: this.getTodayUsedAutoDiagnoseCount(nowMs),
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

  private getTodayUsedAutoDiagnoseCount(nowMs: number): number {
    const audit = this.options.usageLedger?.getAuditSnapshot?.({ limit: 1, nowMs });
    let ledgerCount = 0;
    for (const cat of audit?.today?.byCategory ?? []) {
      if (cat.reason === 'alert_review' || cat.reason === 'episode_closed') {
        ledgerCount += (cat.remoteCalls ?? 0) + (cat.degradedCalls ?? 0);
      }
    }
    return ledgerCount;
  }

  /**
   * 实时旁路 AI 点评已下线：不再调用外部 diagnoser。
   */
  async requestDiagnose(
    _record: SessionRecord | undefined,
    sessionId: string,
    _episodeId?: string,
    _turnId?: string,
  ): Promise<void> {
    this.options.log(`requestDiagnose: 实时旁路 AI 点评已下线（请使用项目深度复盘）：${sessionId}`);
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
   * 实时旁路 AI 点评已下线：不再向活跃 Wave / Turn 回填缓存的旁路批注。
   */
  hydrateCachedTurnAnnotations(_record: SessionRecord): void {
    // Explicit no-op: real-time bypass AI commentary has been retired.
  }

  /**
   * 实时旁路 AI 点评已下线：不再对告警或已收口阶段自动派发旁路 LLM 诊断。
   */
  schedule(_record: SessionRecord): void {
    // Explicit no-op: real-time bypass AI commentary has been retired.
  }
}
