/**
 * Vigil 单项目深度复盘（Project Deep Retrospective）纯领域类型契约。
 *
 * 严格纯领域内核：零 Node I/O、零 adapters/app 引用、零 LLM SDK、零系统时钟。
 */

import type { AssetExportKind } from '../types.js';

export type RetrospectiveItemCategory =
  | 'troubleshooting_playbook'
  | 'engineering_redline'
  | 'executable_skill'
  | 'hard_guard';

export type RetrospectiveItemStatus = 'pending' | 'adopted' | 'dismissed';

export interface RetrospectiveProjectSummary {
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly sessionCount: number;
  readonly turnCount: number;
  readonly debugEpisodeCount: number;
  readonly correctionCount: number;
  readonly hotspotFiles: readonly string[];
  readonly lastActiveAt: number;
  readonly lastRetrospectiveAt?: number;
  readonly pendingItemCount: number;
  readonly adoptedItemCount: number;
  readonly hasNewActivitySinceLastRun: boolean;
  readonly isGitRepo: boolean;
}

export interface DossierDebugEpisode {
  readonly episodeId: string;
  readonly kind: 'user_bug_fix' | 'exec_workaround' | 'exec_code_fix';
  readonly sessionId: string;
  readonly agent: string;
  readonly date: string;
  readonly recurrenceSessions: number;
  readonly failureCount: number;
  readonly symptom: string;
  readonly failingCommand?: string;
  readonly errorSignature?: string;
  readonly workaroundOrVerifyCommand?: string;
  readonly touchedFiles: readonly string[];
  readonly resolutionSummary: string;
}

export interface DossierCorrectionEpisode {
  readonly episodeId: string;
  readonly sessionId: string;
  readonly agent: string;
  readonly date: string;
  readonly recurrenceSessions: number;
  readonly prevAssistantSummary: string;
  readonly userCorrection: string;
  readonly touchedFiles: readonly string[];
  readonly followupActionSummary?: string;
}

export interface DossierHotspotFile {
  readonly relativePath: string;
  readonly editSessions: number;
  readonly editCount: number;
  readonly errorAssociatedSessions: number;
}

export interface DossierCommandRecipe {
  readonly recipeId: string;
  readonly command: string;
  readonly sessionCount: number;
  readonly runCount: number;
  readonly failedCount: number;
  readonly isVerification: boolean;
  readonly hasNonTrivialFlagsOrEnv: boolean;
}

export interface DossierExistingRuleDoc {
  readonly sourceLabel: string;
  readonly filePath: string;
  readonly excerpt: string;
}

export interface DossierExistingGuard {
  readonly id: string;
  readonly kind: 'commandGuard' | 'codeRule';
  readonly scope: 'global' | 'private_project' | 'repo';
  readonly action: 'deny' | 'confirm';
  readonly pattern: string;
  readonly files?: readonly string[];
  readonly reason: string;
}

export interface ProjectCausalDossier {
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly generatedAt: number;
  readonly stats: {
    readonly sessionCount: number;
    readonly turnCount: number;
    readonly totalExecErrors: number;
    readonly totalCorrections: number;
    readonly agentsBreakdown: Readonly<Record<string, number>>;
  };
  readonly debugEpisodes: readonly DossierDebugEpisode[];
  readonly correctionEpisodes: readonly DossierCorrectionEpisode[];
  readonly hotspotFiles: readonly DossierHotspotFile[];
  readonly commandRecipes: readonly DossierCommandRecipe[];
  readonly existingRuleDocs: readonly DossierExistingRuleDoc[];
  readonly existingGuards?: readonly DossierExistingGuard[];
  readonly observedCommandCorpus: readonly string[];
}

export interface RetrospectiveEvidenceRef {
  readonly episodeId: string;
  readonly date: string;
  readonly summary: string;
}

export interface RetrospectiveDeliverableItem {
  readonly itemId: string;
  readonly category: RetrospectiveItemCategory;
  readonly exportKind: AssetExportKind;
  readonly title: string;
  readonly problemStatement: string;
  readonly rootCause: string;
  readonly solutionBody: string;
  readonly antiPattern?: string;
  readonly affectedFiles: readonly string[];
  readonly impactSummary: string;
  readonly confidence: number;
  readonly evidenceRefs: readonly RetrospectiveEvidenceRef[];
  readonly skillSteps?: readonly string[];
  readonly skillTriggerHint?: string;
  readonly guardKind?: 'commandGuard' | 'codeRule';
  readonly guardAction?: 'deny' | 'confirm';
  readonly guardPattern?: string;
  readonly guardFiles?: readonly string[];
  readonly blockedExample?: string;
  readonly allowedExample?: string;
  readonly status: RetrospectiveItemStatus;
  readonly adoptedAssetId?: string;
  readonly adoptedTargetPath?: string;
  readonly decidedAt?: number;
}

export interface ViolatedExistingRuleNote {
  readonly ruleExcerpt: string;
  readonly sourceFile: string;
  readonly violationSummary: string;
  readonly suggestion: string;
}

export interface ProjectRetrospectiveReport {
  readonly reportId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly generatedAt: number;
  readonly modelId: string;
  readonly dossierStats: {
    readonly sessionCount: number;
    readonly turnCount: number;
    readonly debugEpisodeCount: number;
    readonly correctionEpisodeCount: number;
    readonly hotspotFileCount: number;
  };
  readonly executiveSummary: string;
  readonly recurringThemes: readonly string[];
  readonly items: readonly RetrospectiveDeliverableItem[];
  readonly violatedExistingRules: readonly ViolatedExistingRuleNote[];
  readonly filteredHallucinationCount: number;
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
}

export interface ProjectRetrospectiveSnapshot {
  readonly projects: readonly RetrospectiveProjectSummary[];
  readonly reportsByProjectKey: Readonly<Record<string, ProjectRetrospectiveReport>>;
  readonly runningProjectKey?: string;
  readonly lastError?: string;
  readonly updatedAt: number;
}
