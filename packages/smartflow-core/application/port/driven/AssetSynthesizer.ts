/**
 * Driven Port · 三层横向合成器 & 现有资产只读快照读取器
 */
import type { InteractionVerdict } from "../../../domain/interaction.js";
import type {
  AssetSynthesisResult,
  ExistingAssetsSnapshot,
} from "../../../domain/synthesize.js";

export interface SynthesizeAssetsInput {
  verdicts: readonly InteractionVerdict[];
  existingAssets: ExistingAssetsSnapshot;
}

export interface AssetSynthesizer {
  readonly modelId: string;
  synthesize(input: SynthesizeAssetsInput): Promise<AssetSynthesisResult>;
}

export interface ExistingAssetsReader {
  loadSnapshot(
    projectCwds: ReadonlyArray<{ projectKey: string; cwd: string }>,
  ): ExistingAssetsSnapshot;
}
