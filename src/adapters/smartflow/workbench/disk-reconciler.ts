import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { AssetCandidate } from '../../../domain/types.js';
import { listExecutableSkillsSync } from '../../managed-artifacts/fs-executable-skill-store.js';
import {
  findFileHintRuleByAssetIdAcrossProjectsSync,
  removeFileHintByAssetIdAcrossProjectsSync,
} from '../../managed-artifacts/fs-file-hint-store.js';
import {
  type FsHandbookStore,
  writeTextFilePreservingSymlinkSync,
} from '../../managed-artifacts/fs-handbook-store.js';
import {
  vigilManagedSkillMdPath,
  vigilProjectPolicyPath,
  type VigilPathOptions,
} from '../../managed-artifacts/paths.js';
import { defaultGlobalPolicyPath } from '../../policy/fs-policy-loader.js';
import {
  asNonEmptyString,
  asRecord,
  cleanRuleTitle,
  escapeRegExp,
  extractSignalFingerprint,
  getTableColumns,
  mergeAssetMetaJson,
  openReadWriteDb,
  parseJsonStringArray,
  readTargetFileCached,
  sha1Hex,
  stripAssetRuleFromMarkdown,
  tableExists,
  type L3ObservabilityMeta,
  type RawAssetRow,
  type WorkbenchPathContext,
} from './workbench-types.js';

export interface DiskReconcilerContext extends WorkbenchPathContext {
  readonly handbookStore: FsHandbookStore;
}

export function resolveL3PolicyPaths(
  homeDir: string,
  pathOpts: VigilPathOptions,
  scope: 'global' | 'project',
  projectKey: string | undefined,
  targetPaths: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addPath = (rawPath: string): void => {
    const trimmed = rawPath.trim();
    if (!trimmed.endsWith('.json')) return;
    const resolved = resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    out.push(trimmed);
  };

  for (const tp of targetPaths) {
    addPath(tp);
  }
  if (scope === 'global') {
    addPath(defaultGlobalPolicyPath(homeDir));
  } else if (
    projectKey !== undefined &&
    (projectKey.startsWith('/') || projectKey.includes('\\'))
  ) {
    addPath(vigilProjectPolicyPath(projectKey, pathOpts));
    addPath(join(projectKey, '.agentpulse', 'rules.json'));
  }
  return out;
}

export function extractL3ObservabilityMeta(
  paths: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  assetId: string,
  finalContent: string,
  targetPaths: readonly string[],
  fileCache: Map<string, string | null>,
  scope?: 'global' | 'project',
  projectKey?: string,
  metaJson?: unknown,
): L3ObservabilityMeta {
  const ruleIds = new Set<string>();
  let originalRuleId: string | undefined;
  let pattern: string | undefined;
  let guardAction: 'deny' | 'confirm' | 'warn' | undefined;
  let isDeliveryContractContent = false;

  const extractActionFromRecord = (
    rec: Record<string, unknown>,
    listKey?: 'commandGuards' | 'codeRules' | 'deliveryContracts',
  ): 'deny' | 'confirm' | 'warn' | undefined => {
    if (listKey === 'codeRules') {
      return rec.severity === 'red' ? 'deny' : 'warn';
    }
    if (listKey === 'commandGuards') {
      if (rec.action === 'deny' || rec.action === 'confirm' || rec.action === 'warn') {
        return rec.action;
      }
    }
    if (rec.action === 'deny' || rec.severity === 'red') return 'deny';
    if (rec.action === 'confirm') return 'confirm';
    if (rec.action === 'warn' || rec.severity === 'amber' || rec.enforce === 'warn') return 'warn';
    return undefined;
  };

  const inspectRuleRecord = (
    rec: Record<string, unknown>,
    options?: {
      readonly preferDiskValues?: boolean;
      readonly listKey?: 'commandGuards' | 'codeRules' | 'deliveryContracts';
    },
  ): void => {
    const id = asNonEmptyString(rec.id);
    if (id !== undefined) {
      ruleIds.add(id);
      originalRuleId ??= id;
    }
    const nextPattern = asNonEmptyString(rec.pattern) ?? asNonEmptyString(rec.forbidPattern);
    if (nextPattern !== undefined && (options?.preferDiskValues === true || pattern === undefined)) {
      pattern = nextPattern;
    }
    const nextAction = extractActionFromRecord(rec, options?.listKey);
    if (nextAction !== undefined && (options?.preferDiskValues === true || guardAction === undefined)) {
      guardAction = nextAction;
    }
  };

  if (typeof metaJson === 'string' && metaJson.trim().startsWith('{')) {
    try {
      const parsedMeta = JSON.parse(metaJson) as Record<string, unknown>;
      const syncedRuleId = asNonEmptyString(parsedMeta.syncedRuleId);
      if (syncedRuleId !== undefined) {
        ruleIds.add(syncedRuleId);
        originalRuleId ??= syncedRuleId;
      }
      if (Array.isArray(parsedMeta.ruleIds)) {
        for (const rid of parsedMeta.ruleIds) {
          const clean = asNonEmptyString(rid);
          if (clean !== undefined) {
            ruleIds.add(clean);
            originalRuleId ??= clean;
          }
        }
      }
    } catch {
      // Ignore malformed meta_json
    }
  }

  if (finalContent.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(finalContent) as Record<string, unknown>;
      if (parsed.kind === 'deliveryContract') {
        isDeliveryContractContent = true;
      }
      const ruleObj = asRecord(parsed.rule);
      if (ruleObj !== undefined) {
        const listKey =
          parsed.kind === 'codeRule'
            ? 'codeRules'
            : parsed.kind === 'commandGuard'
              ? 'commandGuards'
              : undefined;
        inspectRuleRecord(ruleObj, { listKey });
      } else if (
        typeof parsed.pattern === 'string' ||
        typeof parsed.forbidPattern === 'string' ||
        typeof parsed.id === 'string'
      ) {
        const listKey =
          typeof parsed.forbidPattern === 'string' ? 'codeRules' : 'commandGuards';
        inspectRuleRecord(parsed, { listKey });
      }
      for (const listKey of ['commandGuards', 'codeRules', 'deliveryContracts'] as const) {
        const arr = parsed[listKey];
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          const rec = asRecord(item);
          if (rec !== undefined && rec.assetId === assetId) {
            inspectRuleRecord(rec, { listKey });
          }
        }
      }
    } catch {
      // Ignore malformed JSON in final_content
    }
  }

  const candidatePolicyPaths =
    scope !== undefined || targetPaths.some((tp) => tp.trim().endsWith('.json'))
      ? resolveL3PolicyPaths(paths.homeDir, paths.pathOpts, scope ?? 'project', projectKey, targetPaths)
      : [];
  const hasDiskTarget = candidatePolicyPaths.length > 0;
  let foundOnDisk = false;

  for (const tp of candidatePolicyPaths) {
    const raw = readTargetFileCached(tp, fileCache);
    if (raw === null || !raw.trim().startsWith('{')) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const listKeys: readonly ('commandGuards' | 'codeRules' | 'deliveryContracts')[] =
        isDeliveryContractContent
          ? ['commandGuards', 'codeRules', 'deliveryContracts']
          : ['commandGuards', 'codeRules'];
      for (const listKey of listKeys) {
        const arr = parsed[listKey];
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          const rec = asRecord(item);
          if (rec === undefined) continue;
          const entryId = asNonEmptyString(rec.id);
          const matchesAsset =
            rec.assetId === assetId ||
            entryId === assetId ||
            (originalRuleId !== undefined && entryId === originalRuleId) ||
            (entryId !== undefined && ruleIds.has(entryId));
          if (!matchesAsset) {
            continue;
          }
          if (rec.enabled === false) {
            continue;
          }
          foundOnDisk = true;
          inspectRuleRecord(rec, { preferDiskValues: true, listKey });
        }
      }
    } catch {
      // Ignore malformed rules.json
    }
  }

  return {
    ruleIds: [...ruleIds],
    ...(pattern === undefined ? {} : { pattern }),
    ...(guardAction === undefined ? {} : { guardAction }),
    hasDiskTarget,
    foundOnDisk,
  };
}

export function cleanupL1RuleArtifactsOnDisk(
  ctx: Pick<DiskReconcilerContext, 'handbookStore' | 'pathOpts'>,
  assetId: string,
  title: string,
  targetPaths: readonly string[],
): void {
  try {
    ctx.handbookStore.removeRuleSync(assetId);
  } catch {
    // Ignore handbook remove errors
  }
  try {
    removeFileHintByAssetIdAcrossProjectsSync(assetId, ctx.pathOpts);
  } catch {
    // Ignore file hint cleanup errors
  }
  let touchedHandbook = false;
  for (const tp of targetPaths) {
    if (!existsSync(tp)) {
      continue;
    }
    try {
      const existing = readFileSync(tp, 'utf8');
      const stripped = stripAssetRuleFromMarkdown(existing, assetId, title);
      if (!stripped.changed) {
        continue;
      }
      const inHandbook =
        tp.includes('.vigil/handbook') || tp.includes('.vigil\\handbook');
      if (inHandbook) {
        touchedHandbook = true;
        const hasRulesLeft =
          stripped.content.length > 0 &&
          (/(?:^|\n)#{2,4}\s+/u.test(stripped.content) ||
            /(?:^|\n)\s*[-*]\s+/u.test(stripped.content) ||
            stripped.content.includes('<!-- vigil-rule:start'));
        if (!hasRulesLeft) {
          unlinkSync(tp);
        } else {
          writeTextFilePreservingSymlinkSync(tp, stripped.content);
        }
      } else {
        writeTextFilePreservingSymlinkSync(tp, stripped.content);
      }
    } catch {
      // Ignore markdown cleanup errors
    }
  }
  if (touchedHandbook) {
    try {
      ctx.handbookStore.rebuildSkillIndexSync();
    } catch {
      // Ignore rebuild index errors
    }
  }
}

export function markSourceL1AssetsUpgraded(
  ctx: Pick<DiskReconcilerContext, 'handbookStore' | 'pathOpts'>,
  db: DatabaseSync,
  candidate: AssetCandidate,
): void {
  if (!tableExists(db, 'assets')) {
    return;
  }

  const cols = getTableColumns(db, 'assets');
  const selectMeta = cols.has('meta_json') ? ', meta_json' : '';
  const matchedRows = new Map<string, RawAssetRow>();

  if (candidate.violatedAssetId !== undefined) {
    const byId = db
      .prepare(
        `SELECT asset_id, title, target_paths_json${selectMeta}
         FROM assets
         WHERE asset_id = ? AND level = 'L1_RULE'`,
      )
      .all(candidate.violatedAssetId) as readonly RawAssetRow[];
    for (const r of byId) {
      const aid = asNonEmptyString(r.asset_id);
      if (aid !== undefined) matchedRows.set(aid, r);
    }
  }

  const signalFp = extractSignalFingerprint(candidate);
  const byFp = db
    .prepare(
      `SELECT asset_id, title, target_paths_json${selectMeta}
       FROM assets
       WHERE level = 'L1_RULE'
         AND status IN ('active', 'violated')
         AND (fingerprint = ? OR signal_fingerprint = ?)`,
    )
    .all(candidate.fingerprint, signalFp) as readonly RawAssetRow[];
  for (const r of byFp) {
    const aid = asNonEmptyString(r.asset_id);
    if (aid !== undefined) matchedRows.set(aid, r);
  }

  if (matchedRows.size === 0) {
    return;
  }

  const now = Date.now();
  for (const [sourceAssetId, row] of matchedRows) {
    const sourceTitle = asNonEmptyString(row.title) ?? sourceAssetId;
    const sourceTargetPaths = parseJsonStringArray(row.target_paths_json);
    cleanupL1RuleArtifactsOnDisk(ctx, sourceAssetId, sourceTitle, sourceTargetPaths);

    const setClauses = ["status = 'archived'"];
    const params: Array<string | number | null> = [];
    if (cols.has('dismiss_reason')) {
      setClauses.push("dismiss_reason = 'upgraded_to_l3'");
    }
    if (cols.has('meta_json')) {
      setClauses.push('meta_json = ?');
      params.push(
        mergeAssetMetaJson(row.meta_json, {
          note: 'upgraded_to_l3',
          upgradedToAssetId: candidate.id,
          upgradedAt: now,
        }),
      );
    }
    params.push(sourceAssetId);
    db.prepare(`UPDATE assets SET ${setClauses.join(', ')} WHERE asset_id = ?`).run(
      ...params,
    );
  }
}

export function reconcileDiskTruth(
  ctx: DiskReconcilerContext,
): { readonly archivedAssetIds: readonly string[] } {
  if (!existsSync(ctx.dbPath)) {
    return { archivedAssetIds: [] };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { archivedAssetIds: [] };
    }

    const cols = getTableColumns(db, 'assets');
    const selectExtras = [
      cols.has('project_key') ? ', project_key' : '',
      cols.has('target_paths_json') ? ', target_paths_json' : '',
      cols.has('final_content') ? ', final_content' : '',
      cols.has('meta_json') ? ', meta_json' : '',
    ].join('');

    const rows = db
      .prepare(
        `SELECT asset_id, level, scope, title${selectExtras}
         FROM assets
         WHERE status = 'active'`,
      )
      .all() as readonly RawAssetRow[];

    if (rows.length === 0) {
      return { archivedAssetIds: [] };
    }

    const fileCache = new Map<string, string | null>();
    const hasL2 = rows.some((r) => asNonEmptyString(r.level) === 'L2_SKILL');
    const hasL1 = rows.some((r) => (asNonEmptyString(r.level) ?? 'L1_RULE') === 'L1_RULE');

    const skillByAssetId = new Map<string, { readonly slug: string; readonly skillMdPath: string }>();
    const skillBySlug = new Map<string, { readonly slug: string; readonly skillMdPath: string }>();
    if (hasL2) {
      for (const sk of listExecutableSkillsSync(ctx.pathOpts)) {
        skillByAssetId.set(sk.assetId, sk);
        skillBySlug.set(sk.slug, sk);
      }
    }

    const handbookRuleIds = new Set<string>();
    if (hasL1) {
      try {
        for (const rule of ctx.handbookStore.listRulesSync()) {
          handbookRuleIds.add(rule.id);
        }
      } catch {
        // Fail-open
      }
    }

    const archivedAssetIds: string[] = [];
    const now = Date.now();

    for (const row of rows) {
      const assetId = asNonEmptyString(row.asset_id);
      if (assetId === undefined) continue;
      const level = asNonEmptyString(row.level) ?? 'L1_RULE';
      const scope: 'global' | 'project' = row.scope === 'global' ? 'global' : 'project';
      const projectKey = asNonEmptyString(row.project_key);
      const title = asNonEmptyString(row.title) ?? assetId;
      const targetPaths = parseJsonStringArray(row.target_paths_json);
      const finalContent = asNonEmptyString(row.final_content) ?? '';

      let carrierMissing = false;

      if (level === 'L3_HOOK') {
        const meta = extractL3ObservabilityMeta(
          ctx,
          assetId,
          finalContent,
          targetPaths,
          fileCache,
          scope,
          projectKey,
          row.meta_json,
        );
        if (meta.hasDiskTarget && !meta.foundOnDisk) {
          carrierMissing = true;
        }
      } else if (level === 'L2_SKILL') {
        const matchedSkill = skillByAssetId.get(assetId);
        let skillSlug = matchedSkill?.slug;
        if (skillSlug === undefined && finalContent.length > 0) {
          const contentSlugMatch =
            /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(finalContent);
          if (contentSlugMatch?.[1] !== undefined) {
            skillSlug = contentSlugMatch[1];
          }
        }
        const skillMdTargets = targetPaths.filter((tp) => /SKILL\.md$/iu.test(tp.trim()));
        if (skillSlug === undefined) {
          for (const tp of targetPaths) {
            const slugMatch =
              /[/\\]skills[/\\]([^/\\]+)[/\\](?:SKILL\.md|scripts[/\\]run\.sh)$/iu.exec(tp);
            if (slugMatch?.[1] !== undefined) {
              skillSlug = slugMatch[1];
              break;
            }
          }
        }
        if (skillSlug !== undefined || skillMdTargets.length > 0) {
          const existsViaRegistry =
            matchedSkill !== undefined && existsSync(matchedSkill.skillMdPath);
          const existsViaSlug =
            skillSlug !== undefined &&
            (skillBySlug.get(skillSlug) !== undefined ||
              existsSync(vigilManagedSkillMdPath(skillSlug, ctx.pathOpts)));
          const existsViaTarget = skillMdTargets.some((tp) => existsSync(tp));
          if (!existsViaRegistry && !existsViaSlug && !existsViaTarget) {
            carrierMissing = true;
          }
        }
      } else if (level === 'L1_RULE') {
        if (targetPaths.length > 0) {
          let existsAnyCarrier = handbookRuleIds.has(assetId);
          if (!existsAnyCarrier) {
            try {
              if (findFileHintRuleByAssetIdAcrossProjectsSync(assetId, ctx.pathOpts) !== undefined) {
                existsAnyCarrier = true;
              }
            } catch {
              // Fail-open
            }
          }
          if (!existsAnyCarrier) {
            const cleanTitle = cleanRuleTitle(title);
            for (const tp of targetPaths) {
              const raw = readTargetFileCached(tp, fileCache);
              if (raw === null) continue;
              if (raw.includes('<!-- vigil-rule:start')) {
                const escapedId = escapeRegExp(assetId);
                const hasId = new RegExp(`<!--\\s*vigil-rule:start\\s+id=${escapedId}(?:\\s|-->)`, 'u').test(
                  raw,
                );
                if (
                  hasId ||
                  raw.includes(`smartflow-asset: ${assetId}`) ||
                  (cleanTitle.length > 0 && raw.includes(cleanTitle))
                ) {
                  existsAnyCarrier = true;
                  break;
                }
              } else if (raw.includes('<!-- smartflow-asset:')) {
                if (
                  raw.includes(`smartflow-asset: ${assetId}`) ||
                  (cleanTitle.length > 0 && raw.includes(cleanTitle))
                ) {
                  existsAnyCarrier = true;
                  break;
                }
              } else {
                existsAnyCarrier = true;
                break;
              }
            }
          }
          if (!existsAnyCarrier) {
            carrierMissing = true;
          }
        }
      }

      if (!carrierMissing) {
        continue;
      }

      const setClauses = ["status = 'archived'"];
      const params: Array<string | number | null> = [];
      if (cols.has('dismiss_reason')) {
        setClauses.push("dismiss_reason = 'disk_carrier_missing'");
      }
      if (cols.has('meta_json')) {
        setClauses.push('meta_json = ?');
        params.push(
          mergeAssetMetaJson(row.meta_json, {
            archivedReason: 'disk_carrier_missing',
            archivedAt: now,
          }),
        );
      }
      params.push(assetId);
      db.prepare(`UPDATE assets SET ${setClauses.join(', ')} WHERE asset_id = ?`).run(
        ...params,
      );
      archivedAssetIds.push(assetId);
    }

    return { archivedAssetIds };
  } catch {
    return { archivedAssetIds: [] };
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

export function syncExternalPolicyRuleDeleted(
  ctx: Pick<WorkbenchPathContext, 'dbPath' | 'homeDir' | 'pathOpts'>,
  ruleId: string,
): {
  readonly affectedAssetIds: readonly string[];
  readonly snapshotChanged: boolean;
} {
  const cleanRuleId = asNonEmptyString(ruleId);
  if (cleanRuleId === undefined || !existsSync(ctx.dbPath)) {
    return { affectedAssetIds: [], snapshotChanged: false };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { affectedAssetIds: [], snapshotChanged: false };
    }

    const cols = getTableColumns(db, 'assets');
    const selectExtras = [
      cols.has('target_paths_json') ? ', target_paths_json' : '',
      cols.has('final_content') ? ', final_content' : '',
      cols.has('meta_json') ? ', meta_json' : '',
    ].join('');

    const rows = db
      .prepare(
        `SELECT asset_id${selectExtras}
         FROM assets
         WHERE level = 'L3_HOOK' AND status IN ('active', 'violated')`,
      )
      .all() as readonly RawAssetRow[];

    const fileCache = new Map<string, string | null>();
    const affectedAssetIds: string[] = [];
    const now = Date.now();

    for (const row of rows) {
      const assetId = asNonEmptyString(row.asset_id);
      if (assetId === undefined) continue;
      const targetPaths = parseJsonStringArray(row.target_paths_json);
      const finalContent = asNonEmptyString(row.final_content) ?? '';
      const meta = extractL3ObservabilityMeta(
        ctx,
        assetId,
        finalContent,
        targetPaths,
        fileCache,
        undefined,
        undefined,
        row.meta_json,
      );
      const ruleIds = new Set<string>([assetId, ...meta.ruleIds]);
      if (!ruleIds.has(cleanRuleId)) {
        continue;
      }

      const setClauses = ["status = 'archived'"];
      const params: Array<string | number | null> = [];
      if (cols.has('dismiss_reason')) {
        setClauses.push("dismiss_reason = 'external_deleted'");
      }
      if (cols.has('meta_json')) {
        setClauses.push('meta_json = ?');
        params.push(
          mergeAssetMetaJson(row.meta_json, {
            archivedReason: 'external_deleted',
            deletedRuleId: cleanRuleId,
            archivedAt: now,
          }),
        );
      }
      params.push(assetId);
      db.prepare(`UPDATE assets SET ${setClauses.join(', ')} WHERE asset_id = ?`).run(
        ...params,
      );
      affectedAssetIds.push(assetId);
    }

    return {
      affectedAssetIds,
      snapshotChanged: affectedAssetIds.length > 0,
    };
  } catch {
    return { affectedAssetIds: [], snapshotChanged: false };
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

export function syncExternalPolicyRuleUpserted(
  ctx: Pick<WorkbenchPathContext, 'dbPath' | 'homeDir' | 'pathOpts'>,
  ruleId: string,
  patch?: {
    readonly pattern?: string;
    readonly action?: string;
    readonly enabled?: boolean;
  },
): {
  readonly affectedAssetIds: readonly string[];
  readonly snapshotChanged: boolean;
} {
  const cleanRuleId = asNonEmptyString(ruleId);
  if (cleanRuleId === undefined || !existsSync(ctx.dbPath)) {
    return { affectedAssetIds: [], snapshotChanged: false };
  }

  let db: DatabaseSync | undefined;
  try {
    db = openReadWriteDb(ctx.dbPath);
    if (!tableExists(db, 'assets')) {
      return { affectedAssetIds: [], snapshotChanged: false };
    }

    const cols = getTableColumns(db, 'assets');
    const selectExtras = [
      cols.has('scope') ? ', scope' : '',
      cols.has('project_key') ? ', project_key' : '',
      cols.has('target_paths_json') ? ', target_paths_json' : '',
      cols.has('final_content') ? ', final_content' : '',
      cols.has('meta_json') ? ', meta_json' : '',
    ].join('');

    const rows = db
      .prepare(
        `SELECT asset_id${selectExtras}
         FROM assets
         WHERE level = 'L3_HOOK' AND status IN ('active', 'violated')`,
      )
      .all() as readonly RawAssetRow[];

    const fileCache = new Map<string, string | null>();
    const affectedAssetIds: string[] = [];
    const now = Date.now();

    for (const row of rows) {
      const assetId = asNonEmptyString(row.asset_id);
      if (assetId === undefined) continue;
      const scope: 'global' | 'project' = row.scope === 'global' ? 'global' : 'project';
      const projectKey = asNonEmptyString(row.project_key);
      const targetPaths = parseJsonStringArray(row.target_paths_json);
      const finalContent = asNonEmptyString(row.final_content) ?? '';
      const meta = extractL3ObservabilityMeta(
        ctx,
        assetId,
        finalContent,
        targetPaths,
        fileCache,
        scope,
        projectKey,
        row.meta_json,
      );
      const ruleIds = new Set<string>([assetId, ...meta.ruleIds]);
      if (!ruleIds.has(cleanRuleId)) {
        continue;
      }

      if (patch?.enabled === false) {
        const setClauses = ["status = 'archived'"];
        const params: Array<string | number | null> = [];
        if (cols.has('dismiss_reason')) {
          setClauses.push("dismiss_reason = 'disabled_by_user'");
        }
        if (cols.has('meta_json')) {
          setClauses.push('meta_json = ?');
          params.push(
            mergeAssetMetaJson(row.meta_json, {
              archivedReason: 'disabled_by_user',
              syncedRuleId: cleanRuleId,
              archivedAt: now,
            }),
          );
        }
        params.push(assetId);
        db.prepare(`UPDATE assets SET ${setClauses.join(', ')} WHERE asset_id = ?`).run(
          ...params,
        );
        affectedAssetIds.push(assetId);
        continue;
      }

      const nextPattern = asNonEmptyString(patch?.pattern) ?? meta.pattern;
      const nextAction = asNonEmptyString(patch?.action) ?? meta.guardAction;
      let nextFinalContent = finalContent;

      if (finalContent.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(finalContent) as Record<string, unknown>;
          let jsonChanged = false;
          const applyPatchToRuleObj = (
            obj: Record<string, unknown>,
            isCodeRule: boolean,
          ): Record<string, unknown> => {
            const updated = { ...obj };
            if (nextPattern !== undefined) {
              if (isCodeRule || typeof updated.forbidPattern === 'string') {
                updated.forbidPattern = nextPattern;
              } else {
                updated.pattern = nextPattern;
              }
              jsonChanged = true;
            }
            if (nextAction !== undefined) {
              if (isCodeRule || typeof updated.severity === 'string') {
                updated.severity = nextAction === 'deny' ? 'red' : 'amber';
              }
              if (!isCodeRule || typeof updated.action === 'string') {
                updated.action = nextAction;
              }
              jsonChanged = true;
            }
            return updated;
          };

          const ruleObj = asRecord(parsed.rule);
          if (ruleObj !== undefined) {
            const isCodeRule = parsed.kind === 'codeRule';
            parsed.rule = applyPatchToRuleObj(ruleObj, isCodeRule);
          } else if (
            typeof parsed.pattern === 'string' ||
            typeof parsed.forbidPattern === 'string' ||
            typeof parsed.id === 'string'
          ) {
            const isCodeRule = typeof parsed.forbidPattern === 'string';
            Object.assign(parsed, applyPatchToRuleObj(parsed, isCodeRule));
          }

          for (const listKey of ['commandGuards', 'codeRules'] as const) {
            const arr = parsed[listKey];
            if (!Array.isArray(arr)) continue;
            const isCodeRule = listKey === 'codeRules';
            parsed[listKey] = arr.map((item) => {
              const rec = asRecord(item);
              if (rec === undefined) return item;
              const entryId = asNonEmptyString(rec.id);
              if (rec.assetId === assetId || entryId === cleanRuleId) {
                return applyPatchToRuleObj(rec, isCodeRule);
              }
              return item;
            });
          }

          if (jsonChanged) {
            nextFinalContent = JSON.stringify(parsed, null, 2);
          }
        } catch {
          // Keep existing finalContent if malformed JSON
        }
      }

      const nextMetaJson = mergeAssetMetaJson(row.meta_json, {
        syncedRuleId: cleanRuleId,
        ...(nextPattern === undefined ? {} : { pattern: nextPattern }),
        ...(nextAction === undefined ? {} : { guardAction: nextAction }),
        syncedAt: now,
      });

      const setClauses: string[] = [];
      const params: Array<string | number | null> = [];
      if (cols.has('final_content') && nextFinalContent !== finalContent) {
        setClauses.push('final_content = ?', 'content_hash = ?');
        params.push(nextFinalContent, sha1Hex(nextFinalContent));
      }
      if (cols.has('meta_json')) {
        setClauses.push('meta_json = ?');
        params.push(nextMetaJson);
      }
      if (cols.has('updated_at')) {
        setClauses.push('updated_at = ?');
        params.push(now);
      }
      if (setClauses.length > 0) {
        params.push(assetId);
        db.prepare(`UPDATE assets SET ${setClauses.join(', ')} WHERE asset_id = ?`).run(
          ...params,
        );
        affectedAssetIds.push(assetId);
      }
    }

    return {
      affectedAssetIds,
      snapshotChanged: affectedAssetIds.length > 0,
    };
  } catch {
    return { affectedAssetIds: [], snapshotChanged: false };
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
