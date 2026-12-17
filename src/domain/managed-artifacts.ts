import type { ManagedAgentSourceId } from './types.js';

// ============================================================================
// Managed Artifacts Pure Domain Model (Zero Node I/O)
// ============================================================================

export type ManagedArtifactCategory =
  | 'hook'
  | 'efficiency_fence'
  | 'handbook_skill'
  | 'handbook_rule'
  | 'policy_guard'
  | 'launch_agent'
  | 'context_policy'
  | 'legacy_rule';

export type ManagedArtifactScope = 'global' | 'project';

export type ManagedArtifactStatus = 'active' | 'legacy' | 'missing';

export type ArtifactEffectivenessStatus =
  | 'effective'
  | 'violated'
  | 'high_noise'
  | 'dormant'
  | 'observing';

export type ArtifactEffectivenessSuggestedAction =
  | 'upgrade_l3'
  | 'narrow_or_remove'
  | 'uninstall_dormant';

export interface ArtifactEffectivenessReport {
  readonly status: ArtifactEffectivenessStatus;
  readonly badgeLabel: string;
  readonly detail: string;
  readonly suggestedAction?: ArtifactEffectivenessSuggestedAction;
  readonly activeDays: number;
  readonly beforeRecurrenceCount?: number;
  readonly afterRecurrenceCount?: number;
  readonly recurrenceDeltaRatio?: number;
  readonly skillInvocationCount?: number;
  readonly estimatedSavedSeconds?: number;
  readonly denyCount?: number;
  readonly confirmCount?: number;
  readonly overrideAllowCount?: number;
  readonly precisionRate?: number;
  readonly lastHitAt?: number;
}

export interface ManagedArtifactItem {
  readonly id: string;
  readonly category: ManagedArtifactCategory;
  readonly scope: ManagedArtifactScope;
  readonly sourceId?: ManagedAgentSourceId;
  readonly assetId?: string;
  readonly title: string;
  readonly description: string;
  readonly origin: string;
  readonly targetPath: string;
  readonly displayPath: string;
  readonly status: ManagedArtifactStatus;
  readonly removable: boolean;
  readonly projectName?: string;
  readonly projectCwd?: string;
  readonly lineCount?: number;
  readonly estimatedTokens?: number;
  readonly preview?: string;
  readonly updatedAt?: number;
  readonly effectiveness?: ArtifactEffectivenessReport;
}

export interface ManagedArtifactsSummary {
  readonly activeCount: number;
  readonly legacyCount: number;
  readonly hookCount: number;
  readonly fenceCount: number;
  readonly handbookRuleCount: number;
  readonly policyGuardCount: number;
  readonly totalEstimatedTokens: number;
  readonly effectiveCount?: number;
  readonly attentionCount?: number;
}

export interface ManagedArtifactsSnapshot {
  readonly scannedAt: number;
  readonly vigilRoot: string;
  readonly handbookDir: string;
  readonly items: readonly ManagedArtifactItem[];
  readonly summary: ManagedArtifactsSummary;
}

export type ArtifactUninstallMode = 'external_only' | 'purge_local_data';

export interface ArtifactUninstallResult {
  readonly ok: boolean;
  readonly mode?: ArtifactUninstallMode;
  readonly removedIds: readonly string[];
  readonly skippedIds: readonly string[];
  readonly backupDir?: string;
  readonly message: string;
}

export interface LegacyMigrationResult {
  readonly ok: boolean;
  readonly migratedFenceCount: number;
  readonly migratedRuleCount: number;
  readonly cleanedFiles: readonly string[];
  readonly backupDir?: string;
  readonly message: string;
}

/**
 * 将任意项目目录名规范化为仅含 `[a-z0-9-]` 的短 slug 基础段（最长 32 字符，空则回退 `'project'`）。
 */
export function sanitizeProjectSlugBase(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (normalized.length === 0) {
    return 'project';
  }
  const sliced = normalized.slice(0, 32).replace(/-+$/gu, '');
  return sliced.length > 0 ? sliced : 'project';
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

/**
 * 粗略估算 Markdown 文本的 Token 占用：中文字符按 1.5、其他字符按 0.28，向上取整，空文本返回 0。
 */
export function estimateMarkdownTokens(text: string): number {
  if (text.trim().length === 0) {
    return 0;
  }
  let score = 0;
  for (const ch of text) {
    score += CJK_CHAR_RE.test(ch) ? 1.5 : 0.28;
  }
  return Math.ceil(score);
}
