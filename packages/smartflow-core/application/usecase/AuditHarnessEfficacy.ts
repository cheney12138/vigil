/**
 * 用例 · Harness 效能与回顾式 DAG 并行审计（纯只读）
 */
import {
  evaluateHarnessAdoptions,
  parsePlaybooksFromPackVersion,
  TRACKED_PLAYBOOK_IDS,
  type HarnessAdoptionReport,
  type PlaybookAdoptionEvaluation,
  type TrackedPlaybookId,
} from "../../domain/adoption-tracker.js";

export {
  parsePlaybooksFromPackVersion,
  TRACKED_PLAYBOOK_IDS,
  type PlaybookAdoptionEvaluation,
  type TrackedPlaybookId,
};
import {
  classifyScaleBucket,
  compareHarnessCohorts,
  type HarnessAuditReport,
  type ScaleBucket,
} from "../../domain/cohort-comparator.js";
import {
  extractSessionEpisodes,
  rollupChildSessionEpisodes,
  type DagComponentSummary,
  type HarnessEpisode,
} from "../../domain/episode-dag.js";
import type { AgentKind } from "../../domain/trace.js";
import type { TraceStore } from "../port/driven/TraceStore.js";

export interface AuditHarnessEfficacyOptions {
  days?: number | null;
  projectKey?: string;
  agent?: AgentKind;
  minSamples?: number;
  topParallelizable?: number;
  includeAb?: boolean;
  now?: number;
}

export interface TopParallelizableEpisode {
  episodeId: string;
  sessionId: string;
  agent: AgentKind;
  projectKey: string | null;
  startedAt: number;
  scale: ScaleBucket;
  parallelComponentCount: number;
  uniqueMutatedFiles: readonly string[];
  components: readonly DagComponentSummary[];
  serialDurationMs: number;
  criticalPathDurationMs: number;
  estimatedSavedMs: number;
  theoreticalSpeedup: number;
  reworkCount: number;
  hasUserCorrection: boolean;
}

export interface TopUnplannedReworkEpisode {
  episodeId: string;
  sessionId: string;
  agent: AgentKind;
  projectKey: string | null;
  startedAt: number;
  scale: ScaleBucket;
  uniqueMutatedFiles: readonly string[];
  reworkCount: number;
  hasUserCorrection: boolean;
  durationMs: number;
}

export interface TopSmallTaskOverheadEpisode {
  episodeId: string;
  sessionId: string;
  agent: AgentKind;
  projectKey: string | null;
  startedAt: number;
  uniqueMutatedFiles: readonly string[];
  usedPlanTool: boolean;
  usedSubagent: boolean;
  durationMs: number;
}

export interface TopUnverifiedMutationEpisode {
  episodeId: string;
  sessionId: string;
  agent: AgentKind;
  projectKey?: string;
  scale: ScaleBucket;
  mutatedFileCount: number;
  reworkCount: number;
  durationMs: number;
  touchedFiles: string[];
}

export interface AuditHarnessEfficacyResult {
  durationMs: number;
  days: number | null;
  sinceMs: number | null;
  projectKey?: string;
  agent?: AgentKind;
  minSamples: number;
  scannedSessions: number;
  totalEpisodes: number;
  readOnlyEpisodes: number;
  mutatingEpisodes: number;
  scaleCounts: Record<ScaleBucket, number>;
  report: HarnessAuditReport;
  topParallelizableEpisodes: TopParallelizableEpisode[];
  topUnplannedReworkEpisodes: TopUnplannedReworkEpisode[];
  topSmallTaskOverheadEpisodes: TopSmallTaskOverheadEpisode[];
  topUnverifiedMutationEpisodes: TopUnverifiedMutationEpisode[];
  abReport?: HarnessAdoptionReport;
}

export class AuditHarnessEfficacy {
  constructor(private readonly store: TraceStore) {}

  execute(options: AuditHarnessEfficacyOptions = {}): AuditHarnessEfficacyResult {
    const start = Date.now();
    const now = options.now ?? start;
    const days = options.days === undefined ? 30 : options.days;
    const sinceMs =
      days != null && days > 0 ? now - days * 86_400_000 : undefined;
    const minSamples = Math.max(1, Math.floor(options.minSamples ?? 5));
    const topLimit = Math.max(0, Math.floor(options.topParallelizable ?? 5));

    const rawSessions = this.store.listSessionsWithData({
      projectKey: options.projectKey,
      sinceMs,
    });
    const sessionsData = options.agent
      ? rawSessions.filter((s) => s.session.agent === options.agent)
      : rawSessions;

    const rawEpisodes: HarnessEpisode[] = [];
    for (const { session, turns, invocations } of sessionsData) {
      rawEpisodes.push(...extractSessionEpisodes(session, turns, invocations));
    }
    const allEpisodes = rollupChildSessionEpisodes(
      sessionsData.map((s) => s.session),
      rawEpisodes,
    );

    const report = compareHarnessCohorts(allEpisodes, { minSamples });
    const abReport =
      options.includeAb === true
        ? evaluateHarnessAdoptions(
            allEpisodes,
            this.store.listHarnessAdoptions({ agent: options.agent }),
            { minSamples },
          )
        : undefined;

    const topParallelizableEpisodes: TopParallelizableEpisode[] = allEpisodes
      .filter((ep) => ep.dag.isParallelizable)
      .sort(
        (a, b) =>
          b.dag.theoreticalSpeedup - a.dag.theoreticalSpeedup ||
          b.dag.parallelComponentCount - a.dag.parallelComponentCount ||
          b.dag.serialDurationMs - a.dag.serialDurationMs ||
          b.startedAt - a.startedAt,
      )
      .slice(0, topLimit)
      .map((ep) => ({
        episodeId: ep.episodeId,
        sessionId: ep.sessionId,
        agent: ep.agent,
        projectKey: ep.projectKey,
        startedAt: ep.startedAt,
        scale: classifyScaleBucket(ep.dag.uniqueMutatedFiles.length) ?? "S",
        parallelComponentCount: ep.dag.parallelComponentCount,
        uniqueMutatedFiles: ep.dag.uniqueMutatedFiles,
        components: ep.dag.components,
        serialDurationMs: ep.dag.serialDurationMs,
        criticalPathDurationMs: ep.dag.criticalPathDurationMs,
        estimatedSavedMs: ep.dag.estimatedSavedMs,
        theoreticalSpeedup: ep.dag.theoreticalSpeedup,
        reworkCount: ep.reworkCount,
        hasUserCorrection: ep.hasUserCorrection,
      }));

    const topUnplannedReworkEpisodes: TopUnplannedReworkEpisode[] = allEpisodes
      .filter((ep) => {
        const scale = classifyScaleBucket(ep.dag.uniqueMutatedFiles.length);
        return (
          (scale === "M" || scale === "L") &&
          !ep.usedPlanTool &&
          (ep.reworkCount > 0 || ep.hasUserCorrection)
        );
      })
      .sort(
        (a, b) =>
          b.reworkCount - a.reworkCount ||
          b.dag.uniqueMutatedFiles.length - a.dag.uniqueMutatedFiles.length ||
          b.startedAt - a.startedAt,
      )
      .slice(0, topLimit)
      .map((ep) => ({
        episodeId: ep.episodeId,
        sessionId: ep.sessionId,
        agent: ep.agent,
        projectKey: ep.projectKey,
        startedAt: ep.startedAt,
        scale: classifyScaleBucket(ep.dag.uniqueMutatedFiles.length) ?? "M",
        uniqueMutatedFiles: ep.dag.uniqueMutatedFiles,
        reworkCount: ep.reworkCount,
        hasUserCorrection: ep.hasUserCorrection,
        durationMs: ep.durationMs,
      }));

    const topSmallTaskOverheadEpisodes: TopSmallTaskOverheadEpisode[] = allEpisodes
      .filter(
        (ep) =>
          classifyScaleBucket(ep.dag.uniqueMutatedFiles.length) === "S" &&
          (ep.usedPlanTool || ep.usedSubagent),
      )
      .sort((a, b) => b.durationMs - a.durationMs || b.startedAt - a.startedAt)
      .slice(0, topLimit)
      .map((ep) => ({
        episodeId: ep.episodeId,
        sessionId: ep.sessionId,
        agent: ep.agent,
        projectKey: ep.projectKey,
        startedAt: ep.startedAt,
        uniqueMutatedFiles: ep.dag.uniqueMutatedFiles,
        usedPlanTool: ep.usedPlanTool,
        usedSubagent: ep.usedSubagent,
        durationMs: ep.durationMs,
      }));

    const topUnverifiedMutationEpisodes: TopUnverifiedMutationEpisode[] = allEpisodes
      .filter((ep) => ep.dag.uniqueMutatedFiles.length >= 3 && !ep.verifiedPass)
      .sort(
        (a, b) =>
          b.reworkCount - a.reworkCount ||
          b.dag.uniqueMutatedFiles.length - a.dag.uniqueMutatedFiles.length ||
          b.durationMs - a.durationMs ||
          b.startedAt - a.startedAt,
      )
      .slice(0, 8)
      .map((ep) => ({
        episodeId: ep.episodeId,
        sessionId: ep.sessionId,
        agent: ep.agent,
        ...(ep.projectKey != null ? { projectKey: ep.projectKey } : {}),
        scale: classifyScaleBucket(ep.dag.uniqueMutatedFiles.length) ?? "M",
        mutatedFileCount: ep.dag.uniqueMutatedFiles.length,
        reworkCount: ep.reworkCount,
        durationMs: ep.durationMs,
        touchedFiles: [...ep.dag.uniqueMutatedFiles],
      }));

    return {
      durationMs: Date.now() - start,
      days,
      sinceMs: sinceMs ?? null,
      projectKey: options.projectKey,
      agent: options.agent,
      minSamples,
      scannedSessions: sessionsData.length,
      totalEpisodes: report.totalEpisodes,
      readOnlyEpisodes: report.readOnlyEpisodes,
      mutatingEpisodes: report.mutatingEpisodes,
      scaleCounts: report.scaleCounts,
      report,
      topParallelizableEpisodes,
      topUnplannedReworkEpisodes,
      topSmallTaskOverheadEpisodes,
      topUnverifiedMutationEpisodes,
      ...(abReport !== undefined ? { abReport } : {}),
    };
  }
}
