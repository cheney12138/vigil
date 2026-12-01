/**
 * 用例 · 30天全广度均衡采样 + 现有资产增量去重 + 三层横向合成
 */
import {
  clusterInteractionVerdicts,
  extractInteractionEpisodes,
  summarizeInteractionCoverage,
  type DistillReport,
  type InteractionCoverageSummary,
} from "../../domain/interaction.js";
import {
  renderValidationReportMarkdown,
  type AssetSynthesisResult,
  type ExistingAssetsSnapshot,
} from "../../domain/synthesize.js";
import type {
  AssetSynthesizer,
  ExistingAssetsReader,
} from "../port/driven/AssetSynthesizer.js";
import {
  INTERACTION_PROMPT_VERSION,
  type LlmAnnotator,
} from "../port/driven/LlmAnnotator.js";
import type { TraceStore } from "../port/driven/TraceStore.js";
import {
  DistillInteractions,
  type DistillInteractionsResult,
} from "./DistillInteractions.js";

export interface SynthesizeAssetsOptions {
  days?: number | null;
  maxEpisodes?: number;
  minConfidence?: number;
  refresh?: boolean;
  promptVersion?: string;
  now?: number;
}

export interface SynthesizeAssetsResult {
  durationMs: number;
  distill: DistillInteractionsResult;
  allCachedVerdictCount: number;
  fullDistillReport: DistillReport;
  coverage: InteractionCoverageSummary;
  existingAssets: ExistingAssetsSnapshot;
  synthesis: AssetSynthesisResult;
  markdown: string;
}

export class SynthesizeAssets {
  constructor(
    private readonly store: TraceStore,
    private readonly annotator: LlmAnnotator,
    private readonly synthesizer: AssetSynthesizer,
    private readonly assetsReader: ExistingAssetsReader,
  ) {}

  async execute(
    options: SynthesizeAssetsOptions = {},
  ): Promise<SynthesizeAssetsResult> {
    const start = Date.now();
    const now = options.now ?? start;
    const days = options.days === undefined ? 30 : options.days;
    const sinceMs =
      days != null && days > 0 ? now - days * 86_400_000 : undefined;
    const maxEpisodes = options.maxEpisodes ?? 240;
    const minConfidence = options.minConfidence ?? 0.72;
    const promptVersion = options.promptVersion ?? INTERACTION_PROMPT_VERSION;

    // Step 1: Balanced sampling + Stage 1 cache-backed annotation up to maxEpisodes
    const distillUc = new DistillInteractions(this.store, this.annotator);
    const distill = await distillUc.execute({
      days,
      maxEpisodes,
      balanced: true,
      minConfidence,
      refresh: options.refresh,
      promptVersion,
      now,
    });

    // Step 2: Load ALL cached verdicts of this promptVersion in the time window
    const allVerdicts = this.store.listAllInteractionVerdicts({
      promptVersion,
      sinceMs,
    });
    const fullDistillReport = clusterInteractionVerdicts(allVerdicts, minConfidence);

    // Stage 0 full coverage across all sessions in window
    const sessionsData = this.store.listSessionsWithData({ sinceMs });
    const allEpisodes = extractInteractionEpisodes(sessionsData, {
      sinceMs,
      onlyTagged: true,
    });
    const coverage = summarizeInteractionCoverage(
      allEpisodes,
      new Set(allVerdicts.map((v) => v.episodeId)),
    );

    // Step 3: Read-only snapshot of existing AGENTS.md & Skills
    const projectCwds = this.store.listProjectCwds();
    const existingAssets = this.assetsReader.loadSnapshot(projectCwds);

    // Step 4: Meta-synthesize across all 3 tiers with incremental dedup
    const synthesis = await this.synthesizer.synthesize({
      verdicts: allVerdicts,
      existingAssets,
    });

    const markdown = renderValidationReportMarkdown({
      days,
      maxEpisodes,
      promptVersion,
      coverage,
      distillReport: fullDistillReport,
      existingAssets,
      synthesis,
    });

    return {
      durationMs: Date.now() - start,
      distill,
      allCachedVerdictCount: allVerdicts.length,
      fullDistillReport,
      coverage,
      existingAssets,
      synthesis,
      markdown,
    };
  }
}
