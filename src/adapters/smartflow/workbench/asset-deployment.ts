import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type {
  CodeRedlineRule,
  CommandGuardRule,
  DeliveryContractRule,
} from '@agentpulse/policy';
import { loadSmartFlowConfig } from '@smartflow/adapters';
import {
  buildDeterministicSkillGuide,
  buildExactCommandFingerprint,
  buildSkillDeliveryContractData,
  classifyWorkflowSkillAction,
  isForbiddenBroadRegex,
  isVerificationSkillSteps,
  normalizeHintRelativePath,
  normalizeTitleForDedup,
  type ActiveProjectSkillMeta,
  type FileHintCategory,
} from '../../../domain/distillation/index.js';
import type {
  AssetAiReview,
  AssetCandidate,
  AssetDecisionResult,
  AssetDismissReason,
  AssetOverrideDraft,
  AssetTargetOption,
  DismissedNegativeMemory,
  LegacyAssetAuditCode,
} from '../../../domain/types.js';
import type { HandbookRuleTopic } from '../../../ports/managed-artifacts.js';
import {
  listExecutableSkillsSync,
  removeExecutableSkill,
  setExecutableSkillDeliveryGateSync,
  writeExecutableSkillSync,
  type ExecutableSkillStep,
  type ManagedExecutableSkill,
} from '../../managed-artifacts/fs-executable-skill-store.js';
import {
  findFileHintRuleByAssetIdAcrossProjectsSync,
  removeFileHintByAssetIdAcrossProjectsSync,
  removeProjectFileHintSync,
  upsertProjectFileHintSync,
} from '../../managed-artifacts/fs-file-hint-store.js';
import {
  type FsHandbookStore,
  writeTextFilePreservingSymlinkSync,
} from '../../managed-artifacts/fs-handbook-store.js';
import {
  computeVigilProjectSlug,
  formatDisplayPath,
  resolveVigilRoot,
  vigilHandbookRulesDir,
  vigilProjectHandbookPath,
  vigilProjectMetaPath,
  vigilProjectPolicyPath,
  vigilProjectsDir,
} from '../../managed-artifacts/paths.js';
import { defaultGlobalPolicyPath } from '../../policy/fs-policy-loader.js';
import {
  removeProjectDeliveryContractSync,
  upsertProjectDeliveryContractSync,
} from '../../policy/fs-policy-writer.js';
import type { DistillPolicyStore } from '../distill-policy-store.js';
import { loadProjectMap } from './corpus-and-targets.js';
import {
  cleanupL1RuleArtifactsOnDisk,
  extractL3ObservabilityMeta,
  markSourceL1AssetsUpgraded,
} from './disk-reconciler.js';
import { parseAndValidateL3Rule } from './policy-compiler.js';
import {
  appendToAgentsMarkdown,
  asNonEmptyString,
  asRecord,
  cleanRuleTitle,
  collapseWs,
  computeCandidateSourceDigest,
  ensureAssetsReviewColumns,
  ensureSmartFlowMarkerInMarkdown,
  extractExecutableSkillFromDraft,
  extractHandbookRuleBody,
  extractSignalFingerprint,
  formatCandidateEvidence,
  getTableColumns,
  HANDLED_ASSET_STATUSES,
  isReturnableArchived,
  mapCategoryLabelToTopic,
  mergeAssetMetaJson,
  normalizeTimestampMs,
  openReadWriteDb,
  parseJsonStringArray,
  resolveEffectiveProjectKey,
  sha1Hex,
  SMARTFLOW_SECTION_HEADING,
  stripAssetRuleFromMarkdown,
  tableExists,
  validateManualSkillSteps,
  validateSafeRegexPattern,
  type ParsedL3Rule,
  type RawAssetRow,
  type ResolvedProject,
  type WorkbenchPathContext,
} from './workbench-types.js';

export interface AssetDeploymentContext extends WorkbenchPathContext {
  readonly handbookStore: FsHandbookStore;
  readonly policyStore: DistillPolicyStore;
  readonly candidateAtomFingerprints: Map<string, string>;
  readonly mergedCandidateFingerprints: Map<string, readonly string[]>;
}

export function handleLegacyAuditAction(
  ctx: Pick<AssetDeploymentContext, 'dbPath' | 'policyStore'>,
  input: {
    readonly assetId: string;
    readonly code: LegacyAssetAuditCode;
    readonly action: 'keep' | 'narrow';
    readonly narrowPattern?: string;
  },
): { readonly ok: boolean; readonly message: string } {
  if (input.action === 'keep') {
    ctx.policyStore.dismissLegacyAuditFinding(input.assetId, input.code);
    return {
      ok: true,
      message: '已保留原规则并关闭本次复检提醒',
    };
  }

  const narrowPattern = asNonEmptyString(input.narrowPattern);
  if (narrowPattern === undefined) {
    return {
      ok: false,
      message: '收窄后的正则表达式不能为空',
    };
  }

  const syntaxCheck = validateSafeRegexPattern(narrowPattern, 'narrowPattern');
  if (!syntaxCheck.ok) {
    return { ok: false, message: syntaxCheck.message };
  }
  try {
    new RegExp(narrowPattern, 'i');
  } catch (error) {
    return {
      ok: false,
      message: `新正则编译失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const broadCheck = isForbiddenBroadRegex(narrowPattern);
  if (broadCheck.forbidden) {
    return {
      ok: false,
      message: broadCheck.reason ?? '新正则仍过于宽泛，拒绝收窄',
    };
  }

  if (!existsSync(ctx.dbPath)) {
    return {
      ok: false,
      message: 'SmartFlow 数据库不存在，无法定位存量规则',
    };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { ok: false, message: 'SmartFlow 数据库缺少 assets 表' };
    }

    const cols = getTableColumns(db, 'assets');
    const selectFinal = cols.has('final_content') ? ', final_content' : '';
    const row = db
      .prepare(
        `SELECT asset_id, target_paths_json${selectFinal}
         FROM assets
         WHERE asset_id = ?
         LIMIT 1`,
      )
      .get(input.assetId) as
      | {
          readonly asset_id?: unknown;
          readonly target_paths_json?: unknown;
          readonly final_content?: unknown;
        }
      | undefined;

    if (row === undefined) {
      return { ok: false, message: '未找到对应的存量规则记录' };
    }

    const targetPaths = parseJsonStringArray(row.target_paths_json);
    const existingJsonPaths = targetPaths.filter(
      (tp) => tp.trim().endsWith('.json') && existsSync(tp),
    );
    if (existingJsonPaths.length === 0) {
      return {
        ok: false,
        message: '未找到该规则对应的 rules.json 文件，无法自动收窄',
      };
    }

    const prevFinalContent = asNonEmptyString(row.final_content) ?? '';
    let originalRuleId: string | undefined;
    let originalPattern: string | undefined;
    if (prevFinalContent.trim().startsWith('{')) {
      try {
        const parsedContent = JSON.parse(prevFinalContent) as Record<string, unknown>;
        const ruleObj = asRecord(parsedContent.rule);
        if (ruleObj !== undefined) {
          originalRuleId = asNonEmptyString(ruleObj.id);
          originalPattern = asNonEmptyString(ruleObj.pattern);
        } else if (typeof parsedContent.pattern === 'string') {
          originalPattern = asNonEmptyString(parsedContent.pattern);
        } else if (Array.isArray(parsedContent.commandGuards)) {
          for (const g of parsedContent.commandGuards) {
            const rec = asRecord(g);
            if (rec !== undefined && rec.assetId === input.assetId) {
              originalRuleId = asNonEmptyString(rec.id);
              originalPattern = asNonEmptyString(rec.pattern);
              break;
            }
          }
        }
      } catch {
        // Ignore malformed final_content JSON
      }
    }

    let updatedRuleRecord: Record<string, unknown> | undefined;
    for (const jsonPath of existingJsonPaths) {
      let doc: Record<string, unknown>;
      try {
        const rawJson = readFileSync(jsonPath, 'utf8');
        const parsed = JSON.parse(rawJson) as unknown;
        const rec = asRecord(parsed);
        if (rec === undefined) continue;
        doc = rec;
      } catch {
        continue;
      }

      const guards = Array.isArray(doc.commandGuards) ? doc.commandGuards : undefined;
      if (guards === undefined) continue;

      let matchedIdx = guards.findIndex((item) => {
        const rec = asRecord(item);
        return rec !== undefined && rec.assetId === input.assetId;
      });
      if (matchedIdx < 0 && originalRuleId !== undefined) {
        matchedIdx = guards.findIndex((item) => {
          const rec = asRecord(item);
          return rec !== undefined && rec.id === originalRuleId;
        });
      }
      if (matchedIdx < 0 && originalPattern !== undefined) {
        matchedIdx = guards.findIndex((item) => {
          const rec = asRecord(item);
          return rec !== undefined && rec.pattern === originalPattern;
        });
      }
      if (matchedIdx < 0) continue;

      const targetRule = asRecord(guards[matchedIdx]);
      if (targetRule === undefined) continue;

      const nextRule: Record<string, unknown> = {
        ...targetRule,
        pattern: narrowPattern,
      };
      const nextGuards = guards.map((item, idx) => (idx === matchedIdx ? nextRule : item));
      const nextDoc: Record<string, unknown> = {
        ...doc,
        commandGuards: nextGuards,
      };
      writeTextFilePreservingSymlinkSync(jsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`);
      updatedRuleRecord = nextRule;
      break;
    }

    if (updatedRuleRecord === undefined) {
      return {
        ok: false,
        message: '在 rules.json 中未找到可精确匹配的规则条目，已保留原文件',
      };
    }

    let nextFinalContent: string;
    if (prevFinalContent.trim().startsWith('{')) {
      try {
        const parsedContent = JSON.parse(prevFinalContent) as Record<string, unknown>;
        const ruleObj = asRecord(parsedContent.rule);
        if (ruleObj !== undefined) {
          nextFinalContent = JSON.stringify(
            {
              ...parsedContent,
              rule: {
                ...ruleObj,
                pattern: narrowPattern,
              },
            },
            null,
            2,
          );
        } else if (typeof parsedContent.pattern === 'string') {
          nextFinalContent = JSON.stringify(
            {
              ...parsedContent,
              pattern: narrowPattern,
            },
            null,
            2,
          );
        } else {
          nextFinalContent = JSON.stringify(
            {
              kind: 'commandGuard',
              rule: updatedRuleRecord,
            },
            null,
            2,
          );
        }
      } catch {
        nextFinalContent = JSON.stringify(
          {
            kind: 'commandGuard',
            rule: updatedRuleRecord,
          },
          null,
          2,
        );
      }
    } else {
      nextFinalContent = JSON.stringify(
        {
          kind: 'commandGuard',
          rule: updatedRuleRecord,
        },
        null,
        2,
      );
    }

    const now = Date.now();
    if (cols.has('final_content') && cols.has('updated_at')) {
      db.prepare(
        'UPDATE assets SET final_content = ?, content_hash = ?, updated_at = ? WHERE asset_id = ?',
      ).run(nextFinalContent, sha1Hex(nextFinalContent), now, input.assetId);
    } else if (cols.has('final_content')) {
      db.prepare(
        'UPDATE assets SET final_content = ?, content_hash = ? WHERE asset_id = ?',
      ).run(nextFinalContent, sha1Hex(nextFinalContent), input.assetId);
    } else {
      db.prepare('UPDATE assets SET content_hash = ? WHERE asset_id = ?').run(
        sha1Hex(nextFinalContent),
        input.assetId,
      );
    }

    ctx.policyStore.dismissLegacyAuditFinding(input.assetId, input.code);
    return {
      ok: true,
      message: '已收窄规则匹配范围并立即生效',
    };
  } catch (error) {
    return {
      ok: false,
      message: `收窄规则失败：${error instanceof Error ? error.message : String(error)}`,
    };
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

export function disableActiveAsset(
  ctx: Pick<AssetDeploymentContext, 'dbPath' | 'homeDir' | 'pathOpts' | 'handbookStore' | 'policyStore'>,
  assetId: string,
): { readonly ok: boolean; readonly message: string } {
  const cleanAssetId = asNonEmptyString(assetId);
  if (cleanAssetId === undefined || !existsSync(ctx.dbPath)) {
    return { ok: false, message: '未找到对应的已启用规则' };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { ok: false, message: '未找到对应的已启用规则' };
    }

    const cols = getTableColumns(db, 'assets');
    const selectExtras = [
      cols.has('project_key') ? ', project_key' : '',
      cols.has('signal_fingerprint') ? ', signal_fingerprint' : '',
      cols.has('final_content') ? ', final_content' : '',
      cols.has('target_paths_json') ? ', target_paths_json' : '',
      cols.has('evidence_signal_ids') ? ', evidence_signal_ids' : '',
    ].join('');

    const row = db
      .prepare(
        `SELECT asset_id, level, scope, title, fingerprint${selectExtras}
         FROM assets
         WHERE asset_id = ?
         LIMIT 1`,
      )
      .get(cleanAssetId) as RawAssetRow | undefined;

    if (row === undefined) {
      return { ok: false, message: '未找到对应的已启用规则' };
    }

    const level = asNonEmptyString(row.level) ?? 'L1_RULE';
    const title = asNonEmptyString(row.title) ?? cleanAssetId;
    const rowProjectKey = asNonEmptyString(row.project_key);
    const fingerprint = asNonEmptyString(row.fingerprint);
    const signalFingerprint = asNonEmptyString(row.signal_fingerprint);
    const finalContent = asNonEmptyString(row.final_content) ?? '';
    const targetPaths = parseJsonStringArray(row.target_paths_json);
    const evidenceSignalIds = parseJsonStringArray(row.evidence_signal_ids);

    if (level === 'L3_HOOK') {
      const l3Meta = extractL3ObservabilityMeta(ctx, cleanAssetId, finalContent, [], new Map());
      const ruleIdSet = new Set(l3Meta.ruleIds);
      for (const tp of targetPaths) {
        if (!tp.trim().endsWith('.json') || !existsSync(tp)) {
          continue;
        }
        try {
          const rawJson = readFileSync(tp, 'utf8');
          const parsed = JSON.parse(rawJson) as unknown;
          const doc = asRecord(parsed);
          if (doc === undefined) continue;

          let fileChanged = false;
          const filterEntries = (key: 'commandGuards' | 'codeRules' | 'deliveryContracts'): void => {
            const arr = doc[key];
            if (!Array.isArray(arr)) return;
            const next = arr.filter((item) => {
              const rec = asRecord(item);
              if (rec === undefined) return true;
              const matchesAsset = rec.assetId === cleanAssetId;
              const entryId = asNonEmptyString(rec.id);
              const matchesRuleId = entryId !== undefined && ruleIdSet.has(entryId);
              return !(matchesAsset || matchesRuleId);
            });
            if (next.length !== arr.length) {
              doc[key] = next;
              fileChanged = true;
            }
          };

          filterEntries('commandGuards');
          filterEntries('codeRules');
          filterEntries('deliveryContracts');

          if (fileChanged) {
            writeTextFilePreservingSymlinkSync(tp, `${JSON.stringify(doc, null, 2)}\n`);
          }
        } catch {
          // Ignore malformed JSON file
        }
      }
    } else if (level === 'L2_SKILL') {
      const slugsToRemove = new Set<string>();
      const skillsBySlug = new Map<string, ManagedExecutableSkill>();
      const skillsByAssetId = new Map<string, ManagedExecutableSkill>();
      for (const s of listExecutableSkillsSync(ctx.pathOpts)) {
        skillsBySlug.set(s.slug, s);
        skillsByAssetId.set(s.assetId, s);
      }
      const matchedSkill = skillsByAssetId.get(cleanAssetId);
      if (matchedSkill !== undefined) {
        slugsToRemove.add(matchedSkill.slug);
      }
      const contentSlugMatch =
        /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(finalContent);
      if (contentSlugMatch?.[1] !== undefined) {
        slugsToRemove.add(contentSlugMatch[1]);
      }
      for (const tp of targetPaths) {
        const slugMatch = /[/\\]skills[/\\]([^/\\]+)[/\\](?:SKILL\.md|scripts[/\\]run\.sh)$/iu.exec(
          tp,
        );
        if (slugMatch?.[1] !== undefined) {
          slugsToRemove.add(slugMatch[1]);
        }
      }
      for (const slug of slugsToRemove) {
        const skillEntry = skillsBySlug.get(slug);
        const candidateCwd =
          asNonEmptyString(skillEntry?.projectCwd) ??
          (rowProjectKey !== undefined &&
          (rowProjectKey.startsWith('/') ||
            rowProjectKey.includes('\\') ||
            existsSync(rowProjectKey))
            ? rowProjectKey
            : undefined);
        if (candidateCwd !== undefined) {
          try {
            removeProjectDeliveryContractSync({
              projectCwd: candidateCwd,
              contractId: `skill-gate:${slug}`,
              homeDir: ctx.homeDir,
              vigilRoot: ctx.pathOpts.vigilRoot,
            });
          } catch {
            // Ignore delivery contract cleanup errors
          }
        }
        try {
          removeExecutableSkill(slug, ctx.pathOpts);
        } catch {
          // Ignore removeExecutableSkill errors
        }
      }
      for (const tp of targetPaths) {
        if (
          existsSync(tp) &&
          (tp.includes('.vigil/handbook/skills') ||
            tp.includes('.vigil\\handbook\\skills') ||
            tp.includes('.vigil/skills') ||
            tp.includes('.vigil\\skills'))
        ) {
          try {
            unlinkSync(tp);
            const parentDir = dirname(tp);
            if (existsSync(parentDir) && readdirSync(parentDir).length === 0) {
              rmSync(parentDir, { recursive: true, force: true });
            }
          } catch {
            // Ignore unlink errors
          }
        }
      }
    } else {
      cleanupL1RuleArtifactsOnDisk(ctx, cleanAssetId, title, targetPaths);
    }

    if (cols.has('dismiss_reason')) {
      db.prepare(
        "UPDATE assets SET status = 'archived', dismiss_reason = 'disabled_by_user' WHERE asset_id = ?",
      ).run(cleanAssetId);
    } else {
      db.prepare("UPDATE assets SET status = 'archived' WHERE asset_id = ?").run(cleanAssetId);
    }

    if (tableExists(db, 'signals')) {
      const resetSignalByIdStmt = db.prepare(
        "UPDATE signals SET status = 'raw' WHERE signal_id = ? AND status != 'raw'",
      );
      for (const signalId of evidenceSignalIds) {
        resetSignalByIdStmt.run(signalId);
      }

      const signalFps = new Set<string>();
      if (signalFingerprint !== undefined) {
        signalFps.add(signalFingerprint);
        const bareSignalFp = signalFingerprint.replace(/^signal:[^:]+:[^:]+:/u, '');
        if (bareSignalFp.length > 0) {
          signalFps.add(bareSignalFp);
        }
      }
      if (signalFps.size > 0) {
        const resetSignalByFpProjStmt =
          rowProjectKey !== undefined
            ? db.prepare(
                "UPDATE signals SET status = 'raw' WHERE fingerprint = ? AND (project_key = ? OR project_key = ? OR project_key IS NULL) AND status != 'raw'",
              )
            : undefined;
        const resetSignalByFpAnyStmt =
          rowProjectKey === undefined
            ? db.prepare(
                "UPDATE signals SET status = 'raw' WHERE fingerprint = ? AND status != 'raw'",
              )
            : undefined;
        for (const fp of signalFps) {
          if (resetSignalByFpProjStmt !== undefined && rowProjectKey !== undefined) {
            resetSignalByFpProjStmt.run(fp, rowProjectKey, basename(rowProjectKey));
          } else if (resetSignalByFpAnyStmt !== undefined) {
            resetSignalByFpAnyStmt.run(fp);
          }
        }
      }
    }

    const seenIds = new Set<string>([cleanAssetId]);
    if (fingerprint !== undefined) {
      seenIds.add(fingerprint);
      seenIds.add(`sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`);
    }
    ctx.policyStore.markCandidatesSeen([...seenIds]);

    return {
      ok: true,
      message: `已停用「${title}」，已退回「经验沉淀」待审列表，可随时重新启用`,
    };
  } catch (error) {
    return {
      ok: false,
      message: `停用规则失败：${error instanceof Error ? error.message : String(error)}`,
    };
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

export interface ResolvedOriginProject {
  readonly originProjectKey?: string;
  readonly originProjectCwd?: string;
  readonly fileHintFiles?: readonly string[];
  readonly fileHintReminder?: string;
  readonly fileHintCategory?: FileHintCategory;
  readonly fileHintAntiPattern?: string;
}

function asProjectCwdPath(candidate: string | undefined): string | undefined {
  const clean = asNonEmptyString(candidate);
  if (clean === undefined) return undefined;
  if (isAbsolute(clean) || /^[A-Za-z]:[\\/]/u.test(clean)) {
    return clean;
  }
  if (clean.includes('/') || clean.includes('\\') || existsSync(clean)) {
    return resolve(clean);
  }
  return undefined;
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = normalizeHintRelativePath(item);
    if (norm.length > 0 && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function normalizeFileHintCategory(raw: unknown): FileHintCategory | undefined {
  if (
    raw === 'troubleshooting_playbook' ||
    raw === 'engineering_redline' ||
    raw === 'handbook_rule'
  ) {
    return raw;
  }
  return undefined;
}

function readProjectMetaBySlug(
  ctx: Pick<WorkbenchPathContext, 'pathOpts'>,
  slug: string,
): { readonly repoRoot: string; readonly projectName?: string } | undefined {
  const metaPath = join(vigilProjectsDir(ctx.pathOpts), slug, 'meta.json');
  if (!existsSync(metaPath)) return undefined;
  try {
    const raw = readFileSync(metaPath, 'utf8');
    const rec = asRecord(JSON.parse(raw) as unknown);
    const repoRoot = asProjectCwdPath(asNonEmptyString(rec?.repoRoot));
    if (repoRoot === undefined) return undefined;
    const projectName = asNonEmptyString(rec?.projectName);
    return {
      repoRoot,
      ...(projectName === undefined ? {} : { projectName }),
    };
  } catch {
    return undefined;
  }
}

function findRetrospectiveItemByAssetId(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  assetId: string,
): {
  readonly projectKey?: string;
  readonly projectName?: string;
  readonly projectCwd?: string;
  readonly affectedFiles?: readonly string[];
  readonly reminder?: string;
  readonly category?: FileHintCategory;
  readonly antiPattern?: string;
} | undefined {
  const dirs = new Set<string>([
    join(resolveVigilRoot(ctx.pathOpts), 'retrospectives'),
    join(ctx.homeDir, '.agentpulse', 'retrospectives'),
  ]);

  let fallbackMatch:
    | {
        readonly projectKey?: string;
        readonly projectName?: string;
        readonly projectCwd?: string;
        readonly affectedFiles?: readonly string[];
        readonly reminder?: string;
        readonly category?: FileHintCategory;
        readonly antiPattern?: string;
      }
    | undefined;

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir)
        .filter((n) => n.endsWith('.json'))
        .sort();
    } catch {
      continue;
    }

    for (const name of names) {
      const filePath = join(dir, name);
      try {
        const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')) as unknown);
        if (parsed === undefined || !Array.isArray(parsed.items)) continue;
        const reportProjectName = asNonEmptyString(parsed.projectName);
        const reportProjectKey = asNonEmptyString(parsed.projectKey);
        const reportProjectCwd =
          asProjectCwdPath(asNonEmptyString(parsed.projectCwd)) ??
          asProjectCwdPath(reportProjectKey);

        for (const rawItem of parsed.items) {
          const item = asRecord(rawItem);
          if (item === undefined) continue;
          const adoptedAssetId = asNonEmptyString(item.adoptedAssetId);
          const itemId = asNonEmptyString(item.itemId);
          const isExactAdopted = adoptedAssetId === assetId;
          const isItemIdMatch = itemId === assetId;
          if (!isExactAdopted && !isItemIdMatch) continue;

          const affectedFiles = normalizeStringArray(item.affectedFiles);
          const solutionBody = asNonEmptyString(item.solutionBody);
          const title = asNonEmptyString(item.title);
          const reminder = solutionBody ?? title;
          const antiPattern = asNonEmptyString(item.antiPattern);
          const category = normalizeFileHintCategory(item.category);

          const result = {
            ...(reportProjectKey === undefined ? {} : { projectKey: reportProjectKey }),
            ...(reportProjectName === undefined ? {} : { projectName: reportProjectName }),
            ...(reportProjectCwd === undefined ? {} : { projectCwd: reportProjectCwd }),
            ...(affectedFiles.length > 0 ? { affectedFiles } : {}),
            ...(reminder === undefined ? {} : { reminder }),
            ...(category === undefined ? {} : { category }),
            ...(antiPattern === undefined ? {} : { antiPattern }),
          };

          if (isExactAdopted) {
            return result;
          }
          fallbackMatch ??= result;
        }
      } catch {
        // Ignore malformed retrospective report JSON
      }
    }
  }

  return fallbackMatch;
}

/**
 * 解析全局规则（含升级前无 `meta_json` 记录的历史规则）的原始归属项目信息。
 */
export function resolveOriginProjectForGlobalAsset(
  db: DatabaseSync,
  row: Pick<RawAssetRow, 'asset_id' | 'project_key' | 'target_paths_json' | 'final_content' | 'meta_json'>,
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts' | 'configPath'> & {
    readonly projectMap?: ReadonlyMap<string, ResolvedProject>;
    readonly includeFileHints?: boolean;
  },
): ResolvedOriginProject {
  const assetId = asNonEmptyString(row.asset_id);
  if (assetId === undefined) {
    return {};
  }

  let originProjectKey: string | undefined;
  let originProjectCwd: string | undefined;
  let fileHintFiles: readonly string[] | undefined;
  let fileHintReminder: string | undefined;
  let fileHintCategory: FileHintCategory | undefined;
  let fileHintAntiPattern: string | undefined;

  // 0. 优先读取 row.meta_json
  const rawMeta = asNonEmptyString(row.meta_json);
  if (rawMeta !== undefined && rawMeta.startsWith('{')) {
    try {
      const meta = asRecord(JSON.parse(rawMeta) as unknown);
      if (meta !== undefined) {
        const metaKey = asNonEmptyString(meta.originProjectKey);
        const metaCwd = asProjectCwdPath(asNonEmptyString(meta.originProjectCwd));
        if (metaKey !== undefined) {
          originProjectKey = metaKey;
        }
        if (metaCwd !== undefined) {
          originProjectCwd = metaCwd;
        } else if (metaKey !== undefined) {
          originProjectCwd = asProjectCwdPath(metaKey);
        }

        const fhRec = asRecord(meta.fileHint);
        if (fhRec !== undefined) {
          const files = normalizeStringArray(fhRec.files);
          if (files.length > 0) {
            fileHintFiles = files;
            fileHintReminder = asNonEmptyString(fhRec.reminder);
            fileHintCategory = normalizeFileHintCategory(fhRec.category);
            fileHintAntiPattern = asNonEmptyString(fhRec.antiPattern);
          }
        }
        if (fileHintFiles === undefined) {
          const directFiles = normalizeStringArray(
            meta.files ?? meta.fileScopes ?? meta.affectedFiles,
          );
          if (directFiles.length > 0) {
            fileHintFiles = directFiles;
          }
        }
      }
    } catch {
      // Ignore malformed meta_json
    }
  }

  let cachedProjectMap: ReadonlyMap<string, ResolvedProject> | undefined = ctx.projectMap;
  const getProjectMap = (): ReadonlyMap<string, ResolvedProject> => {
    if (cachedProjectMap === undefined) {
      try {
        cachedProjectMap = loadProjectMap(db, loadSmartFlowConfig(ctx.configPath), ctx.homeDir);
      } catch {
        cachedProjectMap = new Map();
      }
    }
    return cachedProjectMap;
  };

  const lookupCwdForProject = (nameOrKey: string): string | undefined => {
    const direct = asProjectCwdPath(nameOrKey);
    if (direct !== undefined) return direct;

    const lower = nameOrKey.toLowerCase();
    const projectMap = getProjectMap();
    const exact = projectMap.get(nameOrKey);
    if (exact?.projectCwd !== undefined) {
      return exact.projectCwd;
    }

    let fallbackCwd: string | undefined;
    for (const [key, entry] of projectMap.entries()) {
      if (entry.projectCwd === undefined) continue;
      const base = basename(entry.projectCwd).toLowerCase();
      if (
        key.toLowerCase() === lower ||
        entry.projectName.toLowerCase() === lower ||
        base === lower
      ) {
        if (entry.exists) {
          return entry.projectCwd;
        }
        fallbackCwd ??= entry.projectCwd;
      }
    }
    if (fallbackCwd !== undefined) {
      return fallbackCwd;
    }

    if (tableExists(db, 'sessions')) {
      try {
        const sCols = getTableColumns(db, 'sessions');
        if (sCols.has('cwd')) {
          const selectPk = sCols.has('project_key') ? ', project_key' : '';
          const orderCol = sCols.has('last_active_at')
            ? 'last_active_at DESC'
            : sCols.has('started_at')
              ? 'started_at DESC'
              : 'rowid DESC';
          const sRows = db
            .prepare(`SELECT cwd${selectPk} FROM sessions WHERE cwd IS NOT NULL ORDER BY ${orderCol}`)
            .all() as readonly { readonly cwd?: unknown; readonly project_key?: unknown }[];
          for (const sr of sRows) {
            const cwd = asProjectCwdPath(asNonEmptyString(sr.cwd));
            if (cwd === undefined) continue;
            const pk = asNonEmptyString(sr.project_key);
            if (
              (pk !== undefined && pk.toLowerCase() === lower) ||
              basename(cwd).toLowerCase() === lower
            ) {
              return cwd;
            }
          }
        }
      } catch {
        // Fail-open
      }
    }

    const projectsDir = vigilProjectsDir(ctx.pathOpts);
    if (existsSync(projectsDir)) {
      try {
        for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const meta = readProjectMetaBySlug(ctx, entry.name);
          if (meta === undefined) continue;
          if (
            meta.projectName?.toLowerCase() === lower ||
            basename(meta.repoRoot).toLowerCase() === lower
          ) {
            return meta.repoRoot;
          }
        }
      } catch {
        // Fail-open
      }
    }

    return undefined;
  };

  if (originProjectKey !== undefined && originProjectCwd === undefined) {
    originProjectCwd = lookupCwdForProject(originProjectKey);
  }

  // 兜底 1：扫描 ~/.vigil/retrospectives/*.json 与 ~/.agentpulse/retrospectives/*.json
  const needRetroScan =
    originProjectKey === undefined ||
    originProjectCwd === undefined ||
    (ctx.includeFileHints === true && fileHintFiles === undefined);
  if (needRetroScan) {
    const retroMatch = findRetrospectiveItemByAssetId(ctx, assetId);
    if (retroMatch !== undefined) {
      originProjectKey ??= retroMatch.projectName ?? retroMatch.projectKey;
      originProjectCwd ??= retroMatch.projectCwd;
      if (originProjectCwd === undefined && originProjectKey !== undefined) {
        originProjectCwd = lookupCwdForProject(originProjectKey);
      }
      if (fileHintFiles === undefined && retroMatch.affectedFiles !== undefined) {
        fileHintFiles = retroMatch.affectedFiles;
        fileHintReminder ??= retroMatch.reminder;
        fileHintCategory ??= retroMatch.category;
        fileHintAntiPattern ??= retroMatch.antiPattern;
      }
    }
  }

  // 兜底 2：asset_id 匹配 /^retro_([a-z0-9-]+?)_/iu
  if (originProjectKey === undefined || originProjectCwd === undefined) {
    const retroIdMatch = /^retro_([a-z0-9-]+?)_/iu.exec(assetId);
    if (retroIdMatch?.[1] !== undefined) {
      originProjectKey ??= retroIdMatch[1];
      originProjectCwd ??= lookupCwdForProject(retroIdMatch[1]);
    }
  }

  // 兜底 3：查询 policy_hits 最近非空 project_key
  if (
    (originProjectKey === undefined || originProjectCwd === undefined) &&
    tableExists(db, 'policy_hits')
  ) {
    try {
      const pCols = getTableColumns(db, 'policy_hits');
      if (pCols.has('asset_id') && pCols.has('project_key')) {
        const hitRow = db
          .prepare(
            `SELECT project_key
             FROM policy_hits
             WHERE asset_id = ? AND project_key IS NOT NULL AND TRIM(project_key) != ''
             ORDER BY timestamp DESC
             LIMIT 1`,
          )
          .get(assetId) as { readonly project_key?: unknown } | undefined;
        const hitProjectKey = asNonEmptyString(hitRow?.project_key);
        if (hitProjectKey !== undefined) {
          originProjectKey ??= hitProjectKey;
          originProjectCwd ??= lookupCwdForProject(hitProjectKey);
        }
      }
    } catch {
      // Fail-open
    }
  }

  // 兜底 4：检查 target_paths_json / final_content 中是否含 ~/.vigil/projects/<slug>/... 历史路径
  if (originProjectKey === undefined || originProjectCwd === undefined) {
    const searchCandidates = [
      ...parseJsonStringArray(row.target_paths_json),
      ...(asNonEmptyString(row.final_content) !== undefined
        ? [asNonEmptyString(row.final_content)!]
        : []),
    ];
    for (const candidate of searchCandidates) {
      const slugPatterns = [
        /[/\\]projects[/\\]([a-z0-9-]+)[/\\]/giu,
        /[/\\]handbook[/\\]projects[/\\]([a-z0-9-]+)\.md/giu,
      ];
      for (const re of slugPatterns) {
        for (const m of candidate.matchAll(re)) {
          const slug = m[1];
          if (slug === undefined) continue;
          const meta = readProjectMetaBySlug(ctx, slug);
          if (meta !== undefined) {
            originProjectCwd ??= meta.repoRoot;
            originProjectKey ??= meta.projectName ?? basename(meta.repoRoot);
          }
        }
      }
    }
  }

  if (originProjectKey === undefined) {
    const rowProjKey = asNonEmptyString(row.project_key);
    if (rowProjKey !== undefined) {
      originProjectKey = rowProjKey;
      originProjectCwd ??= lookupCwdForProject(rowProjKey);
    }
  }

  if (originProjectKey === undefined && originProjectCwd !== undefined) {
    originProjectKey = basename(originProjectCwd) || originProjectCwd;
  }

  return {
    ...(originProjectKey === undefined ? {} : { originProjectKey }),
    ...(originProjectCwd === undefined ? {} : { originProjectCwd }),
    ...(fileHintFiles === undefined ? {} : { fileHintFiles }),
    ...(fileHintReminder === undefined ? {} : { fileHintReminder }),
    ...(fileHintCategory === undefined ? {} : { fileHintCategory }),
    ...(fileHintAntiPattern === undefined ? {} : { fileHintAntiPattern }),
  };
}

export function promoteActiveAssetToGlobal(
  ctx: Pick<AssetDeploymentContext, 'dbPath' | 'homeDir' | 'pathOpts' | 'handbookStore' | 'configPath'>,
  assetId: string,
): { readonly ok: boolean; readonly message: string } {
  const cleanAssetId = asNonEmptyString(assetId);
  if (cleanAssetId === undefined || !existsSync(ctx.dbPath)) {
    return { ok: false, message: '未找到对应的已启用规则' };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { ok: false, message: '未找到对应的已启用规则' };
    }

    const tableInfo = db.prepare('PRAGMA table_info(assets)').all() as readonly {
      readonly name?: unknown;
      readonly notnull?: unknown;
    }[];
    const cols = new Set<string>();
    let projectKeyNotNull = false;
    for (const info of tableInfo) {
      if (typeof info.name === 'string' && info.name.length > 0) {
        cols.add(info.name);
        if (info.name === 'project_key' && info.notnull === 1) {
          projectKeyNotNull = true;
        }
      }
    }

    const selectExtras = [
      cols.has('project_key') ? ', project_key' : '',
      cols.has('final_content') ? ', final_content' : '',
      cols.has('target_paths_json') ? ', target_paths_json' : '',
      cols.has('created_at') ? ', created_at' : '',
      cols.has('adopted_at') ? ', adopted_at' : '',
      cols.has('meta_json') ? ', meta_json' : '',
    ].join('');

    const row = db
      .prepare(
        `SELECT asset_id, level, scope, title, fingerprint${selectExtras}
         FROM assets
         WHERE asset_id = ?
         LIMIT 1`,
      )
      .get(cleanAssetId) as RawAssetRow | undefined;

    if (row === undefined) {
      return { ok: false, message: '未找到对应的已启用规则' };
    }

    const scope = asNonEmptyString(row.scope) ?? 'project';
    if (scope === 'global') {
      return { ok: false, message: '该规则已经是全局生效' };
    }

    const level = asNonEmptyString(row.level) ?? 'L1_RULE';
    if (level === 'L2_SKILL') {
      return {
        ok: false,
        message: '专属技能绑定具体项目命令与路径，暂不支持升级为全局规则',
      };
    }

    const title = asNonEmptyString(row.title) ?? cleanAssetId;
    const rowProjectKey = asNonEmptyString(row.project_key);
    const finalContent = asNonEmptyString(row.final_content) ?? '';
    const targetPaths = parseJsonStringArray(row.target_paths_json);
    const globalProjectKey = projectKeyNotNull ? '' : null;

    const resolvedOrigin = resolveOriginProjectForGlobalAsset(db, row, ctx);
    const effectiveOriginKey = rowProjectKey ?? resolvedOrigin.originProjectKey;

    const resolveCwdFromDiskPaths = (paths: readonly string[]): string | undefined => {
      for (const tp of paths) {
        const trimmed = tp.trim();
        const dotPulseMatch = /^(.*)[/\\]\.agentpulse[/\\]rules\.json$/iu.exec(trimmed);
        if (dotPulseMatch?.[1] !== undefined) {
          const candidate = asProjectCwdPath(dotPulseMatch[1]);
          if (candidate !== undefined) return candidate;
        }
        const slugMatch =
          /[/\\]projects[/\\]([a-z0-9-]+)[/\\]/iu.exec(trimmed) ??
          /[/\\]handbook[/\\]projects[/\\]([a-z0-9-]+)\.md$/iu.exec(trimmed);
        if (slugMatch?.[1] !== undefined) {
          const meta = readProjectMetaBySlug(ctx, slugMatch[1]);
          if (meta !== undefined) return meta.repoRoot;
        }
      }
      return undefined;
    };

    const existingFileHint =
      level === 'L1_RULE'
        ? findFileHintRuleByAssetIdAcrossProjectsSync(cleanAssetId, ctx.pathOpts)
        : undefined;

    const updateAssetAsGlobal = (
      targetPath: string,
      extraPathsForCwd: readonly string[] = [],
    ): void => {
      const originProjectCwd =
        asProjectCwdPath(rowProjectKey) ??
        resolveCwdFromDiskPaths([...extraPathsForCwd, ...targetPaths]) ??
        resolvedOrigin.originProjectCwd;
      const setClauses = ["scope = 'global'"];
      const params: Array<string | number | null> = [];
      if (cols.has('project_key')) {
        setClauses.push('project_key = ?');
        params.push(globalProjectKey);
      }
      if (
        cols.has('meta_json') &&
        (effectiveOriginKey !== undefined ||
          originProjectCwd !== undefined ||
          existingFileHint !== undefined)
      ) {
        setClauses.push('meta_json = ?');
        params.push(
          mergeAssetMetaJson(row.meta_json, {
            ...(effectiveOriginKey === undefined ? {} : { originProjectKey: effectiveOriginKey }),
            ...(originProjectCwd === undefined ? {} : { originProjectCwd }),
            ...(existingFileHint === undefined
              ? {}
              : {
                  fileHint: {
                    files: existingFileHint.files,
                    reminder: existingFileHint.reminder,
                    category: existingFileHint.category,
                    ...(existingFileHint.antiPattern === undefined
                      ? {}
                      : { antiPattern: existingFileHint.antiPattern }),
                  },
                }),
            promotedToGlobalAt: Date.now(),
          }),
        );
      }
      if (cols.has('target_paths_json')) {
        setClauses.push('target_paths_json = ?');
        params.push(JSON.stringify([targetPath]));
      }
      if (cols.has('updated_at')) {
        setClauses.push('updated_at = ?');
        params.push(Date.now());
      }
      params.push(cleanAssetId);
      db!.prepare(`UPDATE assets SET ${setClauses.join(', ')} WHERE asset_id = ?`).run(
        ...params,
      );
    };

    if (level === 'L3_HOOK') {
      const globalPolicyPath = defaultGlobalPolicyPath(ctx.homeDir);
      const resolvedGlobalPolicyPath = resolve(globalPolicyPath);
      const l3Meta = extractL3ObservabilityMeta(
        ctx,
        cleanAssetId,
        finalContent,
        targetPaths,
        new Map(),
      );
      const ruleIdSet = new Set(l3Meta.ruleIds);

      type PolicyRuleSection = 'commandGuards' | 'codeRules';
      const collected: Record<PolicyRuleSection, Record<string, unknown>[]> = {
        commandGuards: [],
        codeRules: [],
      };
      let foundDeliveryContractOnly = false;
      const matchedRuleIds = new Set<string>(ruleIdSet);
      const sourceJsonPaths: string[] = [];

      const scanPolicyFiles = (candidates: readonly string[]): void => {
        const seenPaths = new Set<string>();
        for (const rawPath of candidates) {
          const trimmed = rawPath.trim();
          if (!trimmed.endsWith('.json') || !existsSync(trimmed)) {
            continue;
          }
          const resolvedPath = resolve(trimmed);
          if (resolvedPath === resolvedGlobalPolicyPath || seenPaths.has(resolvedPath)) {
            continue;
          }
          seenPaths.add(resolvedPath);
          try {
            const rawJson = readFileSync(trimmed, 'utf8');
            const doc = asRecord(JSON.parse(rawJson) as unknown);
            if (doc === undefined) continue;

            let fileMatched = false;
            for (const key of ['commandGuards', 'codeRules'] as const) {
              const arr = doc[key];
              if (!Array.isArray(arr)) continue;
              for (const item of arr) {
                const rec = asRecord(item);
                if (rec === undefined) continue;
                const matchesAsset = rec.assetId === cleanAssetId;
                const entryId = asNonEmptyString(rec.id);
                const matchesRuleId = entryId !== undefined && ruleIdSet.has(entryId);
                if (!matchesAsset && !matchesRuleId) continue;

                const normalizedEntry: Record<string, unknown> =
                  rec.assetId === undefined ? { ...rec, assetId: cleanAssetId } : { ...rec };
                collected[key].push(normalizedEntry);
                if (entryId !== undefined) {
                  matchedRuleIds.add(entryId);
                }
                fileMatched = true;
              }
            }
            if (Array.isArray(doc.deliveryContracts)) {
              for (const item of doc.deliveryContracts) {
                const rec = asRecord(item);
                if (rec === undefined) continue;
                const entryId = asNonEmptyString(rec.id);
                if (
                  rec.assetId === cleanAssetId ||
                  (entryId !== undefined && ruleIdSet.has(entryId))
                ) {
                  foundDeliveryContractOnly = true;
                }
              }
            }
            if (fileMatched) {
              sourceJsonPaths.push(trimmed);
            }
          } catch {
            // Ignore malformed policy JSON
          }
        }
      };

      scanPolicyFiles(targetPaths);

      const totalFromTargets =
        collected.commandGuards.length + collected.codeRules.length;

      if (totalFromTargets === 0) {
        const fallbackPaths: string[] = [];
        const projectsDir = vigilProjectsDir(ctx.pathOpts);
        if (existsSync(projectsDir)) {
          try {
            for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
              if (!entry.isDirectory()) continue;
              fallbackPaths.push(join(projectsDir, entry.name, 'rules.json'));
            }
          } catch {
            // Ignore directory read errors
          }
        }
        if (
          rowProjectKey !== undefined &&
          (rowProjectKey.startsWith('/') || rowProjectKey.includes('\\'))
        ) {
          fallbackPaths.push(vigilProjectPolicyPath(rowProjectKey, ctx.pathOpts));
          fallbackPaths.push(join(rowProjectKey, '.agentpulse', 'rules.json'));
        }
        scanPolicyFiles(fallbackPaths);
      }

      const totalFromFiles =
        collected.commandGuards.length + collected.codeRules.length;

      if (totalFromFiles === 0 && finalContent.trim().startsWith('{')) {
        const parsedFromContent = parseAndValidateL3Rule(finalContent, cleanAssetId);
        if (parsedFromContent.ok) {
          if (parsedFromContent.parsed.kind === 'deliveryContract') {
            foundDeliveryContractOnly = true;
          } else {
            const ruleRec = {
              ...(parsedFromContent.parsed.rule as unknown as Record<string, unknown>),
              assetId: cleanAssetId,
            };
            const targetKey: PolicyRuleSection =
              parsedFromContent.parsed.kind === 'commandGuard'
                ? 'commandGuards'
                : 'codeRules';
            collected[targetKey].push(ruleRec);
          }
        } else {
          try {
            const doc = asRecord(JSON.parse(finalContent) as unknown);
            if (doc !== undefined) {
              for (const key of ['commandGuards', 'codeRules'] as const) {
                const arr = doc[key];
                if (!Array.isArray(arr)) continue;
                for (const item of arr) {
                  const rec = asRecord(item);
                  if (rec === undefined) continue;
                  const entryId = asNonEmptyString(rec.id);
                  if (
                    rec.assetId === cleanAssetId ||
                    (entryId !== undefined && ruleIdSet.has(entryId))
                  ) {
                    collected[key].push(
                      rec.assetId === undefined ? { ...rec, assetId: cleanAssetId } : { ...rec },
                    );
                  }
                }
              }
            }
          } catch {
            // Ignore malformed finalContent
          }
        }
      }

      const totalCollected =
        collected.commandGuards.length + collected.codeRules.length;

      if (totalCollected === 0) {
        return {
          ok: false,
          message: foundDeliveryContractOnly
            ? '交付契约规则暂不支持升级为全局硬拦截，仅支持命令守卫与代码红线'
            : '未在项目策略文件中找到对应的硬拦截规则定义',
        };
      }

      let globalDoc: Record<string, unknown> = {
        version: 1,
        commandGuards: [],
        codeRules: [],
        deliveryContracts: [],
      };
      if (existsSync(globalPolicyPath)) {
        try {
          const rawGlobal = readFileSync(globalPolicyPath, 'utf8').trim();
          if (rawGlobal.length > 0) {
            const parsedGlobal = asRecord(JSON.parse(rawGlobal) as unknown);
            if (parsedGlobal !== undefined) {
              globalDoc = {
                ...parsedGlobal,
                version: typeof parsedGlobal.version === 'number' ? parsedGlobal.version : 1,
                commandGuards: Array.isArray(parsedGlobal.commandGuards)
                  ? [...parsedGlobal.commandGuards]
                  : [],
                codeRules: Array.isArray(parsedGlobal.codeRules)
                  ? [...parsedGlobal.codeRules]
                  : [],
                deliveryContracts: Array.isArray(parsedGlobal.deliveryContracts)
                  ? [...parsedGlobal.deliveryContracts]
                  : [],
              };
            }
          }
        } catch {
          // Reinitialize malformed global policy file
        }
      }

      // 绝不将项目交付契约复制到全局 rules.json，仅搬运 commandGuards / codeRules
      for (const key of ['commandGuards', 'codeRules'] as const) {
        const itemsToUpsert = collected[key];
        if (itemsToUpsert.length === 0) continue;
        const existingList = Array.isArray(globalDoc[key]) ? [...(globalDoc[key] as unknown[])] : [];
        for (const incoming of itemsToUpsert) {
          const incomingId = asNonEmptyString(incoming.id);
          const incomingAssetId = asNonEmptyString(incoming.assetId);
          const existingIdx = existingList.findIndex((item) => {
            const rec = asRecord(item);
            if (rec === undefined) return false;
            const recId = asNonEmptyString(rec.id);
            const recAssetId = asNonEmptyString(rec.assetId);
            return (
              (incomingId !== undefined && recId === incomingId) ||
              (incomingAssetId !== undefined && recAssetId === incomingAssetId)
            );
          });
          if (existingIdx >= 0) {
            existingList[existingIdx] = incoming;
          } else {
            existingList.push(incoming);
          }
        }
        globalDoc[key] = existingList;
      }

      writeTextFilePreservingSymlinkSync(
        globalPolicyPath,
        `${JSON.stringify(globalDoc, null, 2)}\n`,
      );

      const removedSourcePaths = new Set<string>();
      for (const srcPath of sourceJsonPaths) {
        const resolvedSrc = resolve(srcPath);
        if (resolvedSrc === resolvedGlobalPolicyPath || removedSourcePaths.has(resolvedSrc)) {
          continue;
        }
        removedSourcePaths.add(resolvedSrc);
        try {
          const rawJson = readFileSync(srcPath, 'utf8');
          const doc = asRecord(JSON.parse(rawJson) as unknown);
          if (doc === undefined) continue;

          let fileChanged = false;
          for (const key of ['commandGuards', 'codeRules', 'deliveryContracts'] as const) {
            const arr = doc[key];
            if (!Array.isArray(arr)) continue;
            const next = arr.filter((item) => {
              const rec = asRecord(item);
              if (rec === undefined) return true;
              const entryId = asNonEmptyString(rec.id);
              return !(
                rec.assetId === cleanAssetId ||
                (entryId !== undefined && matchedRuleIds.has(entryId))
              );
            });
            if (next.length !== arr.length) {
              doc[key] = next;
              fileChanged = true;
            }
          }

          if (fileChanged) {
            writeTextFilePreservingSymlinkSync(
              srcPath,
              `${JSON.stringify(doc, null, 2)}\n`,
            );
          }
        } catch {
          // Ignore malformed source policy JSON
        }
      }

      updateAssetAsGlobal(globalPolicyPath, sourceJsonPaths);
      return {
        ok: true,
        message: '已升级为全局硬拦截（对本机所有项目生效）',
      };
    }

    // L1_RULE（规矩 / 排障避坑 / 项目红线）
    const storedRules = ctx.handbookStore.listRulesSync();
    const existingStoredRule = storedRules.find((r) => r.id === cleanAssetId);

    const normalizeL1Topic = (rawTopic: string | undefined): HandbookRuleTopic => {
      if (
        rawTopic === 'boundary' ||
        rawTopic === 'trap' ||
        rawTopic === 'workflow' ||
        rawTopic === 'context'
      ) {
        return rawTopic;
      }
      return 'context';
    };

    const escapedAssetId = cleanAssetId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const vigilBlockByIdRe = new RegExp(
      `<!--\\s*vigil-rule:start\\s+id=${escapedAssetId}\\s+([^>]*?)-->\\r?\\n([\\s\\S]*?)<!--\\s*vigil-rule:end\\s*-->`,
      'u',
    );

    let inferredTopic: string | undefined = existingStoredRule?.topic;
    let extractedBodyFromTarget: string | undefined;
    for (const tp of targetPaths) {
      if (!tp.trim().endsWith('.md') || !existsSync(tp)) {
        continue;
      }
      try {
        const mdText = readFileSync(tp, 'utf8');
        const blockMatch = vigilBlockByIdRe.exec(mdText);
        if (blockMatch !== null) {
          const headerMeta = blockMatch[1] ?? '';
          const topicMatch = /\btopic=([^\s>]+)/u.exec(headerMeta);
          if (inferredTopic === undefined && topicMatch?.[1] !== undefined) {
            inferredTopic = topicMatch[1];
          }
          if (extractedBodyFromTarget === undefined) {
            const inner = (blockMatch[2] ?? '').replace(/^\s*-\s*\*来源：.*\*$/gmu, '').trim();
            if (inner.length > 0) {
              extractedBodyFromTarget = extractHandbookRuleBody(inner, title);
            }
          }
        }
      } catch {
        // Ignore unreadable markdown file
      }
    }

    if (inferredTopic === undefined && finalContent.length > 0) {
      const topicMatch = /\btopic=([^\s>]+)/u.exec(finalContent);
      if (topicMatch?.[1] !== undefined) {
        inferredTopic = topicMatch[1];
      }
    }

    const ruleTitle = cleanRuleTitle(existingStoredRule?.title ?? title);
    const ruleBody =
      (existingStoredRule?.body !== undefined && existingStoredRule.body.trim().length > 0
        ? existingStoredRule.body
        : undefined) ??
      (finalContent.trim().length > 0
        ? extractHandbookRuleBody(finalContent, ruleTitle)
        : undefined) ??
      extractedBodyFromTarget ??
      ruleTitle;
    const topic = normalizeL1Topic(inferredTopic);
    const createdAt =
      existingStoredRule?.createdAt ??
      normalizeTimestampMs(row.adopted_at) ??
      normalizeTimestampMs(row.created_at) ??
      Date.now();

    const storedGlobal = ctx.handbookStore.upsertRuleSync({
      id: cleanAssetId,
      title: ruleTitle,
      body: ruleBody,
      scope: 'global',
      topic,
      origin: existingStoredRule?.origin ?? '沉淀工坊',
      ...(existingStoredRule?.evidence === undefined
        ? {}
        : { evidence: existingStoredRule.evidence }),
      createdAt,
    });

    const globalHandbookPath = storedGlobal.filePath;
    const resolvedGlobalHandbookPath = resolve(globalHandbookPath);
    let cleanedExtraHandbookFile = false;

    for (const tp of targetPaths) {
      if (!existsSync(tp) || resolve(tp) === resolvedGlobalHandbookPath) {
        continue;
      }
      try {
        const existing = readFileSync(tp, 'utf8');
        const vigilStripRe = new RegExp(
          `<!--\\s*vigil-rule:start\\s+id=${escapedAssetId}\\s+[^>]*-->\\r?\\n[\\s\\S]*?<!--\\s*vigil-rule:end\\s*-->`,
          'gu',
        );
        let nextContent = existing;
        let changed = false;

        if (vigilStripRe.test(existing)) {
          nextContent = existing
            .replace(vigilStripRe, '')
            .replace(/\n{3,}/gu, '\n\n')
            .replace(/\s+$/u, '\n');
          changed = nextContent !== existing;
        } else {
          const stripped = stripAssetRuleFromMarkdown(existing, cleanAssetId, title);
          if (stripped.changed) {
            nextContent = stripped.content;
            changed = true;
          }
        }

        if (!changed) {
          continue;
        }

        const inHandbook =
          tp.includes('.vigil/handbook') || tp.includes('.vigil\\handbook');
        if (inHandbook) {
          cleanedExtraHandbookFile = true;
          const hasRulesLeft =
            nextContent.length > 0 &&
            (/(?:^|\n)#{2,4}\s+/u.test(nextContent) ||
              /(?:^|\n)\s*[-*]\s+/u.test(nextContent) ||
              nextContent.includes('<!-- vigil-rule:start'));
          if (!hasRulesLeft) {
            unlinkSync(tp);
          } else {
            writeTextFilePreservingSymlinkSync(tp, nextContent);
          }
        } else {
          writeTextFilePreservingSymlinkSync(tp, nextContent);
        }
      } catch {
        // Ignore markdown cleanup errors
      }
    }

    if (cleanedExtraHandbookFile) {
      ctx.handbookStore.rebuildSkillIndexSync();
    }

    if (rowProjectKey !== undefined) {
      try {
        removeProjectFileHintSync(rowProjectKey, cleanAssetId, ctx.pathOpts);
      } catch {
        // Ignore file hint cleanup errors
      }
    }
    try {
      removeFileHintByAssetIdAcrossProjectsSync(cleanAssetId, ctx.pathOpts);
    } catch {
      // Ignore cross-project file hint cleanup errors
    }

    updateAssetAsGlobal(globalHandbookPath);
    return {
      ok: true,
      message: '已升级为全局规矩（已同步至全部 AI 工具全局生效）',
    };
  } catch (error) {
    return {
      ok: false,
      message: `升级为全局规则失败：${error instanceof Error ? error.message : String(error)}`,
    };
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

function extractFilesFromFinalContent(finalContent: string): string[] {
  const trimmed = finalContent.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith('{')) {
    try {
      const parsed = asRecord(JSON.parse(trimmed) as unknown);
      if (parsed !== undefined) {
        const direct = normalizeStringArray(
          parsed.files ?? parsed.affectedFiles ?? parsed.fileScopes,
        );
        if (direct.length > 0) return direct;
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  const lineMatch = /关联文件(?:范围)?\s*[:：]\s*([^\n]+)/u.exec(trimmed);
  if (lineMatch?.[1] !== undefined) {
    const tokens: string[] = [];
    for (const m of lineMatch[1].matchAll(/`([^`]+)`/gu)) {
      if (m[1] !== undefined) tokens.push(m[1]);
    }
    if (tokens.length > 0) {
      return normalizeStringArray(tokens);
    }
  }
  return [];
}

export function demoteActiveAssetToProject(
  ctx: Pick<
    AssetDeploymentContext,
    'dbPath' | 'homeDir' | 'pathOpts' | 'handbookStore' | 'configPath'
  >,
  assetId: string,
): { readonly ok: boolean; readonly message: string } {
  const cleanAssetId = asNonEmptyString(assetId);
  if (cleanAssetId === undefined || !existsSync(ctx.dbPath)) {
    return { ok: false, message: '未找到对应的已启用规则' };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { ok: false, message: '未找到对应的已启用规则' };
    }

    const cols = getTableColumns(db, 'assets');
    const selectExtras = [
      cols.has('project_key') ? ', project_key' : '',
      cols.has('final_content') ? ', final_content' : '',
      cols.has('target_paths_json') ? ', target_paths_json' : '',
      cols.has('created_at') ? ', created_at' : '',
      cols.has('adopted_at') ? ', adopted_at' : '',
      cols.has('meta_json') ? ', meta_json' : '',
    ].join('');

    const row = db
      .prepare(
        `SELECT asset_id, level, scope, status, title, fingerprint${selectExtras}
         FROM assets
         WHERE asset_id = ?
         LIMIT 1`,
      )
      .get(cleanAssetId) as RawAssetRow | undefined;

    if (row === undefined) {
      return { ok: false, message: '未找到对应的已启用规则' };
    }

    const status = asNonEmptyString(row.status) ?? 'draft';
    if (status !== 'active') {
      return { ok: false, message: '仅已启用的规则支持退回原项目' };
    }

    const scope = asNonEmptyString(row.scope) ?? 'project';
    if (scope !== 'global') {
      return { ok: false, message: '该规则当前已是项目级生效，无需退回' };
    }

    const level = asNonEmptyString(row.level) ?? 'L1_RULE';
    if (level !== 'L3_HOOK' && level !== 'L1_RULE') {
      return {
        ok: false,
        message: '仅硬拦截与规矩支持退回原项目',
      };
    }

    const origin = resolveOriginProjectForGlobalAsset(db, row, {
      ...ctx,
      includeFileHints: level === 'L1_RULE',
    });
    const originProjectCwd = origin.originProjectCwd;
    if (originProjectCwd === undefined) {
      return {
        ok: false,
        message: '未找到该全局规则的原项目目录，无法退回',
      };
    }
    const originProjectKey =
      origin.originProjectKey ?? (basename(originProjectCwd) || originProjectCwd);

    const title = asNonEmptyString(row.title) ?? cleanAssetId;
    const finalContent = asNonEmptyString(row.final_content) ?? '';
    const targetPaths = parseJsonStringArray(row.target_paths_json);
    const now = Date.now();

    const updateAssetAsProject = (nextPaths: readonly string[]): void => {
      const setClauses = ["scope = 'project'"];
      const params: Array<string | number | null> = [];
      if (cols.has('project_key')) {
        setClauses.push('project_key = ?');
        params.push(originProjectKey);
      }
      if (cols.has('target_paths_json')) {
        setClauses.push('target_paths_json = ?');
        params.push(JSON.stringify(nextPaths));
      }
      if (cols.has('updated_at')) {
        setClauses.push('updated_at = ?');
        params.push(now);
      }
      if (cols.has('meta_json')) {
        setClauses.push('meta_json = ?');
        params.push(
          mergeAssetMetaJson(row.meta_json, {
            originProjectKey,
            originProjectCwd,
            demotedToProjectAt: now,
          }),
        );
      }
      params.push(cleanAssetId);
      db!.prepare(`UPDATE assets SET ${setClauses.join(', ')} WHERE asset_id = ?`).run(
        ...params,
      );
    };

    if (level === 'L3_HOOK') {
      const globalPolicyPath = defaultGlobalPolicyPath(ctx.homeDir);
      const projectPolicyPath = vigilProjectPolicyPath(originProjectCwd, ctx.pathOpts);
      const resolvedProjectPolicyPath = resolve(projectPolicyPath);
      const l3Meta = extractL3ObservabilityMeta(
        ctx,
        cleanAssetId,
        finalContent,
        targetPaths,
        new Map(),
        'global',
        undefined,
        row.meta_json,
      );
      const ruleIdSet = new Set(l3Meta.ruleIds);

      type PolicyRuleSection = 'commandGuards' | 'codeRules';
      const collected: Record<PolicyRuleSection, Record<string, unknown>[]> = {
        commandGuards: [],
        codeRules: [],
      };
      const matchedRuleIds = new Set<string>(ruleIdSet);

      const candidateGlobalJsonPaths = new Set<string>([globalPolicyPath]);
      for (const tp of targetPaths) {
        const trimmed = tp.trim();
        if (trimmed.endsWith('.json') && resolve(trimmed) !== resolvedProjectPolicyPath) {
          candidateGlobalJsonPaths.add(trimmed);
        }
      }

      for (const jsonPath of candidateGlobalJsonPaths) {
        if (!existsSync(jsonPath)) continue;
        try {
          const doc = asRecord(JSON.parse(readFileSync(jsonPath, 'utf8')) as unknown);
          if (doc === undefined) continue;

          let fileChanged = false;
          for (const key of ['commandGuards', 'codeRules'] as const) {
            const arr = doc[key];
            if (!Array.isArray(arr)) continue;
            const remaining: unknown[] = [];
            let sectionChanged = false;
            for (const item of arr) {
              const rec = asRecord(item);
              if (rec === undefined) {
                remaining.push(item);
                continue;
              }
              const entryId = asNonEmptyString(rec.id);
              const matches =
                rec.assetId === cleanAssetId ||
                (entryId !== undefined && matchedRuleIds.has(entryId));
              if (!matches) {
                remaining.push(item);
                continue;
              }
              sectionChanged = true;
              fileChanged = true;
              const normalizedEntry: Record<string, unknown> =
                rec.assetId === undefined ? { ...rec, assetId: cleanAssetId } : { ...rec };
              collected[key].push(normalizedEntry);
              if (entryId !== undefined) {
                matchedRuleIds.add(entryId);
              }
            }
            if (sectionChanged) {
              doc[key] = remaining;
            }
          }

          if (fileChanged) {
            writeTextFilePreservingSymlinkSync(jsonPath, `${JSON.stringify(doc, null, 2)}\n`);
          }
        } catch {
          // Ignore malformed global policy JSON
        }
      }

      if (
        collected.commandGuards.length + collected.codeRules.length === 0 &&
        finalContent.trim().startsWith('{')
      ) {
        const parsedFromContent = parseAndValidateL3Rule(finalContent, cleanAssetId);
        if (parsedFromContent.ok && parsedFromContent.parsed.kind !== 'deliveryContract') {
          const ruleRec = {
            ...(parsedFromContent.parsed.rule as unknown as Record<string, unknown>),
            assetId: cleanAssetId,
          };
          const targetKey: PolicyRuleSection =
            parsedFromContent.parsed.kind === 'commandGuard' ? 'commandGuards' : 'codeRules';
          collected[targetKey].push(ruleRec);
        } else {
          try {
            const doc = asRecord(JSON.parse(finalContent) as unknown);
            if (doc !== undefined) {
              for (const key of ['commandGuards', 'codeRules'] as const) {
                const arr = doc[key];
                if (!Array.isArray(arr)) continue;
                for (const item of arr) {
                  const rec = asRecord(item);
                  if (rec === undefined) continue;
                  const entryId = asNonEmptyString(rec.id);
                  if (
                    rec.assetId === cleanAssetId ||
                    (entryId !== undefined && ruleIdSet.has(entryId))
                  ) {
                    collected[key].push(
                      rec.assetId === undefined ? { ...rec, assetId: cleanAssetId } : { ...rec },
                    );
                  }
                }
              }
            }
          } catch {
            // Ignore malformed finalContent
          }
        }
      }

      if (collected.commandGuards.length + collected.codeRules.length === 0) {
        return {
          ok: false,
          message: '未在全局策略文件中找到对应的硬拦截规则定义',
        };
      }

      let projectDoc: Record<string, unknown> = {
        version: 1,
        commandGuards: [],
        codeRules: [],
        deliveryContracts: [],
      };
      if (existsSync(projectPolicyPath)) {
        try {
          const rawProj = readFileSync(projectPolicyPath, 'utf8').trim();
          if (rawProj.length > 0) {
            const parsedProj = asRecord(JSON.parse(rawProj) as unknown);
            if (parsedProj !== undefined) {
              projectDoc = {
                ...parsedProj,
                version: typeof parsedProj.version === 'number' ? parsedProj.version : 1,
                commandGuards: Array.isArray(parsedProj.commandGuards)
                  ? [...parsedProj.commandGuards]
                  : [],
                codeRules: Array.isArray(parsedProj.codeRules) ? [...parsedProj.codeRules] : [],
                deliveryContracts: Array.isArray(parsedProj.deliveryContracts)
                  ? [...parsedProj.deliveryContracts]
                  : [],
              };
            }
          }
        } catch {
          // Reinitialize malformed project policy file
        }
      }

      for (const key of ['commandGuards', 'codeRules'] as const) {
        const itemsToUpsert = collected[key];
        if (itemsToUpsert.length === 0) continue;
        const existingList = Array.isArray(projectDoc[key])
          ? [...(projectDoc[key] as unknown[])]
          : [];
        for (const incoming of itemsToUpsert) {
          const incomingId = asNonEmptyString(incoming.id);
          const incomingAssetId = asNonEmptyString(incoming.assetId);
          const existingIdx = existingList.findIndex((item) => {
            const rec = asRecord(item);
            if (rec === undefined) return false;
            const recId = asNonEmptyString(rec.id);
            const recAssetId = asNonEmptyString(rec.assetId);
            return (
              (incomingId !== undefined && recId === incomingId) ||
              (incomingAssetId !== undefined && recAssetId === incomingAssetId)
            );
          });
          if (existingIdx >= 0) {
            existingList[existingIdx] = incoming;
          } else {
            existingList.push(incoming);
          }
        }
        projectDoc[key] = existingList;
      }

      mkdirSync(dirname(projectPolicyPath), { recursive: true });
      writeTextFilePreservingSymlinkSync(
        projectPolicyPath,
        `${JSON.stringify(projectDoc, null, 2)}\n`,
      );
      const slug = computeVigilProjectSlug(originProjectCwd);
      writeTextFilePreservingSymlinkSync(
        vigilProjectMetaPath(originProjectCwd, ctx.pathOpts),
        `${JSON.stringify(
          {
            repoRoot: originProjectCwd,
            projectName: basename(originProjectCwd) || originProjectKey,
            slug,
            updatedAt: new Date(now).toISOString(),
          },
          null,
          2,
        )}\n`,
      );

      updateAssetAsProject([projectPolicyPath]);
      const displayPath = formatDisplayPath(projectPolicyPath, ctx.homeDir);
      return {
        ok: true,
        message: `已退回至项目「${originProjectKey}」生效（${displayPath}）`,
      };
    }

    // L1_RULE（规矩 / 排障避坑 / 项目红线）
    const storedRules = ctx.handbookStore.listRulesSync();
    const existingStoredRule = storedRules.find((r) => r.id === cleanAssetId);

    const normalizeL1Topic = (rawTopic: string | undefined): HandbookRuleTopic => {
      if (
        rawTopic === 'boundary' ||
        rawTopic === 'trap' ||
        rawTopic === 'workflow' ||
        rawTopic === 'context'
      ) {
        return rawTopic;
      }
      return 'context';
    };

    const escapedAssetId = cleanAssetId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const vigilBlockByIdRe = new RegExp(
      `<!--\\s*vigil-rule:start\\s+id=${escapedAssetId}\\s+([^>]*?)-->\\r?\\n([\\s\\S]*?)<!--\\s*vigil-rule:end\\s*-->`,
      'u',
    );

    let inferredTopic: string | undefined = existingStoredRule?.topic;
    let extractedBodyFromTarget: string | undefined;
    for (const tp of targetPaths) {
      if (!tp.trim().endsWith('.md') || !existsSync(tp)) {
        continue;
      }
      try {
        const mdText = readFileSync(tp, 'utf8');
        const blockMatch = vigilBlockByIdRe.exec(mdText);
        if (blockMatch !== null) {
          const headerMeta = blockMatch[1] ?? '';
          const topicMatch = /\btopic=([^\s>]+)/u.exec(headerMeta);
          if (inferredTopic === undefined && topicMatch?.[1] !== undefined) {
            inferredTopic = topicMatch[1];
          }
          if (extractedBodyFromTarget === undefined) {
            const inner = (blockMatch[2] ?? '').replace(/^\s*-\s*\*来源：.*\*$/gmu, '').trim();
            if (inner.length > 0) {
              extractedBodyFromTarget = extractHandbookRuleBody(inner, title);
            }
          }
        }
      } catch {
        // Ignore unreadable markdown file
      }
    }

    if (inferredTopic === undefined && finalContent.length > 0) {
      const topicMatch = /\btopic=([^\s>]+)/u.exec(finalContent);
      if (topicMatch?.[1] !== undefined) {
        inferredTopic = topicMatch[1];
      }
    }

    const ruleTitle = cleanRuleTitle(existingStoredRule?.title ?? title);
    const ruleBody =
      (existingStoredRule?.body !== undefined && existingStoredRule.body.trim().length > 0
        ? existingStoredRule.body
        : undefined) ??
      (finalContent.trim().length > 0
        ? extractHandbookRuleBody(finalContent, ruleTitle)
        : undefined) ??
      extractedBodyFromTarget ??
      ruleTitle;
    const topic = normalizeL1Topic(inferredTopic);
    const createdAt =
      existingStoredRule?.createdAt ??
      normalizeTimestampMs(row.adopted_at) ??
      normalizeTimestampMs(row.created_at) ??
      now;

    const projectDisplayName = basename(originProjectCwd) || originProjectKey;
    const storedProject = ctx.handbookStore.upsertRuleSync({
      id: cleanAssetId,
      title: ruleTitle,
      body: ruleBody,
      scope: 'project',
      topic,
      origin: existingStoredRule?.origin ?? '沉淀工坊',
      ...(existingStoredRule?.evidence === undefined
        ? {}
        : { evidence: existingStoredRule.evidence }),
      projectName: projectDisplayName,
      projectCwd: originProjectCwd,
      createdAt,
    });

    const projectHandbookPath = vigilProjectHandbookPath(originProjectCwd, ctx.pathOpts);
    const resolvedProjectHandbookPath = resolve(projectHandbookPath);
    const extraGlobalPaths = new Set<string>(targetPaths);
    extraGlobalPaths.add(join(vigilHandbookRulesDir(ctx.pathOpts), `${topic}.md`));
    const nonProjectTargetsToClean = [...extraGlobalPaths].filter((tp) => {
      const trimmed = tp.trim();
      if (trimmed.length === 0 || !existsSync(trimmed)) return false;
      return (
        resolve(trimmed) !== resolvedProjectHandbookPath &&
        resolve(trimmed) !== resolve(storedProject.filePath)
      );
    });
    if (nonProjectTargetsToClean.length > 0) {
      cleanupL1RuleArtifactsOnDisk(
        {
          handbookStore: {
            ...ctx.handbookStore,
            removeRuleSync: () => ({ removed: false }),
          } as unknown as FsHandbookStore,
          pathOpts: ctx.pathOpts,
        },
        cleanAssetId,
        title,
        nonProjectTargetsToClean,
      );
    }

    const hintFiles =
      origin.fileHintFiles !== undefined && origin.fileHintFiles.length > 0
        ? origin.fileHintFiles
        : extractFilesFromFinalContent(finalContent);
    if (hintFiles.length > 0) {
      try {
        upsertProjectFileHintSync(
          originProjectCwd,
          {
            id: cleanAssetId,
            assetId: cleanAssetId,
            title: ruleTitle,
            category:
              origin.fileHintCategory ??
              (topic === 'boundary' ? 'engineering_redline' : 'troubleshooting_playbook'),
            files: hintFiles,
            reminder: origin.fileHintReminder ?? ruleBody.split(/\r?\n/u)[0] ?? ruleTitle,
            ...(origin.fileHintAntiPattern === undefined
              ? {}
              : { antiPattern: origin.fileHintAntiPattern }),
            enabled: true,
            createdAt,
            updatedAt: now,
          },
          ctx.pathOpts,
        );
      } catch {
        // Ignore file hint write errors
      }
    }

    const nextPaths = [storedProject.filePath];
    updateAssetAsProject(nextPaths);
    const displayPath = formatDisplayPath(storedProject.filePath, ctx.homeDir);
    return {
      ok: true,
      message: `已退回至项目「${originProjectKey}」生效（${displayPath}）`,
    };
  } catch (error) {
    return {
      ok: false,
      message: `退回原项目失败：${error instanceof Error ? error.message : String(error)}`,
    };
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

export function evolveSkillAsset(
  ctx: Pick<AssetDeploymentContext, 'dbPath' | 'homeDir' | 'pathOpts'>,
  assetId: string,
  action: 'escalate_l3_gate' | 'revoke_l3_gate',
): { readonly ok: boolean; readonly message: string } {
  const cleanAssetId = asNonEmptyString(assetId);
  if (cleanAssetId === undefined || !existsSync(ctx.dbPath)) {
    return { ok: false, message: '未找到对应的已启用技能' };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { ok: false, message: '未找到对应的已启用技能' };
    }

    ensureAssetsReviewColumns(db);
    const cols = getTableColumns(db, 'assets');
    const selectFields = [
      'asset_id',
      'level',
      'scope',
      'title',
      'fingerprint',
      'status',
      ...(cols.has('project_key') ? ['project_key'] : []),
      ...(cols.has('signal_fingerprint') ? ['signal_fingerprint'] : []),
      ...(cols.has('final_content') ? ['final_content'] : []),
      ...(cols.has('target_paths_json') ? ['target_paths_json'] : []),
      ...(cols.has('evidence_signal_ids') ? ['evidence_signal_ids'] : []),
    ];

    const extractSlugFromAssetRow = (assetRow: RawAssetRow): string | undefined => {
      const content = asNonEmptyString(assetRow.final_content) ?? '';
      const contentMatch =
        /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(content);
      if (contentMatch?.[1] !== undefined) {
        return contentMatch[1];
      }
      for (const tp of parseJsonStringArray(assetRow.target_paths_json)) {
        const pathMatch =
          /[/\\]skills[/\\]([^/\\]+)[/\\](?:SKILL\.md|scripts[/\\]run\.sh)$/iu.exec(tp);
        if (pathMatch?.[1] !== undefined) {
          return pathMatch[1];
        }
      }
      return undefined;
    };

    const skills = listExecutableSkillsSync(ctx.pathOpts);
    const skillByAssetId = new Map<string, ManagedExecutableSkill>();
    const skillBySlug = new Map<string, ManagedExecutableSkill>();
    for (const s of skills) {
      skillByAssetId.set(s.assetId, s);
      skillBySlug.set(s.slug, s);
    }

    let row = db
      .prepare(
        `SELECT ${selectFields.join(', ')}
         FROM assets
         WHERE asset_id = ?
           AND level = 'L2_SKILL'
           AND status IN ('active', 'violated')
         LIMIT 1`,
      )
      .get(cleanAssetId) as RawAssetRow | undefined;

    let skill: ManagedExecutableSkill | undefined;
    if (row !== undefined) {
      skill = skillByAssetId.get(cleanAssetId);
      if (skill === undefined) {
        const slugFromRow = extractSlugFromAssetRow(row);
        if (slugFromRow !== undefined) {
          skill = skillBySlug.get(slugFromRow);
        }
      }
    } else {
      skill = skillByAssetId.get(cleanAssetId) ?? skillBySlug.get(cleanAssetId);
      if (skill !== undefined) {
        const allActiveL2 = db
          .prepare(
            `SELECT ${selectFields.join(', ')}
             FROM assets
             WHERE level = 'L2_SKILL'
               AND status IN ('active', 'violated')`,
          )
          .all() as readonly RawAssetRow[];
        row = allActiveL2.find((candidateRow) => {
          const candidateId = asNonEmptyString(candidateRow.asset_id);
          if (candidateId !== undefined && candidateId === skill!.assetId) {
            return true;
          }
          return extractSlugFromAssetRow(candidateRow) === skill!.slug;
        });
      }
    }

    if (skill === undefined) {
      return { ok: false, message: '未找到对应的已启用技能' };
    }

    const matchedAssetId = asNonEmptyString(row?.asset_id) ?? skill.assetId;
    const rowProjectKey = asNonEmptyString(row?.project_key);
    const effectiveProjectCwd =
      asNonEmptyString(skill.projectCwd) ??
      (rowProjectKey !== undefined &&
      (rowProjectKey.startsWith('/') ||
        rowProjectKey.includes('\\') ||
        existsSync(rowProjectKey))
        ? rowProjectKey
        : undefined);
    const existingTargetPaths = parseJsonStringArray(row?.target_paths_json);

    if (action === 'escalate_l3_gate') {
      if (!isVerificationSkillSteps(skill.steps)) {
        return {
          ok: false,
          message: '该技能不包含测试、检查或构建验证步骤，不适合设为提交前必跑验收',
        };
      }
      const gateRes = setExecutableSkillDeliveryGateSync(skill.slug, true, ctx.pathOpts);
      if (!gateRes.ok || gateRes.skill === undefined) {
        return { ok: false, message: gateRes.message };
      }
      const updatedSkill = gateRes.skill;
      const nextPaths = new Set<string>([
        updatedSkill.skillMdPath,
        ...existingTargetPaths.filter((p) => p.trim().length > 0),
      ]);

      if (effectiveProjectCwd !== undefined) {
        const skillMeta: ActiveProjectSkillMeta = {
          slug: updatedSkill.slug,
          assetId: matchedAssetId,
          title: updatedSkill.title,
          projectName: updatedSkill.projectName ?? basename(effectiveProjectCwd),
          projectCwd: effectiveProjectCwd,
          fileScopes: updatedSkill.fileScopes,
          deliveryGateEnabled: true,
          steps: updatedSkill.steps,
          scriptPath: updatedSkill.scriptPath,
        };
        const contractData = buildSkillDeliveryContractData(skillMeta);
        const contract: DeliveryContractRule = {
          ...contractData,
          source: 'smartflow',
        };
        const upsertRes = upsertProjectDeliveryContractSync({
          projectCwd: effectiveProjectCwd,
          contract,
          homeDir: ctx.homeDir,
          vigilRoot: ctx.pathOpts.vigilRoot,
        });
        if (!upsertRes.ok) {
          setExecutableSkillDeliveryGateSync(
            skill.slug,
            skill.deliveryGateEnabled,
            ctx.pathOpts,
          );
          return { ok: false, message: upsertRes.error ?? '写入项目交付门禁失败' };
        }
        nextPaths.add(upsertRes.policyPath);
      }

      if (row !== undefined) {
        db.prepare(
          "UPDATE assets SET target_paths_json = ?, status = 'active' WHERE asset_id = ?",
        ).run(JSON.stringify([...nextPaths]), matchedAssetId);
      }

      return {
        ok: true,
        message:
          '已设为「提交前必跑验收」：改过相关代码若漏跑验证步骤就想提交，会先弹确认提醒（AI 自己手敲跑通所有步骤同样直接放行）',
      };
    }

    if (action === 'revoke_l3_gate') {
      const gateRes = setExecutableSkillDeliveryGateSync(skill.slug, false, ctx.pathOpts);
      if (!gateRes.ok) {
        return { ok: false, message: gateRes.message };
      }

      let removedPolicyPath: string | undefined;
      if (effectiveProjectCwd !== undefined) {
        const removeRes = removeProjectDeliveryContractSync({
          projectCwd: effectiveProjectCwd,
          contractId: `skill-gate:${skill.slug}`,
          homeDir: ctx.homeDir,
          vigilRoot: ctx.pathOpts.vigilRoot,
        });
        if (!removeRes.ok) {
          return { ok: false, message: removeRes.error ?? '移除项目交付门禁失败' };
        }
        removedPolicyPath = removeRes.policyPath;
      }

      if (row !== undefined) {
        const filtered = existingTargetPaths.filter(
          (p) => p.trim().length > 0 && p !== removedPolicyPath,
        );
        const nextPaths = filtered.includes(skill.skillMdPath)
          ? filtered
          : [skill.skillMdPath, ...filtered];
        db.prepare(
          "UPDATE assets SET target_paths_json = ?, status = 'active' WHERE asset_id = ?",
        ).run(JSON.stringify(nextPaths), matchedAssetId);
      }

      return {
        ok: true,
        message: '已取消「提交前必跑验收」，恢复为按需调用的普通技能脚本',
      };
    }

    return {
      ok: false,
      message: '不支持的技能演化动作',
    };
  } catch (error) {
    return {
      ok: false,
      message: `技能演化失败：${error instanceof Error ? error.message : String(error)}`,
    };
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

export function saveAiReviewForCandidate(
  dbPath: string,
  candidate: AssetCandidate,
  review: AssetAiReview,
): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(dbPath);
    const existing = db
      .prepare(
        'SELECT asset_id, status, dismiss_reason FROM assets WHERE fingerprint = ? OR asset_id = ? LIMIT 1',
      )
      .get(candidate.fingerprint, candidate.id) as RawAssetRow | undefined;

    const existingStatus = asNonEmptyString(existing?.status);
    const existingDismissReason = asNonEmptyString(existing?.dismiss_reason);
    const isReturnable = isReturnableArchived(existingStatus, existingDismissReason);
    if (
      existingStatus !== undefined &&
      HANDLED_ASSET_STATUSES.has(existingStatus) &&
      !isReturnable
    ) {
      return;
    }

    const serializedReview = JSON.stringify(review);
    const reviewedAt = Number.isFinite(review.reviewedAt) ? review.reviewedAt : Date.now();
    const digest =
      asNonEmptyString(review.sourceDigest) ??
      candidate.sourceDigest ??
      computeCandidateSourceDigest(candidate.title, candidate.draftContent, candidate.evidences, {
        exportKind: candidate.exportKind,
        scope: candidate.scope,
        ...(candidate.shadowReplay === undefined ? {} : { shadowReplay: candidate.shadowReplay }),
      });

    const existingAssetId = asNonEmptyString(existing?.asset_id);
    if (existingAssetId !== undefined) {
      db.prepare(
        `UPDATE assets
         SET ai_review_json = ?, ai_reviewed_at = ?, source_digest = ?
         WHERE asset_id = ? AND (status = 'draft' OR (status = 'archived' AND dismiss_reason IN ('uninstalled', 'disabled_by_user')))`,
      ).run(serializedReview, reviewedAt, digest, existingAssetId);
      return;
    }

    const level =
      candidate.exportKind === 'l2_skill'
        ? 'L2_SKILL'
        : candidate.exportKind === 'l3_hook'
          ? 'L3_HOOK'
          : candidate.exportKind === 'feature_brief'
            ? 'FEATURE_BRIEF'
            : 'L1_RULE';

    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint,
         target_paths_json, content_hash, status, evidence_signal_ids,
         violation_count, last_hit_at, created_at, adopted_at,
         ai_review_json, ai_reviewed_at, source_digest
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, 0, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      candidate.id,
      level,
      candidate.scope,
      resolveEffectiveProjectKey(candidate, candidate.scope),
      candidate.title,
      candidate.fingerprint,
      extractSignalFingerprint(candidate),
      JSON.stringify([candidate.targetPath]),
      sha1Hex(candidate.draftContent),
      JSON.stringify(candidate.evidences.map((item) => item.id)),
      candidate.latestAt,
      Date.now(),
      serializedReview,
      reviewedAt,
      digest,
    );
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

export function archiveAssetsForUninstalledArtifacts(
  ctx: Pick<AssetDeploymentContext, 'dbPath' | 'pathOpts'>,
  input: {
    readonly targetPaths?: readonly string[];
    readonly assetIds?: readonly string[];
    readonly purgeAllActive?: boolean;
  },
): number {
  if (!existsSync(ctx.dbPath)) {
    return 0;
  }

  const assetIdSet = new Set(
    (input.assetIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
  const targetPathSet = new Set<string>();
  for (const rawPath of input.targetPaths ?? []) {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) continue;
    targetPathSet.add(trimmed);
    targetPathSet.add(resolve(trimmed));
  }
  const purgeAllActive = input.purgeAllActive === true;

  if (!purgeAllActive && assetIdSet.size === 0 && targetPathSet.size === 0) {
    return 0;
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return 0;
    }

    const rows = db
      .prepare(
        `SELECT asset_id, scope, project_key, fingerprint, signal_fingerprint,
                target_paths_json, evidence_signal_ids
         FROM assets
         WHERE status IN ('active', 'violated')`,
      )
      .all() as readonly RawAssetRow[];

    const matchedRows: Array<{
      readonly assetId: string;
      readonly projectKey?: string;
      readonly signalFingerprint?: string;
      readonly evidenceSignalIds: readonly string[];
    }> = [];

    for (const row of rows) {
      const assetId = asNonEmptyString(row.asset_id);
      if (assetId === undefined) continue;
      const targetPaths = parseJsonStringArray(row.target_paths_json);
      const matchesPath = targetPaths.some(
        (tp) => targetPathSet.has(tp) || targetPathSet.has(resolve(tp)),
      );
      const matchesId = assetIdSet.has(assetId);
      if (!purgeAllActive && !matchesId && !matchesPath) {
        continue;
      }
      const projectKey = asNonEmptyString(row.project_key);
      const signalFingerprint = asNonEmptyString(row.signal_fingerprint);
      matchedRows.push({
        assetId,
        ...(projectKey === undefined ? {} : { projectKey }),
        ...(signalFingerprint === undefined ? {} : { signalFingerprint }),
        evidenceSignalIds: parseJsonStringArray(row.evidence_signal_ids),
      });
    }

    if (matchedRows.length === 0) {
      return 0;
    }

    const updateAssetStmt = db.prepare(
      "UPDATE assets SET status = 'archived', dismiss_reason = 'uninstalled' WHERE asset_id = ?",
    );
    const hasSignalsTable = tableExists(db, 'signals');
    const resetSignalByIdStmt = hasSignalsTable
      ? db.prepare("UPDATE signals SET status = 'raw' WHERE signal_id = ? AND status != 'raw'")
      : undefined;
    const resetSignalByFpAnyStmt = hasSignalsTable
      ? db.prepare(
          "UPDATE signals SET status = 'raw' WHERE fingerprint = ? AND status != 'raw'",
        )
      : undefined;
    const resetSignalByFpProjStmt = hasSignalsTable
      ? db.prepare(
          "UPDATE signals SET status = 'raw' WHERE fingerprint = ? AND (project_key = ? OR project_key = ? OR project_key IS NULL) AND status != 'raw'",
        )
      : undefined;

    for (const matched of matchedRows) {
      updateAssetStmt.run(matched.assetId);
      try {
        removeFileHintByAssetIdAcrossProjectsSync(matched.assetId, ctx.pathOpts);
      } catch {
        // Ignore file hint cleanup errors
      }
      if (resetSignalByIdStmt !== undefined) {
        for (const signalId of matched.evidenceSignalIds) {
          resetSignalByIdStmt.run(signalId);
        }
      }
      if (matched.signalFingerprint !== undefined) {
        if (matched.projectKey !== undefined && resetSignalByFpProjStmt !== undefined) {
          resetSignalByFpProjStmt.run(
            matched.signalFingerprint,
            matched.projectKey,
            basename(matched.projectKey),
          );
        } else if (resetSignalByFpAnyStmt !== undefined) {
          resetSignalByFpAnyStmt.run(matched.signalFingerprint);
        }
      }
    }

    return matchedRows.length;
  } catch {
    return 0;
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

export function applyTerminalDismiss(
  ctx: Pick<
    AssetDeploymentContext,
    'dbPath' | 'policyStore' | 'candidateAtomFingerprints' | 'mergedCandidateFingerprints'
  >,
  candidate: AssetCandidate,
  action: 'dismiss' | 'archive_covered',
  status: 'dismissed' | 'archived',
  dismissReason: AssetDismissReason | undefined,
  successMessage: string,
): AssetDecisionResult {
  if (!existsSync(ctx.dbPath)) {
    return {
      candidateId: candidate.id,
      action,
      ok: false,
      message: 'SmartFlow 数据库不存在',
    };
  }
  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    const now = Date.now();
    upsertAssetRow(
      ctx.mergedCandidateFingerprints,
      db,
      candidate,
      status,
      now,
      undefined,
      undefined,
      { dismissReason },
    );
    if (action === 'dismiss') {
      const memReason: DismissedNegativeMemory['reason'] = dismissReason ?? 'other';
      const atomFp = ctx.candidateAtomFingerprints.get(candidate.id);
      const mergedFps = ctx.mergedCandidateFingerprints.get(candidate.id) ?? [];
      const memoryFingerprints = new Set<string>();
      const addFingerprintVariant = (fp: string | undefined): void => {
        const trimmed = fp?.trim();
        if (trimmed === undefined || trimmed.length === 0) return;
        memoryFingerprints.add(trimmed);
        const normalized = trimmed.toLowerCase().replace(/\s+/gu, ' ');
        if (normalized !== trimmed) {
          memoryFingerprints.add(normalized);
        }
      };
      addFingerprintVariant(candidate.fingerprint);
      addFingerprintVariant(candidate.rawSignalFingerprint);
      addFingerprintVariant(atomFp);
      for (const mfp of mergedFps) {
        addFingerprintVariant(mfp);
      }
      for (const fp of memoryFingerprints) {
        ctx.policyStore.recordDismissedMemory({
          fingerprint: fp,
          ...(candidate.detectorId === undefined ? {} : { detectorId: candidate.detectorId }),
          reason: memReason,
          summary: candidate.title,
          dismissedAt: now,
        });
      }
    } else {
      ctx.policyStore.unrescueFingerprint(candidate.fingerprint);
      if (candidate.rawSignalFingerprint !== undefined) {
        ctx.policyStore.unrescueFingerprint(candidate.rawSignalFingerprint);
      }
      const atomFp = ctx.candidateAtomFingerprints.get(candidate.id);
      if (atomFp !== undefined) {
        ctx.policyStore.unrescueFingerprint(atomFp);
      }
    }
    return {
      candidateId: candidate.id,
      action,
      ok: true,
      message: successMessage,
    };
  } catch (error) {
    return {
      candidateId: candidate.id,
      action,
      ok: false,
      message: `操作失败：${error instanceof Error ? error.message : String(error)}`,
    };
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

export function resolveSelectedTarget(
  candidate: AssetCandidate,
  targetOptionId?: string,
): AssetTargetOption {
  const options = candidate.targetOptions ?? [];
  if (targetOptionId !== undefined) {
    const matched = options.find((opt) => opt.id === targetOptionId);
    if (matched !== undefined) {
      return matched;
    }
  }
  if (options[0] !== undefined) {
    return options[0];
  }
  return {
    id: candidate.scope === 'global' ? 'vigil:handbook:global' : 'vigil:handbook:project',
    label: candidate.displayTargetPath,
    exportKind: candidate.exportKind,
    targetPath: candidate.targetPath,
    displayTargetPath: candidate.displayTargetPath,
    writeMode: candidate.writeMode,
    draftContent: candidate.draftContent,
    previewDiff: candidate.previewDiff,
    canWrite: candidate.canWrite,
  };
}

export function resolveTrustedPolicyTarget(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  candidate: AssetCandidate,
): AssetTargetOption {
  const options = candidate.targetOptions ?? [];
  if (candidate.scope === 'project' && candidate.projectCwd !== undefined) {
    const existing = options.find((opt) => opt.id === 'vigil:policy:project');
    if (existing !== undefined) {
      return existing;
    }
    const policyPath = vigilProjectPolicyPath(candidate.projectCwd, ctx.pathOpts);
    return {
      id: 'vigil:policy:project',
      label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
      exportKind: 'l3_hook',
      targetPath: policyPath,
      displayTargetPath: formatDisplayPath(policyPath, ctx.homeDir),
      writeMode: 'append',
      draftContent: candidate.draftContent,
      previewDiff: candidate.previewDiff,
      canWrite: true,
    };
  }

  const existingGlobal = options.find((opt) => opt.id === 'global:policy');
  if (existingGlobal !== undefined) {
    return existingGlobal;
  }
  const globalPolicyPath = join(ctx.homeDir, '.agentpulse', 'rules.json');
  return {
    id: 'global:policy',
    label: '硬门禁 · rules.json',
    exportKind: 'l3_hook',
    targetPath: globalPolicyPath,
    displayTargetPath: '~/.agentpulse/rules.json',
    writeMode: 'append',
    draftContent: candidate.draftContent,
    previewDiff: candidate.previewDiff,
    canWrite: true,
  };
}

export function resolveTrustedHandbookTarget(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  candidate: AssetCandidate,
): AssetTargetOption {
  const options = candidate.targetOptions ?? [];
  if (candidate.scope === 'project' && candidate.projectCwd !== undefined) {
    const existing = options.find((opt) => opt.id === 'vigil:handbook:project');
    if (existing !== undefined) {
      return existing;
    }
    const handbookPath = vigilProjectHandbookPath(candidate.projectCwd, ctx.pathOpts);
    return {
      id: 'vigil:handbook:project',
      label: 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）',
      exportKind: 'l1_rule',
      targetPath: handbookPath,
      displayTargetPath: formatDisplayPath(handbookPath, ctx.homeDir),
      writeMode: 'append',
      draftContent: candidate.draftContent,
      previewDiff: candidate.previewDiff,
      canWrite: true,
    };
  }

  const existingGlobal = options.find((opt) => opt.id === 'vigil:handbook:global');
  if (existingGlobal !== undefined) {
    return existingGlobal;
  }
  const topic = mapCategoryLabelToTopic(candidate.categoryLabel);
  const globalHandbookPath = join(vigilHandbookRulesDir(ctx.pathOpts), `${topic}.md`);
  return {
    id: 'vigil:handbook:global',
    label: 'Vigil 托管手册（全局渐进披露 · 可卸载）',
    exportKind: 'l1_rule',
    targetPath: globalHandbookPath,
    displayTargetPath: formatDisplayPath(globalHandbookPath, ctx.homeDir),
    writeMode: 'append',
    draftContent: candidate.draftContent,
    previewDiff: candidate.previewDiff,
    canWrite: true,
  };
}

export function writeL3PolicyRule(
  targetPath: string,
  parsed: ParsedL3Rule,
  candidateId: string,
): void {
  let policy: {
    version: number;
    commandGuards: CommandGuardRule[];
    codeRules: CodeRedlineRule[];
    deliveryContracts: DeliveryContractRule[];
  } = {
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
        version: typeof loaded.version === 'number' ? loaded.version : 1,
        commandGuards: Array.isArray(loaded.commandGuards)
          ? (loaded.commandGuards as CommandGuardRule[])
          : [],
        codeRules: Array.isArray(loaded.codeRules)
          ? (loaded.codeRules as CodeRedlineRule[])
          : [],
        deliveryContracts: Array.isArray(loaded.deliveryContracts)
          ? (loaded.deliveryContracts as DeliveryContractRule[])
          : [],
      };
    }
  }

  let changed = false;
  if (parsed.kind === 'commandGuard') {
    const guardAssetId = parsed.rule.assetId ?? candidateId;
    const existsAlready = policy.commandGuards.some(
      (entry) => entry.assetId === guardAssetId || entry.id === parsed.rule.id,
    );
    if (!existsAlready) {
      policy.commandGuards.push(parsed.rule);
      changed = true;
    }
  } else if (parsed.kind === 'codeRule') {
    const codeAssetId = parsed.rule.assetId ?? candidateId;
    const existsAlready = policy.codeRules.some(
      (entry) => entry.assetId === codeAssetId || entry.id === parsed.rule.id,
    );
    if (!existsAlready) {
      policy.codeRules.push(parsed.rule);
      changed = true;
    }
  }
  // 停止向 rules.json 写入无人消费的悬空 deliveryContracts（仅保留既有条目不被误删）

  if (changed) {
    writeTextFilePreservingSymlinkSync(
      targetPath,
      `${JSON.stringify(policy, null, 2)}\n`,
    );
  }
}

export function appendToRulebookMarkdown(
  targetPath: string,
  draftContent: string,
  candidateId: string,
): void {
  const appendLine = draftContent.trim();
  const marker = `smartflow-asset: ${candidateId}`;
  if (!existsSync(targetPath)) {
    writeTextFilePreservingSymlinkSync(targetPath, `${appendLine}\n`);
    return;
  }
  const existing = readFileSync(targetPath, 'utf8');
  if (existing.includes(marker)) {
    return;
  }
  const base = existing.replace(/\s+$/u, '');
  const updated = base.length === 0 ? `${appendLine}\n` : `${base}\n${appendLine}\n`;
  writeTextFilePreservingSymlinkSync(targetPath, updated);
}

export function syncSignalsStatus(
  mergedCandidateFingerprints: ReadonlyMap<string, readonly string[]>,
  db: DatabaseSync,
  candidate: AssetCandidate,
  nextSignalStatus: 'promoted' | 'dismissed',
  signalFingerprint: string,
  effectiveProjectKey: string | null,
): void {
  if (!tableExists(db, 'signals')) {
    return;
  }
  const updateByIdStmt = db.prepare(
    "UPDATE signals SET status = ? WHERE signal_id = ? AND status = 'raw'",
  );
  for (const ev of candidate.evidences) {
    updateByIdStmt.run(nextSignalStatus, ev.id);
  }
  if (candidate.rawSignalFingerprint !== undefined || candidate.fingerprint.startsWith('signal:')) {
    if (effectiveProjectKey !== null) {
      db.prepare(
        "UPDATE signals SET status = ? WHERE fingerprint = ? AND (project_key = ? OR project_key = ? OR project_key IS NULL) AND status = 'raw'",
      ).run(
        nextSignalStatus,
        signalFingerprint,
        effectiveProjectKey,
        basename(effectiveProjectKey),
      );
    } else {
      db.prepare(
        "UPDATE signals SET status = ? WHERE fingerprint = ? AND status = 'raw'",
      ).run(nextSignalStatus, signalFingerprint);
    }
  }
  const extraFingerprints = mergedCandidateFingerprints.get(candidate.id);
  if (extraFingerprints !== undefined) {
    for (const extraFp of extraFingerprints) {
      const cleanExtra = extraFp.replace(/^signal:[^:]+:[^:]+:/u, '');
      if (cleanExtra.length === 0 || cleanExtra === signalFingerprint) continue;
      if (effectiveProjectKey !== null) {
        db.prepare(
          "UPDATE signals SET status = ? WHERE fingerprint = ? AND (project_key = ? OR project_key = ? OR project_key IS NULL) AND status = 'raw'",
        ).run(
          nextSignalStatus,
          cleanExtra,
          effectiveProjectKey,
          basename(effectiveProjectKey),
        );
      } else {
        db.prepare(
          "UPDATE signals SET status = ? WHERE fingerprint = ? AND status = 'raw'",
        ).run(nextSignalStatus, cleanExtra);
      }
    }
  }
}

export function upsertAssetRow(
  mergedCandidateFingerprints: ReadonlyMap<string, readonly string[]>,
  db: DatabaseSync,
  candidate: AssetCandidate,
  status: 'active' | 'dismissed' | 'archived',
  now: number,
  adoptedAt: number | undefined,
  selectedOption?: AssetTargetOption,
  extras?: {
    readonly titleOverride?: string;
    readonly finalContent?: string;
    readonly dismissReason?: AssetDismissReason;
  },
): void {
  const exportKind = selectedOption?.exportKind ?? candidate.exportKind;
  const targetPath = selectedOption?.targetPath ?? candidate.targetPath;
  const finalContent = extras?.finalContent ?? selectedOption?.draftContent ?? candidate.draftContent;
  const effectiveTitle = extras?.titleOverride ?? candidate.title;
  const effectiveScope =
    selectedOption?.id === 'vigil:handbook:global' ||
    selectedOption?.id.startsWith('global:') === true
      ? 'global'
      : selectedOption?.id === 'vigil:handbook:project' ||
          selectedOption?.id === 'vigil:policy:project' ||
          selectedOption?.id.startsWith('repo:') === true
        ? 'project'
        : candidate.scope;

  const level =
    exportKind === 'l2_skill'
      ? 'L2_SKILL'
      : exportKind === 'l3_hook'
        ? 'L3_HOOK'
        : exportKind === 'feature_brief'
          ? 'FEATURE_BRIEF'
          : 'L1_RULE';

  const sourceDigest =
    candidate.sourceDigest ??
    computeCandidateSourceDigest(candidate.title, candidate.draftContent, candidate.evidences, {
      exportKind: candidate.exportKind,
      scope: candidate.scope,
      ...(candidate.shadowReplay === undefined ? {} : { shadowReplay: candidate.shadowReplay }),
    });
  const signalFingerprint = extractSignalFingerprint(candidate);
  const effectiveProjectKey = resolveEffectiveProjectKey(candidate, effectiveScope);

  db.prepare(
    `INSERT INTO assets (
       asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint,
       target_paths_json, content_hash, status, evidence_signal_ids,
       violation_count, last_hit_at, created_at, adopted_at,
       source_digest, final_content, dismiss_reason
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(asset_id) DO UPDATE SET
       level = excluded.level,
       scope = excluded.scope,
       project_key = excluded.project_key,
       title = excluded.title,
       fingerprint = excluded.fingerprint,
       signal_fingerprint = COALESCE(excluded.signal_fingerprint, assets.signal_fingerprint),
       target_paths_json = excluded.target_paths_json,
       content_hash = excluded.content_hash,
       status = excluded.status,
       evidence_signal_ids = excluded.evidence_signal_ids,
       adopted_at = COALESCE(excluded.adopted_at, assets.adopted_at),
       source_digest = COALESCE(excluded.source_digest, assets.source_digest),
       final_content = excluded.final_content,
       dismiss_reason = excluded.dismiss_reason`,
  ).run(
    candidate.id,
    level,
    effectiveScope,
    effectiveProjectKey,
    effectiveTitle,
    candidate.fingerprint,
    signalFingerprint,
    JSON.stringify([targetPath]),
    sha1Hex(finalContent),
    status,
    JSON.stringify(candidate.evidences.map((item) => item.id)),
    0,
    candidate.latestAt,
    now,
    adoptedAt ?? null,
    sourceDigest,
    status === 'active' ? finalContent : null,
    status === 'active' ? null : (extras?.dismissReason ?? null),
  );

  if (status === 'active' || status === 'dismissed') {
    syncSignalsStatus(
      mergedCandidateFingerprints,
      db,
      candidate,
      status === 'active' ? 'promoted' : 'dismissed',
      signalFingerprint,
      effectiveProjectKey,
    );
  }
}

export function applyPromote(
  ctx: AssetDeploymentContext,
  candidate: AssetCandidate,
  targetOptionId?: string,
  overrideDraft?: AssetOverrideDraft,
): AssetDecisionResult {
  let option = resolveSelectedTarget(candidate, targetOptionId);
  if (overrideDraft?.exportKind === 'l3_hook' && option.exportKind !== 'l3_hook') {
    option = resolveTrustedPolicyTarget(ctx, candidate);
  } else if (overrideDraft?.exportKind === 'l1_rule' && option.exportKind === 'l3_hook') {
    option = resolveTrustedHandbookTarget(ctx, candidate);
  }

  const allowOverrideOnUpgradeTemplate =
    candidate.violatedAssetId !== undefined &&
    overrideDraft !== undefined &&
    option.exportKind === 'l3_hook' &&
    (option.id === 'vigil:policy:project' ||
      option.id === 'repo:policy' ||
      option.id === 'global:policy');

  if (!option.canWrite && !allowOverrideOnUpgradeTemplate) {
    return {
      candidateId: candidate.id,
      action: 'promote',
      ok: false,
      message: '目标仓库目录不在本机，请使用复制草案',
    };
  }

  const effectiveTitle = cleanRuleTitle(overrideDraft?.title ?? candidate.title);
  const effectiveDraft = overrideDraft?.draftContent ?? option.draftContent;
  let storedFinalContent = effectiveDraft;

  let parsedL3Rule: ParsedL3Rule | undefined;
  if (option.exportKind === 'l3_hook') {
    const validation = parseAndValidateL3Rule(effectiveDraft, candidate.id);
    if (!validation.ok) {
      return {
        candidateId: candidate.id,
        action: 'promote',
        ok: false,
        message: validation.message,
      };
    }
    if (validation.parsed.kind === 'deliveryContract') {
      return {
        candidateId: candidate.id,
        action: 'promote',
        ok: false,
        message: '已停用悬空交付契约写入，请使用技能脚本的「提交前必跑验收」门禁',
      };
    }
    parsedL3Rule = validation.parsed;
  }

  try {
    if (option.id === 'vigil:skill:executable') {
      const extracted = extractExecutableSkillFromDraft(
        effectiveDraft,
        option.draftContent,
        option.targetPath,
      );
      const fallbackExtracted =
        overrideDraft !== undefined
          ? extractExecutableSkillFromDraft(
              option.draftContent,
              option.draftContent,
              option.targetPath,
            )
          : extracted;

      const originStr = overrideDraft?.origin as string | undefined;
      const isAiOverride =
        originStr === 'ai_proposal' ||
        originStr === 'ai_refined' ||
        originStr === 'ai_review';
      const isManualEdit =
        originStr === 'user_edited' || originStr === 'manual_edit';

      const commandsMatch =
        extracted.steps.length === fallbackExtracted.steps.length &&
        extracted.steps.every(
          (step, idx) =>
            collapseWs(step.command) === collapseWs(fallbackExtracted.steps[idx]?.command ?? ''),
        );

      // AI 润色防篡改安全锁：绝不允许 AI proposal/refine 改写 run.sh 命令本体
      let finalSteps = extracted.steps;
      if (isAiOverride && fallbackExtracted.steps.length > 0 && !commandsMatch) {
        finalSteps = fallbackExtracted.steps;
      }

      if (finalSteps.length === 0) {
        return {
          candidateId: candidate.id,
          action: 'promote',
          ok: false,
          message: '可执行脚本 Skill 至少需要 1 条有效命令步骤',
        };
      }

      if (isManualEdit) {
        const manualError = validateManualSkillSteps(finalSteps);
        if (manualError !== undefined) {
          return {
            candidateId: candidate.id,
            action: 'promote',
            ok: false,
            message: manualError,
          };
        }
      }

      const actionMeta = classifyWorkflowSkillAction(finalSteps);
      const guide = buildDeterministicSkillGuide({
        projectName: candidate.projectName,
        actionLabel: actionMeta.label,
        steps: finalSteps,
        ...(extracted.fileScopes !== undefined && extracted.fileScopes.length > 0
          ? { fileScopes: extracted.fileScopes }
          : {}),
      });
      const stepsWithDescriptions: ExecutableSkillStep[] = finalSteps.map((step, idx) => {
        const stepDesc =
          guide.stepDescriptions.length === finalSteps.length
            ? guide.stepDescriptions[idx]
            : undefined;
        return {
          command: step.command,
          ...(step.skeleton !== undefined ? { skeleton: step.skeleton } : {}),
          ...(step.description !== undefined
            ? { description: step.description }
            : stepDesc !== undefined
              ? { description: stepDesc }
              : {}),
        };
      });

      const skillDescription =
        extracted.description ??
        `${effectiveTitle}（${candidate.projectName} · ${stepsWithDescriptions.length} 步固化工作流）`;
      const triggerHint = extracted.triggerHint ?? guide.triggerHint;
      const failureHint = extracted.failureHint ?? guide.failureHint;
      const fileScopes = extracted.fileScopes;

      const skillRes = writeExecutableSkillSync(
        {
          slug: extracted.slug,
          assetId: candidate.id,
          title: effectiveTitle,
          description: skillDescription,
          triggerHint,
          failureHint,
          ...(fileScopes !== undefined && fileScopes.length > 0 ? { fileScopes } : {}),
          projectName: candidate.projectName,
          ...(candidate.projectCwd === undefined ? {} : { projectCwd: candidate.projectCwd }),
          steps: stepsWithDescriptions,
          createdAt: candidate.latestAt,
        },
        ctx.pathOpts,
      );
      storedFinalContent = [
        `<!-- vigil-executable-skill slug=${extracted.slug} -->`,
        `### ${effectiveTitle}`,
        '',
        `触发描述：${skillDescription}`,
        ...(fileScopes !== undefined && fileScopes.length > 0
          ? ['', `关联文件范围：${fileScopes.map((s) => `\`${s}\``).join('、')}`]
          : []),
        '',
        `## 适用场景`,
        triggerHint,
        '',
        '```bash',
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        ...stepsWithDescriptions.map((s) => s.command),
        '```',
        '',
        '## 失败排查',
        failureHint,
      ].join('\n');
      option = {
        ...option,
        targetPath: skillRes.skillMdPath,
        displayTargetPath: formatDisplayPath(skillRes.skillMdPath, ctx.homeDir),
      };
    } else if (
      option.id === 'vigil:handbook:project' ||
      option.id === 'vigil:handbook:global'
    ) {
      const isGlobal = option.id === 'vigil:handbook:global';
      const topic = mapCategoryLabelToTopic(candidate.categoryLabel);
      ctx.handbookStore.upsertRuleSync({
        id: candidate.id,
        title: effectiveTitle,
        body: extractHandbookRuleBody(effectiveDraft, effectiveTitle),
        scope: isGlobal ? 'global' : 'project',
        topic,
        origin: '沉淀工坊',
        evidence: formatCandidateEvidence(candidate),
        ...(!isGlobal ? { projectName: candidate.projectName } : {}),
        ...(!isGlobal && candidate.projectCwd !== undefined
          ? { projectCwd: candidate.projectCwd }
          : {}),
        createdAt: candidate.latestAt,
      });
    } else if (option.exportKind === 'l3_hook' && parsedL3Rule !== undefined) {
      mkdirSync(dirname(option.targetPath), { recursive: true });
      writeL3PolicyRule(option.targetPath, parsedL3Rule, candidate.id);
      if (option.id === 'vigil:policy:project' && candidate.projectCwd !== undefined) {
        const slug = computeVigilProjectSlug(candidate.projectCwd);
        writeTextFilePreservingSymlinkSync(
          vigilProjectMetaPath(candidate.projectCwd, ctx.pathOpts),
          `${JSON.stringify(
            {
              repoRoot: candidate.projectCwd,
              projectName: candidate.projectName,
              slug,
              updatedAt: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
        );
      }
    } else if (option.id.startsWith('rulebook:')) {
      mkdirSync(dirname(option.targetPath), { recursive: true });
      const marked = ensureSmartFlowMarkerInMarkdown(effectiveDraft, candidate.id, 'rulebook');
      appendToRulebookMarkdown(option.targetPath, marked, candidate.id);
    } else if (option.writeMode === 'create') {
      const content = effectiveDraft.endsWith('\n')
        ? effectiveDraft
        : `${effectiveDraft}\n`;
      writeTextFilePreservingSymlinkSync(option.targetPath, content);
    } else {
      const appendBlock = ensureSmartFlowMarkerInMarkdown(effectiveDraft, candidate.id, 'agents');
      const marker = `smartflow-asset: ${candidate.id}`;
      if (!existsSync(option.targetPath)) {
        writeTextFilePreservingSymlinkSync(
          option.targetPath,
          `# ${basename(option.targetPath)}\n\n${SMARTFLOW_SECTION_HEADING}\n\n${appendBlock}\n`,
        );
      } else {
        const existing = readFileSync(option.targetPath, 'utf8');
        if (!existing.includes(marker)) {
          const updated = appendToAgentsMarkdown(existing, appendBlock);
          writeTextFilePreservingSymlinkSync(option.targetPath, updated);
        }
      }
    }
  } catch (error) {
    return {
      candidateId: candidate.id,
      action: 'promote',
      ok: false,
      message: `写入目标文件失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!existsSync(ctx.dbPath)) {
    return {
      candidateId: candidate.id,
      action: 'promote',
      ok: true,
      targetPath: option.targetPath,
      message: `已沉淀至 ${option.displayTargetPath} ✓`,
    };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    const now = Date.now();
    upsertAssetRow(
      ctx.mergedCandidateFingerprints,
      db,
      candidate,
      'active',
      now,
      now,
      option,
      {
        titleOverride: effectiveTitle,
        finalContent: storedFinalContent,
      },
    );
    if (option.exportKind === 'l3_hook') {
      markSourceL1AssetsUpgraded(ctx, db, candidate);
    }
    ctx.policyStore.unrescueFingerprint(candidate.fingerprint);
    if (candidate.rawSignalFingerprint !== undefined) {
      ctx.policyStore.unrescueFingerprint(candidate.rawSignalFingerprint);
    }
  } catch (error) {
    return {
      candidateId: candidate.id,
      action: 'promote',
      ok: false,
      targetPath: option.targetPath,
      message: `文件已写入，但台账更新失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  return {
    candidateId: candidate.id,
    action: 'promote',
    ok: true,
    targetPath: option.targetPath,
    message:
      option.exportKind === 'l2_skill'
        ? '已启用技能，可在「已启用与审计」中查看与管理 ✓'
        : `已沉淀至 ${option.displayTargetPath} ✓`,
  };
}

export function recordRetrospectiveDismissalNegativeSample(
  policyStore: DistillPolicyStore,
  params: {
    readonly projectKey: string;
    readonly title: string;
    readonly category: string;
    readonly pattern?: string;
  },
): void {
  const cleanTitle = cleanRuleTitle(params.title);
  const cleanProjectKey = params.projectKey.trim() || 'global';
  const cleanCategory = params.category.trim() || 'other';
  const normTitle = normalizeTitleForDedup(cleanTitle) || collapseWs(cleanTitle).toLowerCase();
  const now = Date.now();

  const fingerprints = new Set<string>();
  if (normTitle.length > 0) {
    fingerprints.add(`retro:dismiss:${cleanProjectKey}:${cleanCategory}:${normTitle}`);
    fingerprints.add(`retro:title:${normTitle}`);
  }
  const cleanPattern = asNonEmptyString(params.pattern);
  if (cleanPattern !== undefined) {
    fingerprints.add(cleanPattern);
    const exactCmdFp = buildExactCommandFingerprint(cleanPattern).fingerprint;
    if (exactCmdFp.trim().length > 0) {
      fingerprints.add(exactCmdFp);
    }
  }
  if (fingerprints.size === 0) {
    fingerprints.add(`retro:dismiss:${cleanProjectKey}:${cleanCategory}:${sha1Hex(params.title).slice(0, 12)}`);
  }

  for (const fp of fingerprints) {
    policyStore.recordDismissedMemory({
      fingerprint: fp,
      reason: 'other',
      ...(cleanTitle.length > 0 ? { summary: cleanTitle } : {}),
      dismissedAt: now,
    });
  }
}

