// ============================================================================
// DistillPolicyStore — 沉淀引擎 v2 策略、负样本记忆与精判缓存原子持久化
//
// 落盘路径：~/.agentpulse/distill-policy.json（权限 0o600，tmp + rename 原子写盘）
// 关键特性：
//   1. 首次文件不存在时探测 ~/.smartflow/trace.db 是否有旧数据：
//      若有则标记 previousEngineVersion = 1，待一次性幂等迁移扫描完成后持久化
//      engineVersion = 2 与 migrationCompletedAt，确保不重复触发。
//   2. 日预算按 YYYY-MM-DD 自动跨天归零。
//   3. 跨版本持久保留用户忽略负样本（dismissedMemories）、一键捞回指纹
//      （rescuedFingerprints）、灵动岛关闭微条（dismissedLivePromptIds）及
//      语义精判缓存（semanticVerdictCache）。
// ============================================================================

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_DISTILL_POLICY_CONFIG,
  normalizeDistillPolicyConfig,
} from '../../domain/distillation/types.js';
import type {
  AtomDetectorId,
  AtomTargetLayer,
  DismissedNegativeMemory,
  DistillIdleBudgetStatus,
  DistillPolicyConfig,
  SemanticVerdictInput,
} from '../../domain/types.js';

export interface CachedSemanticVerdictEntry extends SemanticVerdictInput {
  readonly judgedAt: number;
}

export interface PersistedDistillState {
  readonly policy: DistillPolicyConfig;
  readonly previousEngineVersion?: number;
  readonly migrationCompletedAt?: number;
  readonly migrationNoticeDismissed: boolean;
  readonly migrationFilteredCount: number;
  readonly migrationPreservedActiveCount: number;
  readonly manualDefaultMigrated?: boolean;
  readonly manualDefaultMigratedNotice?: boolean;
  readonly idleBudgetExplicitlyEnabled?: boolean;
  readonly workflowSkillDefaultMigrated?: boolean;
  readonly workflowSkillDefaultDisabledMigrated?: boolean;
  readonly lastSemanticRunModel?: string;
  readonly rescuedFingerprints: readonly string[];
  readonly dismissedMemories: readonly DismissedNegativeMemory[];
  readonly dismissedLivePromptIds: readonly string[];
  readonly dismissedLegacyAuditKeys: readonly string[];
  readonly seenCandidateIds: readonly string[];
  readonly idleBudget: {
    readonly dateKey: string;
    readonly usedToday: number;
  };
  readonly semanticVerdictCache: Readonly<Record<string, CachedSemanticVerdictEntry>>;
}

export interface DistillPolicyStoreOptions {
  readonly filePath?: string;
  readonly homeDir?: string;
  readonly traceDbPath?: string;
  readonly now?: () => number;
}

const MAX_DISMISSED_MEMORIES = 500;
const MAX_SEMANTIC_VERDICT_CACHE = 500;
const MAX_RESCUED_FINGERPRINTS = 300;
const MAX_DISMISSED_PROMPTS = 300;
const MAX_DISMISSED_LEGACY_AUDIT_KEYS = 300;
const MAX_SEEN_CANDIDATE_IDS = 500;

const VALID_DETECTOR_IDS: ReadonlySet<string> = new Set<AtomDetectorId>([
  'approval_reject_exact',
  'wave_rollback_context',
  'real_env_trap',
  'l1_violation_upgrade',
  'semantic_correction',
  'workflow_skill',
]);

const VALID_DISMISS_REASONS: ReadonlySet<DismissedNegativeMemory['reason']> = new Set([
  'one_off',
  'too_broad',
  'low_value',
  'covered',
  'other',
]);

export function formatLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeFpKey(fp: string): string {
  return fp.trim().toLowerCase().replace(/\s+/gu, ' ');
}

function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, mode);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function hasLegacyTraceData(traceDbPath: string): boolean {
  if (!existsSync(traceDbPath)) {
    return false;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(traceDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1500; PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;');
    } catch {
      // Ignore pragma errors
    }
    const tables = ['assets', 'interaction_verdicts', 'signals', 'live_correction_events'];
    for (const tableName of tables) {
      const exists = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
        .get(tableName) as { readonly name?: unknown } | undefined;
      if (exists?.name !== tableName) {
        continue;
      }
      const row = db.prepare(`SELECT 1 AS ok FROM ${tableName} LIMIT 1`).get() as
        | { readonly ok?: unknown }
        | undefined;
      if (row?.ok === 1) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

function parseDismissedMemories(raw: unknown): DismissedNegativeMemory[] {
  if (!Array.isArray(raw)) return [];
  const out: DismissedNegativeMemory[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const fingerprint = asNonEmptyString(item.fingerprint);
    if (fingerprint === undefined) continue;
    const rawReason = asNonEmptyString(item.reason) as DismissedNegativeMemory['reason'] | undefined;
    const reason: DismissedNegativeMemory['reason'] =
      rawReason !== undefined && VALID_DISMISS_REASONS.has(rawReason) ? rawReason : 'other';
    const rawDetector = asNonEmptyString(item.detectorId);
    const detectorId =
      rawDetector !== undefined && VALID_DETECTOR_IDS.has(rawDetector)
        ? (rawDetector as AtomDetectorId)
        : undefined;
    const summary = asNonEmptyString(item.summary);
    const dismissedAt = asNonNegativeInt(item.dismissedAt, 0);
    out.push({
      fingerprint,
      ...(detectorId === undefined ? {} : { detectorId }),
      reason,
      ...(summary === undefined ? {} : { summary }),
      dismissedAt,
    });
  }
  return out.slice(-MAX_DISMISSED_MEMORIES);
}

function parseStringList(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const s = asNonEmptyString(item);
    if (s === undefined || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out.slice(-maxLen);
}

function parseSemanticVerdictCache(
  raw: unknown,
): Record<string, CachedSemanticVerdictEntry> {
  if (!isRecord(raw)) return {};
  const out: Record<string, CachedSemanticVerdictEntry> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!key.trim() || !isRecord(val)) continue;
    if (typeof val.reusable !== 'boolean') continue;
    const confidence =
      typeof val.confidence === 'number' && Number.isFinite(val.confidence)
        ? Math.max(0, Math.min(1, val.confidence))
        : 0;
    const suggestedLayer: AtomTargetLayer =
      val.suggestedLayer === 'L3' ? 'L3' : 'L1';
    const normalizedTitle = asNonEmptyString(val.normalizedTitle);
    const normalizedConstraint = asNonEmptyString(val.normalizedConstraint);
    const rationale = asNonEmptyString(val.rationale) ?? '';
    if (normalizedTitle === undefined || normalizedConstraint === undefined) {
      continue;
    }
    const modelId = asNonEmptyString(val.modelId) ?? asNonEmptyString(val.model);
    const judgedAt = asNonNegativeInt(val.judgedAt, 0);
    out[key] = {
      reusable: val.reusable,
      confidence,
      suggestedLayer,
      normalizedTitle,
      normalizedConstraint,
      rationale,
      ...(modelId === undefined ? {} : { modelId }),
      judgedAt,
    };
  }
  return out;
}

export class DistillPolicyStore {
  readonly filePath: string;
  private readonly now: () => number;
  private readonly traceDbPath: string;
  private readonly isTestRuntimeWithoutIsolation: boolean;
  private state: PersistedDistillState;

  constructor(options?: DistillPolicyStoreOptions) {
    const resolvedHome = options?.homeDir ?? homedir();
    this.filePath =
      options?.filePath ?? join(resolvedHome, '.agentpulse', 'distill-policy.json');
    this.traceDbPath =
      options?.traceDbPath ?? join(resolvedHome, '.smartflow', 'trace.db');
    this.now = options?.now ?? (() => Date.now());
    this.isTestRuntimeWithoutIsolation =
      options?.filePath === undefined &&
      options?.homeDir === undefined &&
      options?.traceDbPath === undefined &&
      (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test');
    const loaded = this.loadOrInitState();
    this.state = loaded.state;
    if (loaded.shouldPersist) {
      this.persist();
    }
  }

  private loadOrInitState(): {
    readonly state: PersistedDistillState;
    readonly shouldPersist: boolean;
  } {
    const today = formatLocalDateKey(this.now());

    if (!this.isTestRuntimeWithoutIsolation && existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
        if (isRecord(parsed)) {
          let policy = normalizeDistillPolicyConfig(
            isRecord(parsed.policy)
              ? (parsed.policy as Partial<DistillPolicyConfig>)
              : undefined,
          );
          const alreadyManualMigrated = parsed.manualDefaultMigrated === true;
          const alreadyWorkflowSkillDisabledMigrated =
            parsed.workflowSkillDefaultDisabledMigrated === true;
          const rawExplicitFlag =
            typeof parsed.idleBudgetExplicitlyEnabled === 'boolean'
              ? parsed.idleBudgetExplicitlyEnabled
              : undefined;
          let manualDefaultMigratedNotice = parsed.manualDefaultMigratedNotice === true;
          let shouldPersist = false;
          if (!alreadyManualMigrated || rawExplicitFlag === false) {
            if (policy.idleSemanticBudgetPerDay > 0) {
              policy = {
                ...policy,
                idleSemanticBudgetPerDay: 0,
              };
              manualDefaultMigratedNotice = !alreadyManualMigrated;
            } else {
              manualDefaultMigratedNotice = false;
            }
            shouldPersist = true;
          }
          const idleBudgetExplicitlyEnabled =
            rawExplicitFlag ?? (alreadyManualMigrated && policy.idleSemanticBudgetPerDay > 0);
          if (!alreadyWorkflowSkillDisabledMigrated) {
            policy = {
              ...policy,
              autoL2ScriptsEnabled: false,
              enabledDetectors: {
                ...policy.enabledDetectors,
                workflow_skill: false,
              },
            };
            shouldPersist = true;
          }
          const lastSemanticRunModel = asNonEmptyString(parsed.lastSemanticRunModel);
          const previousEngineVersion =
            typeof parsed.previousEngineVersion === 'number' &&
            Number.isFinite(parsed.previousEngineVersion)
              ? Math.floor(parsed.previousEngineVersion)
              : undefined;
          const migrationCompletedAt =
            typeof parsed.migrationCompletedAt === 'number' &&
            Number.isFinite(parsed.migrationCompletedAt)
              ? Math.floor(parsed.migrationCompletedAt)
              : undefined;
          const rawBudget = isRecord(parsed.idleBudget) ? parsed.idleBudget : undefined;
          const budgetDate = asNonEmptyString(rawBudget?.dateKey) ?? today;
          const budgetUsed =
            budgetDate === today ? asNonNegativeInt(rawBudget?.usedToday, 0) : 0;

          return {
            state: {
              policy,
              ...(previousEngineVersion === undefined ? {} : { previousEngineVersion }),
              ...(migrationCompletedAt === undefined ? {} : { migrationCompletedAt }),
              migrationNoticeDismissed: parsed.migrationNoticeDismissed === true,
              migrationFilteredCount: asNonNegativeInt(parsed.migrationFilteredCount, 0),
              migrationPreservedActiveCount: asNonNegativeInt(
                parsed.migrationPreservedActiveCount,
                0,
              ),
              manualDefaultMigrated: true,
              manualDefaultMigratedNotice,
              idleBudgetExplicitlyEnabled,
              ...(parsed.workflowSkillDefaultMigrated === true
                ? { workflowSkillDefaultMigrated: true }
                : {}),
              workflowSkillDefaultDisabledMigrated: true,
              ...(lastSemanticRunModel === undefined ? {} : { lastSemanticRunModel }),
              rescuedFingerprints: parseStringList(
                parsed.rescuedFingerprints,
                MAX_RESCUED_FINGERPRINTS,
              ),
              dismissedMemories: parseDismissedMemories(parsed.dismissedMemories),
              dismissedLivePromptIds: parseStringList(
                parsed.dismissedLivePromptIds,
                MAX_DISMISSED_PROMPTS,
              ),
              dismissedLegacyAuditKeys: parseStringList(
                parsed.dismissedLegacyAuditKeys,
                MAX_DISMISSED_LEGACY_AUDIT_KEYS,
              ),
              seenCandidateIds: parseStringList(
                parsed.seenCandidateIds,
                MAX_SEEN_CANDIDATE_IDS,
              ),
              idleBudget: {
                dateKey: today,
                usedToday: budgetUsed,
              },
              semanticVerdictCache: parseSemanticVerdictCache(parsed.semanticVerdictCache),
            },
            shouldPersist,
          };
        }
      } catch {
        // Malformed file falls back safely without losing stability
      }
    }

    const legacyDetected =
      !this.isTestRuntimeWithoutIsolation && hasLegacyTraceData(this.traceDbPath);

    return {
      state: {
        policy: { ...DEFAULT_DISTILL_POLICY_CONFIG },
        ...(legacyDetected ? { previousEngineVersion: 1 } : {}),
        migrationNoticeDismissed: false,
        migrationFilteredCount: 0,
        migrationPreservedActiveCount: 0,
        manualDefaultMigrated: true,
        manualDefaultMigratedNotice: false,
        idleBudgetExplicitlyEnabled: false,
        workflowSkillDefaultDisabledMigrated: true,
        rescuedFingerprints: [],
        dismissedMemories: [],
        dismissedLivePromptIds: [],
        dismissedLegacyAuditKeys: [],
        seenCandidateIds: [],
        idleBudget: {
          dateKey: today,
          usedToday: 0,
        },
        semanticVerdictCache: {},
      },
      shouldPersist: false,
    };
  }

  private persist(): void {
    if (this.isTestRuntimeWithoutIsolation) {
      return;
    }
    atomicWriteFile(this.filePath, JSON.stringify(this.state, null, 2), 0o600);
  }

  getState(): PersistedDistillState {
    return this.state;
  }

  getPolicy(): DistillPolicyConfig {
    return this.state.policy;
  }

  updatePolicy(patch: Partial<DistillPolicyConfig>): DistillPolicyConfig {
    const patchWorkflowDetector = patch.enabledDetectors?.workflow_skill;
    const patchAutoL2 = patch.autoL2ScriptsEnabled;
    const syncedAutoL2 =
      patchAutoL2 !== undefined
        ? patchAutoL2
        : patchWorkflowDetector !== undefined
          ? patchWorkflowDetector
          : this.state.policy.autoL2ScriptsEnabled;
    const syncedWorkflowDetector =
      patchWorkflowDetector !== undefined
        ? patchWorkflowDetector
        : patchAutoL2 !== undefined
          ? patchAutoL2
          : this.state.policy.enabledDetectors.workflow_skill;

    const merged: Partial<DistillPolicyConfig> = {
      ...this.state.policy,
      ...patch,
      autoL2ScriptsEnabled: syncedAutoL2,
      enabledDetectors: {
        ...this.state.policy.enabledDetectors,
        ...(patch.enabledDetectors ?? {}),
        workflow_skill: syncedWorkflowDetector,
      },
    };
    const nextPolicy = normalizeDistillPolicyConfig(merged);
    const hasExplicitBudgetPatch = patch.idleSemanticBudgetPerDay !== undefined;
    const hasExplicitWorkflowPatch =
      patchWorkflowDetector !== undefined || patchAutoL2 !== undefined;
    this.state = {
      ...this.state,
      policy: nextPolicy,
      ...(hasExplicitBudgetPatch
        ? {
            manualDefaultMigrated: true,
            manualDefaultMigratedNotice: false,
            idleBudgetExplicitlyEnabled: nextPolicy.idleSemanticBudgetPerDay > 0,
          }
        : {}),
      ...(hasExplicitWorkflowPatch ? { workflowSkillDefaultDisabledMigrated: true } : {}),
    };
    this.persist();
    return nextPolicy;
  }

  needsV2MigrationScan(): boolean {
    return (
      this.state.previousEngineVersion !== undefined &&
      this.state.previousEngineVersion < 2 &&
      this.state.migrationCompletedAt === undefined
    );
  }

  markV2MigrationCompleted(stats: {
    readonly filteredCount: number;
    readonly preservedActiveCount: number;
  }): void {
    this.state = {
      ...this.state,
      policy: {
        ...this.state.policy,
        engineVersion: 2,
      },
      migrationCompletedAt: this.now(),
      migrationFilteredCount: Math.max(0, Math.floor(stats.filteredCount)),
      migrationPreservedActiveCount: Math.max(0, Math.floor(stats.preservedActiveCount)),
    };
    this.persist();
  }

  dismissMigrationNotice(): void {
    if (
      this.state.migrationNoticeDismissed &&
      this.state.manualDefaultMigratedNotice !== true
    ) {
      return;
    }
    this.state = {
      ...this.state,
      migrationNoticeDismissed: true,
      manualDefaultMigratedNotice: false,
    };
    this.persist();
  }

  getRescuedFingerprints(): ReadonlySet<string> {
    return new Set(this.state.rescuedFingerprints);
  }

  rescueFingerprint(fingerprint: string): boolean {
    const trimmed = fingerprint.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const normTarget = normalizeFpKey(trimmed);
    const nextDismissed = this.state.dismissedMemories.filter(
      (mem) => normalizeFpKey(mem.fingerprint) !== normTarget,
    );
    const nextRescued = this.state.rescuedFingerprints.includes(trimmed)
      ? [...this.state.rescuedFingerprints]
      : [...this.state.rescuedFingerprints, trimmed].slice(-MAX_RESCUED_FINGERPRINTS);

    this.state = {
      ...this.state,
      rescuedFingerprints: nextRescued,
      dismissedMemories: nextDismissed,
    };
    this.persist();
    return true;
  }

  unrescueFingerprint(fingerprint: string): void {
    const trimmed = fingerprint.trim();
    if (trimmed.length === 0) return;
    const normTarget = normalizeFpKey(trimmed);
    const nextRescued = this.state.rescuedFingerprints.filter(
      (fp) => fp !== trimmed && normalizeFpKey(fp) !== normTarget,
    );
    if (nextRescued.length === this.state.rescuedFingerprints.length) {
      return;
    }
    this.state = {
      ...this.state,
      rescuedFingerprints: nextRescued,
    };
    this.persist();
  }

  getDismissedMemories(): readonly DismissedNegativeMemory[] {
    return this.state.dismissedMemories;
  }

  recordDismissedMemory(entry: DismissedNegativeMemory): void {
    const fp = entry.fingerprint.trim();
    if (fp.length === 0) return;
    const normFp = normalizeFpKey(fp);

    const filtered = this.state.dismissedMemories.filter(
      (item) =>
        !(
          normalizeFpKey(item.fingerprint) === normFp &&
          (item.detectorId ?? undefined) === (entry.detectorId ?? undefined)
        ),
    );
    const nextDismissed = [...filtered, { ...entry, fingerprint: fp }].slice(
      -MAX_DISMISSED_MEMORIES,
    );
    const nextRescued = this.state.rescuedFingerprints.filter(
      (r) => normalizeFpKey(r) !== normFp,
    );

    this.state = {
      ...this.state,
      dismissedMemories: nextDismissed,
      rescuedFingerprints: nextRescued,
    };
    this.persist();
  }

  isLivePromptDismissed(promptId: string): boolean {
    return this.state.dismissedLivePromptIds.includes(promptId);
  }

  dismissLivePrompt(promptId: string): void {
    const trimmed = promptId.trim();
    if (trimmed.length === 0 || this.state.dismissedLivePromptIds.includes(trimmed)) {
      return;
    }
    this.state = {
      ...this.state,
      dismissedLivePromptIds: [
        ...this.state.dismissedLivePromptIds,
        trimmed,
      ].slice(-MAX_DISMISSED_PROMPTS),
    };
    this.persist();
  }

  dismissLegacyAuditFinding(assetId: string, code: string): void {
    const trimmedAssetId = assetId.trim();
    const trimmedCode = code.trim();
    if (trimmedAssetId.length === 0 || trimmedCode.length === 0) {
      return;
    }
    const key = `${trimmedAssetId}::${trimmedCode}`;
    if (this.state.dismissedLegacyAuditKeys.includes(key)) {
      return;
    }
    this.state = {
      ...this.state,
      dismissedLegacyAuditKeys: [
        ...this.state.dismissedLegacyAuditKeys,
        key,
      ].slice(-MAX_DISMISSED_LEGACY_AUDIT_KEYS),
    };
    this.persist();
  }

  isLegacyAuditDismissed(assetId: string, code: string): boolean {
    const trimmedAssetId = assetId.trim();
    const trimmedCode = code.trim();
    if (trimmedAssetId.length === 0 || trimmedCode.length === 0) {
      return false;
    }
    return this.state.dismissedLegacyAuditKeys.includes(`${trimmedAssetId}::${trimmedCode}`);
  }

  getDismissedLegacyAuditKeys(): readonly string[] {
    return this.state.dismissedLegacyAuditKeys;
  }

  markCandidatesSeen(candidateIds: readonly string[]): void {
    const existingSet = new Set(this.state.seenCandidateIds);
    const newlySeen: string[] = [];
    for (const rawId of candidateIds) {
      const id = rawId.trim();
      if (id.length === 0 || existingSet.has(id)) {
        continue;
      }
      existingSet.add(id);
      newlySeen.push(id);
    }
    if (newlySeen.length === 0) {
      return;
    }
    this.state = {
      ...this.state,
      seenCandidateIds: [
        ...this.state.seenCandidateIds,
        ...newlySeen,
      ].slice(-MAX_SEEN_CANDIDATE_IDS),
    };
    this.persist();
  }

  listUnseenCandidateIds(candidateIds: readonly string[]): string[] {
    const seenSet = new Set(this.state.seenCandidateIds);
    const unseenSet = new Set<string>();
    const unseenIds: string[] = [];
    for (const rawId of candidateIds) {
      const id = rawId.trim();
      if (id.length === 0 || seenSet.has(id) || unseenSet.has(id)) {
        continue;
      }
      unseenSet.add(id);
      unseenIds.push(id);
    }
    return unseenIds;
  }

  countUnseenCandidates(candidateIds: readonly string[]): number {
    return this.listUnseenCandidateIds(candidateIds).length;
  }

  getSeenCandidateIds(): readonly string[] {
    return this.state.seenCandidateIds;
  }

  getIdleBudgetStatus(
    hasLlmConfigured: boolean,
    nowMs?: number,
    extra?: { readonly pendingSemanticCount?: number },
  ): DistillIdleBudgetStatus {
    const today = formatLocalDateKey(nowMs ?? this.now());
    const usedToday =
      this.state.idleBudget.dateKey === today ? this.state.idleBudget.usedToday : 0;
    const pendingSemanticCount =
      extra?.pendingSemanticCount !== undefined &&
      Number.isFinite(extra.pendingSemanticCount) &&
      extra.pendingSemanticCount >= 0
        ? Math.floor(extra.pendingSemanticCount)
        : undefined;
    const lastRunModel = asNonEmptyString(this.state.lastSemanticRunModel);
    return {
      usedToday,
      dailyLimit: this.state.policy.idleSemanticBudgetPerDay,
      dateKey: today,
      hasLlmConfigured,
      ...(pendingSemanticCount === undefined ? {} : { pendingSemanticCount }),
      ...(lastRunModel === undefined ? {} : { lastRunModel }),
      manualDefaultMigratedNotice: this.state.manualDefaultMigratedNotice === true,
    };
  }

  getRemainingIdleBudget(nowMs?: number): number {
    const status = this.getIdleBudgetStatus(true, nowMs);
    return Math.max(0, status.dailyLimit - status.usedToday);
  }

  recordSemanticJudgeRun(modelName: string): void {
    const trimmed = modelName.trim();
    if (trimmed.length === 0) {
      return;
    }
    this.state = {
      ...this.state,
      lastSemanticRunModel: trimmed,
    };
    this.persist();
  }

  consumeIdleBudget(count = 1, nowMs?: number, modelName?: string): number {
    const today = formatLocalDateKey(nowMs ?? this.now());
    const baseUsed =
      this.state.idleBudget.dateKey === today ? this.state.idleBudget.usedToday : 0;
    const increment = Math.max(0, Math.floor(count));
    const usedToday = baseUsed + increment;
    const trimmedModel = modelName?.trim();
    this.state = {
      ...this.state,
      idleBudget: {
        dateKey: today,
        usedToday,
      },
      ...(trimmedModel !== undefined && trimmedModel.length > 0
        ? { lastSemanticRunModel: trimmedModel }
        : {}),
    };
    this.persist();
    return usedToday;
  }

  getCachedSemanticVerdict(fingerprint: string): CachedSemanticVerdictEntry | undefined {
    return this.state.semanticVerdictCache[fingerprint];
  }

  getAllSemanticVerdicts(): Readonly<Record<string, CachedSemanticVerdictEntry>> {
    return this.state.semanticVerdictCache;
  }

  setCachedSemanticVerdict(
    fingerprint: string,
    verdict: SemanticVerdictInput,
    nowMs?: number,
  ): void {
    const key = fingerprint.trim();
    if (key.length === 0) return;

    const entry: CachedSemanticVerdictEntry = {
      ...verdict,
      judgedAt: nowMs ?? this.now(),
    };
    const nextCache: Record<string, CachedSemanticVerdictEntry> = {
      ...this.state.semanticVerdictCache,
      [key]: entry,
    };

    const entries = Object.entries(nextCache);
    if (entries.length > MAX_SEMANTIC_VERDICT_CACHE) {
      entries.sort((a, b) => b[1].judgedAt - a[1].judgedAt);
      const trimmedCache: Record<string, CachedSemanticVerdictEntry> = {};
      for (const [k, v] of entries.slice(0, MAX_SEMANTIC_VERDICT_CACHE)) {
        trimmedCache[k] = v;
      }
      this.state = {
        ...this.state,
        semanticVerdictCache: trimmedCache,
      };
    } else {
      this.state = {
        ...this.state,
        semanticVerdictCache: nextCache,
      };
    }
    this.persist();
  }
}
