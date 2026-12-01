/**
 * Driven Port · 受控语义标注器（Stage 1 Fast LLM）
 */
import type { InteractionEpisode, InteractionVerdict } from "../../../domain/interaction.js";

export const INTERACTION_PROMPT_VERSION = "v0.3.0";

export interface AnnotateBatchInput {
  episodes: readonly InteractionEpisode[];
  knownTopics: readonly string[];
  promptVersion: string;
}

export interface LlmAnnotator {
  readonly modelId: string;
  annotateBatch(input: AnnotateBatchInput): Promise<InteractionVerdict[]>;
}
