/**
 * AgentPulse pure domain kernel.
 *
 * Everything exported here is deterministic and side-effect free: no Node I/O,
 * no adapters, no clocks, no LLMs. Feeds on `FactEvent[]` and emits Layer 2
 * projections plus the Layer 3 verification guardrails.
 */

export * from './types.js';
export * from './external-task.js';
export {
  classifyAction,
  hasHardCompileOrSyntaxError,
  isSandboxBlockedFailure,
  normalizeErrorFingerprint,
} from './action-classifier.js';
export {
  analyzeCodeEdit,
  computeLineDelta,
  extractSymbolsFromCode,
  extractVerificationSummary,
  isNoiseFilePath,
  isVerificationOutputFeature,
} from './code-change-analyzer.js';
export type { CodeEditAnalysis } from './code-change-analyzer.js';
export { LifecycleFSM } from './lifecycle-fsm.js';
export { EpisodeProjector } from './episode-projector.js';
export { buildTurnProjections, computeTurnContentHash } from './turn-projector.js';
export type { TurnContentHashInput } from './turn-projector.js';
export { cleanPromptText, extractWorkerRoleTitle } from './prompt-cleaner.js';
export {
  buildWorkspaceSummaries,
  buildNotchPillState,
  reconcileWaveWithCheckpoint,
} from './work-wave.js';
export type { WorkWaveOptions, WorkWaveSessionInput } from './work-wave.js';
export { buildSteeringGuidance } from './steering-guidance.js';
export type { SteeringGuidanceInput } from './steering-guidance.js';
export { AnomalyEngine, verifyAnnotation, DEFAULT_ANOMALY_THRESHOLDS } from './anomaly-engine.js';
export type { AnomalyThresholds } from './anomaly-engine.js';
export {
  classifyFilePath,
  isStructuredSyntaxCheckPath,
  toFileChangeCategory,
} from './file-classifier.js';
export type {
  FileClassification,
  FileRole,
  VerificationRequirement,
} from './file-classifier.js';
export {
  detectFileTechStack,
  detectVerifyCommandStacks,
  evaluateDeliveryReceipt,
  evaluateRuntimeGuardrails,
  extractExplicitPromptScopes,
  formatTechStackName,
  formatTechStackVerifyHint,
  isExemptDocOrConfigPath,
} from './quality-guard.js';
export type { DeliveryReceiptInput, RuntimeGuardrailInput } from './quality-guard.js';
export * from './git-reconciler.js';
export {
  buildStalledCommandDiagnosis,
  evaluateCommandSlo,
  extractCommandKey,
  formatCompactDuration,
} from './command-slo.js';
export type { StalledDiagnosisInput } from './command-slo.js';
export { reconcileWaveWithPolicy } from './policy-reconciler.js';
export {
  detectFileConflicts,
  buildFileConflictGuardrail,
  buildWaveHandoffSummary,
} from './conflict-and-handoff.js';
export type { ConflictParticipant } from './conflict-and-handoff.js';
export {
  evaluateStopAttribution,
} from './stop-attribution.js';
export type { StopAttributionInput } from './stop-attribution.js';
export {
  aggregateTurnTelemetry,
  buildWaveLiveTelemetry,
  evaluateWaveBudgetAlert,
  isClaude45Or46Model,
  lookupModelSpec,
  resolveEffectiveContextWindow,
} from './wave-telemetry.js';
export type { ModelSpec } from './wave-telemetry.js';
export * from './approval-brief.js';
export {
  DEFAULT_SESSION_HYGIENE_THRESHOLDS,
  evaluateSessionHygiene,
  extractSessionHygieneTelemetry,
  formatCompactBytes,
} from './session-hygiene.js';
export type {
  SessionHygieneCacheKeepaliveContext,
  SessionHygieneThresholds,
} from './session-hygiene.js';
export * from './cache-warmth.js';
export { SessionEngine } from './session-engine.js';
export {
  isHighImpactConfigPath,
  isTestFilePath,
  parseUnifiedDiffChanges,
  reconcileWaveWithSilentRisk,
  scanWaveSilentRisks,
} from './silent-risk-scanner.js';
export type { ParsedDiffLine } from './silent-risk-scanner.js';
export * from './headless-control.js';
export * from './pre-push-guard.js';
export * from './efficiency-guard.js';
export * from './immune-trace.js';
export * from './immune-shadow-evaluator.js';
export * from './checklist-ledger.js';
export * from './agent-topology.js';
export * from './subagent-reconciler.js';
export * from './context-ablation.js';
export * from './hygiene-session-audit.js';
export * from './flight-recorder.js';
export * from './context-policy.js';
export * from './semantic-test-audit.js';
export * from './contract-conflict-radar.js';
export * from './btw-context.js';
export * from './distillation/index.js';
