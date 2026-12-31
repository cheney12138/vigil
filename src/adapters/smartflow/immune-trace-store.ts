// ============================================================================
// SqliteImmuneTraceStore — Trace-First 免疫决策追溯账本 (~/.smartflow/trace.db)
//
// 约束：
// - 依赖方向严格向内：仅引用 `../../domain/types.js`、`../../ports/index.js` 与 `node:*`；
// - `recordImmuneTraceBestEffort` 严格 fail-open（全链路 try/catch，<2ms 同步短连接，
//   仅在父目录已存在时写入）；
// - VITEST 隔离：未显式传入 `dbPath` 且处于 VITEST/test 环境时自动跳过落盘，
//   避免污染宿主 `~/.smartflow/trace.db`。
// ============================================================================

import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  HygieneGuidanceTier,
  HygieneSessionOutcome,
  ImmuneCounterfactualResult,
  ImmuneCounterfactualStatus,
  ImmuneMetricScalar,
  ImmuneRuleAuditStats,
  ImmuneTraceCategory,
  ImmuneTraceEvidence,
  ImmuneTraceMode,
  ImmuneTraceQueryOptions,
  ImmuneTraceRecord,
  ImmuneUserFeedback,
} from '../../domain/types.js';
import type { ImmuneTraceStorePort } from '../../ports/index.js';

export interface SqliteImmuneTraceStoreOptions {
  readonly dbPath?: string;
}

const MAX_SUMMARY_CHARS = 600;
const MAX_CITED_FACT_IDS = 20;
const MAX_AFFECTED_FILES = 20;
const MAX_ERROR_FINGERPRINT_CHARS = 240;
const MAX_COMMAND_NORMALIZED_CHARS = 240;
const MAX_EVIDENCE_JSON_BYTES = 8192;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;
const MAX_NOTE_CHARS = 1000;
const SQLITE_OPEN_PRAGMAS = 'PRAGMA busy_timeout = 500; PRAGMA cache_size = -2000;';

const IMMUNE_TRACES_DDL = `
CREATE TABLE IF NOT EXISTS immune_traces (
  trace_id               TEXT PRIMARY KEY,
  timestamp              INTEGER NOT NULL,
  session_id             TEXT NOT NULL,
  wave_id                TEXT,
  agent                  TEXT NOT NULL,
  project_key            TEXT,
  rule_id                TEXT NOT NULL,
  category               TEXT NOT NULL,
  mode                   TEXT NOT NULL,
  evidence_json          TEXT NOT NULL,
  cf_status              TEXT NOT NULL DEFAULT 'pending',
  cf_outcome_code        TEXT,
  cf_evaluated_at        INTEGER,
  cf_extra_failure_steps INTEGER,
  cf_extra_wasted_ms     INTEGER,
  cf_note                TEXT,
  user_feedback          TEXT NOT NULL DEFAULT 'none',
  feedback_note          TEXT,
  feedback_at            INTEGER
);
CREATE INDEX IF NOT EXISTS idx_immune_traces_rule_ts
  ON immune_traces(rule_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_immune_traces_session_ts
  ON immune_traces(session_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_immune_traces_cf_status
  ON immune_traces(cf_status, timestamp ASC);
`;

const SELECT_LEGACY_TRACE_COLUMNS = `
  trace_id,
  timestamp,
  session_id,
  wave_id,
  agent,
  project_key,
  rule_id,
  category,
  mode,
  evidence_json,
  cf_status,
  cf_evaluated_at,
  cf_extra_failure_steps,
  cf_extra_wasted_ms,
  cf_note,
  user_feedback,
  feedback_note,
  feedback_at
`;

const SELECT_TRACE_COLUMNS = `
  trace_id,
  timestamp,
  session_id,
  wave_id,
  agent,
  project_key,
  rule_id,
  category,
  mode,
  evidence_json,
  cf_status,
  cf_outcome_code,
  cf_evaluated_at,
  cf_extra_failure_steps,
  cf_extra_wasted_ms,
  cf_note,
  user_feedback,
  feedback_note,
  feedback_at
`;

interface RawImmuneTraceRow {
  readonly trace_id?: unknown;
  readonly timestamp?: unknown;
  readonly session_id?: unknown;
  readonly wave_id?: unknown;
  readonly agent?: unknown;
  readonly project_key?: unknown;
  readonly rule_id?: unknown;
  readonly category?: unknown;
  readonly mode?: unknown;
  readonly evidence_json?: unknown;
  readonly cf_status?: unknown;
  readonly cf_outcome_code?: unknown;
  readonly cf_evaluated_at?: unknown;
  readonly cf_extra_failure_steps?: unknown;
  readonly cf_extra_wasted_ms?: unknown;
  readonly cf_note?: unknown;
  readonly user_feedback?: unknown;
  readonly feedback_note?: unknown;
  readonly feedback_at?: unknown;
}

interface RawSummaryRow {
  readonly rule_id?: unknown;
  readonly category?: unknown;
  readonly cf_status?: unknown;
  readonly cf_extra_wasted_ms?: unknown;
  readonly user_feedback?: unknown;
}

function isTestEnvironment(): boolean {
  return (
    process.env['VITEST'] === 'true' ||
    Boolean(process.env['VITEST_WORKER_ID']) ||
    process.env['NODE_ENV'] === 'test' ||
    Boolean(process.env['JEST_WORKER_ID']) ||
    Boolean(process.env['NODE_TEST_CONTEXT'])
  );
}

function normalizeExplicitDbPath(dbPath: string | undefined): string | undefined {
  if (typeof dbPath !== 'string') return undefined;
  const trimmed = dbPath.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalString(value: string | undefined, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeFiniteInt(value: number | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const sliced = value.slice(0, maxChars);
  if (sliced.length > 0) {
    const lastCode = sliced.charCodeAt(sliced.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      return sliced.slice(0, -1);
    }
  }
  return sliced;
}

function sanitizeScalarRecord(
  record: Readonly<Record<string, ImmuneMetricScalar>> | undefined,
): Record<string, ImmuneMetricScalar> | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const out: Record<string, ImmuneMetricScalar> = {};
  let count = 0;
  for (const [key, val] of Object.entries(record)) {
    if (count >= 40) break;
    if (typeof val === 'number') {
      if (Number.isFinite(val)) {
        out[truncateChars(key, 80)] = val;
        count += 1;
      }
    } else if (typeof val === 'boolean') {
      out[truncateChars(key, 80)] = val;
      count += 1;
    } else if (typeof val === 'string') {
      out[truncateChars(key, 80)] = truncateChars(val, 240);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

interface MutableEvidencePayload {
  citedFactIds: string[];
  summary: string;
  metrics?: Record<string, ImmuneMetricScalar>;
  thresholds?: Record<string, ImmuneMetricScalar>;
  guidanceTier?: HygieneGuidanceTier;
  errorFingerprint?: string;
  commandNormalized?: string;
  affectedFiles?: string[];
}

function fitSummaryToJsonBudget(payload: MutableEvidencePayload, maxBytes: number): string {
  const full = JSON.stringify(payload);
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) {
    return full;
  }

  const original = payload.summary;
  let lo = 0;
  let hi = original.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    payload.summary = truncateChars(original, mid);
    const candidate = JSON.stringify(payload);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  payload.summary = truncateChars(original, lo);
  return JSON.stringify(payload);
}

function serializeEvidence(evidence: ImmuneTraceEvidence): string {
  const citedFactIds = Array.isArray(evidence.citedFactIds)
    ? evidence.citedFactIds
        .filter((item): item is string => typeof item === 'string')
        .slice(0, MAX_CITED_FACT_IDS)
    : [];
  const summary =
    typeof evidence.summary === 'string'
      ? truncateChars(evidence.summary, MAX_SUMMARY_CHARS)
      : '';

  const payload: MutableEvidencePayload = {
    citedFactIds,
    summary,
  };

  const metrics = sanitizeScalarRecord(evidence.metrics);
  if (metrics !== undefined) {
    payload.metrics = metrics;
  }

  const thresholds = sanitizeScalarRecord(evidence.thresholds);
  if (thresholds !== undefined) {
    payload.thresholds = thresholds;
  }

  const guidanceTier = asGuidanceTier(evidence.guidanceTier);
  if (guidanceTier !== undefined) {
    payload.guidanceTier = guidanceTier;
  }

  if (typeof evidence.errorFingerprint === 'string' && evidence.errorFingerprint.length > 0) {
    payload.errorFingerprint = truncateChars(
      evidence.errorFingerprint,
      MAX_ERROR_FINGERPRINT_CHARS,
    );
  }

  if (typeof evidence.commandNormalized === 'string' && evidence.commandNormalized.length > 0) {
    payload.commandNormalized = truncateChars(
      evidence.commandNormalized,
      MAX_COMMAND_NORMALIZED_CHARS,
    );
  }

  if (Array.isArray(evidence.affectedFiles)) {
    const files = evidence.affectedFiles
      .filter((item): item is string => typeof item === 'string')
      .slice(0, MAX_AFFECTED_FILES);
    if (files.length > 0) {
      payload.affectedFiles = files;
    }
  }

  let json = JSON.stringify(payload);
  if (Buffer.byteLength(json, 'utf8') <= MAX_EVIDENCE_JSON_BYTES) {
    return json;
  }

  // Progressive shedding to guarantee total JSON <= 8192 bytes
  delete payload.thresholds;
  json = JSON.stringify(payload);
  if (Buffer.byteLength(json, 'utf8') <= MAX_EVIDENCE_JSON_BYTES) {
    return json;
  }

  delete payload.metrics;
  json = JSON.stringify(payload);
  if (Buffer.byteLength(json, 'utf8') <= MAX_EVIDENCE_JSON_BYTES) {
    return json;
  }

  if (payload.affectedFiles !== undefined) {
    payload.affectedFiles = payload.affectedFiles.map((f) => truncateChars(f, 160));
    json = JSON.stringify(payload);
    if (Buffer.byteLength(json, 'utf8') <= MAX_EVIDENCE_JSON_BYTES) {
      return json;
    }
  }

  payload.citedFactIds = payload.citedFactIds.map((id) => truncateChars(id, 120));
  json = JSON.stringify(payload);
  if (Buffer.byteLength(json, 'utf8') <= MAX_EVIDENCE_JSON_BYTES) {
    return json;
  }

  json = fitSummaryToJsonBudget(payload, MAX_EVIDENCE_JSON_BYTES);
  if (Buffer.byteLength(json, 'utf8') <= MAX_EVIDENCE_JSON_BYTES) {
    return json;
  }

  // Extreme fallback if citedFactIds/affectedFiles still exceed budget even with empty summary
  delete payload.affectedFiles;
  delete payload.commandNormalized;
  delete payload.errorFingerprint;
  while (
    payload.citedFactIds.length > 0 &&
    Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_EVIDENCE_JSON_BYTES
  ) {
    payload.citedFactIds = payload.citedFactIds.slice(0, payload.citedFactIds.length - 1);
  }
  return fitSummaryToJsonBudget(payload, MAX_EVIDENCE_JSON_BYTES);
}

function parseScalarRecord(raw: unknown): Record<string, ImmuneMetricScalar> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, ImmuneMetricScalar> = {};
  let hasEntry = false;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (
      (typeof val === 'number' && Number.isFinite(val)) ||
      typeof val === 'boolean' ||
      typeof val === 'string'
    ) {
      out[key] = val;
      hasEntry = true;
    }
  }
  return hasEntry ? out : undefined;
}

function deserializeEvidence(rawJson: unknown): ImmuneTraceEvidence {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    return { citedFactIds: [], summary: '' };
  }
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { citedFactIds: [], summary: '' };
    }

    const citedFactIds = Array.isArray(parsed['citedFactIds'])
      ? parsed['citedFactIds'].filter((item): item is string => typeof item === 'string')
      : [];
    const summary = typeof parsed['summary'] === 'string' ? parsed['summary'] : '';
    const metrics = parseScalarRecord(parsed['metrics']);
    const thresholds = parseScalarRecord(parsed['thresholds']);
    const guidanceTier = asGuidanceTier(parsed['guidanceTier']);
    const errorFingerprint =
      typeof parsed['errorFingerprint'] === 'string' ? parsed['errorFingerprint'] : undefined;
    const commandNormalized =
      typeof parsed['commandNormalized'] === 'string' ? parsed['commandNormalized'] : undefined;
    const affectedFiles = Array.isArray(parsed['affectedFiles'])
      ? parsed['affectedFiles'].filter((item): item is string => typeof item === 'string')
      : undefined;

    return {
      citedFactIds,
      summary,
      ...(metrics !== undefined ? { metrics } : {}),
      ...(thresholds !== undefined ? { thresholds } : {}),
      ...(guidanceTier !== undefined ? { guidanceTier } : {}),
      ...(errorFingerprint !== undefined ? { errorFingerprint } : {}),
      ...(commandNormalized !== undefined ? { commandNormalized } : {}),
      ...(affectedFiles !== undefined ? { affectedFiles } : {}),
    };
  } catch {
    return { citedFactIds: [], summary: '' };
  }
}

function asCategory(value: unknown): ImmuneTraceCategory {
  switch (value) {
    case 'hygiene':
    case 'anomaly':
    case 'immune_shadow':
    case 'immune_active':
      return value;
    default:
      return 'immune_shadow';
  }
}

function asMode(value: unknown): ImmuneTraceMode {
  switch (value) {
    case 'alert':
    case 'shadow':
    case 'soft_block':
      return value;
    default:
      return 'shadow';
  }
}

function asCounterfactualStatus(value: unknown): ImmuneCounterfactualStatus {
  switch (value) {
    case 'pending':
    case 'confirmed_waste':
    case 'self_recovered':
    case 'inconclusive':
      return value;
    default:
      return 'pending';
  }
}

function asGuidanceTier(value: unknown): HygieneGuidanceTier | undefined {
  switch (value) {
    case 'compact_recoverable':
    case 'rollover_recommended':
    case 'urgent_rollover':
      return value;
    default:
      return undefined;
  }
}

function asOutcomeCode(value: unknown): HygieneSessionOutcome | undefined {
  switch (value) {
    case 'adopted_compacted':
    case 'adopted_rolled_over':
    case 'ignored_degraded':
    case 'ignored_recovered':
    case 'false_positive':
    case 'pending':
      return value;
    default:
      return undefined;
  }
}

function asUserFeedback(value: unknown): ImmuneUserFeedback {
  switch (value) {
    case 'none':
    case 'helpful':
    case 'false_positive':
    case 'snoozed':
      return value;
    default:
      return 'none';
  }
}

function asOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function rowToRecord(row: RawImmuneTraceRow): ImmuneTraceRecord {
  const cfStatus = asCounterfactualStatus(row.cf_status);
  const cfOutcomeCode = asOutcomeCode(row.cf_outcome_code);
  const cfEvaluatedAt = asOptionalFiniteNumber(row.cf_evaluated_at);
  const cfExtraFailureSteps = asOptionalFiniteNumber(row.cf_extra_failure_steps);
  const cfExtraWastedMs = asOptionalFiniteNumber(row.cf_extra_wasted_ms);
  const cfNote = asOptionalString(row.cf_note);

  const counterfactual: ImmuneCounterfactualResult = {
    status: cfStatus,
    ...(cfOutcomeCode !== undefined ? { outcomeCode: cfOutcomeCode } : {}),
    ...(cfEvaluatedAt !== undefined ? { evaluatedAt: cfEvaluatedAt } : {}),
    ...(cfExtraFailureSteps !== undefined ? { extraFailureSteps: cfExtraFailureSteps } : {}),
    ...(cfExtraWastedMs !== undefined ? { extraWastedMs: cfExtraWastedMs } : {}),
    ...(cfNote !== undefined ? { note: cfNote } : {}),
  };

  const waveId = asOptionalString(row.wave_id);
  const projectKey = asOptionalString(row.project_key);
  const feedbackNote = asOptionalString(row.feedback_note);
  const feedbackAt = asOptionalFiniteNumber(row.feedback_at);

  return {
    traceId: typeof row.trace_id === 'string' ? row.trace_id : '',
    timestamp: typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? row.timestamp : 0,
    sessionId: typeof row.session_id === 'string' ? row.session_id : '',
    ...(waveId !== undefined ? { waveId } : {}),
    agent: typeof row.agent === 'string' ? row.agent : 'unknown',
    ...(projectKey !== undefined ? { projectKey } : {}),
    ruleId: typeof row.rule_id === 'string' ? row.rule_id : 'unknown',
    category: asCategory(row.category),
    mode: asMode(row.mode),
    evidence: deserializeEvidence(row.evidence_json),
    counterfactual,
    userFeedback: asUserFeedback(row.user_feedback),
    ...(feedbackNote !== undefined ? { feedbackNote } : {}),
    ...(feedbackAt !== undefined ? { feedbackAt } : {}),
  };
}

function insertTraceRow(db: DatabaseSync, entry: ImmuneTraceRecord): void {
  const timestamp =
    typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
      ? Math.trunc(entry.timestamp)
      : Date.now();

  db.prepare(
    `INSERT OR IGNORE INTO immune_traces (
       trace_id,
       timestamp,
       session_id,
       wave_id,
       agent,
       project_key,
       rule_id,
       category,
       mode,
       evidence_json,
       cf_status,
       cf_outcome_code,
       cf_evaluated_at,
       cf_extra_failure_steps,
       cf_extra_wasted_ms,
       cf_note,
       user_feedback,
       feedback_note,
       feedback_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.traceId.trim(),
    timestamp,
    entry.sessionId.trim(),
    normalizeOptionalString(entry.waveId, 160),
    entry.agent.trim() || 'unknown',
    normalizeOptionalString(entry.projectKey, 240),
    entry.ruleId.trim() || 'unknown',
    entry.category,
    entry.mode,
    serializeEvidence(entry.evidence),
    entry.counterfactual.status,
    asOutcomeCode(entry.counterfactual.outcomeCode) ?? null,
    normalizeFiniteInt(entry.counterfactual.evaluatedAt),
    normalizeFiniteInt(entry.counterfactual.extraFailureSteps),
    normalizeFiniteInt(entry.counterfactual.extraWastedMs),
    normalizeOptionalString(entry.counterfactual.note, MAX_NOTE_CHARS),
    entry.userFeedback,
    normalizeOptionalString(entry.feedbackNote, MAX_NOTE_CHARS),
    normalizeFiniteInt(entry.feedbackAt),
  );
}

function hasImmuneTracesTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'immune_traces' LIMIT 1")
    .get() as { readonly name?: unknown } | undefined;
  return row?.name === 'immune_traces';
}

function hasOutcomeCodeColumn(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(immune_traces)').all() as ReadonlyArray<{
    readonly name?: unknown;
  }>;
  return cols.some((col) => col.name === 'cf_outcome_code');
}

function selectTraceColumns(db: DatabaseSync): string {
  return hasOutcomeCodeColumn(db) ? SELECT_TRACE_COLUMNS : SELECT_LEGACY_TRACE_COLUMNS;
}

function ensureOutcomeCodeColumn(db: DatabaseSync): void {
  if (!hasOutcomeCodeColumn(db)) {
    db.exec('ALTER TABLE immune_traces ADD COLUMN cf_outcome_code TEXT;');
  }
}

function ensureImmuneTracesSchema(db: DatabaseSync): void {
  db.exec(IMMUNE_TRACES_DDL);
  ensureOutcomeCodeColumn(db);
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_LIST_LIMIT;
  }
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(limit)));
}

/**
 * Returns the default SQLite path (`~/.smartflow/trace.db`) for the immune trace ledger.
 */
export function defaultImmuneTraceDbPath(): string {
  return join(homedir(), '.smartflow', 'trace.db');
}

/**
 * Synchronously records an immune trace entry into `trace.db/immune_traces` with strict fail-open semantics.
 *
 * - Skipped automatically in `VITEST`/`NODE_ENV=test` unless an explicit `dbPath` is provided.
 * - Only writes when `dirname(resolvedDbPath)` already exists to avoid creating stray directories.
 */
export function recordImmuneTraceBestEffort(
  entry: ImmuneTraceRecord,
  dbPath?: string,
): void {
  const explicitDbPath = normalizeExplicitDbPath(dbPath);
  if (explicitDbPath === undefined && isTestEnvironment()) {
    return;
  }

  const resolvedDbPath = explicitDbPath ?? defaultImmuneTraceDbPath();
  let db: DatabaseSync | undefined;
  try {
    if (!existsSync(dirname(resolvedDbPath))) {
      return;
    }

    db = new DatabaseSync(resolvedDbPath);
    db.exec(SQLITE_OPEN_PRAGMAS);
    ensureImmuneTracesSchema(db);
    insertTraceRow(db, entry);
  } catch {
    // Fail-open: never block or throw inside hook / evaluator pipelines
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
 * SQLite-backed implementation of `ImmuneTraceStorePort` for `~/.smartflow/trace.db`.
 */
export class SqliteImmuneTraceStore implements ImmuneTraceStorePort {
  private readonly dbPath: string;
  private readonly disabled: boolean;

  constructor(options?: SqliteImmuneTraceStoreOptions) {
    const explicitDbPath = normalizeExplicitDbPath(options?.dbPath);
    this.disabled = explicitDbPath === undefined && isTestEnvironment();
    this.dbPath = explicitDbPath ?? defaultImmuneTraceDbPath();
  }

  record(entry: ImmuneTraceRecord): void {
    if (this.disabled) return;

    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec(SQLITE_OPEN_PRAGMAS);
      ensureImmuneTracesSchema(db);
      insertTraceRow(db, entry);
    } finally {
      db.close();
    }
  }

  getById(traceId: string): ImmuneTraceRecord | undefined {
    if (this.disabled || (this.dbPath !== ':memory:' && !existsSync(this.dbPath))) {
      return undefined;
    }

    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      db.exec(SQLITE_OPEN_PRAGMAS);
      if (!hasImmuneTracesTable(db)) {
        return undefined;
      }

      const cols = selectTraceColumns(db);
      const row = db
        .prepare(`SELECT ${cols} FROM immune_traces WHERE trace_id = ? LIMIT 1`)
        .get(traceId) as RawImmuneTraceRow | undefined;

      return row !== undefined ? rowToRecord(row) : undefined;
    } finally {
      db.close();
    }
  }

  listRecent(options?: ImmuneTraceQueryOptions): readonly ImmuneTraceRecord[] {
    if (this.disabled || (this.dbPath !== ':memory:' && !existsSync(this.dbPath))) {
      return [];
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (options?.ruleId !== undefined) {
      conditions.push('rule_id = ?');
      params.push(options.ruleId);
    }
    if (options?.sessionId !== undefined) {
      conditions.push('session_id = ?');
      params.push(options.sessionId);
    }
    if (options?.category !== undefined) {
      conditions.push('category = ?');
      params.push(options.category);
    }
    if (options?.status !== undefined) {
      conditions.push('cf_status = ?');
      params.push(options.status);
    }
    if (typeof options?.sinceMs === 'number' && Number.isFinite(options.sinceMs)) {
      conditions.push('timestamp >= ?');
      params.push(Math.trunc(options.sinceMs));
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = clampLimit(options?.limit);

    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      db.exec(SQLITE_OPEN_PRAGMAS);
      if (!hasImmuneTracesTable(db)) {
        return [];
      }

      const cols = selectTraceColumns(db);
      const rows = db
        .prepare(
          `SELECT ${cols}
           FROM immune_traces
           ${whereClause}
           ORDER BY timestamp DESC, rowid DESC
           LIMIT ?`,
        )
        .all(...params, limit) as readonly RawImmuneTraceRow[];

      return rows.map(rowToRecord);
    } finally {
      db.close();
    }
  }

  listPendingCounterfactuals(options?: {
    readonly olderThanMs?: number;
    readonly sessionId?: string;
    readonly limit?: number;
  }): readonly ImmuneTraceRecord[] {
    if (this.disabled || (this.dbPath !== ':memory:' && !existsSync(this.dbPath))) {
      return [];
    }

    const conditions: string[] = ["cf_status = 'pending'"];
    const params: Array<string | number> = [];

    if (typeof options?.olderThanMs === 'number' && Number.isFinite(options.olderThanMs)) {
      conditions.push('timestamp < ?');
      params.push(Math.trunc(options.olderThanMs));
    }
    if (options?.sessionId !== undefined) {
      conditions.push('session_id = ?');
      params.push(options.sessionId);
    }

    const limit = clampLimit(options?.limit);

    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      db.exec(SQLITE_OPEN_PRAGMAS);
      if (!hasImmuneTracesTable(db)) {
        return [];
      }

      const cols = selectTraceColumns(db);
      const rows = db
        .prepare(
          `SELECT ${cols}
           FROM immune_traces
           WHERE ${conditions.join(' AND ')}
           ORDER BY timestamp ASC, rowid ASC
           LIMIT ?`,
        )
        .all(...params, limit) as readonly RawImmuneTraceRow[];

      return rows.map(rowToRecord);
    } finally {
      db.close();
    }
  }

  updateCounterfactual(traceId: string, result: ImmuneCounterfactualResult): boolean {
    if (this.disabled || (this.dbPath !== ':memory:' && !existsSync(this.dbPath))) {
      return false;
    }

    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec(SQLITE_OPEN_PRAGMAS);
      if (!hasImmuneTracesTable(db)) {
        return false;
      }
      ensureOutcomeCodeColumn(db);

      const info = db
        .prepare(
          `UPDATE immune_traces
           SET cf_status = ?,
               cf_outcome_code = ?,
               cf_evaluated_at = ?,
               cf_extra_failure_steps = ?,
               cf_extra_wasted_ms = ?,
               cf_note = ?
           WHERE trace_id = ?`,
        )
        .run(
          result.status,
          asOutcomeCode(result.outcomeCode) ?? null,
          normalizeFiniteInt(result.evaluatedAt),
          normalizeFiniteInt(result.extraFailureSteps),
          normalizeFiniteInt(result.extraWastedMs),
          normalizeOptionalString(result.note, MAX_NOTE_CHARS),
          traceId,
        );

      return Number(info.changes) > 0;
    } finally {
      db.close();
    }
  }

  updateUserFeedback(
    traceId: string,
    feedback: ImmuneUserFeedback,
    note?: string,
    feedbackAt?: number,
  ): boolean {
    if (this.disabled || (this.dbPath !== ':memory:' && !existsSync(this.dbPath))) {
      return false;
    }

    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec(SQLITE_OPEN_PRAGMAS);
      if (!hasImmuneTracesTable(db)) {
        return false;
      }

      const resolvedFeedbackAt =
        normalizeFiniteInt(feedbackAt) ?? (feedback === 'none' ? null : Date.now());

      const info = db
        .prepare(
          `UPDATE immune_traces
           SET user_feedback = ?,
               feedback_note = ?,
               feedback_at = ?
           WHERE trace_id = ?`,
        )
        .run(
          feedback,
          normalizeOptionalString(note, MAX_NOTE_CHARS),
          resolvedFeedbackAt,
          traceId,
        );

      return Number(info.changes) > 0;
    } finally {
      db.close();
    }
  }

  summarizeByRule(options?: { readonly sinceMs?: number }): readonly ImmuneRuleAuditStats[] {
    if (this.disabled || (this.dbPath !== ':memory:' && !existsSync(this.dbPath))) {
      return [];
    }

    const conditions: string[] = [];
    const params: number[] = [];
    if (typeof options?.sinceMs === 'number' && Number.isFinite(options.sinceMs)) {
      conditions.push('timestamp >= ?');
      params.push(Math.trunc(options.sinceMs));
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      db.exec(SQLITE_OPEN_PRAGMAS);
      if (!hasImmuneTracesTable(db)) {
        return [];
      }

      const rows = db
        .prepare(
          `SELECT rule_id, category, cf_status, cf_extra_wasted_ms, user_feedback
           FROM immune_traces
           ${whereClause}`,
        )
        .all(...params) as readonly RawSummaryRow[];

      interface RuleAccumulator {
        readonly ruleId: string;
        readonly category: ImmuneTraceCategory;
        totalHits: number;
        confirmedWaste: number;
        selfRecovered: number;
        inconclusive: number;
        pending: number;
        helpfulFeedback: number;
        falsePositiveFeedback: number;
        pos: number;
        neg: number;
        totalEstimatedSavedMs: number;
      }

      const buckets = new Map<string, RuleAccumulator>();

      for (const row of rows) {
        const ruleId = typeof row.rule_id === 'string' ? row.rule_id : 'unknown';
        const category = asCategory(row.category);
        const key = `${ruleId}\0${category}`;

        let acc = buckets.get(key);
        if (acc === undefined) {
          acc = {
            ruleId,
            category,
            totalHits: 0,
            confirmedWaste: 0,
            selfRecovered: 0,
            inconclusive: 0,
            pending: 0,
            helpfulFeedback: 0,
            falsePositiveFeedback: 0,
            pos: 0,
            neg: 0,
            totalEstimatedSavedMs: 0,
          };
          buckets.set(key, acc);
        }

        acc.totalHits += 1;

        const cfStatus = asCounterfactualStatus(row.cf_status);
        switch (cfStatus) {
          case 'confirmed_waste':
            acc.confirmedWaste += 1;
            break;
          case 'self_recovered':
            acc.selfRecovered += 1;
            break;
          case 'inconclusive':
            acc.inconclusive += 1;
            break;
          case 'pending':
            acc.pending += 1;
            break;
        }

        const userFeedback = asUserFeedback(row.user_feedback);
        if (userFeedback === 'helpful') {
          acc.helpfulFeedback += 1;
        } else if (userFeedback === 'false_positive') {
          acc.falsePositiveFeedback += 1;
        }

        if (userFeedback !== 'false_positive' && cfStatus === 'confirmed_waste') {
          const wastedMs = asOptionalFiniteNumber(row.cf_extra_wasted_ms) ?? 0;
          acc.totalEstimatedSavedMs += Math.max(0, wastedMs);
        }

        // Single-record mutually exclusive precision classification
        if (userFeedback === 'false_positive') {
          acc.neg += 1;
        } else if (userFeedback === 'helpful' || cfStatus === 'confirmed_waste') {
          acc.pos += 1;
        } else if (cfStatus === 'self_recovered') {
          acc.neg += 1;
        }
      }

      const stats: ImmuneRuleAuditStats[] = [];
      for (const acc of buckets.values()) {
        const evaluatedCount = acc.pos + acc.neg;
        const precisionRate =
          evaluatedCount > 0 ? Number((acc.pos / evaluatedCount).toFixed(4)) : null;
        const falsePositiveRate =
          acc.totalHits > 0
            ? Number((acc.falsePositiveFeedback / acc.totalHits).toFixed(4))
            : null;
        const readyForGraduation =
          acc.totalHits >= 10 &&
          evaluatedCount >= 10 &&
          precisionRate !== null &&
          precisionRate >= 0.9 &&
          falsePositiveRate !== null &&
          falsePositiveRate <= 0.02;

        stats.push({
          ruleId: acc.ruleId,
          category: acc.category,
          totalHits: acc.totalHits,
          confirmedWaste: acc.confirmedWaste,
          selfRecovered: acc.selfRecovered,
          inconclusive: acc.inconclusive,
          pending: acc.pending,
          helpfulFeedback: acc.helpfulFeedback,
          falsePositiveFeedback: acc.falsePositiveFeedback,
          precisionRate,
          falsePositiveRate,
          readyForGraduation,
          totalEstimatedSavedMs: acc.totalEstimatedSavedMs,
        });
      }

      stats.sort((a, b) => {
        if (b.totalHits !== a.totalHits) return b.totalHits - a.totalHits;
        if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
        if (a.category !== b.category) return a.category < b.category ? -1 : 1;
        return 0;
      });

      return stats;
    } finally {
      db.close();
    }
  }
}

/**
 * Factory helper for constructing a `SqliteImmuneTraceStore`.
 */
export function createImmuneTraceStore(
  options?: SqliteImmuneTraceStoreOptions,
): SqliteImmuneTraceStore {
  return new SqliteImmuneTraceStore(options);
}
