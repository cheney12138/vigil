// ============================================================================
// ProjectRetrospectiveService — 单项目深度复盘核心服务
//
// 职责：
//   1. 0-token 快速组装复盘项目列表与历史报告快照 (`getSnapshot`)。
//   2. 单项目深度复盘执行 + 并发防重入锁 (`runRetrospective`)。
//   3. 将 4 类复盘交付物一键落盘（L1 手册 / L2 可执行 Skill / L3 硬门禁）
//      并写入 SQLite `assets` 台账，无缝接入「已启用与审计」体系 (`decideItem`)。
//   4. 双向闭环：当用户在「已启用与审计」停用对应资产时恢复复盘条目状态
//      (`markAssetDisabledInReports`)。
// ============================================================================

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  CodeRedlineRule,
  CommandGuardRule,
  DeliveryContractRule,
  PolicySeverity,
} from '@agentpulse/policy';

import {
  buildConciseFileHintReminder,
  computeTitleOverlapRatio,
  isForbiddenBroadRegex,
  normalizeHintRelativePath,
  normalizeStepCommandForMatch,
  normalizeTitleForDedup,
  sanitizePipefailGrepInCommand,
  stripVolatileEpisodeTokens,
} from '../../domain/distillation/index.js';
import type {
  DossierExistingRuleDoc,
  ProjectCausalDossier,
  ProjectRetrospectiveReport,
  ProjectRetrospectiveSnapshot,
  RetrospectiveDeliverableItem,
} from '../../domain/distillation/retrospective-types.js';
import type {
  ProjectRetrospectiveSynthesizerPort,
  RetrospectiveDecisionResult,
  RetrospectiveItemDecisionAction,
} from '../../ports/index.js';
import type { HandbookRuleTopic } from '../../ports/managed-artifacts.js';
import {
  listExecutableSkillsSync,
  writeExecutableSkillSync,
} from '../managed-artifacts/fs-executable-skill-store.js';
import { upsertProjectFileHintSync } from '../managed-artifacts/fs-file-hint-store.js';
import {
  FsHandbookStore,
  writeTextFilePreservingSymlinkSync,
} from '../managed-artifacts/fs-handbook-store.js';
import {
  computeVigilProjectSlug,
  vigilProjectMetaPath,
  vigilProjectPolicyPath,
  type VigilPathOptions,
} from '../managed-artifacts/paths.js';
import { defaultGlobalPolicyPath } from '../policy/fs-policy-loader.js';
import {
  buildProjectCausalDossier,
  listRetrospectiveProjects,
} from './project-causal-dossier.js';
import {
  defaultRetrospectiveStoreDir,
  FsRetrospectiveReportStore,
} from './retrospective-report-store.js';

export function normalizeRetroCodeRuleFiles(
  rawFiles: readonly string[] | undefined,
): string[] {
  if (rawFiles === undefined || rawFiles.length === 0) {
    return ['**/*'];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawFiles) {
    const trimmed = raw.trim().replace(/\\/gu, '/').replace(/^\.\//u, '');
    if (trimmed.length === 0) continue;
    // Multi-module Maven/Gradle/Monorepo safety: `src/main/...` or `src/test/...` without
    // a leading `**/` misses `active-biz/src/main/...`; `**/` matches both root and submodules.
    const candidate = /^src\/(?:main|test|androidTest)\//u.test(trimmed)
      ? `**/${trimmed}`
      : trimmed;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      normalized.push(candidate);
    }
  }
  return normalized.length > 0 ? normalized : ['**/*'];
}

export interface SnapshotChangeMeta {
  readonly lastActionMessage?: string;
  readonly lastActionOk?: boolean;
  readonly lastAdoptedAssetId?: string;
}

export interface ProjectRetrospectiveServiceOptions {
  readonly dbPath?: string;
  readonly reportStore?: FsRetrospectiveReportStore;
  readonly homeDir?: string;
  readonly pathOpts?: VigilPathOptions;
  readonly synthesizer?: ProjectRetrospectiveSynthesizerPort;
  readonly now?: () => number;
  readonly onSnapshotChange?: (
    snapshot: ProjectRetrospectiveSnapshot,
    meta?: SnapshotChangeMeta,
  ) => void;
  readonly onLog?: (message: string) => void;
}

interface PolicyDocument {
  version: number;
  commandGuards: CommandGuardRule[];
  codeRules: CodeRedlineRule[];
  deliveryContracts: DeliveryContractRule[];
}

function sha1Hex(input: string): string {
  return createHash('sha1').update(input, 'utf8').digest('hex');
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName);
    return row !== undefined;
  } catch {
    return false;
  }
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as readonly {
    readonly name?: unknown;
  }[];
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string' && row.name.trim().length > 0) {
      cols.add(row.name.trim());
    }
  }
  return cols;
}

function formatHandbookBody(item: RetrospectiveDeliverableItem): string {
  const lines: string[] = [
    `- **问题现象**：${item.problemStatement.trim()}`,
    `- **根因**：${item.rootCause.trim()}`,
    `- **正确做法**：${item.solutionBody.trim()}`,
  ];
  const antiPattern = nonEmptyTrimmed(item.antiPattern);
  if (antiPattern !== undefined) {
    lines.push(`- **反例警示**：${antiPattern}`);
  }
  if (item.affectedFiles.length > 0) {
    lines.push(
      `- **涉及文件**：${item.affectedFiles.map((file) => `\`${file}\``).join('、')}`,
    );
  }
  return lines.join('\n');
}

function formatEvidenceSummary(item: RetrospectiveDeliverableItem): string | undefined {
  if (item.evidenceRefs.length === 0) return undefined;
  return item.evidenceRefs
    .slice(0, 4)
    .map((ref) => `${ref.episodeId}(${ref.date})`)
    .join(', ');
}

function validateGuardRegex(pattern: string): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  try {
    new RegExp(pattern);
    new RegExp(pattern, 'u');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `硬门禁正则语法非法：${msg}` };
  }
  const broadCheck = isForbiddenBroadRegex(pattern);
  if (broadCheck.forbidden) {
    return {
      ok: false,
      message: broadCheck.reason ?? '硬门禁正则过于宽泛，已拒绝写入',
    };
  }
  return { ok: true };
}

function writeL3PolicyRuleSync(
  targetPath: string,
  entry:
    | { readonly kind: 'commandGuard'; readonly rule: CommandGuardRule }
    | { readonly kind: 'codeRule'; readonly rule: CodeRedlineRule },
  assetId: string,
): void {
  mkdirSync(dirname(targetPath), { recursive: true });

  let policy: PolicyDocument = {
    version: 1,
    commandGuards: [],
    codeRules: [],
    deliveryContracts: [],
  };

  if (existsSync(targetPath)) {
    const rawText = readFileSync(targetPath, 'utf8').trim();
    if (rawText.length > 0) {
      const loaded = JSON.parse(rawText) as Record<string, unknown>;
      policy = {
        version: typeof loaded['version'] === 'number' ? loaded['version'] : 1,
        commandGuards: Array.isArray(loaded['commandGuards'])
          ? (loaded['commandGuards'] as CommandGuardRule[])
          : [],
        codeRules: Array.isArray(loaded['codeRules'])
          ? (loaded['codeRules'] as CodeRedlineRule[])
          : [],
        deliveryContracts: Array.isArray(loaded['deliveryContracts'])
          ? (loaded['deliveryContracts'] as DeliveryContractRule[])
          : [],
      };
    }
  }

  let changed = false;
  if (entry.kind === 'commandGuard') {
    const idx = policy.commandGuards.findIndex(
      (existing) => existing.assetId === assetId || existing.id === entry.rule.id,
    );
    if (idx < 0) {
      policy.commandGuards.push(entry.rule);
      changed = true;
    } else {
      policy.commandGuards[idx] = entry.rule;
      changed = true;
    }
  } else {
    const idx = policy.codeRules.findIndex(
      (existing) => existing.assetId === assetId || existing.id === entry.rule.id,
    );
    if (idx < 0) {
      policy.codeRules.push(entry.rule);
      changed = true;
    } else {
      policy.codeRules[idx] = entry.rule;
      changed = true;
    }
  }

  if (changed) {
    writeTextFilePreservingSymlinkSync(targetPath, `${JSON.stringify(policy, null, 2)}\n`);
  }
}

function normalizeStepsFingerprint(steps: readonly string[] | undefined): string {
  if (steps === undefined || steps.length === 0) return '';
  return steps
    .map((step) => normalizeStepCommandForMatch(stripVolatileEpisodeTokens(step)).toLowerCase())
    .filter((s) => s.length > 0)
    .join('&&');
}

function extractSlugFromTargetPath(targetPath: string | undefined): string | undefined {
  if (targetPath === undefined) return undefined;
  const match = /[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/u.exec(targetPath);
  return match?.[1];
}

function formatDismissedItemsDoc(
  dismissedItems: readonly RetrospectiveDeliverableItem[],
): DossierExistingRuleDoc {
  const lines = dismissedItems.map((item) => {
    const cleanTitle = stripVolatileEpisodeTokens(item.title) || item.title;
    const hintParts: string[] = [];
    if (item.guardPattern !== undefined && item.guardPattern.trim().length > 0) {
      hintParts.push(`pattern=${item.guardPattern.trim()}`);
    }
    if (item.skillSteps !== undefined && item.skillSteps.length > 0) {
      hintParts.push(`steps=${item.skillSteps.slice(0, 2).join('; ')}`);
    }
    const hintSuffix = hintParts.length > 0 ? ` (${hintParts.join(', ')})` : '';
    const reason = item.problemStatement.trim().slice(0, 120);
    return `- [${item.category}] ${cleanTitle}${hintSuffix}${reason.length > 0 ? ` — ${reason}` : ''}`;
  });
  return {
    sourceLabel: '用户已忽略的复盘建议（严禁再次输出或换标题重复推荐）',
    filePath: 'retrospective/dismissed',
    excerpt: lines.join('\n').slice(0, 2400),
  };
}

interface AssetLedgerStatusEntry {
  readonly assetId: string;
  readonly status: string;
  readonly targetPath?: string;
  readonly adoptedAt?: number;
}

function loadProjectAssetStatuses(
  dbPath: string,
  projectKey: string,
): {
  readonly activeById: ReadonlyMap<string, AssetLedgerStatusEntry>;
  readonly disabledIds: ReadonlySet<string>;
} {
  const activeById = new Map<string, AssetLedgerStatusEntry>();
  const disabledIds = new Set<string>();
  if (!existsSync(dbPath)) {
    return { activeById, disabledIds };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;');
    } catch {
      // Ignore pragma failure
    }
    if (!tableExists(db, 'assets')) {
      return { activeById, disabledIds };
    }
    const rows = db
      .prepare(
        `SELECT asset_id, status, target_paths_json, adopted_at
         FROM assets
         WHERE project_key = ? OR project_key IS NULL OR TRIM(project_key) = ''`,
      )
      .all(projectKey) as ReadonlyArray<{
      readonly asset_id?: unknown;
      readonly status?: unknown;
      readonly target_paths_json?: unknown;
      readonly adopted_at?: unknown;
    }>;

    for (const row of rows) {
      const assetId = nonEmptyTrimmed(typeof row.asset_id === 'string' ? row.asset_id : undefined);
      const status = nonEmptyTrimmed(typeof row.status === 'string' ? row.status : undefined);
      if (assetId === undefined || status === undefined) continue;
      if (status !== 'active') {
        disabledIds.add(assetId);
        continue;
      }
      let targetPath: string | undefined;
      if (typeof row.target_paths_json === 'string' && row.target_paths_json.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(row.target_paths_json);
          if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
            targetPath = parsed[0];
          }
        } catch {
          // Ignore malformed target_paths_json
        }
      }
      const adoptedAt =
        typeof row.adopted_at === 'number' && Number.isFinite(row.adopted_at)
          ? row.adopted_at
          : undefined;
      activeById.set(assetId, {
        assetId,
        status,
        ...(targetPath !== undefined ? { targetPath } : {}),
        ...(adoptedAt !== undefined ? { adoptedAt } : {}),
      });
    }
  } catch {
    // Ignore SQLite read failures
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  }

  return { activeById, disabledIds };
}

function scoreItemMatch(
  newItem: RetrospectiveDeliverableItem,
  prevItem: RetrospectiveDeliverableItem,
): number {
  if (prevItem.itemId === newItem.itemId) {
    return 1000;
  }

  const sameCategory = prevItem.category === newItem.category;
  const sameExportKind = prevItem.exportKind === newItem.exportKind;

  if (
    (newItem.category === 'hard_guard' || newItem.exportKind === 'l3_hook') &&
    (prevItem.category === 'hard_guard' || prevItem.exportKind === 'l3_hook') &&
    newItem.guardPattern !== undefined &&
    prevItem.guardPattern !== undefined &&
    newItem.guardPattern.trim() === prevItem.guardPattern.trim() &&
    (newItem.guardKind ?? 'commandGuard') === (prevItem.guardKind ?? 'commandGuard')
  ) {
    return 900;
  }

  if (
    (newItem.category === 'executable_skill' || newItem.exportKind === 'l2_skill') &&
    (prevItem.category === 'executable_skill' || prevItem.exportKind === 'l2_skill')
  ) {
    const newStepsFp = normalizeStepsFingerprint(newItem.skillSteps);
    const prevStepsFp = normalizeStepsFingerprint(prevItem.skillSteps);
    if (newStepsFp.length > 0 && prevStepsFp.length > 0 && newStepsFp === prevStepsFp) {
      return 880;
    }
    const prevSlug = extractSlugFromTargetPath(prevItem.adoptedTargetPath);
    if (
      prevSlug !== undefined &&
      (newItem.itemId.includes(prevSlug) || prevSlug.includes(newItem.itemId))
    ) {
      return 850;
    }
  }

  const cleanNewTitle = stripVolatileEpisodeTokens(newItem.title);
  const cleanPrevTitle = stripVolatileEpisodeTokens(prevItem.title);
  const normNewTitle = normalizeTitleForDedup(cleanNewTitle);
  const normPrevTitle = normalizeTitleForDedup(cleanPrevTitle);

  if (normNewTitle.length > 0 && normNewTitle === normPrevTitle) {
    if (sameCategory) return 800;
    if (sameExportKind) return 760;
    if (normNewTitle.length >= 6) return 700;
  }

  if (sameCategory || sameExportKind) {
    const overlap = computeTitleOverlapRatio(cleanNewTitle, cleanPrevTitle);
    if (overlap >= 0.65) {
      return Math.round(500 + overlap * 100);
    }
  }

  return 0;
}

function reconcileReportWithExistingDecisions(params: {
  readonly report: ProjectRetrospectiveReport;
  readonly existingReport: ProjectRetrospectiveReport | undefined;
  readonly dbPath: string;
}): ProjectRetrospectiveReport {
  const { report, existingReport, dbPath } = params;
  const { activeById, disabledIds } = loadProjectAssetStatuses(dbPath, report.projectKey);
  const prevItems = existingReport?.items ?? [];
  const usedPrevIndices = new Set<number>();

  const mergedItems: RetrospectiveDeliverableItem[] = report.items.map((item) => {
    let bestIdx = -1;
    let bestScore = 0;

    for (let i = 0; i < prevItems.length; i += 1) {
      if (usedPrevIndices.has(i)) continue;
      const candidate = prevItems[i]!;
      const score = scoreItemMatch(item, candidate);
      if (score <= 0) continue;
      const statusPriority =
        candidate.status === 'adopted' ? 2 : candidate.status === 'dismissed' ? 1 : 0;
      const bestStatusPriority =
        bestIdx >= 0
          ? prevItems[bestIdx]!.status === 'adopted'
            ? 2
            : prevItems[bestIdx]!.status === 'dismissed'
              ? 1
              : 0
          : -1;
      if (score > bestScore || (score === bestScore && statusPriority > bestStatusPriority)) {
        bestScore = score;
        bestIdx = i;
      }
    }

    const matchedPrev = bestIdx >= 0 ? prevItems[bestIdx] : undefined;
    if (bestIdx >= 0) {
      usedPrevIndices.add(bestIdx);
    }

    if (matchedPrev !== undefined && matchedPrev.status === 'adopted') {
      const assetId = nonEmptyTrimmed(matchedPrev.adoptedAssetId) ?? matchedPrev.itemId;
      const isDisabled =
        disabledIds.has(assetId) ||
        disabledIds.has(matchedPrev.itemId) ||
        disabledIds.has(item.itemId);
      if (!isDisabled) {
        return {
          ...item,
          status: 'adopted',
          adoptedAssetId: assetId,
          ...(matchedPrev.adoptedTargetPath !== undefined
            ? { adoptedTargetPath: matchedPrev.adoptedTargetPath }
            : {}),
          ...(matchedPrev.decidedAt !== undefined
            ? { decidedAt: matchedPrev.decidedAt }
            : {}),
        };
      }
      return item;
    }

    if (matchedPrev !== undefined && matchedPrev.status === 'dismissed') {
      return {
        ...item,
        status: 'dismissed',
        ...(matchedPrev.decidedAt !== undefined
          ? { decidedAt: matchedPrev.decidedAt }
          : {}),
      };
    }

    const activeAsset = activeById.get(item.itemId);
    if (activeAsset !== undefined) {
      return {
        ...item,
        status: 'adopted',
        adoptedAssetId: activeAsset.assetId,
        ...(activeAsset.targetPath !== undefined
          ? { adoptedTargetPath: activeAsset.targetPath }
          : {}),
        ...(activeAsset.adoptedAt !== undefined
          ? { decidedAt: activeAsset.adoptedAt }
          : {}),
      };
    }

    return item;
  });

  return {
    ...report,
    items: mergedItems,
  };
}

export class ProjectRetrospectiveService {
  private readonly dbPath: string;
  private readonly reportStore: FsRetrospectiveReportStore;
  private readonly homeDir: string;
  private readonly pathOpts: VigilPathOptions;
  private readonly handbookStore: FsHandbookStore;
  private readonly now: () => number;
  private readonly onSnapshotChange:
    | ((snapshot: ProjectRetrospectiveSnapshot, meta?: SnapshotChangeMeta) => void)
    | undefined;
  private readonly onLog: ((message: string) => void) | undefined;

  private synthesizer: ProjectRetrospectiveSynthesizerPort | undefined;
  private runningProjectKey: string | undefined;
  private lastError: string | undefined;

  constructor(options?: ProjectRetrospectiveServiceOptions) {
    this.homeDir = nonEmptyTrimmed(options?.homeDir) ?? homedir();
    this.dbPath = options?.dbPath ?? join(this.homeDir, '.smartflow', 'trace.db');
    this.pathOpts = {
      homeDir: this.homeDir,
      ...options?.pathOpts,
    };
    this.reportStore =
      options?.reportStore ??
      new FsRetrospectiveReportStore({
        baseDir: defaultRetrospectiveStoreDir(this.homeDir),
      });
    this.handbookStore = new FsHandbookStore({
      homeDir: this.homeDir,
      ...(this.pathOpts.vigilRoot === undefined ? {} : { vigilRoot: this.pathOpts.vigilRoot }),
      ...(this.pathOpts.env === undefined ? {} : { env: this.pathOpts.env }),
    });
    this.synthesizer = options?.synthesizer;
    this.now = options?.now ?? (() => Date.now());
    this.onSnapshotChange = options?.onSnapshotChange;
    this.onLog = options?.onLog;
  }

  setSynthesizer(synthesizer?: ProjectRetrospectiveSynthesizerPort): void {
    this.synthesizer = synthesizer;
  }

  getSnapshot(): ProjectRetrospectiveSnapshot {
    const reportsByProjectKey = this.reportStore.loadAll();
    const projects = listRetrospectiveProjects({
      dbPath: this.dbPath,
      reportsByProjectKey,
    });
    return {
      projects,
      reportsByProjectKey,
      ...(this.runningProjectKey === undefined ? {} : { runningProjectKey: this.runningProjectKey }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
      updatedAt: this.now(),
    };
  }

  async runRetrospective(
    projectKey: string,
    options?: {
      readonly force?: boolean;
      readonly beforeExtract?: () => Promise<void>;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly snapshot: ProjectRetrospectiveSnapshot;
  }> {
    const cleanProjectKey = projectKey.trim();
    if (cleanProjectKey.length === 0) {
      return {
        ok: false,
        message: '缺少项目标识，无法启动复盘',
        snapshot: this.getSnapshot(),
      };
    }

    if (this.synthesizer === undefined) {
      return {
        ok: false,
        message: '未配置可用外部模型，请先在「工具与运行 → 外部模型」中启用模型后再复盘',
        snapshot: this.getSnapshot(),
      };
    }

    if (this.runningProjectKey !== undefined) {
      return {
        ok: false,
        message: `当前正在复盘 ${this.runningProjectKey}，请等待完成后再试`,
        snapshot: this.getSnapshot(),
      };
    }

    this.runningProjectKey = cleanProjectKey;
    this.lastError = undefined;
    this.emitSnapshot(this.getSnapshot());

    let ok = false;
    let message = '';

    try {
      if (options?.beforeExtract !== undefined) {
        try {
          await options.beforeExtract();
        } catch (error) {
          this.log(
            `复盘前置轨迹同步失败（继续读取已有库）：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const dossier = buildProjectCausalDossier({
        projectKey: cleanProjectKey,
        dbPath: this.dbPath,
        homeDir: this.homeDir,
        nowMs: this.now(),
      });

      if (dossier === undefined) {
        message = '未找到该项目的有效会话轨迹';
        this.lastError = message;
      } else {
        const existingReport = this.reportStore.load(cleanProjectKey);
        const dismissedItems =
          existingReport?.items.filter((item) => item.status === 'dismissed') ?? [];
        const dossierForSynthesis: ProjectCausalDossier =
          dismissedItems.length > 0
            ? {
                ...dossier,
                existingRuleDocs: [
                  ...dossier.existingRuleDocs,
                  formatDismissedItemsDoc(dismissedItems),
                ],
              }
            : dossier;
        // options?.force === true 时即使 !hasNewActivity 也始终执行合成，仅保留空报告防覆盖保护
        void options?.force;
        const rawReport = await this.synthesizer.synthesize(dossierForSynthesis);
        const report = reconcileReportWithExistingDecisions({
          report: rawReport,
          existingReport,
          dbPath: this.dbPath,
        });
        const hasEvidence =
          dossier.debugEpisodes.length > 0 || dossier.correctionEpisodes.length > 0;
        if (
          existingReport !== undefined &&
          existingReport.items.length > 0 &&
          report.items.length === 0 &&
          hasEvidence
        ) {
          ok = false;
          message = '本次复盘未产出有效条目（已保留原报告，请重试或检查模型输出）';
          this.lastError = message;
          this.log(message);
        } else {
          this.reportStore.save(report);
          ok = true;
          const itemCount = report.items.length;
          const filteredCount = report.filteredHallucinationCount;
          message =
            filteredCount > 0
              ? `复盘完成：提炼出 ${itemCount} 条高价值沉淀（已自动过滤 ${filteredCount} 条无实证噪音）`
              : `复盘完成：提炼出 ${itemCount} 条高价值沉淀`;
          this.log(message);
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      message = detail.startsWith('单项目深度复盘失败')
        ? detail
        : `单项目深度复盘失败：${detail}`;
      this.lastError = message;
      this.log(message);
    } finally {
      this.runningProjectKey = undefined;
    }

    const snapshot = this.getSnapshot();
    this.emitSnapshot(snapshot, {
      lastActionMessage: message,
      lastActionOk: ok,
    });
    return { ok, message, snapshot };
  }

  decideItem(req: {
    readonly projectKey: string;
    readonly itemId: string;
    readonly action: RetrospectiveItemDecisionAction;
  }): RetrospectiveDecisionResult {
    const report = this.reportStore.load(req.projectKey);
    if (report === undefined) {
      return {
        ok: false,
        projectKey: req.projectKey,
        itemId: req.itemId,
        action: req.action,
        message: '未找到对应的项目复盘报告',
        snapshot: this.getSnapshot(),
      };
    }

    const item = report.items.find((entry) => entry.itemId === req.itemId);
    if (item === undefined) {
      return {
        ok: false,
        projectKey: req.projectKey,
        itemId: req.itemId,
        action: req.action,
        message: '未找到对应的复盘建议条目',
        snapshot: this.getSnapshot(),
      };
    }

    const now = this.now();

    if (req.action === 'dismiss') {
      this.reportStore.updateItemDecision(req.projectKey, req.itemId, {
        status: 'dismissed',
        decidedAt: now,
      });
      const message = '已忽略该复盘建议';
      const snapshot = this.getSnapshot();
      this.emitSnapshot(snapshot, {
        lastActionMessage: message,
        lastActionOk: true,
      });
      return {
        ok: true,
        projectKey: req.projectKey,
        itemId: req.itemId,
        action: 'dismiss',
        message,
        snapshot,
      };
    }

    const adoptOutcome = this.persistAdoptedDeliverable(report, item, now);
    if (!adoptOutcome.ok) {
      const snapshot = this.getSnapshot();
      this.emitSnapshot(snapshot, {
        lastActionMessage: adoptOutcome.message,
        lastActionOk: false,
      });
      return {
        ok: false,
        projectKey: req.projectKey,
        itemId: req.itemId,
        action: 'adopt',
        message: adoptOutcome.message,
        snapshot,
      };
    }

    this.upsertAssetRowBestEffort({
      report,
      item,
      level: adoptOutcome.level,
      scope: adoptOutcome.scope,
      targetPath: adoptOutcome.targetPath,
      finalContent: adoptOutcome.finalContent,
      now,
    });

    this.reportStore.updateItemDecision(req.projectKey, req.itemId, {
      status: 'adopted',
      decidedAt: now,
      adoptedAssetId: item.itemId,
      adoptedTargetPath: adoptOutcome.targetPath,
    });

    const message =
      adoptOutcome.boundFileCount !== undefined && adoptOutcome.boundFileCount > 0
        ? `已启用并绑定 ${adoptOutcome.boundFileCount} 个关联文件（AI 触达时自动递纸条提醒）：${item.title}`
        : `已启用并同步至「规则管理 → 生效中规则」：${item.title}`;
    const snapshot = this.getSnapshot();
    this.emitSnapshot(snapshot, {
      lastActionMessage: message,
      lastActionOk: true,
      lastAdoptedAssetId: item.itemId,
    });
    return {
      ok: true,
      projectKey: req.projectKey,
      itemId: req.itemId,
      action: 'adopt',
      message,
      adoptedAssetId: item.itemId,
      targetPath: adoptOutcome.targetPath,
      snapshot,
    };
  }

  markAssetsDisabledInReports(assetIds: readonly string[]): number {
    const idSet = new Set<string>();
    for (const rawId of assetIds) {
      const cleanId = rawId.trim();
      if (cleanId.length > 0) {
        idSet.add(cleanId);
      }
    }
    if (idSet.size === 0) return 0;

    const reports = this.reportStore.loadAll();
    const now = this.now();
    let updatedCount = 0;

    for (const report of Object.values(reports)) {
      for (const item of report.items) {
        if (
          item.status === 'adopted' &&
          ((item.adoptedAssetId !== undefined && idSet.has(item.adoptedAssetId)) ||
            idSet.has(item.itemId))
        ) {
          this.reportStore.updateItemDecision(report.projectKey, item.itemId, {
            status: 'pending',
            decidedAt: now,
          });
          updatedCount += 1;
        }
      }
    }

    if (updatedCount > 0) {
      this.emitSnapshot(this.getSnapshot());
    }
    return updatedCount;
  }

  markAssetDisabledInReports(assetId: string): boolean {
    return this.markAssetsDisabledInReports([assetId]) > 0;
  }

  private persistAdoptedDeliverable(
    report: ProjectRetrospectiveReport,
    item: RetrospectiveDeliverableItem,
    now: number,
  ):
    | {
        readonly ok: true;
        readonly level: 'L1_RULE' | 'L2_SKILL' | 'L3_HOOK';
        readonly scope: 'project' | 'global';
        readonly targetPath: string;
        readonly finalContent: string;
        readonly boundFileCount?: number;
      }
    | { readonly ok: false; readonly message: string } {
    const projectCwd = nonEmptyTrimmed(report.projectCwd);

    try {
      if (item.category === 'executable_skill' || item.exportKind === 'l2_skill') {
        const steps = (item.skillSteps ?? [])
          .map((cmd) => sanitizePipefailGrepInCommand(cmd.trim()))
          .filter((cmd) => cmd.length > 0);
        if (steps.length === 0) {
          return {
            ok: false,
            message: '该复盘技能条目缺少可执行命令步骤，无法启用',
          };
        }

        const slug = this.allocateUniqueSkillSlug(
          report.projectKey,
          report.projectName,
          item.itemId,
        );
        const description =
          nonEmptyTrimmed(item.impactSummary) ??
          `${item.title}（${report.projectName} · ${steps.length} 步复盘工作流）`;
        const triggerHint =
          nonEmptyTrimmed(item.skillTriggerHint) ?? item.problemStatement.trim();
        const failureHint =
          nonEmptyTrimmed(item.antiPattern) ?? item.rootCause.trim();

        const skillRes = writeExecutableSkillSync(
          {
            slug,
            assetId: item.itemId,
            title: item.title,
            description,
            triggerHint,
            failureHint,
            ...(item.affectedFiles.length > 0 ? { fileScopes: item.affectedFiles } : {}),
            projectName: report.projectName,
            ...(projectCwd === undefined ? {} : { projectCwd }),
            steps: steps.map((command) => ({ command })),
            createdAt: now,
          },
          this.pathOpts,
        );

        const finalContent = [
          `<!-- vigil-executable-skill slug=${skillRes.slug} -->`,
          `### ${item.title}`,
          '',
          `触发描述：${description}`,
          ...(item.affectedFiles.length > 0
            ? ['', `关联文件范围：${item.affectedFiles.map((s) => `\`${s}\``).join('、')}`]
            : []),
          '',
          '## 适用场景',
          triggerHint,
          '',
          '```bash',
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          ...steps,
          '```',
          '',
          '## 失败排查',
          failureHint,
        ].join('\n');

        return {
          ok: true,
          level: 'L2_SKILL',
          scope: skillRes.scope,
          targetPath: skillRes.skillMdPath,
          finalContent,
        };
      }

      if (item.category === 'hard_guard' || item.exportKind === 'l3_hook') {
        const guardPattern = nonEmptyTrimmed(item.guardPattern);
        if (guardPattern === undefined) {
          return {
            ok: false,
            message: '该硬门禁条目缺少 guardPattern 正则表达式，无法启用',
          };
        }
        const regexCheck = validateGuardRegex(guardPattern);
        if (!regexCheck.ok) {
          return regexCheck;
        }

        const scope: 'project' | 'global' = projectCwd !== undefined ? 'project' : 'global';
        const targetPath =
          projectCwd !== undefined
            ? vigilProjectPolicyPath(projectCwd, this.pathOpts)
            : defaultGlobalPolicyPath(this.homeDir);

        const guardKind = item.guardKind === 'codeRule' ? 'codeRule' : 'commandGuard';
        const reason = nonEmptyTrimmed(item.problemStatement) ?? item.title;
        const ruleHash = sha1Hex(`${report.projectKey}:${item.itemId}`).slice(0, 10);

        let finalContent: string;
        if (guardKind === 'codeRule') {
          const files = normalizeRetroCodeRuleFiles(item.guardFiles);
          const severity: PolicySeverity = item.guardAction === 'deny' ? 'red' : 'amber';
          const fixHint = nonEmptyTrimmed(item.solutionBody);
          const rule: CodeRedlineRule = {
            id: `retro-code-${ruleHash}`,
            assetId: item.itemId,
            files,
            forbidPattern: guardPattern,
            severity,
            reason,
            ...(fixHint === undefined ? {} : { fixHint }),
            enabled: true,
            source: 'smartflow',
          };
          writeL3PolicyRuleSync(targetPath, { kind: 'codeRule', rule }, item.itemId);
          finalContent = JSON.stringify({ kind: 'codeRule', rule }, null, 2);
        } else {
          const action: 'deny' | 'confirm' = item.guardAction === 'deny' ? 'deny' : 'confirm';
          const rule: CommandGuardRule = {
            id: `retro-cmd-${ruleHash}`,
            assetId: item.itemId,
            pattern: guardPattern,
            action,
            reason,
            enabled: true,
            source: 'smartflow',
          };
          writeL3PolicyRuleSync(targetPath, { kind: 'commandGuard', rule }, item.itemId);
          finalContent = JSON.stringify({ kind: 'commandGuard', rule }, null, 2);
        }

        if (projectCwd !== undefined) {
          const slug = computeVigilProjectSlug(projectCwd);
          writeTextFilePreservingSymlinkSync(
            vigilProjectMetaPath(projectCwd, this.pathOpts),
            `${JSON.stringify(
              {
                repoRoot: projectCwd,
                projectName: report.projectName,
                slug,
                updatedAt: new Date(now).toISOString(),
              },
              null,
              2,
            )}\n`,
          );
        }

        return {
          ok: true,
          level: 'L3_HOOK',
          scope,
          targetPath,
          finalContent,
        };
      }

      // L1_RULE: troubleshooting_playbook / engineering_redline
      const topic: HandbookRuleTopic =
        item.category === 'troubleshooting_playbook' ? 'trap' : 'boundary';
      const scope: 'project' | 'global' = projectCwd !== undefined ? 'project' : 'global';
      const body = formatHandbookBody(item);
      const evidence = formatEvidenceSummary(item);

      const stored = this.handbookStore.upsertRuleSync({
        id: item.itemId,
        title: item.title,
        body,
        scope,
        topic,
        origin: '项目深度复盘',
        ...(evidence === undefined ? {} : { evidence }),
        ...(scope === 'project'
          ? {
              projectName: report.projectName,
              projectCwd: projectCwd!,
            }
          : {}),
        createdAt: now,
      });

      let boundFileCount: number | undefined;
      if (projectCwd !== undefined && item.affectedFiles.length > 0) {
        const normalizedFiles: string[] = [];
        const seenFiles = new Set<string>();
        for (const rawFile of item.affectedFiles) {
          const norm = normalizeHintRelativePath(rawFile);
          if (norm.length > 0 && !seenFiles.has(norm)) {
            seenFiles.add(norm);
            normalizedFiles.push(norm);
          }
        }
        if (normalizedFiles.length > 0) {
          const reminder =
            nonEmptyTrimmed(buildConciseFileHintReminder(item.solutionBody)) ??
            item.title.trim();
          const antiPattern = nonEmptyTrimmed(item.antiPattern);
          upsertProjectFileHintSync(
            projectCwd,
            {
              id: item.itemId,
              assetId: item.itemId,
              title: item.title,
              category:
                item.category === 'engineering_redline'
                  ? 'engineering_redline'
                  : 'troubleshooting_playbook',
              files: normalizedFiles,
              reminder,
              ...(antiPattern !== undefined ? { antiPattern: antiPattern.slice(0, 140) } : {}),
              enabled: true,
              createdAt: now,
              updatedAt: now,
            },
            this.pathOpts,
          );
          boundFileCount = normalizedFiles.length;
        }
      }

      return {
        ok: true,
        level: 'L1_RULE',
        scope,
        targetPath: stored.filePath,
        finalContent: stored.rawBlock,
        ...(boundFileCount === undefined ? {} : { boundFileCount }),
      };
    } catch (error) {
      return {
        ok: false,
        message: `启用复盘资产写入失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private allocateUniqueSkillSlug(
    projectKey: string,
    projectName: string,
    itemId: string,
  ): string {
    const cleanProj =
      projectName
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, '-')
        .replace(/^-+|-+$/gu, '')
        .slice(0, 20)
        .replace(/-+$/gu, '') || 'project';
    const hash8 = sha1Hex(`${projectKey}:${itemId}`).slice(0, 8);
    const baseSlug = `${cleanProj}-retro-${hash8}`;

    const existing = listExecutableSkillsSync(this.pathOpts);
    const occupiedByOther = (candidate: string): boolean =>
      existing.some((skill) => skill.slug === candidate && skill.assetId !== itemId);

    if (!occupiedByOther(baseSlug)) {
      return baseSlug;
    }

    let suffix = 2;
    while (occupiedByOther(`${baseSlug}-${suffix}`)) {
      suffix += 1;
    }
    return `${baseSlug}-${suffix}`;
  }

  private upsertAssetRowBestEffort(params: {
    readonly report: ProjectRetrospectiveReport;
    readonly item: RetrospectiveDeliverableItem;
    readonly level: 'L1_RULE' | 'L2_SKILL' | 'L3_HOOK';
    readonly scope: 'project' | 'global';
    readonly targetPath: string;
    readonly finalContent: string;
    readonly now: number;
  }): void {
    if (!existsSync(this.dbPath)) {
      return;
    }

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;');
      } catch {
        // Ignore pragma failure
      }
      if (!tableExists(db, 'assets')) {
        return;
      }

      const cols = getTableColumns(db, 'assets');
      const columnValues: Array<[string, string | number | null, string]> = [
        ['asset_id', params.item.itemId, 'asset_id'],
        ['level', params.level, 'excluded.level'],
        ['scope', params.scope, 'excluded.scope'],
        ['project_key', params.report.projectKey, 'excluded.project_key'],
        ['title', params.item.title, 'excluded.title'],
        ['fingerprint', `retro:${params.item.itemId}`, 'excluded.fingerprint'],
        [
          'target_paths_json',
          JSON.stringify([params.targetPath]),
          'excluded.target_paths_json',
        ],
        ['content_hash', sha1Hex(params.finalContent), 'excluded.content_hash'],
        ['status', 'active', 'excluded.status'],
        [
          'evidence_signal_ids',
          JSON.stringify(params.item.evidenceRefs.map((ref) => ref.episodeId)),
          'excluded.evidence_signal_ids',
        ],
        ['violation_count', 0, 'assets.violation_count'],
        ['last_hit_at', params.now, 'COALESCE(assets.last_hit_at, excluded.last_hit_at)'],
        ['created_at', params.now, 'assets.created_at'],
        ['adopted_at', params.now, 'COALESCE(excluded.adopted_at, assets.adopted_at)'],
      ];

      if (cols.has('signal_fingerprint')) {
        columnValues.push([
          'signal_fingerprint',
          null,
          'COALESCE(excluded.signal_fingerprint, assets.signal_fingerprint)',
        ]);
      }
      if (cols.has('source_digest')) {
        columnValues.push([
          'source_digest',
          sha1Hex(
            JSON.stringify({
              reportId: params.report.reportId,
              itemId: params.item.itemId,
            }),
          ),
          'COALESCE(excluded.source_digest, assets.source_digest)',
        ]);
      }
      if (cols.has('final_content')) {
        columnValues.push(['final_content', params.finalContent, 'excluded.final_content']);
      }
      if (cols.has('dismiss_reason')) {
        columnValues.push(['dismiss_reason', null, 'excluded.dismiss_reason']);
      }

      const activePairs = columnValues.filter(([colName]) => cols.has(colName));
      if (!activePairs.some(([colName]) => colName === 'asset_id')) {
        return;
      }

      const colList = activePairs.map(([colName]) => colName).join(', ');
      const placeholders = activePairs.map(() => '?').join(', ');
      const updateAssignments = activePairs
        .filter(([colName]) => colName !== 'asset_id' && colName !== 'created_at' && colName !== 'violation_count')
        .map(([colName, , updateExpr]) => `${colName} = ${updateExpr}`)
        .join(', ');

      const sql =
        updateAssignments.length > 0
          ? `INSERT INTO assets (${colList}) VALUES (${placeholders}) ON CONFLICT(asset_id) DO UPDATE SET ${updateAssignments}`
          : `INSERT OR REPLACE INTO assets (${colList}) VALUES (${placeholders})`;

      db.prepare(sql).run(...activePairs.map(([, value]) => value));
    } catch (error) {
      this.log(
        `写入 assets 台账失败（已安全跳过）：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (db !== undefined) {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    }
  }

  private emitSnapshot(snapshot: ProjectRetrospectiveSnapshot, meta?: SnapshotChangeMeta): void {
    try {
      this.onSnapshotChange?.(snapshot, meta);
    } catch {
      // Never propagate UI listener errors
    }
  }

  private log(message: string): void {
    try {
      this.onLog?.(message);
    } catch {
      // Ignore logger errors
    }
  }
}
