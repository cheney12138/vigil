import type {
  ArtifactUninstallMode,
  ArtifactUninstallResult,
  LegacyMigrationResult,
  ManagedArtifactCategory,
  ManagedArtifactsSnapshot,
} from '../domain/types.js';

export type HandbookRuleScope = 'global' | 'project';

export type HandbookRuleTopic = 'boundary' | 'trap' | 'workflow' | 'context';

export interface HandbookRuleInput {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly scope: HandbookRuleScope;
  readonly topic: HandbookRuleTopic;
  readonly origin: string;
  readonly evidence?: string;
  readonly projectName?: string;
  readonly projectCwd?: string;
  readonly createdAt?: number;
}

export interface StoredHandbookRule {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly scope: HandbookRuleScope;
  readonly topic: HandbookRuleTopic;
  readonly origin: string;
  readonly evidence?: string;
  readonly projectName?: string;
  readonly projectCwd?: string;
  readonly projectSlug?: string;
  readonly filePath: string;
  readonly displayPath: string;
  readonly createdAt: number;
  readonly rawBlock: string;
}

export interface HandbookSkillLinkStatus {
  readonly hostId: string;
  readonly linkPath: string;
  readonly displayPath: string;
  readonly targetDir: string;
  readonly linked: boolean;
}

/**
 * Outbound Port: Vigil 托管开发手册单一真源（标准 Skill 形态：~/.vigil/handbook/SKILL.md + rules/ + projects/）。
 */
export interface HandbookStorePort {
  upsertRule(input: HandbookRuleInput): Promise<StoredHandbookRule>;
  removeRule(ruleId: string): Promise<{ readonly removed: boolean; readonly filePath?: string }>;
  listRules(): Promise<readonly StoredHandbookRule[]>;
  rebuildSkillIndex(): Promise<{ readonly skillPath: string; readonly ruleCount: number }>;
  syncSkillSymlinks(): Promise<readonly HandbookSkillLinkStatus[]>;
  removeAllSkillSymlinks(): Promise<readonly string[]>;
  inspectSkillSymlinks(): Promise<readonly HandbookSkillLinkStatus[]>;
  buildProjectHintSync(cwd: string): string | undefined;
}

/**
 * Outbound Port: Vigil 统一托管产出物扫描对账、无损迁移与三级无痕卸载控制面。
 */
export interface ManagedArtifactRegistryPort {
  inspectSnapshot(): Promise<ManagedArtifactsSnapshot>;
  recordExternalArtifact(entry: {
    readonly id: string;
    readonly category: ManagedArtifactCategory;
    readonly targetPath: string;
    readonly origin: string;
    readonly projectName?: string;
    readonly projectCwd?: string;
    readonly preExisted?: boolean;
    readonly preExistingState?: Readonly<Record<string, unknown>>;
  }): Promise<void>;
  uninstallById(artifactId: string): Promise<ArtifactUninstallResult>;
  uninstallByCategory(category: ManagedArtifactCategory): Promise<ArtifactUninstallResult>;
  uninstallAll(mode: ArtifactUninstallMode): Promise<ArtifactUninstallResult>;
  migrateLegacyArtifacts(): Promise<LegacyMigrationResult>;
}
