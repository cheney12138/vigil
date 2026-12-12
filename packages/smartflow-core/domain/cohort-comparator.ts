/**
 * 领域模型 · 自校准同规模队列比较器与静默门控（Phase 2）
 *
 * 100% 纯 TypeScript，零 IO import。
 */
import type { HarnessEpisode } from "./episode-dag.js";
import type { AgentKind } from "./trace.js";

export type ScaleBucket = "S" | "M" | "L";

export interface CohortMetrics {
  sampleCount: number;
  reworkRate: number;
  avgReworkPerEpisode: number;
  correctionRate: number;
  compactionRate: number;
  planUsageRate: number;
  subagentUsageRate: number;
  parallelizableRate: number;
  medianDurationMs: number;
  medianDurationPerFileMs: number;
  medianSpeedupOnParallelizable: number | null;
  medianTokensPerFile: number;
  verifiedPassRate: number;
}

export interface AgentScaleCohortRow {
  agent: AgentKind;
  scale: ScaleBucket;
  metrics: CohortMetrics;
}

export type ComparisonStatus = "comparable" | "insufficient_samples";

export interface InternalCohortComparison {
  agent: AgentKind;
  scale: ScaleBucket;
  dimension: "planning" | "parallelism";
  treatmentLabel: "planned" | "parallelized";
  controlLabel: "unplanned" | "serial";
  status: ComparisonStatus;
  treatment: CohortMetrics;
  control: CohortMetrics;
}

export interface CrossAgentComparison {
  scale: ScaleBucket;
  status: ComparisonStatus;
  eligibleAgents: Array<{ agent: AgentKind; metrics: CohortMetrics }>;
  excludedAgents: Array<{ agent: AgentKind; sampleCount: number }>;
}

export interface HarnessInsightEvidence {
  sampleCount: number;
  parallelizableCount?: number;
  medianSpeedup?: number;
  reworkRateDelta?: number;
  correctionRateDelta?: number;
  durationPerFileDeltaRatio?: number;
  compactionRate?: number;
  treatmentSampleCount?: number;
  controlSampleCount?: number;
  episodeIds: readonly string[];
}

export interface HarnessAuditInsight {
  insightId: string;
  kind: "parallel_opportunity" | "internal_cohort_delta" | "cross_agent_delta";
  scale: ScaleBucket | "M/L";
  agent?: AgentKind;
  title: string;
  summary: string;
  evidence: HarnessInsightEvidence;
}

export interface HarnessAuditReport {
  minSamples: number;
  totalEpisodes: number;
  readOnlyEpisodes: number;
  mutatingEpisodes: number;
  scaleCounts: Record<ScaleBucket, number>;
  matrix: AgentScaleCohortRow[];
  internalComparisons: InternalCohortComparison[];
  crossAgentComparisons: CrossAgentComparison[];
  insights: HarnessAuditInsight[];
}

export interface CompareHarnessCohortsOptions {
  minSamples?: number;
}

const SCALE_ORDER: readonly ScaleBucket[] = ["S", "M", "L"];
const OUTCOME_DELTA_THRESHOLD = 0.15;

export function classifyScaleBucket(mutatedFileCount: number): ScaleBucket | null {
  if (mutatedFileCount <= 0) return null;
  if (mutatedFileCount <= 2) return "S";
  if (mutatedFileCount <= 5) return "M";
  return "L";
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function computeCohortMetrics(episodes: readonly HarnessEpisode[]): CohortMetrics {
  const n = episodes.length;
  if (n === 0) {
    return {
      sampleCount: 0,
      reworkRate: 0,
      avgReworkPerEpisode: 0,
      correctionRate: 0,
      compactionRate: 0,
      planUsageRate: 0,
      subagentUsageRate: 0,
      parallelizableRate: 0,
      medianDurationMs: 0,
      medianDurationPerFileMs: 0,
      medianSpeedupOnParallelizable: null,
      medianTokensPerFile: 0,
      verifiedPassRate: 0,
    };
  }

  let reworkHits = 0;
  let totalRework = 0;
  let correctionHits = 0;
  let compactionHits = 0;
  let planHits = 0;
  let subagentHits = 0;
  let parallelizableHits = 0;
  let verifiedPassHits = 0;
  const durations: number[] = [];
  const durationPerFile: number[] = [];
  const tokensPerFile: number[] = [];
  const parallelSpeedups: number[] = [];

  for (const ep of episodes) {
    if (ep.reworkCount > 0) reworkHits++;
    totalRework += ep.reworkCount;
    if (ep.hasUserCorrection) correctionHits++;
    if (ep.compactionCount > 0) compactionHits++;
    if (ep.usedPlanTool) planHits++;
    if (ep.usedSubagent) subagentHits++;
    if (ep.verifiedPass) verifiedPassHits++;
    if (ep.dag.isParallelizable) {
      parallelizableHits++;
      parallelSpeedups.push(ep.dag.theoreticalSpeedup);
    }
    durations.push(ep.durationMs);
    const fileCount = Math.max(1, ep.dag.uniqueMutatedFiles.length);
    durationPerFile.push(ep.durationMs / fileCount);
    // 优先采用真实净消耗（burn.input + burn.output + cache.write），避免 95%+ cache.read 复读失真
    const effectiveTokens = ep.netBurnTokens ?? ep.totalInputTokens;
    if (effectiveTokens > 0) {
      tokensPerFile.push(effectiveTokens / fileCount);
    }
  }

  return {
    sampleCount: n,
    reworkRate: reworkHits / n,
    avgReworkPerEpisode: totalRework / n,
    correctionRate: correctionHits / n,
    compactionRate: compactionHits / n,
    planUsageRate: planHits / n,
    subagentUsageRate: subagentHits / n,
    parallelizableRate: parallelizableHits / n,
    medianDurationMs: computeMedian(durations),
    medianDurationPerFileMs: computeMedian(durationPerFile),
    medianSpeedupOnParallelizable:
      parallelSpeedups.length > 0 ? computeMedian(parallelSpeedups) : null,
    medianTokensPerFile: computeMedian(tokensPerFile),
    verifiedPassRate: verifiedPassHits / n,
  };
}

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(0)}%`;
}

function roundMetric(n: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function buildInternalComparison(
  agent: AgentKind,
  scale: ScaleBucket,
  dimension: "planning" | "parallelism",
  episodes: readonly HarnessEpisode[],
  minSamples: number,
): InternalCohortComparison {
  const isTreatment =
    dimension === "planning"
      ? (ep: HarnessEpisode) => ep.usedPlanTool
      : (ep: HarnessEpisode) => ep.usedSubagent;
  const treatmentEps = episodes.filter(isTreatment);
  const controlEps = episodes.filter((ep) => !isTreatment(ep));
  const status: ComparisonStatus =
    treatmentEps.length >= minSamples && controlEps.length >= minSamples
      ? "comparable"
      : "insufficient_samples";

  return {
    agent,
    scale,
    dimension,
    treatmentLabel: dimension === "planning" ? "planned" : "parallelized",
    controlLabel: dimension === "planning" ? "unplanned" : "serial",
    status,
    treatment: computeCohortMetrics(treatmentEps),
    control: computeCohortMetrics(controlEps),
  };
}

/**
 * 在同项目、同任务规模桶（S/M/L）下比较单 Agent 内部规划/并行策略与跨 Agent 表现，
 * 并执行严格的最小样本量静默门控（minSamples）。
 */
export function compareHarnessCohorts(
  episodes: readonly HarnessEpisode[],
  options: CompareHarnessCohortsOptions = {},
): HarnessAuditReport {
  const minSamples = Math.max(1, Math.floor(options.minSamples ?? 5));
  const scaleCounts: Record<ScaleBucket, number> = { S: 0, M: 0, L: 0 };

  const mutatingByScale = new Map<ScaleBucket, HarnessEpisode[]>();
  const byAgentScale = new Map<string, { agent: AgentKind; scale: ScaleBucket; eps: HarnessEpisode[] }>();
  const mlByAgent = new Map<AgentKind, HarnessEpisode[]>();
  let readOnlyEpisodes = 0;

  for (const ep of episodes) {
    const scale = classifyScaleBucket(ep.dag.uniqueMutatedFiles.length);
    if (!scale) {
      readOnlyEpisodes++;
      continue;
    }
    scaleCounts[scale]++;

    const scaleList = mutatingByScale.get(scale) ?? [];
    scaleList.push(ep);
    mutatingByScale.set(scale, scaleList);

    const key = `${ep.agent}|${scale}`;
    const bucketEntry = byAgentScale.get(key) ?? { agent: ep.agent, scale, eps: [] };
    bucketEntry.eps.push(ep);
    byAgentScale.set(key, bucketEntry);

    if (scale === "M" || scale === "L") {
      const mlList = mlByAgent.get(ep.agent) ?? [];
      mlList.push(ep);
      mlByAgent.set(ep.agent, mlList);
    }
  }

  const sortedEntries = [...byAgentScale.values()].sort(
    (a, b) =>
      a.agent.localeCompare(b.agent) ||
      SCALE_ORDER.indexOf(a.scale) - SCALE_ORDER.indexOf(b.scale),
  );

  const matrix: AgentScaleCohortRow[] = sortedEntries.map((entry) => ({
    agent: entry.agent,
    scale: entry.scale,
    metrics: computeCohortMetrics(entry.eps),
  }));

  const internalComparisons: InternalCohortComparison[] = [];
  for (const entry of sortedEntries) {
    internalComparisons.push(
      buildInternalComparison(entry.agent, entry.scale, "planning", entry.eps, minSamples),
      buildInternalComparison(entry.agent, entry.scale, "parallelism", entry.eps, minSamples),
    );
  }

  const crossAgentComparisons: CrossAgentComparison[] = [];
  for (const scale of SCALE_ORDER) {
    const scaleEntries = sortedEntries.filter((e) => e.scale === scale);
    if (scaleEntries.length === 0) continue;

    const eligibleAgents: Array<{ agent: AgentKind; metrics: CohortMetrics }> = [];
    const excludedAgents: Array<{ agent: AgentKind; sampleCount: number }> = [];

    for (const entry of scaleEntries) {
      const metrics = computeCohortMetrics(entry.eps);
      if (metrics.sampleCount >= minSamples) {
        eligibleAgents.push({ agent: entry.agent, metrics });
      } else {
        excludedAgents.push({ agent: entry.agent, sampleCount: metrics.sampleCount });
      }
    }

    crossAgentComparisons.push({
      scale,
      status: eligibleAgents.length >= 2 ? "comparable" : "insufficient_samples",
      eligibleAgents,
      excludedAgents,
    });
  }

  const insights: HarnessAuditInsight[] = [];

  // 1. DAG-backed Parallel Opportunity (M/L episodes >= minSamples AND >= 3 parallelizable)
  for (const [agent, mlEps] of [...mlByAgent.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (mlEps.length < minSamples) continue;
    const parallelEps = mlEps
      .filter((ep) => ep.dag.isParallelizable)
      .sort((a, b) => b.dag.theoreticalSpeedup - a.dag.theoreticalSpeedup);
    if (parallelEps.length < 3) continue;

    const parallelMetrics = computeCohortMetrics(parallelEps);
    const nonParallelEps = mlEps.filter((ep) => !ep.dag.isParallelizable);
    const reworkRateDelta =
      nonParallelEps.length > 0
        ? roundMetric(parallelMetrics.reworkRate - computeCohortMetrics(nonParallelEps).reworkRate)
        : undefined;
    const medianSpeedup = roundMetric(parallelMetrics.medianSpeedupOnParallelizable ?? 1.0, 2);

    insights.push({
      insightId: `parallel:${agent}`,
      kind: "parallel_opportunity",
      scale: "M/L",
      agent,
      title: `${agent} M/L 回合存在可并行子任务机会`,
      summary: `${agent} 在 M/L 规模 ${mlEps.length} 个回合中有 ${parallelEps.length} 个（${fmtPct(parallelEps.length / mlEps.length)}）存在 >=2 个数据流独立分量且未使用 subagent，DAG 中位理论加速比 ${medianSpeedup}x（返工率 ${fmtPct(parallelMetrics.reworkRate)}，压缩率 ${fmtPct(parallelMetrics.compactionRate)}）。`,
      evidence: {
        sampleCount: mlEps.length,
        parallelizableCount: parallelEps.length,
        medianSpeedup,
        reworkRateDelta,
        compactionRate: roundMetric(parallelMetrics.compactionRate),
        episodeIds: parallelEps.slice(0, 5).map((ep) => ep.episodeId),
      },
    });
  }

  // 2a. Cohort-backed Internal Outcome Delta
  for (const comp of internalComparisons) {
    if (comp.status !== "comparable") continue;
    const t = comp.treatment;
    const c = comp.control;
    const reworkRateDelta = roundMetric(t.reworkRate - c.reworkRate);
    const correctionRateDelta = roundMetric(t.correctionRate - c.correctionRate);
    const denom =
      c.medianDurationPerFileMs > 0
        ? c.medianDurationPerFileMs
        : Math.max(t.medianDurationPerFileMs, c.medianDurationPerFileMs);
    const durationPerFileDeltaRatio =
      denom > 0 ? roundMetric((t.medianDurationPerFileMs - c.medianDurationPerFileMs) / denom) : 0;

    const significant =
      Math.abs(reworkRateDelta) >= OUTCOME_DELTA_THRESHOLD ||
      Math.abs(correctionRateDelta) >= OUTCOME_DELTA_THRESHOLD ||
      Math.abs(durationPerFileDeltaRatio) >= OUTCOME_DELTA_THRESHOLD;
    if (!significant) continue;

    const bucketEntry = byAgentScale.get(`${comp.agent}|${comp.scale}`);
    const isTreat =
      comp.dimension === "planning"
        ? (ep: HarnessEpisode) => ep.usedPlanTool
        : (ep: HarnessEpisode) => ep.usedSubagent;
    const sampleIds = bucketEntry
      ? [
          ...bucketEntry.eps.filter(isTreat).slice(0, 3),
          ...bucketEntry.eps.filter((e) => !isTreat(e)).slice(0, 2),
        ].map((e) => e.episodeId)
      : [];

    insights.push({
      insightId: `internal:${comp.agent}:${comp.scale}:${comp.dimension}`,
      kind: "internal_cohort_delta",
      scale: comp.scale,
      agent: comp.agent,
      title: `${comp.agent} [${comp.scale}] ${comp.treatmentLabel} vs ${comp.controlLabel} 存在显著指标差异`,
      summary: `${comp.agent} 在 ${comp.scale} 规模下，${comp.treatmentLabel} (N=${t.sampleCount}) 对比 ${comp.controlLabel} (N=${c.sampleCount})：返工率 ${fmtPct(t.reworkRate)} vs ${fmtPct(c.reworkRate)}，纠偏率 ${fmtPct(t.correctionRate)} vs ${fmtPct(c.correctionRate)}，单文件耗时 ${fmtDuration(t.medianDurationPerFileMs)} vs ${fmtDuration(c.medianDurationPerFileMs)}。`,
      evidence: {
        sampleCount: t.sampleCount + c.sampleCount,
        treatmentSampleCount: t.sampleCount,
        controlSampleCount: c.sampleCount,
        reworkRateDelta,
        correctionRateDelta,
        durationPerFileDeltaRatio,
        episodeIds: sampleIds,
      },
    });
  }

  // 2b. Cohort-backed Cross-Agent Outcome Delta
  for (const cross of crossAgentComparisons) {
    if (cross.status !== "comparable") continue;

    const reworkSorted = [...cross.eligibleAgents].sort(
      (a, b) => a.metrics.reworkRate - b.metrics.reworkRate,
    );
    const corrSorted = [...cross.eligibleAgents].sort(
      (a, b) => a.metrics.correctionRate - b.metrics.correctionRate,
    );
    const durSorted = [...cross.eligibleAgents].sort(
      (a, b) => a.metrics.medianDurationPerFileMs - b.metrics.medianDurationPerFileMs,
    );

    const bestRework = reworkSorted[0]!;
    const worstRework = reworkSorted[reworkSorted.length - 1]!;
    const reworkRateDelta = roundMetric(
      worstRework.metrics.reworkRate - bestRework.metrics.reworkRate,
    );

    const bestCorr = corrSorted[0]!;
    const worstCorr = corrSorted[corrSorted.length - 1]!;
    const correctionRateDelta = roundMetric(
      worstCorr.metrics.correctionRate - bestCorr.metrics.correctionRate,
    );

    const fastestDur = durSorted[0]!;
    const slowestDur = durSorted[durSorted.length - 1]!;
    const durationPerFileDeltaRatio =
      slowestDur.metrics.medianDurationPerFileMs > 0
        ? roundMetric(
            (slowestDur.metrics.medianDurationPerFileMs -
              fastestDur.metrics.medianDurationPerFileMs) /
              slowestDur.metrics.medianDurationPerFileMs,
          )
        : 0;

    const significant =
      reworkRateDelta >= OUTCOME_DELTA_THRESHOLD ||
      correctionRateDelta >= OUTCOME_DELTA_THRESHOLD ||
      durationPerFileDeltaRatio >= OUTCOME_DELTA_THRESHOLD;
    if (!significant) continue;

    const totalSamples = cross.eligibleAgents.reduce((sum, a) => sum + a.metrics.sampleCount, 0);
    const eligibleSet = new Set(cross.eligibleAgents.map((a) => a.agent));
    const sampleIds = (mutatingByScale.get(cross.scale) ?? [])
      .filter((ep) => eligibleSet.has(ep.agent))
      .slice(0, 5)
      .map((ep) => ep.episodeId);

    const agentSummary = cross.eligibleAgents
      .map(
        (a) =>
          `${a.agent}(N=${a.metrics.sampleCount}, 返工${fmtPct(a.metrics.reworkRate)}, 纠偏${fmtPct(a.metrics.correctionRate)}, ${fmtDuration(a.metrics.medianDurationPerFileMs)}/文件)`,
      )
      .join(" vs ");

    insights.push({
      insightId: `cross:${cross.scale}`,
      kind: "cross_agent_delta",
      scale: cross.scale,
      title: `跨 Agent [${cross.scale}] 同规模队列存在显著效率/返工差异`,
      summary: `在 ${cross.scale} 规模队列（总 N=${totalSamples}）中：${agentSummary}。`,
      evidence: {
        sampleCount: totalSamples,
        reworkRateDelta,
        correctionRateDelta,
        durationPerFileDeltaRatio,
        episodeIds: sampleIds,
      },
    });
  }

  return {
    minSamples,
    totalEpisodes: episodes.length,
    readOnlyEpisodes,
    mutatingEpisodes: episodes.length - readOnlyEpisodes,
    scaleCounts,
    matrix,
    internalComparisons,
    crossAgentComparisons,
    insights,
  };
}
