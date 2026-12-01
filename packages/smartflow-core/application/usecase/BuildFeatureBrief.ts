/**
 * 用例 · 需求开发对齐手册编译器（Stage 0 → Stage 1 缓存/标注 → Stage 2 聚类 → BRIEF.md 编译）
 */
import { compileFeatureBrief, type FeatureBrief } from "../../domain/brief.js";
import type { LlmAnnotator } from "../port/driven/LlmAnnotator.js";
import type { TraceStore } from "../port/driven/TraceStore.js";
import {
  DistillInteractions,
  type DistillInteractionsResult,
} from "./DistillInteractions.js";

export interface BuildFeatureBriefOptions {
  projectKey?: string;
  feature?: string;
  days?: number | null;
  maxEpisodes?: number;
  minConfidence?: number;
  includeRepoRules?: boolean;
  refresh?: boolean;
  dryRun?: boolean;
  now?: number;
}

export interface BuildFeatureBriefResult {
  distill: DistillInteractionsResult;
  brief: FeatureBrief;
}

export class BuildFeatureBrief {
  constructor(
    private readonly store: TraceStore,
    private readonly annotator?: LlmAnnotator,
  ) {}

  async execute(
    options: BuildFeatureBriefOptions = {},
  ): Promise<BuildFeatureBriefResult> {
    const now = options.now ?? Date.now();
    const days = options.days === undefined ? 14 : options.days;

    const distillUc = new DistillInteractions(this.store, this.annotator);
    const distill = await distillUc.execute({
      projectKey: options.projectKey,
      days,
      maxEpisodes: options.maxEpisodes ?? 60,
      minConfidence: options.minConfidence ?? 0.72,
      refresh: options.refresh,
      dryRun: options.dryRun,
      now,
    });

    const brief = compileFeatureBrief({
      projectKey: options.projectKey,
      featureFilter: options.feature,
      days,
      generatedAt: now,
      clusters: distill.report.clusters,
      episodes: distill.episodes,
      includeRepoRules: options.includeRepoRules ?? true,
    });

    return { distill, brief };
  }
}
