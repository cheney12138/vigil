import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { loadSmartFlowConfig } from '@smartflow/adapters';
import {
  DEFAULT_SHADOW_REPLAY_WINDOW_DAYS,
  type ReplayInvocationSample,
} from '../../../domain/artifact-effectiveness.js';
import {
  buildDistilledObservabilitySummary,
  evaluateDistilledActiveRule,
  isForbiddenBroadRegex,
  isVerificationSkillSteps,
  type DistilledActiveRuleItem,
  type DistilledAuditOutcome,
  type DistilledObservabilitySnapshot,
  type DistilledRuleAuditRecord,
  type DistilledRuleKind,
} from '../../../domain/distillation/index.js';
import type {
  HistoricalCommandSample,
  LegacyActiveAssetInput,
} from '../../../domain/types.js';
import {
  listExecutableSkillsSync,
  type ManagedExecutableSkill,
} from '../../managed-artifacts/fs-executable-skill-store.js';
import { findFileHintRuleByAssetIdAcrossProjectsSync } from '../../managed-artifacts/fs-file-hint-store.js';
import { computeVigilProjectSlug } from '../../managed-artifacts/paths.js';
import { resolveOriginProjectForGlobalAsset } from './asset-deployment.js';
import { loadProjectMap } from './corpus-and-targets.js';
import {
  extractL3ObservabilityMeta,
  reconcileDiskTruth,
  type DiskReconcilerContext,
} from './disk-reconciler.js';
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  clipText,
  collapseWs,
  emptyObservabilitySnapshot,
  getTableColumns,
  MS_PER_DAY,
  NON_SKILL_TOKEN_BASENAMES,
  normalizeTimestampMs,
  openReadOnlyDb,
  parseJsonStringArray,
  READ_LIKE_TOOLS,
  readTargetFileCached,
  tableExists,
  THIRTY_DAYS_MS,
  type RawAssetRow,
  type ResolvedProject,
  type WorkbenchPathContext,
} from './workbench-types.js';

export function loadHistoricalCommandSamples(
  db: DatabaseSync,
  nowMs: number,
  preloadedSamples?: readonly ReplayInvocationSample[],
): HistoricalCommandSample[] {
  if (preloadedSamples !== undefined) {
    const samples: HistoricalCommandSample[] = [];
    for (const row of preloadedSamples) {
      const command =
        asNonEmptyString(row.rawCommand) ?? asNonEmptyString(row.cmdSkeleton);
      if (command === undefined) continue;
      const projectKey = asNonEmptyString(row.projectKey);
      samples.push({
        command,
        failed: row.isError,
        ...(projectKey === undefined ? {} : { projectKey }),
        timestamp: row.timestamp,
      });
    }
    return samples;
  }
  if (!tableExists(db, 'tool_invocations')) {
    return [];
  }
  try {
    const sinceMs = nowMs - DEFAULT_SHADOW_REPLAY_WINDOW_DAYS * MS_PER_DAY;
    const sinceSec = Math.floor(sinceMs / 1000);
    const rows = db
      .prepare(
        `SELECT SUBSTR(ti.raw_command, 1, 512) AS raw_command,
                SUBSTR(ti.cmd_skeleton, 1, 256) AS cmd_skeleton,
                ti.is_error, ti.timestamp, s.project_key
         FROM tool_invocations ti
         LEFT JOIN sessions s ON s.session_id = ti.session_id
         WHERE (ti.timestamp >= ? OR (ti.timestamp < 100000000000 AND ti.timestamp >= ?))
           AND (ti.raw_command IS NOT NULL OR ti.cmd_skeleton IS NOT NULL)
         ORDER BY ti.timestamp DESC
         LIMIT 8000`,
      )
      .all(sinceMs, sinceSec) as ReadonlyArray<{
      readonly raw_command?: unknown;
      readonly cmd_skeleton?: unknown;
      readonly is_error?: unknown;
      readonly timestamp?: unknown;
      readonly project_key?: unknown;
    }>;

    const samples: HistoricalCommandSample[] = [];
    for (const row of rows) {
      const command = asNonEmptyString(row.raw_command) ?? asNonEmptyString(row.cmd_skeleton);
      if (command === undefined) continue;
      const projectKey = asNonEmptyString(row.project_key);
      const timestamp = normalizeTimestampMs(row.timestamp);
      samples.push({
        command,
        failed: (asFiniteNumber(row.is_error) ?? 0) !== 0 || row.is_error === true,
        ...(projectKey === undefined ? {} : { projectKey }),
        ...(timestamp === undefined ? {} : { timestamp }),
      });
    }
    return samples;
  } catch {
    return [];
  }
}

export function extractL3PatternFromContentOrFiles(
  assetId: string,
  finalContent: string,
  targetPaths: readonly string[],
  fileCache: Map<string, string | null>,
): string | undefined {
  const readFromJsonText = (raw: string): string | undefined => {
    if (!raw.trim().startsWith('{')) return undefined;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.pattern === 'string') return parsed.pattern;
      const ruleObj = asRecord(parsed.rule);
      if (ruleObj !== undefined && typeof ruleObj.pattern === 'string') {
        return ruleObj.pattern;
      }
      if (Array.isArray(parsed.commandGuards)) {
        for (const g of parsed.commandGuards) {
          const rec = asRecord(g);
          if (rec !== undefined && rec.assetId === assetId && typeof rec.pattern === 'string') {
            return rec.pattern;
          }
        }
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const fromFinal = readFromJsonText(finalContent);
  if (fromFinal !== undefined) return fromFinal;

  for (const tp of targetPaths) {
    const content = readTargetFileCached(tp, fileCache);
    if (content === null) continue;
    const fromFile = readFromJsonText(content);
    if (fromFile !== undefined) return fromFile;
  }
  return undefined;
}

function isImplicitConfirmRuleId(ruleId: string | undefined): boolean {
  if (ruleId === undefined) return false;
  return ruleId.includes('-confirm-') || ruleId.startsWith('skill-gate:');
}

function isConfirmActionInContentOrFiles(
  assetId: string,
  finalContent: string,
  targetPaths: readonly string[],
  fileCache: Map<string, string | null>,
): boolean {
  const checkJsonText = (raw: string): boolean => {
    if (!raw.trim().startsWith('{')) return false;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.kind === 'deliveryContract') return true;
      if (parsed.action === 'confirm') return true;
      const ruleObj = asRecord(parsed.rule);
      if (ruleObj !== undefined && ruleObj.action === 'confirm') {
        return true;
      }
      if (Array.isArray(parsed.commandGuards)) {
        for (const g of parsed.commandGuards) {
          const rec = asRecord(g);
          if (
            rec !== undefined &&
            (rec.assetId === assetId || rec.id === assetId) &&
            rec.action === 'confirm'
          ) {
            return true;
          }
        }
      }
      if (Array.isArray(parsed.deliveryContracts)) {
        for (const d of parsed.deliveryContracts) {
          const rec = asRecord(d);
          if (rec !== undefined && (rec.assetId === assetId || rec.id === assetId)) {
            return true;
          }
        }
      }
    } catch {
      return false;
    }
    return false;
  };

  if (checkJsonText(finalContent)) return true;
  for (const tp of targetPaths) {
    const content = readTargetFileCached(tp, fileCache);
    if (content !== null && checkJsonText(content)) {
      return true;
    }
  }
  return false;
}

export function loadLegacyActiveAssets(
  db: DatabaseSync,
  fileCache: Map<string, string | null>,
  paths?: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
): LegacyActiveAssetInput[] {
  if (!tableExists(db, 'assets')) {
    return [];
  }

  interface GroupedAssetHit {
    readonly ruleId?: string;
    readonly decision: string;
    readonly cnt: number;
  }
  const hitsByAsset = new Map<string, GroupedAssetHit[]>();
  if (tableExists(db, 'policy_hits')) {
    try {
      const pCols = getTableColumns(db, 'policy_hits');
      const hasRuleId = pCols.has('rule_id');
      const hitRows = db
        .prepare(
          hasRuleId
            ? `SELECT asset_id, rule_id, decision, COUNT(*) AS cnt
               FROM policy_hits
               WHERE asset_id IS NOT NULL AND TRIM(asset_id) != ''
               GROUP BY asset_id, rule_id, decision`
            : `SELECT asset_id, decision, COUNT(*) AS cnt
               FROM policy_hits
               WHERE asset_id IS NOT NULL AND TRIM(asset_id) != ''
               GROUP BY asset_id, decision`,
        )
        .all() as ReadonlyArray<{
        readonly asset_id?: unknown;
        readonly rule_id?: unknown;
        readonly decision?: unknown;
        readonly cnt?: unknown;
      }>;
      for (const hr of hitRows) {
        const aid = asNonEmptyString(hr.asset_id);
        const decision = asNonEmptyString(hr.decision);
        const cnt = asFiniteNumber(hr.cnt) ?? 0;
        if (aid === undefined || decision === undefined || cnt <= 0) continue;
        const ruleId = hasRuleId ? asNonEmptyString(hr.rule_id) : undefined;
        const list = hitsByAsset.get(aid) ?? [];
        list.push({ ...(ruleId === undefined ? {} : { ruleId }), decision, cnt });
        hitsByAsset.set(aid, list);
      }
    } catch {
      // Fail-open
    }
  }

  const cols = getTableColumns(db, 'assets');
  const selectFinalContent = cols.has('final_content') ? ', final_content' : '';
  const selectMetaJson = cols.has('meta_json') ? ', meta_json' : '';
  const rows = db
    .prepare(
      `SELECT asset_id, level, scope, project_key, title, target_paths_json,
              violation_count, last_hit_at, created_at${selectFinalContent}${selectMetaJson}
       FROM assets
       WHERE status = 'active'`,
    )
    .all() as readonly RawAssetRow[];

  const out: LegacyActiveAssetInput[] = [];
  for (const row of rows) {
    const assetId = asNonEmptyString(row.asset_id);
    const title = asNonEmptyString(row.title);
    if (assetId === undefined || title === undefined) continue;

    const level = asNonEmptyString(row.level) ?? 'L1_RULE';
    const targetLayer: 'L1' | 'L2' | 'L3' =
      level === 'L3_HOOK' ? 'L3' : level === 'L2_SKILL' ? 'L2' : 'L1';
    const scope: 'global' | 'project' = row.scope === 'global' ? 'global' : 'project';
    const projectKey = asNonEmptyString(row.project_key);
    const projectName = projectKey ? basename(projectKey) || projectKey : 'global';
    const targetPaths = parseJsonStringArray(row.target_paths_json);
    let draftContent = asNonEmptyString(row.final_content) ?? title;
    if (draftContent === title && targetPaths[0] !== undefined && targetLayer !== 'L3') {
      const fileText = readTargetFileCached(targetPaths[0], fileCache);
      if (fileText !== null && fileText.length > 0) {
        draftContent = fileText;
      }
    }
    let pattern: string | undefined;
    let isConfirmRule = isImplicitConfirmRuleId(assetId);
    if (targetLayer === 'L3') {
      if (paths !== undefined) {
        const meta = extractL3ObservabilityMeta(
          paths,
          assetId,
          asNonEmptyString(row.final_content) ?? draftContent,
          targetPaths,
          fileCache,
          scope,
          projectKey,
          row.meta_json,
        );
        pattern = meta.pattern;
        if (meta.guardAction === 'confirm') {
          isConfirmRule = true;
        }
      }
      if (pattern === undefined) {
        pattern = extractL3PatternFromContentOrFiles(assetId, draftContent, targetPaths, fileCache);
      }
      if (!isConfirmRule) {
        isConfirmRule = isConfirmActionInContentOrFiles(
          assetId,
          draftContent,
          targetPaths,
          fileCache,
        );
      }
    }
    let triggerCount = 0;
    let manualAllowCount = 0;
    for (const hit of hitsByAsset.get(assetId) ?? []) {
      triggerCount += hit.cnt;
      if (
        hit.decision === 'allow' &&
        !isConfirmRule &&
        !isImplicitConfirmRuleId(hit.ruleId)
      ) {
        manualAllowCount += hit.cnt;
      }
    }
    const createdAt = asFiniteNumber(row.created_at) ?? 0;
    const lastTriggeredAt = asFiniteNumber(row.last_hit_at);

    out.push({
      assetId,
      title,
      targetLayer,
      scope,
      projectName,
      ...(pattern === undefined ? {} : { pattern }),
      draftContent,
      createdAt,
      triggerCount,
      falsePositiveCount: manualAllowCount,
      manualAllowCount,
      ...(lastTriggeredAt === undefined ? {} : { lastTriggeredAt }),
    });
  }
  return out;
}

export function buildDistilledObservabilitySnapshot(
  paths: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  db: DatabaseSync,
  fileCache: Map<string, string | null>,
  nowMs: number,
): DistilledObservabilitySnapshot {
  if (!tableExists(db, 'assets')) {
    return emptyObservabilitySnapshot(nowMs);
  }

  try {
    const assetCols = getTableColumns(db, 'assets');
    const selectFields = [
      'asset_id',
      'level',
      'scope',
      'title',
      'status',
      'created_at',
      ...(assetCols.has('project_key') ? ['project_key'] : []),
      ...(assetCols.has('signal_fingerprint') ? ['signal_fingerprint'] : []),
      ...(assetCols.has('target_paths_json') ? ['target_paths_json'] : []),
      ...(assetCols.has('violation_count') ? ['violation_count'] : []),
      ...(assetCols.has('last_hit_at') ? ['last_hit_at'] : []),
      ...(assetCols.has('adopted_at') ? ['adopted_at'] : []),
      ...(assetCols.has('final_content') ? ['final_content'] : []),
      ...(assetCols.has('meta_json') ? ['meta_json'] : []),
    ];
    const orderBy = assetCols.has('adopted_at')
      ? 'COALESCE(adopted_at, created_at) DESC'
      : 'created_at DESC';

    const assetRows = db
      .prepare(
        `SELECT ${selectFields.join(', ')}
         FROM assets
         WHERE status IN ('active', 'violated')
         ORDER BY ${orderBy}`,
      )
      .all() as readonly RawAssetRow[];

    if (assetRows.length === 0) {
      return emptyObservabilitySnapshot(nowMs);
    }

    const matchesProject = (
      rowProjKey: string | undefined,
      rowCwd: string | undefined,
      scope: 'global' | 'project',
      ruleProjKey: string | undefined,
    ): boolean => {
      if (scope === 'global' || ruleProjKey === undefined) return true;
      const ruleBase = basename(ruleProjKey);
      if (rowProjKey !== undefined) {
        if (
          rowProjKey === ruleProjKey ||
          (ruleBase.length > 0 &&
            (rowProjKey === ruleBase || basename(rowProjKey) === ruleBase))
        ) {
          return true;
        }
      }
      if (rowCwd !== undefined) {
        if (
          rowCwd === ruleProjKey ||
          (ruleBase.length > 0 && basename(rowCwd) === ruleBase)
        ) {
          return true;
        }
      }
      return false;
    };

    interface SessionMeta {
      readonly sessionId: string;
      readonly agent: string;
      readonly projectKey?: string;
      readonly cwd?: string;
      readonly ts: number;
    }
    const sessions: SessionMeta[] = [];
    const sessionById = new Map<string, SessionMeta>();
    if (tableExists(db, 'sessions')) {
      try {
        const sCols = getTableColumns(db, 'sessions');
        const sFields = [
          'session_id',
          ...(sCols.has('agent') ? ['agent'] : []),
          ...(sCols.has('cwd') ? ['cwd'] : []),
          ...(sCols.has('project_key') ? ['project_key'] : []),
          ...(sCols.has('started_at') ? ['started_at'] : []),
          ...(sCols.has('last_active_at') ? ['last_active_at'] : []),
        ];
        const sOrderClause = sCols.has('last_active_at')
          ? 'ORDER BY last_active_at DESC'
          : sCols.has('started_at')
            ? 'ORDER BY started_at DESC'
            : '';
        const sRows = db
          .prepare(`SELECT ${sFields.join(', ')} FROM sessions ${sOrderClause} LIMIT 5000`)
          .all() as readonly Record<string, unknown>[];
        for (const sr of sRows) {
          const sid = asNonEmptyString(sr.session_id);
          if (sid === undefined) continue;
          const agent = asNonEmptyString(sr.agent) ?? 'unknown';
          const projectKey = asNonEmptyString(sr.project_key);
          const cwd = asNonEmptyString(sr.cwd);
          const ts =
            normalizeTimestampMs(sr.last_active_at) ??
            normalizeTimestampMs(sr.started_at) ??
            0;
          const meta: SessionMeta = {
            sessionId: sid,
            agent,
            ...(projectKey === undefined ? {} : { projectKey }),
            ...(cwd === undefined ? {} : { cwd }),
            ts,
          };
          sessions.push(meta);
          sessionById.set(sid, meta);
        }
      } catch {
        // Fail-open
      }
    }

    interface PolicyHitMeta {
      readonly hitId: string;
      readonly ts: number;
      readonly agent: string;
      readonly projectKey?: string;
      readonly ruleId?: string;
      readonly ruleKind?: string;
      readonly decision?: string;
      readonly toolName?: string;
      readonly target?: string;
      readonly assetId?: string;
    }
    const policyHits: PolicyHitMeta[] = [];
    if (tableExists(db, 'policy_hits')) {
      try {
        const pCols = getTableColumns(db, 'policy_hits');
        if (pCols.has('hit_id') && pCols.has('timestamp') && pCols.has('decision')) {
          const pFields = [
            'hit_id',
            'timestamp',
            'decision',
            ...(pCols.has('agent') ? ['agent'] : []),
            ...(pCols.has('project_key') ? ['project_key'] : []),
            ...(pCols.has('rule_id') ? ['rule_id'] : []),
            ...(pCols.has('rule_kind') ? ['rule_kind'] : []),
            ...(pCols.has('tool_name') ? ['tool_name'] : []),
            ...(pCols.has('target') ? ['target'] : []),
            ...(pCols.has('asset_id') ? ['asset_id'] : []),
          ];
          const pRows = db
            .prepare(
              `SELECT ${pFields.join(', ')} FROM policy_hits ORDER BY timestamp DESC LIMIT 5000`,
            )
            .all() as readonly Record<string, unknown>[];
          for (const pr of pRows) {
            const hitId = asNonEmptyString(pr.hit_id);
            const ts = normalizeTimestampMs(pr.timestamp);
            const decision = asNonEmptyString(pr.decision);
            if (hitId === undefined || ts === undefined || decision === undefined) continue;
            const projectKey = asNonEmptyString(pr.project_key);
            const ruleId = asNonEmptyString(pr.rule_id);
            const ruleKind = asNonEmptyString(pr.rule_kind);
            const toolName = asNonEmptyString(pr.tool_name);
            const target = asNonEmptyString(pr.target);
            const assetId = asNonEmptyString(pr.asset_id);
            policyHits.push({
              hitId,
              ts,
              agent: asNonEmptyString(pr.agent) ?? 'unknown',
              ...(projectKey === undefined ? {} : { projectKey }),
              ...(ruleId === undefined ? {} : { ruleId }),
              ...(ruleKind === undefined ? {} : { ruleKind }),
              decision,
              ...(toolName === undefined ? {} : { toolName }),
              ...(target === undefined ? {} : { target }),
              ...(assetId === undefined ? {} : { assetId }),
            });
          }
        }
      } catch {
        // Fail-open
      }
    }

    const hasL1Rule = assetRows.some(
      (r) => (asNonEmptyString(r.level) ?? 'L1_RULE') === 'L1_RULE',
    );
    const hasL2Skill = assetRows.some((r) => asNonEmptyString(r.level) === 'L2_SKILL');
    const skillByAssetId = new Map<string, ManagedExecutableSkill>();
    const skillBySlug = new Map<string, ManagedExecutableSkill>();
    if (hasL2Skill) {
      for (const sk of listExecutableSkillsSync(paths.pathOpts)) {
        skillByAssetId.set(sk.assetId, sk);
        skillBySlug.set(sk.slug, sk);
      }
    }

    interface SignalRowMeta {
      readonly signalId: string;
      readonly projectKey?: string;
      readonly fingerprint: string;
      readonly sessionId?: string;
      readonly detectedAt: number;
      readonly userText?: string;
    }
    const signalList: SignalRowMeta[] = [];
    if (hasL1Rule && tableExists(db, 'signals')) {
      try {
        const sigCols = getTableColumns(db, 'signals');
        if (sigCols.has('signal_id') && sigCols.has('fingerprint') && sigCols.has('detected_at')) {
          const sigFields = [
            'signal_id',
            'fingerprint',
            'detected_at',
            ...(sigCols.has('project_key') ? ['project_key'] : []),
            ...(sigCols.has('session_id') ? ['session_id'] : []),
            ...(sigCols.has('payload_json') ? ['payload_json'] : []),
          ];
          const sigRows = db
            .prepare(
              `SELECT ${sigFields.join(', ')} FROM signals ORDER BY detected_at DESC LIMIT 5000`,
            )
            .all() as readonly Record<string, unknown>[];
          for (const sr of sigRows) {
            const signalId = asNonEmptyString(sr.signal_id);
            const fingerprint = asNonEmptyString(sr.fingerprint);
            const detectedAt = normalizeTimestampMs(sr.detected_at);
            if (signalId === undefined || fingerprint === undefined || detectedAt === undefined) {
              continue;
            }
            const projectKey = asNonEmptyString(sr.project_key);
            const sessionId = asNonEmptyString(sr.session_id);
            let userText: string | undefined;
            const payloadRaw = asNonEmptyString(sr.payload_json);
            if (payloadRaw !== undefined) {
              try {
                const parsed = JSON.parse(payloadRaw) as Record<string, unknown>;
                userText = asNonEmptyString(parsed.userText);
              } catch {
                // Ignore malformed payload_json
              }
            }
            signalList.push({
              signalId,
              fingerprint,
              detectedAt,
              ...(projectKey === undefined ? {} : { projectKey }),
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(userText === undefined ? {} : { userText }),
            });
          }
        }
      } catch {
        // Fail-open
      }
    }

    interface ToolInvocationMeta {
      readonly invId: string;
      readonly sessionId?: string;
      readonly ts: number;
      readonly toolName: string;
      readonly rawToolName: string;
      readonly primaryTarget?: string;
      readonly searchBlob: string;
    }
    const invocations: ToolInvocationMeta[] = [];
    if ((hasL1Rule || hasL2Skill) && tableExists(db, 'tool_invocations')) {
      try {
        const tiCols = getTableColumns(db, 'tool_invocations');
        if (tiCols.has('timestamp')) {
          let minAdoptedMs: number | undefined;
          for (const row of assetRows) {
            const lvl = asNonEmptyString(row.level) ?? 'L1_RULE';
            if (lvl !== 'L1_RULE' && lvl !== 'L2_SKILL') continue;
            const rowAdopted =
              normalizeTimestampMs(row.adopted_at) ??
              normalizeTimestampMs(row.created_at);
            if (rowAdopted === undefined) continue;
            if (minAdoptedMs === undefined || rowAdopted < minAdoptedMs) {
              minAdoptedMs = rowAdopted;
            }
          }
          const argsNullConds: string[] = [];
          if (tiCols.has('primary_target')) argsNullConds.push("NULLIF(primary_target, '') IS NULL");
          if (tiCols.has('raw_command')) argsNullConds.push("NULLIF(raw_command, '') IS NULL");
          const argsProjection =
            argsNullConds.length > 0
              ? `CASE WHEN ${argsNullConds.join(' AND ')} THEN SUBSTR(args_json, 1, 512) ELSE NULL END AS args_json`
              : 'SUBSTR(args_json, 1, 512) AS args_json';

          const tiFields = [
            'rowid AS _rowid',
            'timestamp',
            ...(tiCols.has('invocation_id') ? ['invocation_id'] : []),
            ...(tiCols.has('session_id') ? ['session_id'] : []),
            ...(tiCols.has('tool_name') ? ['tool_name'] : []),
            ...(tiCols.has('raw_tool_name') ? ['raw_tool_name'] : []),
            ...(tiCols.has('raw_command') ? ['SUBSTR(raw_command, 1, 512) AS raw_command'] : []),
            ...(tiCols.has('cmd_skeleton') ? ['SUBSTR(cmd_skeleton, 1, 256) AS cmd_skeleton'] : []),
            ...(tiCols.has('primary_target') ? ['primary_target'] : []),
            ...(tiCols.has('args_json') ? [argsProjection] : []),
          ];
          const tiRows = (
            minAdoptedMs !== undefined && minAdoptedMs > 0
              ? db
                  .prepare(
                    `SELECT ${tiFields.join(', ')} FROM tool_invocations
                     WHERE (timestamp >= ? OR (timestamp < 100000000000 AND timestamp >= ?))
                     ORDER BY timestamp DESC LIMIT 10000`,
                  )
                  .all(minAdoptedMs, Math.floor(minAdoptedMs / 1000))
              : db
                  .prepare(
                    `SELECT ${tiFields.join(', ')} FROM tool_invocations ORDER BY timestamp DESC LIMIT 10000`,
                  )
                  .all()
          ) as readonly Record<string, unknown>[];
          for (const tr of tiRows) {
            const ts = normalizeTimestampMs(tr.timestamp);
            if (ts === undefined) continue;
            const invId =
              asNonEmptyString(tr.invocation_id) ??
              String(asFiniteNumber(tr._rowid) ?? invocations.length + 1);
            const sessionId = asNonEmptyString(tr.session_id);
            const toolName = asNonEmptyString(tr.tool_name) ?? '';
            const rawToolName = asNonEmptyString(tr.raw_tool_name) ?? toolName;
            const primaryTarget = asNonEmptyString(tr.primary_target);
            const rawCommand = asNonEmptyString(tr.raw_command);
            const cmdSkeleton = asNonEmptyString(tr.cmd_skeleton);
            const argsJson = asNonEmptyString(tr.args_json);
            const searchBlob = [primaryTarget, argsJson, rawCommand, cmdSkeleton]
              .filter((v): v is string => v !== undefined)
              .join(' ');
            invocations.push({
              invId,
              ts,
              toolName,
              rawToolName,
              searchBlob,
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(primaryTarget === undefined ? {} : { primaryTarget }),
            });
          }
        }
      } catch {
        // Fail-open
      }
    }

    const activeRules: DistilledActiveRuleItem[] = [];
    const auditRecords: DistilledRuleAuditRecord[] = [];
    const thirtyDaysAgo = nowMs - THIRTY_DAYS_MS;
    let cachedProjectMap: ReadonlyMap<string, ResolvedProject> | undefined;
    const getProjectMap = (): ReadonlyMap<string, ResolvedProject> => {
      if (cachedProjectMap === undefined) {
        try {
          cachedProjectMap = loadProjectMap(
            db,
            loadSmartFlowConfig(join(paths.homeDir, '.smartflow', 'config.json')),
            paths.homeDir,
          );
        } catch {
          cachedProjectMap = new Map();
        }
      }
      return cachedProjectMap;
    };

    for (const row of assetRows) {
      const assetId = asNonEmptyString(row.asset_id);
      const title = asNonEmptyString(row.title);
      if (assetId === undefined || title === undefined) continue;

      const rawLevel = asNonEmptyString(row.level) ?? 'L1_RULE';
      if (rawLevel !== 'L3_HOOK' && rawLevel !== 'L1_RULE' && rawLevel !== 'L2_SKILL') {
        continue;
      }
      const level = rawLevel;
      const ruleKind: DistilledRuleKind =
        level === 'L3_HOOK' ? 'hard_guard' : level === 'L2_SKILL' ? 'script' : 'soft_rule';
      const scope: 'global' | 'project' = row.scope === 'global' ? 'global' : 'project';
      const projectKey = asNonEmptyString(row.project_key);
      const originProjectKey =
        scope === 'global'
          ? resolveOriginProjectForGlobalAsset(db, row, {
              ...paths,
              projectMap: getProjectMap(),
            }).originProjectKey
          : undefined;
      const projectName =
        scope === 'global'
          ? '全局'
          : projectKey !== undefined
            ? basename(projectKey) || projectKey
            : '全局';

      const adoptedAt =
        normalizeTimestampMs(row.adopted_at) ??
        normalizeTimestampMs(row.created_at) ??
        nowMs;
      const activeDays = Math.max(0, Math.floor((nowMs - adoptedAt) / MS_PER_DAY));
      const targetPaths = parseJsonStringArray(row.target_paths_json);
      const finalContent = asNonEmptyString(row.final_content);

      let contentPreviewSource = finalContent ?? '';
      if (contentPreviewSource.length === 0) {
        for (const tp of targetPaths) {
          const fileText = readTargetFileCached(tp, fileCache);
          if (fileText !== null && fileText.trim().length > 0) {
            contentPreviewSource = fileText;
            break;
          }
        }
      }
      if (contentPreviewSource.length === 0) {
        contentPreviewSource = title;
      }
      const contentPreview = clipText(contentPreviewSource.trim(), 240);

      const observedSessions = sessions.filter(
        (s) =>
          s.ts >= adoptedAt &&
          matchesProject(s.projectKey, s.cwd, scope, projectKey),
      ).length;

      let ruleIds: readonly string[] = [];
      let pattern: string | undefined;
      let guardAction: 'deny' | 'confirm' | 'warn' | undefined;
      let overbroadRegex = false;
      let matchedSkill: ManagedExecutableSkill | undefined;
      let skillSlug: string | undefined;
      if (level === 'L3_HOOK') {
        const meta = extractL3ObservabilityMeta(
          paths,
          assetId,
          finalContent ?? '',
          targetPaths,
          fileCache,
          scope,
          projectKey,
          row.meta_json,
        );
        if (meta.hasDiskTarget && !meta.foundOnDisk) {
          continue;
        }
        ruleIds = meta.ruleIds;
        pattern = meta.pattern;
        guardAction = meta.guardAction;
        if (pattern !== undefined) {
          overbroadRegex = isForbiddenBroadRegex(pattern).forbidden;
        }
      } else if (level === 'L2_SKILL') {
        matchedSkill = skillByAssetId.get(assetId);
        if (matchedSkill === undefined && finalContent !== undefined) {
          const contentSlugMatch =
            /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(finalContent);
          if (contentSlugMatch?.[1] !== undefined) {
            matchedSkill = skillBySlug.get(contentSlugMatch[1]);
            skillSlug = contentSlugMatch[1];
          }
        }
        if (matchedSkill === undefined) {
          for (const tp of targetPaths) {
            const slugMatch =
              /[/\\]skills[/\\]([^/\\]+)[/\\](?:SKILL\.md|scripts[/\\]run\.sh)$/iu.exec(tp);
            if (slugMatch?.[1] !== undefined) {
              matchedSkill = skillBySlug.get(slugMatch[1]);
              skillSlug = slugMatch[1];
              if (matchedSkill !== undefined) break;
            }
          }
        }
        if (matchedSkill !== undefined) {
          skillSlug = matchedSkill.slug;
          if (matchedSkill.deliveryGateEnabled) {
            ruleIds = [`skill-gate:${matchedSkill.slug}`];
          }
        }
      }

      const ruleIdSet = new Set(ruleIds);
      const bypassRuleId = skillSlug !== undefined ? `skill-bypass:${skillSlug}` : undefined;
      const gateRuleId = skillSlug !== undefined ? `skill-gate:${skillSlug}` : undefined;
      let denyCount = 0;
      let confirmCount = 0;
      let overrideAllowCount = 0;
      let warnCount = 0;
      let bypassCount = 0;
      let gateBlockCount = 0;
      let lastHitAt: number | undefined;

      const matchingHits = policyHits.filter((hit) => {
        if (hit.ruleKind === 'file_hint') {
          return false;
        }
        if (hit.assetId === assetId) {
          return true;
        }
        if (ruleIdSet.size > 0 && hit.ruleId !== undefined && ruleIdSet.has(hit.ruleId)) {
          return true;
        }
        if (level === 'L2_SKILL' && hit.ruleId !== undefined) {
          if (bypassRuleId !== undefined && hit.ruleId === bypassRuleId) {
            return true;
          }
          if (gateRuleId !== undefined && hit.ruleId === gateRuleId) {
            return true;
          }
        }
        return false;
      });
      let addedHitAudits = 0;
      for (const hit of matchingHits) {
        let outcome: DistilledAuditOutcome | undefined;
        let detail: string | undefined;
        const isSkillBypassHit =
          level === 'L2_SKILL' &&
          ((hit.ruleKind === 'skill_runtime' &&
            ((hit.ruleId !== undefined && hit.ruleId.startsWith('skill-bypass:')) ||
              (hit.assetId === assetId && hit.decision === 'warn'))) ||
            (hit.ruleKind === undefined &&
              hit.ruleId !== undefined &&
              hit.ruleId.startsWith('skill-bypass:')));
        const isSkillGateHit =
          level === 'L2_SKILL' &&
          !isSkillBypassHit &&
          ((hit.ruleKind === 'delivery_contract' &&
            (hit.assetId === assetId ||
              (gateRuleId !== undefined && hit.ruleId === gateRuleId))) ||
            (hit.ruleKind === undefined &&
              gateRuleId !== undefined &&
              hit.ruleId === gateRuleId));

        if (isSkillBypassHit) {
          bypassCount += 1;
          outcome = 'skill_bypass';
          detail = 'AI 手敲散装命令绕过技能脚本';
        } else if (isSkillGateHit) {
          if (hit.decision !== 'allow') {
            gateBlockCount += 1;
          }
          if (hit.decision === 'deny') {
            denyCount += 1;
            outcome = 'blocked';
            detail = '技能交付门禁提交前拦截';
          } else if (hit.decision === 'confirm') {
            confirmCount += 1;
            outcome = 'confirmed';
            detail = '技能交付门禁触发确认';
          } else if (hit.decision === 'allow') {
            overrideAllowCount += 1;
            outcome = 'override_allow';
            detail = '技能交付门禁人工放行';
          } else if (hit.decision === 'warn') {
            warnCount += 1;
            outcome = 'warned';
            detail = '技能交付门禁缺验提醒';
          }
        } else if (hit.decision === 'deny') {
          denyCount += 1;
          outcome = 'blocked';
          detail = '已自动拦截';
        } else if (hit.decision === 'confirm') {
          confirmCount += 1;
          outcome = 'confirmed';
          detail = '已触发确认';
        } else if (hit.decision === 'allow') {
          if (guardAction === 'confirm' || isImplicitConfirmRuleId(hit.ruleId)) {
            confirmCount += 1;
            outcome = 'confirmed';
            detail = '已确认放行';
          } else {
            overrideAllowCount += 1;
            outcome = 'override_allow';
            detail = '人工放行';
          }
        } else if (hit.decision === 'warn') {
          warnCount += 1;
          outcome = 'warned';
          detail = '策略告警';
        }
        if (lastHitAt === undefined || hit.ts > lastHitAt) {
          lastHitAt = hit.ts;
        }
        if (outcome !== undefined && hit.ts >= thirtyDaysAgo && addedHitAudits < 25) {
          addedHitAudits += 1;
          const hitProjName =
            hit.projectKey !== undefined
              ? basename(hit.projectKey) || hit.projectKey
              : projectName;
          auditRecords.push({
            id: `hit:${hit.hitId}`,
            ts: hit.ts,
            assetId,
            ...(hit.ruleId === undefined ? {} : { ruleId: hit.ruleId }),
            ruleTitle: title,
            ruleKind,
            outcome,
            agentType: hit.agent,
            projectName: hitProjName,
            ...(hit.toolName === undefined ? {} : { toolName: hit.toolName }),
            ...(hit.target === undefined ? {} : { target: hit.target }),
            ...(detail === undefined ? {} : { detail }),
          });
        }
      }

      let beforeRecurrenceCount: number | undefined;
      let afterRecurrenceCount: number | undefined;
      let handbookReadCount = 0;
      let fileHintCount = 0;
      let fileHintScopes: readonly string[] | undefined;
      let violationCount = Math.max(0, Math.floor(asFiniteNumber(row.violation_count) ?? 0));
      let scriptRunCount = 0;

      if (level === 'L1_RULE') {
        try {
          const hintRule = findFileHintRuleByAssetIdAcrossProjectsSync(assetId, paths.pathOpts);
          if (hintRule !== undefined && hintRule.files.length > 0) {
            fileHintScopes = hintRule.files;
          }
        } catch {
          // Fail-open
        }

        let addedFileHintAudits = 0;
        for (const hit of policyHits) {
          if (hit.ruleKind !== 'file_hint') continue;
          if (
            hit.assetId !== assetId &&
            hit.ruleId !== `file-hint:${assetId}` &&
            hit.ruleId !== assetId
          ) {
            continue;
          }
          if (hit.ts < adoptedAt - 5000) continue;

          fileHintCount += 1;
          if (lastHitAt === undefined || hit.ts > lastHitAt) {
            lastHitAt = hit.ts;
          }
          if (hit.ts >= thirtyDaysAgo && addedFileHintAudits < 10) {
            addedFileHintAudits += 1;
            auditRecords.push({
              id: `file-hint:${hit.hitId}`,
              ts: hit.ts,
              assetId,
              ...(hit.ruleId === undefined ? {} : { ruleId: hit.ruleId }),
              ruleTitle: title,
              ruleKind,
              outcome: 'rule_read',
              agentType: hit.agent,
              projectName,
              ...(hit.toolName === undefined ? {} : { toolName: hit.toolName }),
              ...(hit.target === undefined ? {} : { target: hit.target }),
              detail: '触达关联文件时自动递送避坑提醒',
            });
          }
        }

        const rawSignalFp = asNonEmptyString(row.signal_fingerprint);
        if (rawSignalFp !== undefined) {
          const bareSignalFp = rawSignalFp.replace(/^signal:[^:]+:[^:]+:/u, '');
          const beforeWindowStart = adoptedAt - THIRTY_DAYS_MS;
          let beforeCnt = 0;
          let afterCnt = 0;
          let addedViolAudits = 0;
          for (const sig of signalList) {
            if (sig.fingerprint !== rawSignalFp && sig.fingerprint !== bareSignalFp) {
              continue;
            }
            if (
              scope === 'project' &&
              sig.projectKey !== undefined &&
              !matchesProject(sig.projectKey, undefined, scope, projectKey)
            ) {
              continue;
            }
            if (sig.detectedAt >= beforeWindowStart && sig.detectedAt < adoptedAt) {
              beforeCnt += 1;
            } else if (sig.detectedAt >= adoptedAt) {
              afterCnt += 1;
              if (lastHitAt === undefined || sig.detectedAt > lastHitAt) {
                lastHitAt = sig.detectedAt;
              }
              if (sig.detectedAt >= thirtyDaysAgo && addedViolAudits < 10) {
                addedViolAudits += 1;
                const sMeta =
                  sig.sessionId !== undefined ? sessionById.get(sig.sessionId) : undefined;
                auditRecords.push({
                  id: `sig:${sig.signalId}`,
                  ts: sig.detectedAt,
                  assetId,
                  ruleTitle: title,
                  ruleKind,
                  outcome: 'rule_violated',
                  agentType: sMeta?.agent ?? 'unknown',
                  projectName,
                  ...(sig.userText === undefined
                    ? {}
                    : { target: clipText(collapseWs(sig.userText), 160) }),
                  detail: '软规则启用后再次出现同类纠偏',
                });
              }
            }
          }
          beforeRecurrenceCount = beforeCnt;
          afterRecurrenceCount = afterCnt;
          if (violationCount === 0 && afterCnt > 0) {
            violationCount = afterCnt;
          }
        }

        const targetTokens = new Set<string>();
        for (const tp of targetPaths) {
          const base = basename(tp).trim();
          if (base.length > 0) {
            targetTokens.add(base);
          }
        }
        const slugCandidate =
          scope === 'project' && projectKey !== undefined
            ? computeVigilProjectSlug(projectKey)
            : undefined;

        let addedReadAudits = 0;
        for (const inv of invocations) {
          if (inv.ts < adoptedAt) continue;
          if (
            !READ_LIKE_TOOLS.has(inv.toolName.toLowerCase()) &&
            !READ_LIKE_TOOLS.has(inv.rawToolName.toLowerCase())
          ) {
            continue;
          }
          const sMeta = inv.sessionId !== undefined ? sessionById.get(inv.sessionId) : undefined;
          if (
            scope === 'project' &&
            sMeta !== undefined &&
            (sMeta.projectKey !== undefined || sMeta.cwd !== undefined) &&
            !matchesProject(sMeta.projectKey, sMeta.cwd, scope, projectKey)
          ) {
            continue;
          }
          const blob = inv.searchBlob;
          if (blob.length === 0) continue;
          let matchedToken: string | undefined;
          for (const tok of targetTokens) {
            if (blob.includes(tok)) {
              matchedToken = tok;
              break;
            }
          }
          if (
            matchedToken === undefined &&
            slugCandidate !== undefined &&
            blob.includes('vigil/handbook') &&
            blob.includes(slugCandidate)
          ) {
            matchedToken = `vigil/handbook/${slugCandidate}`;
          }
          if (matchedToken === undefined) continue;

          handbookReadCount += 1;
          if (lastHitAt === undefined || inv.ts > lastHitAt) {
            lastHitAt = inv.ts;
          }
          if (inv.ts >= thirtyDaysAgo && addedReadAudits < 10) {
            addedReadAudits += 1;
            auditRecords.push({
              id: `read:${inv.invId}`,
              ts: inv.ts,
              assetId,
              ruleTitle: title,
              ruleKind,
              outcome: 'rule_read',
              agentType: sMeta?.agent ?? 'unknown',
              projectName,
              toolName: inv.rawToolName || inv.toolName,
              target: inv.primaryTarget ?? matchedToken,
              detail: 'Agent 查阅了规则文档',
            });
          }
        }
      } else if (level === 'L2_SKILL') {
        const skillTokens = new Set<string>();
        if (matchedSkill?.slug !== undefined && matchedSkill.slug.trim().length > 0) {
          const cleanMatchedSlug = matchedSkill.slug.trim();
          skillTokens.add(cleanMatchedSlug);
          skillTokens.add(`${cleanMatchedSlug}/scripts/run.sh`);
        }
        if (finalContent !== undefined) {
          const contentSlugMatch =
            /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(finalContent);
          if (contentSlugMatch?.[1] !== undefined) {
            const slugVal = contentSlugMatch[1];
            skillTokens.add(slugVal);
            skillTokens.add(`${slugVal}/scripts/run.sh`);
          }
        }
        for (const tp of targetPaths) {
          const trimmedTp = tp.trim();
          const slugMatch = /[/\\]skills[/\\]([^/\\]+)[/\\](?:SKILL\.md|scripts[/\\]run\.sh)$/iu.exec(
            trimmedTp,
          );
          if (slugMatch?.[1] !== undefined) {
            const slugVal = slugMatch[1];
            skillTokens.add(slugVal);
            skillTokens.add(`${slugVal}/scripts/run.sh`);
            continue;
          }
          const scriptMatch = /[/\\]skills[/\\]([^/\\]+)[/\\]scripts[/\\]([^/\\]+)$/iu.exec(
            trimmedTp,
          );
          if (scriptMatch?.[1] !== undefined && scriptMatch[2] !== undefined) {
            skillTokens.add(scriptMatch[1]);
            skillTokens.add(`${scriptMatch[1]}/scripts/${scriptMatch[2]}`);
            continue;
          }
          // 显式排除非技能通用文件名（rules.json / file-hints.json / meta.json / *.md 等）
          const lowerBase = basename(trimmedTp).toLowerCase();
          if (
            lowerBase.length === 0 ||
            NON_SKILL_TOKEN_BASENAMES.has(lowerBase) ||
            lowerBase.endsWith('.json') ||
            lowerBase.endsWith('.md')
          ) {
            continue;
          }
        }
        let addedSkillAudits = 0;
        for (const inv of invocations) {
          if (inv.ts < adoptedAt) continue;
          const sMeta = inv.sessionId !== undefined ? sessionById.get(inv.sessionId) : undefined;
          const blob = inv.searchBlob;
          if (blob.length === 0) continue;
          let matchedToken: string | undefined;
          for (const tok of skillTokens) {
            if (blob.includes(tok)) {
              matchedToken = tok;
              break;
            }
          }
          if (matchedToken === undefined) continue;
          scriptRunCount += 1;
          if (lastHitAt === undefined || inv.ts > lastHitAt) {
            lastHitAt = inv.ts;
          }
          if (inv.ts >= thirtyDaysAgo && addedSkillAudits < 10) {
            addedSkillAudits += 1;
            auditRecords.push({
              id: `skill:${inv.invId}`,
              ts: inv.ts,
              assetId,
              ruleTitle: title,
              ruleKind,
              outcome: 'rule_read',
              agentType: sMeta?.agent ?? 'unknown',
              projectName,
              toolName: inv.rawToolName || inv.toolName,
              target: inv.primaryTarget ?? matchedToken,
              detail: 'Agent 调用了可执行技能脚本',
            });
          }
        }
      }

      const deliveryGateEligible =
        level === 'L2_SKILL' && matchedSkill !== undefined
          ? isVerificationSkillSteps(matchedSkill.steps)
          : false;

      const evalResult = evaluateDistilledActiveRule({
        level,
        activeDays,
        observedSessions,
        ...(level === 'L3_HOOK'
          ? {
              denyCount,
              confirmCount,
              overrideAllowCount,
              warnCount,
              overbroadRegex,
              ...(guardAction !== undefined ? { guardAction } : {}),
            }
          : {}),
        ...(level === 'L1_RULE'
          ? {
              handbookReadCount,
              fileHintCount,
              violationCount,
              ...(beforeRecurrenceCount === undefined ? {} : { beforeRecurrenceCount }),
              ...(afterRecurrenceCount === undefined ? {} : { afterRecurrenceCount }),
              isViolatedStatus: row.status === 'violated',
            }
          : {}),
        ...(level === 'L2_SKILL'
          ? {
              scriptRunCount,
              bypassCount,
              deliveryGateEnabled: matchedSkill?.deliveryGateEnabled ?? false,
              deliveryGateEligible,
              gateBlockCount,
            }
          : {}),
      });

      activeRules.push({
        assetId,
        title,
        ruleKind: evalResult.ruleKind,
        level,
        scope,
        projectName,
        ...(projectKey === undefined ? {} : { projectKey }),
        ...(originProjectKey === undefined ? {} : { originProjectKey }),
        ...(level === 'L1_RULE'
          ? {
              fileHintCount,
              ...(fileHintScopes !== undefined ? { fileScopes: fileHintScopes } : {}),
            }
          : {}),
        ...(level === 'L2_SKILL'
          ? {
              ...(matchedSkill?.slug !== undefined
                ? { skillSlug: matchedSkill.slug }
                : skillSlug !== undefined
                  ? { skillSlug }
                  : {}),
              ...(matchedSkill?.fileScopes !== undefined
                ? { fileScopes: matchedSkill.fileScopes }
                : {}),
              deliveryGateEnabled: matchedSkill?.deliveryGateEnabled ?? false,
              deliveryGateEligible,
              bypassCount,
              gateBlockCount,
            }
          : {}),
        adoptedAt,
        activeDays,
        targetPaths,
        ruleIds,
        contentPreview,
        ...(pattern === undefined ? {} : { pattern }),
        ...(guardAction === undefined ? {} : { guardAction }),
        status: evalResult.status,
        statusLabel: evalResult.statusLabel,
        verdictReason: evalResult.verdictReason,
        recommendation: evalResult.recommendation,
        recommendationLabel: evalResult.recommendationLabel,
        totalHits: evalResult.totalHits,
        denyCount,
        confirmCount,
        overrideAllowCount,
        warnCount,
        ...(evalResult.precisionRate === undefined
          ? {}
          : { precisionRate: evalResult.precisionRate }),
        ...(beforeRecurrenceCount === undefined ? {} : { beforeRecurrenceCount }),
        ...(afterRecurrenceCount === undefined ? {} : { afterRecurrenceCount }),
        violationCount,
        handbookReadCount,
        observedSessions,
        ...(lastHitAt === undefined ? {} : { lastHitAt }),
      });
    }

    const dedupedAuditMap = new Map<string, DistilledRuleAuditRecord>();
    for (const rec of auditRecords) {
      if (!dedupedAuditMap.has(rec.id)) {
        dedupedAuditMap.set(rec.id, rec);
      }
    }
    const sortedAudits = [...dedupedAuditMap.values()]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 100);
    const summary = buildDistilledObservabilitySummary(activeRules, sortedAudits, nowMs);

    return {
      generatedAt: nowMs,
      summary,
      activeRules,
      auditRecords: sortedAudits,
    };
  } catch {
    return emptyObservabilitySnapshot(nowMs);
  }
}

export function getActiveObservabilitySnapshot(
  ctx: DiskReconcilerContext,
  nowMs = Date.now(),
  onReconcileArchived?: () => void,
): DistilledObservabilitySnapshot {
  const reconciled = reconcileDiskTruth(ctx);
  if (reconciled.archivedAssetIds.length > 0) {
    onReconcileArchived?.();
  }
  const db = openReadOnlyDb(ctx.dbPath);
  if (db === undefined) {
    return emptyObservabilitySnapshot(nowMs);
  }
  try {
    return buildDistilledObservabilitySnapshot(ctx, db, new Map(), nowMs);
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
  }
}
