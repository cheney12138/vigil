// ============================================================================
// ArtifactEffectivenessEvaluator — 事后生效成绩单（Post-Enable Scorecard）适配器
//
// 职责：
// - 只读查询 ~/.smartflow/trace.db（assets / signals / tool_invocations / policy_hits），
//   为 ManagedArtifactsSnapshot 中托管资产注入 L1/L2/L3 生效评价报告；
// - 严格 fail-open：DB 不存在、表缺失、SQL 异常时直接原样返回 snapshot；
// - VITEST 隔离：未显式传入 dbPath 且处于 Vitest 环境时直接原样返回 snapshot。
// ============================================================================

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  computeActiveDays,
  evaluateL1RuleEffectiveness,
  evaluateL2SkillEffectiveness,
  evaluateL3GuardEffectiveness,
} from '../../domain/artifact-effectiveness.js';
import type {
  ArtifactEffectivenessReport,
  ManagedArtifactItem,
  ManagedArtifactsSnapshot,
} from '../../domain/managed-artifacts.js';

export interface ArtifactEffectivenessEvaluatorOptions {
  readonly dbPath?: string;
  readonly nowMs?: number;
}

const MS_PER_DAY = 86_400_000;
const L1_BEFORE_WINDOW_MS = 30 * MS_PER_DAY;
const SIGNAL_FINGERPRINT_PREFIX_RE = /^signal:[^:]+:[^:]+:(.+)$/u;

interface RawAssetLookupRow {
  readonly asset_id?: unknown;
  readonly created_at?: unknown;
  readonly adopted_at?: unknown;
  readonly status?: unknown;
  readonly violation_count?: unknown;
  readonly signal_fingerprint?: unknown;
  readonly fingerprint?: unknown;
  readonly project_key?: unknown;
  readonly scope?: unknown;
}

interface RawSignalAggRow {
  readonly before_cnt?: unknown;
  readonly after_cnt?: unknown;
}

interface RawPolicyHitRow {
  readonly rule_id?: unknown;
  readonly decision?: unknown;
  readonly timestamp?: unknown;
}

type PolicyRuleActionKind = 'confirm' | 'deny' | 'warn';

interface RawCountRow {
  readonly cnt?: unknown;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value <= 0) return 0;
  return Math.floor(value);
}

function normalizeTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value < 1_000_000_000_000 ? Math.trunc(value * 1000) : Math.trunc(value);
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { readonly ok?: unknown } | undefined;
  return row?.ok === 1;
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as readonly {
    readonly name?: unknown;
  }[];
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string' && row.name.length > 0) {
      cols.add(row.name);
    }
  }
  return cols;
}

function tryFileMtimeMs(filePath: string): number | undefined {
  try {
    if (!filePath || !existsSync(filePath)) return undefined;
    const st = statSync(filePath);
    return normalizeTimestampMs(st.mtimeMs);
  } catch {
    return undefined;
  }
}

function collectRuleActionsFromArray(
  value: unknown,
  defaultAction: PolicyRuleActionKind,
  target: Map<string, PolicyRuleActionKind>,
): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = asNonEmptyString(record['id']);
    if (id === undefined) continue;
    const rawAction = asNonEmptyString(record['action'])?.toLowerCase();
    const rawSeverity = asNonEmptyString(record['severity'])?.toLowerCase();
    let resolved: PolicyRuleActionKind = defaultAction;
    if (rawAction === 'confirm' || rawAction === 'deny' || rawAction === 'warn') {
      resolved = rawAction;
    } else if (rawSeverity === 'yellow') {
      resolved = 'warn';
    } else if (rawSeverity === 'red') {
      resolved = 'deny';
    }
    target.set(id, resolved);
  }
}

function extractPolicyRuleActions(filePath: string): Map<string, PolicyRuleActionKind> {
  const actions = new Map<string, PolicyRuleActionKind>();
  try {
    if (!filePath || !existsSync(filePath)) return actions;
    const raw = readFileSync(filePath, 'utf8');
    if (raw.trim().length === 0) return actions;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return actions;
    }
    const obj = parsed as Record<string, unknown>;
    collectRuleActionsFromArray(obj['commandGuards'], 'deny', actions);
    collectRuleActionsFromArray(obj['codeRules'], 'deny', actions);
    collectRuleActionsFromArray(obj['deliveryContracts'], 'confirm', actions);
    return actions;
  } catch {
    return actions;
  }
}

function isImplicitConfirmRuleId(ruleId: string | undefined): boolean {
  if (ruleId === undefined) return false;
  return (
    ruleId.includes('-confirm-') ||
    ruleId.startsWith('skill-gate:')
  );
}

function evaluatePolicyGuardItem(
  db: DatabaseSync,
  item: ManagedArtifactItem,
  nowMs: number,
  hasPolicyHits: boolean,
): ArtifactEffectivenessReport {
  const ruleActions = extractPolicyRuleActions(item.targetPath);
  const ruleIds = Array.from(ruleActions.keys());
  const anchorMs = normalizeTimestampMs(item.updatedAt) ?? tryFileMtimeMs(item.targetPath);
  const activeDays = computeActiveDays(anchorMs, nowMs);

  let denyCount = 0;
  let confirmCount = 0;
  let confirmAllowCount = 0;
  let overrideAllowCount = 0;
  let lastHitAt: number | undefined;

  if (hasPolicyHits) {
    let rows: readonly RawPolicyHitRow[] = [];
    if (ruleIds.length > 0) {
      const placeholders = ruleIds.map(() => '?').join(', ');
      rows = db
        .prepare(`SELECT rule_id, decision, timestamp FROM policy_hits WHERE rule_id IN (${placeholders})`)
        .all(...ruleIds) as readonly RawPolicyHitRow[];
    } else if (item.scope === 'project' && item.projectName !== undefined && item.projectName.length > 0) {
      rows = db
        .prepare('SELECT rule_id, decision, timestamp FROM policy_hits WHERE project_key = ?')
        .all(item.projectName) as readonly RawPolicyHitRow[];
    } else if (item.scope === 'global') {
      rows = db
        .prepare("SELECT rule_id, decision, timestamp FROM policy_hits WHERE project_key IS NULL OR project_key = ''")
        .all() as readonly RawPolicyHitRow[];
    }

    for (const row of rows) {
      const ruleId = asNonEmptyString(row.rule_id);
      const decision = asNonEmptyString(row.decision);
      if (decision === 'deny') {
        denyCount += 1;
      } else if (decision === 'confirm') {
        confirmCount += 1;
      } else if (decision === 'allow') {
        const ruleAction = ruleId !== undefined ? ruleActions.get(ruleId) : undefined;
        if (ruleAction === 'confirm' || (ruleAction === undefined && isImplicitConfirmRuleId(ruleId))) {
          confirmAllowCount += 1;
        } else {
          overrideAllowCount += 1;
        }
      }
      const ts = normalizeTimestampMs(row.timestamp);
      if (ts !== undefined && (lastHitAt === undefined || ts > lastHitAt)) {
        lastHitAt = ts;
      }
    }
  }

  return evaluateL3GuardEffectiveness({
    activeDays,
    denyCount,
    confirmCount,
    confirmAllowCount,
    overrideAllowCount,
    ...(lastHitAt !== undefined ? { lastHitAt } : {}),
  });
}

function findAssetForHandbookRule(
  db: DatabaseSync,
  item: ManagedArtifactItem,
  assetCols: Set<string>,
): RawAssetLookupRow | undefined {
  const selectCols = [
    'asset_id',
    'created_at',
    'status',
    'violation_count',
    'fingerprint',
    'scope',
    ...(assetCols.has('adopted_at') ? ['adopted_at'] : []),
    ...(assetCols.has('signal_fingerprint') ? ['signal_fingerprint'] : []),
    ...(assetCols.has('project_key') ? ['project_key'] : []),
  ].join(', ');
  const orderExpr = assetCols.has('adopted_at')
    ? 'COALESCE(adopted_at, created_at) DESC'
    : 'created_at DESC';

  const candidateAssetIds: string[] = [];
  const explicitAssetId = asNonEmptyString(item.assetId);
  if (explicitAssetId !== undefined) {
    candidateAssetIds.push(explicitAssetId);
  }
  if (item.id.startsWith('handbook-rule:')) {
    const ruleId = item.id.slice('handbook-rule:'.length).trim();
    if (ruleId.length > 0 && ruleId !== explicitAssetId) {
      candidateAssetIds.push(ruleId);
    }
  }

  for (const assetId of candidateAssetIds) {
    const byId = db
      .prepare(`SELECT ${selectCols} FROM assets WHERE asset_id = ? LIMIT 1`)
      .get(assetId) as RawAssetLookupRow | undefined;
    if (byId !== undefined) {
      return byId;
    }
  }

  const targetPath = asNonEmptyString(item.targetPath);
  if (targetPath !== undefined && assetCols.has('target_paths_json')) {
    const byPath = db
      .prepare(
        `SELECT ${selectCols}
         FROM assets
         WHERE target_paths_json LIKE ? ESCAPE '\\'
         ORDER BY CASE WHEN title = ? THEN 0 ELSE 1 END, ${orderExpr}
         LIMIT 1`,
      )
      .get(`%${escapeLike(targetPath)}%`, item.title) as RawAssetLookupRow | undefined;
    if (byPath !== undefined) {
      return byPath;
    }
  }

  const title = asNonEmptyString(item.title);
  if (title !== undefined) {
    if (
      item.scope === 'project' &&
      item.projectName !== undefined &&
      item.projectName.length > 0 &&
      assetCols.has('project_key')
    ) {
      const byProjectTitle = db
        .prepare(
          `SELECT ${selectCols}
           FROM assets
           WHERE title = ? AND project_key = ?
           ORDER BY ${orderExpr}
           LIMIT 1`,
        )
        .get(title, item.projectName) as RawAssetLookupRow | undefined;
      if (byProjectTitle !== undefined) {
        return byProjectTitle;
      }
    }

    const byTitle = db
      .prepare(`SELECT ${selectCols} FROM assets WHERE title = ? ORDER BY ${orderExpr} LIMIT 1`)
      .get(title) as RawAssetLookupRow | undefined;
    if (byTitle !== undefined) {
      return byTitle;
    }
  }

  return undefined;
}

function collectSignalFingerprints(assetRow: RawAssetLookupRow | undefined): string[] {
  if (assetRow === undefined) return [];
  const candidates = new Set<string>();
  for (const raw of [asNonEmptyString(assetRow.signal_fingerprint), asNonEmptyString(assetRow.fingerprint)]) {
    if (raw === undefined) continue;
    candidates.add(raw);
    const match = SIGNAL_FINGERPRINT_PREFIX_RE.exec(raw);
    const bare = match?.[1]?.trim();
    if (bare !== undefined && bare.length > 0) {
      candidates.add(bare);
    }
  }
  return Array.from(candidates);
}

function evaluateHandbookRuleItem(
  db: DatabaseSync,
  item: ManagedArtifactItem,
  nowMs: number,
  hasAssets: boolean,
  assetCols: Set<string>,
  hasSignals: boolean,
): ArtifactEffectivenessReport {
  const assetRow = hasAssets ? findAssetForHandbookRule(db, item, assetCols) : undefined;
  const anchorMs =
    normalizeTimestampMs(assetRow?.created_at) ??
    normalizeTimestampMs(assetRow?.adopted_at) ??
    normalizeTimestampMs(item.updatedAt) ??
    tryFileMtimeMs(item.targetPath);
  const activeDays = computeActiveDays(anchorMs, nowMs);
  const assetStatus = asNonEmptyString(assetRow?.status);
  const violationCount = asNonNegativeInt(assetRow?.violation_count);

  let beforeRecurrenceCount = 0;
  let afterRecurrenceCount = 0;

  const fps = collectSignalFingerprints(assetRow);
  if (hasSignals && fps.length > 0 && anchorMs !== undefined) {
    const placeholders = fps.map(() => '?').join(', ');
    const effectiveScope = asNonEmptyString(assetRow?.scope) ?? item.scope;
    const effectiveProjectKey =
      asNonEmptyString(assetRow?.project_key) ??
      (item.scope === 'project' ? asNonEmptyString(item.projectName) : undefined);

    const beforeWindowStart = anchorMs - L1_BEFORE_WINDOW_MS;
    const sqlBase = `SELECT
        SUM(CASE WHEN detected_at < ? AND detected_at >= ? THEN 1 ELSE 0 END) AS before_cnt,
        SUM(CASE WHEN detected_at >= ? THEN 1 ELSE 0 END) AS after_cnt
      FROM signals
      WHERE fingerprint IN (${placeholders})`;

    const row =
      effectiveScope === 'project' && effectiveProjectKey !== undefined
        ? (db
            .prepare(`${sqlBase} AND project_key = ?`)
            .get(anchorMs, beforeWindowStart, anchorMs, ...fps, effectiveProjectKey) as
            | RawSignalAggRow
            | undefined)
        : (db
            .prepare(sqlBase)
            .get(anchorMs, beforeWindowStart, anchorMs, ...fps) as RawSignalAggRow | undefined);

    beforeRecurrenceCount = asNonNegativeInt(row?.before_cnt) ?? 0;
    afterRecurrenceCount = asNonNegativeInt(row?.after_cnt) ?? 0;
  }

  return evaluateL1RuleEffectiveness({
    activeDays,
    beforeRecurrenceCount,
    afterRecurrenceCount,
    ...(assetStatus !== undefined ? { assetStatus } : {}),
    ...(violationCount !== undefined ? { violationCount } : {}),
  });
}

function evaluateManagedSkillItem(
  db: DatabaseSync,
  item: ManagedArtifactItem,
  nowMs: number,
  hasAssets: boolean,
  hasToolInvocations: boolean,
): ArtifactEffectivenessReport | undefined {
  const slug = item.id.slice('managed-skill:'.length).trim();
  if (slug.length === 0) return undefined;

  let assetCreatedAt: number | undefined;
  const assetId = asNonEmptyString(item.assetId);
  if (hasAssets && assetId !== undefined) {
    const row = db
      .prepare('SELECT created_at FROM assets WHERE asset_id = ? LIMIT 1')
      .get(assetId) as { readonly created_at?: unknown } | undefined;
    assetCreatedAt = normalizeTimestampMs(row?.created_at);
  }

  const anchorMs =
    normalizeTimestampMs(item.updatedAt) ??
    assetCreatedAt ??
    tryFileMtimeMs(item.targetPath);
  const activeDays = computeActiveDays(anchorMs, nowMs);

  let skillInvocationCount = 0;
  if (hasToolInvocations) {
    const minTs = anchorMs ?? 0;
    const escapedSlug = escapeLike(slug);
    const patternVigilSkill = `%vigil/skills/${escapedSlug}%`;
    const patternRunSh = `%${escapedSlug}/run.sh%`;
    const patternSlug = `%${escapedSlug}%`;

    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM tool_invocations
         WHERE timestamp >= ?
           AND (
             raw_command LIKE ? ESCAPE '\\'
             OR primary_target LIKE ? ESCAPE '\\'
             OR raw_command LIKE ? ESCAPE '\\'
             OR primary_target LIKE ? ESCAPE '\\'
             OR raw_command LIKE ? ESCAPE '\\'
             OR primary_target LIKE ? ESCAPE '\\'
           )`,
      )
      .get(
        minTs,
        patternVigilSkill,
        patternVigilSkill,
        patternRunSh,
        patternRunSh,
        patternSlug,
        patternSlug,
      ) as RawCountRow | undefined;
    skillInvocationCount = asNonNegativeInt(row?.cnt) ?? 0;
  }

  return evaluateL2SkillEffectiveness({
    activeDays,
    skillInvocationCount,
  });
}

/**
 * 为托管产出物快照中的 L1 规则、L2 可执行脚本与 L3 硬门禁注入事后生效成绩单，
 * 并同步计算 `summary.effectiveCount` 与 `summary.attentionCount`（严格 fail-open）。
 */
export function enrichManagedArtifactsWithEffectiveness(
  snapshot: ManagedArtifactsSnapshot,
  options?: ArtifactEffectivenessEvaluatorOptions,
): ManagedArtifactsSnapshot {
  if (options?.dbPath === undefined && process.env['VITEST'] === 'true') {
    return snapshot;
  }

  const resolvedDbPath =
    options?.dbPath !== undefined && options.dbPath.trim().length > 0
      ? options.dbPath.trim()
      : join(homedir(), '.smartflow', 'trace.db');

  if (!existsSync(resolvedDbPath)) {
    return snapshot;
  }

  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(resolvedDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
    } catch {
      // Ignore PRAGMA errors on read-only handle.
    }
    const hasAssets = tableExists(db, 'assets');
    const assetCols = hasAssets ? getTableColumns(db, 'assets') : new Set<string>();
    const hasSignals = tableExists(db, 'signals');
    const hasToolInvocations = tableExists(db, 'tool_invocations');
    const hasPolicyHits = tableExists(db, 'policy_hits');

    const enrichedItems: ManagedArtifactItem[] = snapshot.items.map((item) => {
      try {
        if (item.category === 'policy_guard') {
          return {
            ...item,
            effectiveness: evaluatePolicyGuardItem(db!, item, nowMs, hasPolicyHits),
          };
        }
        if (item.category === 'handbook_rule') {
          return {
            ...item,
            effectiveness: evaluateHandbookRuleItem(
              db!,
              item,
              nowMs,
              hasAssets,
              assetCols,
              hasSignals,
            ),
          };
        }
        if (item.category === 'handbook_skill' && item.id.startsWith('managed-skill:')) {
          const effectiveness = evaluateManagedSkillItem(
            db!,
            item,
            nowMs,
            hasAssets,
            hasToolInvocations,
          );
          if (effectiveness !== undefined) {
            return { ...item, effectiveness };
          }
        }
        return item;
      } catch {
        return item;
      }
    });

    let effectiveCount = 0;
    let attentionCount = 0;
    for (const item of enrichedItems) {
      const status = item.effectiveness?.status;
      if (status === 'effective') {
        effectiveCount += 1;
      } else if (status === 'violated' || status === 'high_noise' || status === 'dormant') {
        attentionCount += 1;
      }
    }

    return {
      ...snapshot,
      items: enrichedItems,
      summary: {
        ...snapshot.summary,
        effectiveCount,
        attentionCount,
      },
    };
  } catch {
    return snapshot;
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

/**
 * 构造可注入 `FsArtifactRegistryOptions.snapshotEnricher` 的事后生效评估器闭包。
 */
export function createArtifactEffectivenessEnricher(options?: {
  dbPath?: string;
}): (snapshot: ManagedArtifactsSnapshot) => ManagedArtifactsSnapshot {
  return (snapshot: ManagedArtifactsSnapshot) =>
    enrichManagedArtifactsWithEffectiveness(snapshot, options);
}
