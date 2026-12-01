/**
 * 用例 · Stage 0 人机交互回合提取与下钻查询（零 LLM 成本）
 */
import {
  extractInteractionEpisodes,
  summarizeInteractionCoverage,
  type HeuristicTag,
  type InteractionCoverageSummary,
  type InteractionEpisode,
  type InteractionVerdict,
} from "../../domain/interaction.js";
import { INTERACTION_PROMPT_VERSION } from "../port/driven/LlmAnnotator.js";
import type { TraceStore } from "../port/driven/TraceStore.js";

export interface ListInteractionsOptions {
  projectKey?: string;
  days?: number | null;
  tag?: HeuristicTag;
  limit?: number;
  onlyTagged?: boolean;
  now?: number;
}

export interface ListInteractionsResult {
  durationMs: number;
  scannedSessions: number;
  totalMatched: number;
  episodes: InteractionEpisode[];
}

export interface InspectEpisodeResult {
  episode: InteractionEpisode;
  verdict: InteractionVerdict | null;
}

export class ListInteractions {
  constructor(private readonly store: TraceStore) {}

  execute(options: ListInteractionsOptions = {}): ListInteractionsResult {
    const start = Date.now();
    const now = options.now ?? start;
    const days = options.days === undefined ? 30 : options.days;
    const sinceMs =
      days != null && days > 0 ? now - days * 86_400_000 : undefined;
    const limit = options.limit ?? 25;

    const sessionsData = this.store.listSessionsWithData({
      projectKey: options.projectKey,
      sinceMs,
    });

    const allEpisodes = extractInteractionEpisodes(sessionsData, {
      projectKey: options.projectKey,
      sinceMs,
      tag: options.tag,
      onlyTagged: options.onlyTagged ?? true,
    });

    return {
      durationMs: Date.now() - start,
      scannedSessions: sessionsData.length,
      totalMatched: allEpisodes.length,
      episodes: allEpisodes.slice(0, limit),
    };
  }

  inspectEpisode(episodeId: string): InspectEpisodeResult | null {
    const sessionsData = this.store.listSessionsWithData({});
    const all = extractInteractionEpisodes(sessionsData, { onlyTagged: false });
    const episode = all.find((ep) => ep.episodeId === episodeId);
    if (!episode) return null;
    const verdict = this.store.getInteractionVerdictByEpisodeId(episodeId);
    return { episode, verdict };
  }

  summarizeCoverage(
    options: { projectKey?: string; days?: number | null; promptVersion?: string; now?: number } = {},
  ): { durationMs: number; coverage: InteractionCoverageSummary } {
    const start = Date.now();
    const now = options.now ?? start;
    const days = options.days === undefined ? 30 : options.days;
    const sinceMs =
      days != null && days > 0 ? now - days * 86_400_000 : undefined;
    const promptVersion = options.promptVersion ?? INTERACTION_PROMPT_VERSION;

    const sessionsData = this.store.listSessionsWithData({
      projectKey: options.projectKey,
      sinceMs,
    });
    const allEpisodes = extractInteractionEpisodes(sessionsData, {
      projectKey: options.projectKey,
      sinceMs,
      onlyTagged: true,
    });
    const cached = this.store.getInteractionVerdicts(
      allEpisodes.map((e) => e.episodeId),
      promptVersion,
    );
    const coverage = summarizeInteractionCoverage(
      allEpisodes,
      new Set(cached.keys()),
    );
    return { durationMs: Date.now() - start, coverage };
  }
}
