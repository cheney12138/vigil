/**
 * 领域模型 · 效能增强包采纳 A/B 效果追踪与自校准评估（Phase 3）
 *
 * 100% 纯 TypeScript，零 IO import。
 */
import {
  classifyScaleBucket,
  computeCohortMetrics,
  type CohortMetrics,
  type ScaleBucket,
} from "./cohort-comparator.js";
import type { HarnessEpisode } from "./episode-dag.js";

export type HarnessAdoptionAction = "enabled" | "disabled";

export type TrackedPlaybookId =
  | "checklist-anchoring"
  | "disjoint-parallel-subagents"
  | "small-task-fast-path"
  | "targeted-verify-first";

export const TRACKED_PLAYBOOK_IDS: readonly TrackedPlaybookId[] = [
  "checklist-anchoring",
  "disjoint-parallel-subagents",
  "small-task-fast-path",
  "targeted-verify-first",
];

const TRACKED_PLAYBOOK_ID_SET = new Set<string>(TRACKED_PLAYBOOK_IDS);
const LEGACY_V1_PLAYBOOKS: readonly TrackedPlaybookId[] = [
  "checklist-anchoring",
  "disjoint-parallel-subagents",
];

export interface HarnessAdoptionEvent {
  adoptionId: string;
  agent: string;
  packVersion: string;
  action: HarnessAdoptionAction;
  targetPath?: string;
  adoptedAt: number;
  note?: string;
}

export type AdoptionEvaluationStatus =
  | "insufficient_samples"
  | "no_baseline"
  | "evaluated";

export type AdoptionVerdict =
  | "pending_samples"
  | "no_baseline"
  | "low_compliance"
  | "rollback_recommended"
  | "tighten_small_task_floor"
  | "effective"
  | "neutral";

export interface AdoptionScaleDelta {
  scale: ScaleBucket | "M/L";
  before: CohortMetrics;
  after: CohortMetrics;
  reworkRateDelta: number | null;
  correctionRateDelta: number | null;
  compactionRateDelta: number | null;
  durationPerFileDeltaRatio: number | null;
  medianDurationDeltaRatio: number | null;
  tokensPerFileDeltaRatio: number | null;
  verifiedPassRateDelta: number | null;
  planUsageDelta: number | null;
  subagentUsageDelta: number | null;
}

export interface AdoptionComplianceSummary {
  afterMLSampleCount: number;
  planComplianceRate: number;
  subagentComplianceRate: number;
  combinedComplianceRate: number;
  parallelizableAfterMLCount: number;
  parallelComplianceRate: number | null;
  planDelta: number | null;
  subagentDelta: number | null;
}

export interface AgentAdoptionEvaluation {
  agent: string;
  packVersion: string;
  isActive: boolean;
  adoptedAt: number;
  disabledAt: number | null;
  totalToggleCount: number;
  status: AdoptionEvaluationStatus;
  verdict: AdoptionVerdict;
  minSamples: number;
  netBenefitScore: number | null;
  compliance: AdoptionComplianceSummary;
  mlDelta: AdoptionScaleDelta;
  scaleDeltas: Record<ScaleBucket, AdoptionScaleDelta>;
  warnings: string[];
  recommendation: string;
}

export interface PlaybookAdoptionEvaluation {
  agent: string;
  playbookId: TrackedPlaybookId;
  isActive: boolean;
  adoptedAt: number;
  disabledAt: number | null;
  status: AdoptionEvaluationStatus;
  verdict: AdoptionVerdict;
  minSamples: number;
  afterSampleCount: number;
  beforeSampleCount: number;
  complianceRate: number;
  complianceDelta: number | null;
  netBenefitScore: number | null;
  evidenceSummary?: string;
  warnings: string[];
  recommendation: string;
}

export interface HarnessAdoptionReport {
  minSamples: number;
  trackedAgents: number;
  activeAgents: number;
  events: HarnessAdoptionEvent[];
  evaluations: AgentAdoptionEvaluation[];
  playbookEvaluations: PlaybookAdoptionEvaluation[];
}

export interface EvaluateHarnessAdoptionsOptions {
  minSamples?: number;
  complianceLowThreshold?: number;
  sOverheadRatioThreshold?: number;
}

export function normalizeAdoptionAgent(raw: string): string {
  const s = raw.trim().toLowerCase();
  return s === "claude-code" ? "claude" : s;
}

/**
 * 解析采纳事件中的 `packVersion` 与 `action`，返回该事件生效的 Playbook 集合。
 * - `v2:...` 前缀显式列出当前启用（或禁用后剩余）的 Playbook ID；
 * - 传统 v1（非 `v2:` 前缀）：`enabled` 视为开启 `checklist-anchoring` 与 `disjoint-parallel-subagents`，`disabled` 返回空集。
 */
export function parsePlaybooksFromPackVersion(
  packVersion: string,
  action: HarnessAdoptionAction,
): ReadonlySet<TrackedPlaybookId> {
  const raw = (packVersion ?? "").trim();
  if (raw.startsWith("v2:")) {
    const result = new Set<TrackedPlaybookId>();
    for (const token of raw.slice(3).split(/[,+]/u)) {
      const id = token.trim();
      if (TRACKED_PLAYBOOK_ID_SET.has(id)) {
        result.add(id as TrackedPlaybookId);
      }
    }
    return result;
  }

  if (action === "disabled") {
    return new Set<TrackedPlaybookId>();
  }

  return new Set<TrackedPlaybookId>(LEGACY_V1_PLAYBOOKS);
}

function round4(n: number): number {
  const rounded = Math.round(n * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(0)}%`;
}

function computeDeltaRatio(beforeVal: number, afterVal: number): number | null {
  if (beforeVal <= 0) return null;
  return round4((afterVal - beforeVal) / beforeVal);
}

function buildScaleDelta(
  scale: ScaleBucket | "M/L",
  beforeEps: readonly HarnessEpisode[],
  afterEps: readonly HarnessEpisode[],
): AdoptionScaleDelta {
  const before = computeCohortMetrics(beforeEps);
  const after = computeCohortMetrics(afterEps);

  if (before.sampleCount === 0 || after.sampleCount === 0) {
    return {
      scale,
      before,
      after,
      reworkRateDelta: null,
      correctionRateDelta: null,
      compactionRateDelta: null,
      durationPerFileDeltaRatio: null,
      medianDurationDeltaRatio: null,
      tokensPerFileDeltaRatio: null,
      verifiedPassRateDelta: null,
      planUsageDelta: null,
      subagentUsageDelta: null,
    };
  }

  return {
    scale,
    before,
    after,
    reworkRateDelta: round4(after.reworkRate - before.reworkRate),
    correctionRateDelta: round4(after.correctionRate - before.correctionRate),
    compactionRateDelta: round4(after.compactionRate - before.compactionRate),
    durationPerFileDeltaRatio: computeDeltaRatio(
      before.medianDurationPerFileMs,
      after.medianDurationPerFileMs,
    ),
    medianDurationDeltaRatio: computeDeltaRatio(
      before.medianDurationMs,
      after.medianDurationMs,
    ),
    tokensPerFileDeltaRatio:
      before.medianTokensPerFile > 0 && after.medianTokensPerFile > 0
        ? computeDeltaRatio(before.medianTokensPerFile, after.medianTokensPerFile)
        : null,
    verifiedPassRateDelta: round4(after.verifiedPassRate - before.verifiedPassRate),
    planUsageDelta: round4(after.planUsageRate - before.planUsageRate),
    subagentUsageDelta: round4(after.subagentUsageRate - before.subagentUsageRate),
  };
}

interface EnabledInterval {
  start: number;
  end: number | null;
}

function buildEnabledIntervals(
  sortedAgentEvents: readonly HarnessAdoptionEvent[],
): EnabledInterval[] {
  const intervals: EnabledInterval[] = [];
  let openStart: number | null = null;

  for (const ev of sortedAgentEvents) {
    if (ev.action === "enabled") {
      if (openStart === null) {
        openStart = ev.adoptedAt;
      }
    } else if (ev.action === "disabled") {
      if (openStart !== null) {
        intervals.push({ start: openStart, end: ev.adoptedAt });
        openStart = null;
      }
    }
  }

  if (openStart !== null) {
    intervals.push({ start: openStart, end: null });
  }

  return intervals;
}

function isInAnyEnabledInterval(
  timestamp: number,
  intervals: readonly EnabledInterval[],
): boolean {
  for (const iv of intervals) {
    if (timestamp >= iv.start && (iv.end === null || timestamp < iv.end)) {
      return true;
    }
  }
  return false;
}

function buildPlaybookIntervals(
  sortedAgentEvents: readonly HarnessAdoptionEvent[],
  playbookId: TrackedPlaybookId,
): EnabledInterval[] {
  const intervals: EnabledInterval[] = [];
  let openStart: number | null = null;

  for (const ev of sortedAgentEvents) {
    const activeInEvent = parsePlaybooksFromPackVersion(
      ev.packVersion,
      ev.action,
    ).has(playbookId);
    if (activeInEvent) {
      if (openStart === null) {
        openStart = ev.adoptedAt;
      } else if (
        ev.action === "enabled" &&
        ev.note === "promoted_to_top" &&
        ev.adoptedAt > openStart
      ) {
        intervals.push({ start: openStart, end: ev.adoptedAt });
        openStart = ev.adoptedAt;
      }
    } else if (openStart !== null) {
      intervals.push({ start: openStart, end: ev.adoptedAt });
      openStart = null;
    }
  }

  if (openStart !== null) {
    intervals.push({ start: openStart, end: null });
  }

  return intervals;
}

function formatSignedPct(val: number): string {
  const pct = Math.round(val * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function formatAbEvidenceSummary(delta: AdoptionScaleDelta): string | undefined {
  if (delta.before.sampleCount === 0 || delta.after.sampleCount === 0) {
    return undefined;
  }
  const items: Array<{ priority: number; text: string }> = [];
  if (
    delta.verifiedPassRateDelta !== null &&
    Math.abs(delta.verifiedPassRateDelta) >= 0.03
  ) {
    items.push({
      priority: 1,
      text: `验证通过率 ${formatSignedPct(delta.verifiedPassRateDelta)}`,
    });
  }
  if (
    delta.reworkRateDelta !== null &&
    Math.abs(delta.reworkRateDelta) >= 0.03
  ) {
    items.push({
      priority: 2,
      text: `返工 ${formatSignedPct(delta.reworkRateDelta)}`,
    });
  }
  if (
    delta.correctionRateDelta !== null &&
    Math.abs(delta.correctionRateDelta) >= 0.03
  ) {
    items.push({
      priority: 3,
      text: `纠偏 ${formatSignedPct(delta.correctionRateDelta)}`,
    });
  }
  if (
    delta.durationPerFileDeltaRatio !== null &&
    Math.abs(delta.durationPerFileDeltaRatio) >= 0.1
  ) {
    items.push({
      priority: 4,
      text: `单文件耗时 ${formatSignedPct(delta.durationPerFileDeltaRatio)}`,
    });
  }
  // Token 单文件波动方差偏高：开启前后均满 10 个样本按常规门槛展示；小样本期仅展示极端波动，避免误导
  const hasStableTokenSamples =
    delta.before.sampleCount >= 10 && delta.after.sampleCount >= 10;
  const tokenUpThreshold = hasStableTokenSamples ? 0.35 : 0.8;
  const tokenDownThreshold = hasStableTokenSamples ? -0.2 : -0.35;
  if (
    delta.tokensPerFileDeltaRatio !== null &&
    (delta.tokensPerFileDeltaRatio >= tokenUpThreshold ||
      delta.tokensPerFileDeltaRatio <= tokenDownThreshold)
  ) {
    items.push({
      priority: 5,
      text: `Token ${formatSignedPct(delta.tokensPerFileDeltaRatio)}`,
    });
  }
  if (items.length === 0) {
    return undefined;
  }
  items.sort((a, b) => a.priority - b.priority);
  return items
    .slice(0, 3)
    .map((it) => it.text)
    .join(" · ");
}

function computeNetBenefitScore(
  delta: AdoptionScaleDelta,
  playbookId?: TrackedPlaybookId,
): number {
  const reworkDelta = delta.reworkRateDelta ?? 0;
  const correctionDelta = delta.correctionRateDelta ?? 0;
  const clampedDur = Math.max(
    -1,
    Math.min(1, delta.durationPerFileDeltaRatio ?? 0),
  );
  const verifiedPassDelta = delta.verifiedPassRateDelta ?? 0;
  // 若验证通过率明显提升（说明额外耗时包含跑编译/单测验真），适度折减单文件耗时惩罚
  const durDiscount =
    clampedDur > 0 && verifiedPassDelta >= 0.1
      ? Math.min(0.5, verifiedPassDelta * 2.0)
      : 0;
  const effectiveDur = clampedDur * (1 - durDiscount);
  const tokenRatio = delta.tokensPerFileDeltaRatio;
  // 并行子任务天然会多路并发读上下文（且常使用低价子模型），放宽 Token 膨胀阈值；
  // 若已换来验证通过率大涨（>= +15%），不再因裸 Token 增长误判负收益。
  const tokenThreshold = playbookId === "disjoint-parallel-subagents" ? 1.2 : 0.5;
  const waiveTokenPenalty =
    playbookId === "disjoint-parallel-subagents" && verifiedPassDelta >= 0.15;
  const tokenPenalty =
    !waiveTokenPenalty && tokenRatio !== null && tokenRatio > tokenThreshold
      ? Math.min(0.3, (tokenRatio - tokenThreshold) * 0.25)
      : 0;
  return round4(
    -reworkDelta * 0.45 +
      -correctionDelta * 0.35 +
      -effectiveDur * 0.2 +
      verifiedPassDelta * 0.25 -
      tokenPenalty,
  );
}

function maybeAppendTokenInflationWarning(
  warnings: string[],
  isActive: boolean,
  delta: AdoptionScaleDelta,
  scopeLabel: string,
): void {
  if (!isActive) return;
  if ((delta.verifiedPassRateDelta ?? 0) >= 0.15) return;
  if (
    delta.tokensPerFileDeltaRatio !== null &&
    delta.tokensPerFileDeltaRatio > 0.5 &&
    (delta.reworkRateDelta ?? 0) >= -0.05
  ) {
    warnings.push(
      `${scopeLabel}单文件 Token 消耗上升 ${fmtPct(delta.tokensPerFileDeltaRatio)}，但返工率未见明显下降。`,
    );
  }
}

function isParallelCandidateEpisode(ep: HarnessEpisode): boolean {
  return (
    ep.dag.isParallelizable ||
    (ep.usedSubagent &&
      ep.dag.parallelComponentCount >= 2 &&
      ep.dag.theoreticalSpeedup >= 1.5)
  );
}

function evaluatePlaybookForAgent(
  agent: string,
  playbookId: TrackedPlaybookId,
  agentEpisodes: readonly HarnessEpisode[],
  sortedAgentEvents: readonly HarnessAdoptionEvent[],
  opts: {
    minSamples: number;
    complianceLowThreshold: number;
    sOverheadRatioThreshold: number;
  },
): PlaybookAdoptionEvaluation | null {
  const intervals = buildPlaybookIntervals(sortedAgentEvents, playbookId);
  if (intervals.length === 0) {
    return null;
  }

  const latest = intervals[intervals.length - 1]!;
  const adoptedAt = latest.start;
  const disabledAt = latest.end;
  const isActive = disabledAt === null;

  const beforeEps: HarnessEpisode[] = [];
  const afterEps: HarnessEpisode[] = [];

  for (const ep of agentEpisodes) {
    const scale = classifyScaleBucket(ep.dag.uniqueMutatedFiles.length);
    if (!scale) continue;

    const matchesBucket =
      playbookId === "small-task-fast-path"
        ? scale === "S"
        : scale === "M" || scale === "L";
    if (!matchesBucket) continue;

    if (
      ep.startedAt >= adoptedAt &&
      (disabledAt === null || ep.startedAt < disabledAt)
    ) {
      afterEps.push(ep);
    } else if (
      ep.startedAt < adoptedAt &&
      !isInAnyEnabledInterval(ep.startedAt, intervals)
    ) {
      beforeEps.push(ep);
    }
  }

  const scaleLabel: ScaleBucket | "M/L" =
    playbookId === "small-task-fast-path" ? "S" : "M/L";
  const delta = buildScaleDelta(scaleLabel, beforeEps, afterEps);
  let afterSampleCount = afterEps.length;
  const beforeSampleCount = beforeEps.length;

  let complianceRate = 0;
  let complianceDelta: number | null = null;
  let parAfter: HarnessEpisode[] = [];

  if (playbookId === "checklist-anchoring") {
    complianceRate =
      afterSampleCount > 0 ? round4(delta.after.planUsageRate) : 0;
    complianceDelta = delta.planUsageDelta;
  } else if (playbookId === "disjoint-parallel-subagents") {
    parAfter = afterEps.filter(isParallelCandidateEpisode);
    if (parAfter.length >= 2) {
      complianceRate = round4(
        parAfter.filter((ep) => ep.usedSubagent).length / parAfter.length,
      );
      const parBefore = beforeEps.filter(isParallelCandidateEpisode);
      if (parBefore.length >= 2) {
        const beforeParRate = round4(
          parBefore.filter((ep) => ep.usedSubagent).length / parBefore.length,
        );
        complianceDelta = round4(complianceRate - beforeParRate);
      } else {
        complianceDelta = delta.subagentUsageDelta;
      }
    } else {
      complianceRate =
        afterSampleCount > 0 ? round4(delta.after.subagentUsageRate) : 0;
      complianceDelta = delta.subagentUsageDelta;
    }
  } else if (playbookId === "targeted-verify-first") {
    complianceRate =
      afterSampleCount > 0 ? round4(delta.after.verifiedPassRate) : 0;
    complianceDelta = delta.verifiedPassRateDelta;
  } else {
    const fastPathRate = (eps: readonly HarnessEpisode[]): number =>
      eps.length > 0
        ? round4(
            eps.filter((ep) => !ep.usedPlanTool && !ep.usedSubagent).length /
              eps.length,
          )
        : 0;
    complianceRate = fastPathRate(afterEps);
    complianceDelta =
      beforeSampleCount > 0 && afterSampleCount > 0
        ? round4(complianceRate - fastPathRate(beforeEps))
        : null;
  }

  const hasEnoughAfter = afterSampleCount >= opts.minSamples;
  const hasEnoughBefore = beforeSampleCount >= opts.minSamples;
  const isParallelInsufficientSamples =
    playbookId === "disjoint-parallel-subagents" &&
    parAfter.length < opts.minSamples &&
    complianceRate < opts.complianceLowThreshold;

  let netBenefitScore: number | null = null;
  let status: AdoptionEvaluationStatus;
  let verdict: AdoptionVerdict;
  const warnings: string[] = [];
  let recommendation: string;

  if (isParallelInsufficientSamples) {
    afterSampleCount = parAfter.length;
    status = "insufficient_samples";
    verdict = "pending_samples";
    recommendation = `可并行任务样本仅 ${parAfter.length}/${opts.minSamples}，继续积累后再评估。`;
  } else if (!hasEnoughAfter) {
    status = "insufficient_samples";
    verdict = "pending_samples";
    recommendation = `采纳后样本仅 ${afterSampleCount}/${opts.minSamples}，继续积累样本后再评估。`;
  } else if (!hasEnoughBefore) {
    status = "no_baseline";
    verdict = "no_baseline";
    recommendation = `缺少采纳前基线样本（${beforeSampleCount}/${opts.minSamples}），暂仅展示采纳后遵循率。`;
  } else {
    status = "evaluated";
    netBenefitScore = computeNetBenefitScore(delta, playbookId);
    const hasLowCompliance = complianceRate < opts.complianceLowThreshold;
    const hasNegativeBenefit = netBenefitScore < -0.05;

    if (playbookId === "small-task-fast-path") {
      const durRatio = delta.durationPerFileDeltaRatio ?? 0;
      const hasDurationRegression = durRatio > opts.sOverheadRatioThreshold;
      const hasCeremonyOverhead =
        hasDurationRegression &&
        ((delta.planUsageDelta ?? 0) > 0.15 ||
          (delta.subagentUsageDelta ?? 0) > 0.1);

      if (isActive) {
        if (hasLowCompliance) {
          warnings.push(
            `S 桶快车道遵循率仅 ${fmtPct(complianceRate)}，低于 ${fmtPct(opts.complianceLowThreshold)} 阈值。`,
          );
        }
        if (hasDurationRegression) {
          warnings.push(
            `S 桶单文件中位耗时上升 ${fmtPct(durRatio)}，快车道存在耗时退化。`,
          );
        }
        if (hasNegativeBenefit && !hasDurationRegression) {
          warnings.push(
            `S 桶净收益分为 ${netBenefitScore}（<-0.05），返工或纠偏指标出现退化。`,
          );
        }
        maybeAppendTokenInflationWarning(warnings, isActive, delta, "S 桶");
      }

      if (hasLowCompliance) {
        verdict = "low_compliance";
        recommendation =
          "S 桶仍频繁触发规划或子任务，建议强化小任务直通提示。";
      } else if (hasCeremonyOverhead) {
        verdict = "tighten_small_task_floor";
        recommendation =
          "建议收紧 S 桶 1~2 文件复杂度下限，避免小活过度仪式感。";
      } else if (hasNegativeBenefit) {
        verdict = "rollback_recommended";
        recommendation =
          "S 桶净收益为负，建议收紧快车道适用范围或回退该 Playbook。";
      } else if (hasDurationRegression) {
        verdict = "tighten_small_task_floor";
        recommendation =
          "S 桶单文件耗时出现退化，建议收紧小任务快车道阈值。";
      } else if (netBenefitScore >= 0.03) {
        verdict = "effective";
        recommendation = "S 桶快车道耗时下降且质量稳定，建议保持启用。";
      } else {
        verdict = "neutral";
        recommendation = "S 桶快车道收益接近中性，建议保持启用并继续观察。";
      }
    } else {
      if (isActive) {
        if (hasLowCompliance) {
          warnings.push(
            `Playbook ${playbookId} 遵循率仅 ${fmtPct(complianceRate)}，低于 ${fmtPct(opts.complianceLowThreshold)} 阈值。`,
          );
        }
        if (hasNegativeBenefit) {
          warnings.push(
            `Playbook ${playbookId} M/L 净收益分为 ${netBenefitScore}（<-0.05），采纳后返工/纠偏或耗时出现退化。`,
          );
        }
        maybeAppendTokenInflationWarning(
          warnings,
          isActive,
          delta,
          `Playbook ${playbookId} M/L`,
        );
      }

      if (hasLowCompliance) {
        verdict = "low_compliance";
        recommendation =
          "规则遵循率低于阈值，建议精简规则位置或升级为轻量 Hook 提醒。";
      } else if (hasNegativeBenefit) {
        verdict = "rollback_recommended";
        recommendation =
          "M/L 净收益为负，建议调高触发门槛或回退/卸载该 Playbook。";
      } else if (netBenefitScore >= 0.03) {
        verdict = "effective";
        recommendation = "M/L 呈现正向净收益且遵循率达标，建议保持启用。";
      } else {
        verdict = "neutral";
        recommendation = "收益接近中性，建议保持启用并继续观察后续样本。";
      }
    }
  }

  const evidenceSummary =
    status === "evaluated" ? formatAbEvidenceSummary(delta) : undefined;

  return {
    agent,
    playbookId,
    isActive,
    adoptedAt,
    disabledAt,
    status,
    verdict,
    minSamples: opts.minSamples,
    afterSampleCount,
    beforeSampleCount,
    complianceRate,
    complianceDelta,
    netBenefitScore,
    ...(evidenceSummary !== undefined ? { evidenceSummary } : {}),
    warnings: isActive ? warnings : [],
    recommendation,
  };
}

/**
 * 基于采纳事件时间轴与同规模队列指标，评估各 Agent 开启效能增强包前后的真实 A/B 净收益与规则遵循率。
 */
export function evaluateHarnessAdoptions(
  episodes: readonly HarnessEpisode[],
  events: readonly HarnessAdoptionEvent[],
  options: EvaluateHarnessAdoptionsOptions = {},
): HarnessAdoptionReport {
  const minSamples = Math.max(1, Math.floor(options.minSamples ?? 5));
  const complianceLowThreshold = options.complianceLowThreshold ?? 0.2;
  const sOverheadRatioThreshold = options.sOverheadRatioThreshold ?? 0.25;

  const normalizedEvents: HarnessAdoptionEvent[] = events
    .map((e) => ({
      ...e,
      agent: normalizeAdoptionAgent(e.agent),
    }))
    .sort(
      (a, b) =>
        a.adoptedAt - b.adoptedAt || a.adoptionId.localeCompare(b.adoptionId),
    );

  const eventsByAgent = new Map<string, HarnessAdoptionEvent[]>();
  for (const ev of normalizedEvents) {
    const list = eventsByAgent.get(ev.agent) ?? [];
    list.push(ev);
    eventsByAgent.set(ev.agent, list);
  }

  const evaluations: AgentAdoptionEvaluation[] = [];
  const playbookEvaluations: PlaybookAdoptionEvaluation[] = [];
  const episodesByAgent = new Map<string, HarnessEpisode[]>();
  for (const ep of episodes) {
    const normAgent = normalizeAdoptionAgent(ep.agent);
    const arr = episodesByAgent.get(normAgent) ?? [];
    arr.push(ep);
    episodesByAgent.set(normAgent, arr);
  }

  for (const [agent, agentEvents] of [...eventsByAgent.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const agentEpisodes = episodesByAgent.get(agent) ?? [];
    for (const playbookId of TRACKED_PLAYBOOK_IDS) {
      const pbEval = evaluatePlaybookForAgent(
        agent,
        playbookId,
        agentEpisodes,
        agentEvents,
        {
          minSamples,
          complianceLowThreshold,
          sOverheadRatioThreshold,
        },
      );
      if (pbEval) {
        playbookEvaluations.push(pbEval);
      }
    }

    let lastEnabledIdx = -1;
    for (let i = agentEvents.length - 1; i >= 0; i--) {
      if (agentEvents[i]!.action === "enabled") {
        lastEnabledIdx = i;
        break;
      }
    }
    if (lastEnabledIdx === -1) {
      continue;
    }

    const lastEnabled = agentEvents[lastEnabledIdx]!;
    let disabledAt: number | null = null;
    for (let i = lastEnabledIdx + 1; i < agentEvents.length; i++) {
      if (agentEvents[i]!.action === "disabled") {
        disabledAt = agentEvents[i]!.adoptedAt;
        break;
      }
    }
    const isActive = disabledAt === null;
    const enabledIntervals = buildEnabledIntervals(agentEvents);

    const beforeByScale: Record<ScaleBucket, HarnessEpisode[]> = {
      S: [],
      M: [],
      L: [],
    };
    const afterByScale: Record<ScaleBucket, HarnessEpisode[]> = {
      S: [],
      M: [],
      L: [],
    };
    const beforeML: HarnessEpisode[] = [];
    const afterML: HarnessEpisode[] = [];

    for (const ep of episodes) {
      if (normalizeAdoptionAgent(ep.agent) !== agent) continue;
      const scale = classifyScaleBucket(ep.dag.uniqueMutatedFiles.length);
      if (!scale) continue;

      if (
        ep.startedAt >= lastEnabled.adoptedAt &&
        (disabledAt === null || ep.startedAt < disabledAt)
      ) {
        afterByScale[scale].push(ep);
        if (scale === "M" || scale === "L") {
          afterML.push(ep);
        }
      } else if (
        ep.startedAt < lastEnabled.adoptedAt &&
        !isInAnyEnabledInterval(ep.startedAt, enabledIntervals)
      ) {
        beforeByScale[scale].push(ep);
        if (scale === "M" || scale === "L") {
          beforeML.push(ep);
        }
      }
    }

    const scaleDeltas: Record<ScaleBucket, AdoptionScaleDelta> = {
      S: buildScaleDelta("S", beforeByScale.S, afterByScale.S),
      M: buildScaleDelta("M", beforeByScale.M, afterByScale.M),
      L: buildScaleDelta("L", beforeByScale.L, afterByScale.L),
    };
    const mlDelta = buildScaleDelta("M/L", beforeML, afterML);

    const afterMLSampleCount = afterML.length;
    const planComplianceRate =
      afterMLSampleCount > 0 ? round4(mlDelta.after.planUsageRate) : 0;
    const subagentComplianceRate =
      afterMLSampleCount > 0 ? round4(mlDelta.after.subagentUsageRate) : 0;
    const combinedHits = afterML.filter(
      (ep) => ep.usedPlanTool || ep.usedSubagent,
    ).length;
    const combinedComplianceRate =
      afterMLSampleCount > 0 ? round4(combinedHits / afterMLSampleCount) : 0;
    const parallelizableAfterML = afterML.filter((ep) => ep.dag.isParallelizable);
    const parallelizableAfterMLCount = parallelizableAfterML.length;
    const parallelComplianceRate =
      parallelizableAfterMLCount > 0
        ? round4(
            parallelizableAfterML.filter((ep) => ep.usedSubagent).length /
              parallelizableAfterMLCount,
          )
        : null;

    const compliance: AdoptionComplianceSummary = {
      afterMLSampleCount,
      planComplianceRate,
      subagentComplianceRate,
      combinedComplianceRate,
      parallelizableAfterMLCount,
      parallelComplianceRate,
      planDelta: mlDelta.planUsageDelta,
      subagentDelta: mlDelta.subagentUsageDelta,
    };

    const hasEnoughAfter = mlDelta.after.sampleCount >= minSamples;
    const hasEnoughBefore = mlDelta.before.sampleCount >= minSamples;

    let netBenefitScore: number | null = null;
    if (hasEnoughBefore && hasEnoughAfter) {
      netBenefitScore = computeNetBenefitScore(mlDelta);
    }

    const warnings: string[] = [];
    let status: AdoptionEvaluationStatus;
    let verdict: AdoptionVerdict;
    let recommendation: string;

    if (!hasEnoughAfter) {
      status = "insufficient_samples";
      verdict = "pending_samples";
      recommendation = `采纳后 M/L 样本仅 ${mlDelta.after.sampleCount}/${minSamples}，继续积累样本后再评估。`;
    } else if (!hasEnoughBefore) {
      status = "no_baseline";
      if (isActive && combinedComplianceRate < complianceLowThreshold) {
        verdict = "low_compliance";
        warnings.push(
          `M/L 规则综合遵循率仅 ${fmtPct(combinedComplianceRate)}，低于 ${fmtPct(complianceLowThreshold)} 阈值。`,
        );
        recommendation =
          "缺少采纳前基线且 M/L 规则遵循率偏低，建议精简规则位置或升级轻量 Hook 提醒。";
      } else if (combinedComplianceRate < complianceLowThreshold) {
        verdict = "low_compliance";
        recommendation =
          "缺少采纳前基线且 M/L 规则遵循率偏低，建议精简规则位置或升级轻量 Hook 提醒。";
      } else {
        verdict = "no_baseline";
        recommendation = `缺少采纳前 M/L 基线样本（${mlDelta.before.sampleCount}/${minSamples}），暂仅展示采纳后遵循率。`;
      }
    } else {
      status = "evaluated";
      const sDelta = scaleDeltas.S;
      const hasSmallTaskOverhead =
        sDelta.before.sampleCount >= minSamples &&
        sDelta.after.sampleCount >= minSamples &&
        (sDelta.medianDurationDeltaRatio ?? 0) > sOverheadRatioThreshold &&
        ((sDelta.planUsageDelta ?? 0) > 0.15 ||
          (sDelta.subagentUsageDelta ?? 0) > 0.1);

      const hasLowCompliance = combinedComplianceRate < complianceLowThreshold;
      const hasNegativeBenefit = (netBenefitScore ?? 0) < -0.05;

      if (isActive) {
        if (hasLowCompliance) {
          warnings.push(
            `M/L 规则综合遵循率仅 ${fmtPct(combinedComplianceRate)}，低于 ${fmtPct(complianceLowThreshold)} 阈值。`,
          );
        }
        if (hasNegativeBenefit) {
          warnings.push(
            `M/L 净收益分为 ${netBenefitScore}（<-0.05），采纳后返工/纠偏或耗时指标出现退化。`,
          );
        }
        if (hasSmallTaskOverhead) {
          warnings.push(
            `S 桶小任务中位耗时上升 ${fmtPct(sDelta.medianDurationDeltaRatio ?? 0)}，且存在过度启用规划/子任务现象。`,
          );
        }
        maybeAppendTokenInflationWarning(warnings, isActive, mlDelta, "M/L");
      }

      if (hasLowCompliance) {
        verdict = "low_compliance";
        recommendation =
          "规则遵循率低于阈值，建议精简规则位置或升级为轻量 Hook 提醒。";
      } else if (hasNegativeBenefit) {
        verdict = "rollback_recommended";
        recommendation =
          "M/L 净收益为负，建议调高触发门槛或回退/卸载该增强包。";
      } else if (hasSmallTaskOverhead) {
        verdict = "tighten_small_task_floor";
        recommendation =
          "建议收紧 S 桶 1~2 文件复杂度下限，避免小活过度仪式感。";
      } else if ((netBenefitScore ?? 0) >= 0.03) {
        verdict = "effective";
        recommendation = "M/L 呈现正向净收益且遵循率达标，建议保持启用。";
      } else {
        verdict = "neutral";
        recommendation = "收益接近中性，建议保持启用并继续观察后续样本。";
      }
    }

    evaluations.push({
      agent,
      packVersion: lastEnabled.packVersion,
      isActive,
      adoptedAt: lastEnabled.adoptedAt,
      disabledAt,
      totalToggleCount: agentEvents.length,
      status,
      verdict,
      minSamples,
      netBenefitScore,
      compliance,
      mlDelta,
      scaleDeltas,
      warnings: isActive ? warnings : [],
      recommendation,
    });
  }

  return {
    minSamples,
    trackedAgents: evaluations.length,
    activeAgents: evaluations.filter((e) => e.isActive).length,
    events: normalizedEvents,
    evaluations,
    playbookEvaluations,
  };
}
