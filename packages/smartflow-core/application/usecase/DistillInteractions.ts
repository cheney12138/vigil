/**
 * 用例 · 三段式受控人机交互提炼管道（Stage 0 → Stage 1 缓存/批量标注 → Stage 2 确定性聚类）
 */
import {
  clusterInteractionVerdicts,
  extractInteractionEpisodes,
  selectBalancedEpisodes,
  type DistillReport,
  type InteractionEpisode,
  type InteractionVerdict,
} from "../../domain/interaction.js";
import {
  INTERACTION_PROMPT_VERSION,
  type LlmAnnotator,
} from "../port/driven/LlmAnnotator.js";
import type { TraceStore } from "../port/driven/TraceStore.js";

export interface DistillInteractionsOptions {
  projectKey?: string;
  days?: number | null;
  maxEpisodes?: number;
  batchSize?: number;
  minConfidence?: number;
  balanced?: boolean;
  refresh?: boolean;
  dryRun?: boolean;
  promptVersion?: string;
  now?: number;
}

export interface DistillInteractionsResult {
  durationMs: number;
  promptVersion: string;
  modelId: string;
  dryRun: boolean;
  scannedSessions: number;
  totalCandidateEpisodes: number;
  selectedEpisodes: number;
  cacheHits: number;
  newlyAnnotated: number;
  batchesRun: number;
  episodes: InteractionEpisode[];
  verdicts: InteractionVerdict[];
  report: DistillReport;
}

export class DistillInteractions {
  constructor(
    private readonly store: TraceStore,
    private readonly annotator?: LlmAnnotator,
  ) {}

  async execute(
    options: DistillInteractionsOptions = {},
  ): Promise<DistillInteractionsResult> {
    const start = Date.now();
    const now = options.now ?? start;
    const days = options.days === undefined ? 30 : options.days;
    const sinceMs =
      days != null && days > 0 ? now - days * 86_400_000 : undefined;
    const maxEpisodes = options.maxEpisodes ?? 60;
    const batchSize = options.batchSize ?? 8;
    const minConfidence = options.minConfidence ?? 0.72;
    const promptVersion = options.promptVersion ?? INTERACTION_PROMPT_VERSION;
    const refresh = Boolean(options.refresh);
    const dryRun = Boolean(options.dryRun);

    // Stage 0: Deterministic Episode Builder
    const sessionsData = this.store.listSessionsWithData({
      projectKey: options.projectKey,
      sinceMs,
    });
    const allCandidates = extractInteractionEpisodes(sessionsData, {
      projectKey: options.projectKey,
      sinceMs,
      onlyTagged: true,
    });
    const useBalanced = options.balanced ?? !options.projectKey;
    const selected = useBalanced
      ? selectBalancedEpisodes(allCandidates, maxEpisodes)
      : allCandidates.slice(0, maxEpisodes);

    // Stage 1: Cache lookup + controlled batch LLM annotation
    const cachedMap = refresh
      ? new Map<string, InteractionVerdict>()
      : this.store.getInteractionVerdicts(
          selected.map((e) => e.episodeId),
          promptVersion,
        );

    const toAnnotate: InteractionEpisode[] = [];
    const verdictById = new Map<string, InteractionVerdict>();
    for (const ep of selected) {
      const hit = cachedMap.get(ep.episodeId);
      if (hit) verdictById.set(ep.episodeId, hit);
      else toAnnotate.push(ep);
    }

    const cacheHits = verdictById.size;
    let newlyAnnotated = 0;
    let batchesRun = 0;

    if (!dryRun && toAnnotate.length > 0) {
      if (!this.annotator) {
        throw new Error(
          "No LLM annotator configured for uncached episodes. Set SMARTFLOW_LLM_* env vars, ~/.smartflow/config.json llm, or ~/.pi/agent/models.json.",
        );
      }

      const knownTopicSet = new Set(
        this.store.listKnownInteractionTopics(options.projectKey),
      );

      for (let i = 0; i < toAnnotate.length; i += batchSize) {
        const chunk = toAnnotate.slice(i, i + batchSize);
        const batchVerdicts = await this.annotator.annotateBatch({
          episodes: chunk,
          knownTopics: [...knownTopicSet],
          promptVersion,
        });
        batchesRun++;
        if (batchVerdicts.length > 0) {
          this.store.saveInteractionVerdicts(batchVerdicts);
          for (const v of batchVerdicts) {
            verdictById.set(v.episodeId, v);
            if (
              v.category !== "one_off" &&
              v.category !== "chatter" &&
              v.canonicalTopic
            ) {
              knownTopicSet.add(v.canonicalTopic);
            }
          }
          newlyAnnotated += batchVerdicts.length;
        }
      }
    }

    const verdicts = selected
      .map((ep) => verdictById.get(ep.episodeId))
      .filter((v): v is InteractionVerdict => v != null);

    // Stage 2: Deterministic Cross-Session Clustering
    const report = clusterInteractionVerdicts(verdicts, minConfidence);

    return {
      durationMs: Date.now() - start,
      promptVersion,
      modelId: this.annotator?.modelId ?? "(cache-only)",
      dryRun,
      scannedSessions: sessionsData.length,
      totalCandidateEpisodes: allCandidates.length,
      selectedEpisodes: selected.length,
      cacheHits,
      newlyAnnotated,
      batchesRun,
      episodes: selected,
      verdicts,
      report,
    };
  }
}
