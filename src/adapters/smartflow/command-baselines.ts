import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  computeBaselineReliability,
  extractCommandBaselineKeys,
  isValidCommandBaselineKey,
  makeScopedCommandBaselineKey,
  normalizeCommandCwdKey,
  normalizeCommandProjectKey,
} from '../../domain/command-slo.js';
import type { CommandBaselineStats } from '../../domain/types.js';
import type { CommandBaselinesPort } from '../../ports/index.js';

const DEFAULT_LOOKBACK_DAYS = 60;
const DEFAULT_MAX_ROWS = 8_000;
const MIN_SAMPLES_PER_KEY = 5;
const MAX_SAMPLES_PER_KEY = 500;
const MAX_DURATION_MS = 3_600_000;
const MS_PER_DAY = 86_400_000;
const SECONDS_EPOCH_THRESHOLD = 1e11;

export const COMMAND_BASELINE_TOOL_NAMES = [
  'bash',
  'run_command',
  'run_shell_command',
  'shell',
  'exec_command',
  'shell_command',
  'terminal',
  'run_terminal_command',
] as const;

const COMMAND_BASELINE_TOOL_NAMES_SQL = COMMAND_BASELINE_TOOL_NAMES.map((name) => `'${name}'`).join(
  ', ',
);

export interface SqliteCommandBaselinesOptions {
  readonly dbPath?: string;
  readonly lookbackDays?: number;
  readonly maxRows?: number;
}

interface RawInvocationRow {
  readonly cmd?: unknown;
  readonly duration_ms?: unknown;
  readonly session_cwd?: unknown;
  readonly session_project_key?: unknown;
}

interface TableColumnInfoRow {
  readonly name?: unknown;
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const columns = new Set<string>();
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as readonly TableColumnInfoRow[];
    for (const row of rows) {
      if (typeof row.name === 'string' && row.name.length > 0) {
        columns.add(row.name.toLowerCase());
      }
    }
  } catch {
    return columns;
  }
  return columns;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName);
    return row !== undefined;
  } catch {
    return false;
  }
}

interface RawTimestampSampleRow {
  readonly timestamp?: unknown;
}

/**
 * Default SmartFlow trace database path (`~/.smartflow/trace.db`).
 */
export function defaultSmartFlowTraceDbPath(): string {
  return join(homedir(), '.smartflow', 'trace.db');
}

interface DurationBucket {
  count: number;
  readonly samples: number[];
}

function pushDuration(
  durationsByKey: Map<string, DurationBucket>,
  key: string,
  durationMs: number,
): void {
  let bucket = durationsByKey.get(key);
  if (bucket === undefined) {
    bucket = { count: 0, samples: [] };
    durationsByKey.set(key, bucket);
  }
  bucket.count += 1;
  // Query returns rows newest-first (ORDER BY timestamp DESC), so cap keeps the latest samples.
  if (bucket.samples.length < MAX_SAMPLES_PER_KEY) {
    bucket.samples.push(durationMs);
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

/**
 * Computes a percentile (0..1) from an ascending-sorted numeric array via linear interpolation.
 */
function computePercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  if (sorted.length === 1) {
    return Math.round(sorted[0]!);
  }
  const clamped = Math.min(1, Math.max(0, p));
  const index = (sorted.length - 1) * clamped;
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  if (lo === hi) {
    return Math.round(sorted[lo]!);
  }
  const weight = index - lo;
  return Math.round(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * weight);
}

/**
 * Probes one row's `timestamp` format so the cutoff parameter matches both
 * millisecond/second epoch numbers and ISO-8601 text timestamps.
 */
function resolveTimestampCutoff(db: DatabaseSync, cutoffMs: number): number | string {
  try {
    const sample = db
      .prepare('SELECT timestamp FROM tool_invocations WHERE timestamp IS NOT NULL LIMIT 1')
      .get() as RawTimestampSampleRow | undefined;

    if (sample === undefined || sample.timestamp === undefined || sample.timestamp === null) {
      return cutoffMs;
    }

    if (typeof sample.timestamp === 'string') {
      const trimmed = sample.timestamp.trim();
      if (/^\d+$/u.test(trimmed)) {
        const numeric = Number(trimmed);
        return Number.isFinite(numeric) && numeric > 0 && numeric < SECONDS_EPOCH_THRESHOLD
          ? String(Math.floor(cutoffMs / 1000))
          : String(cutoffMs);
      }
      return new Date(cutoffMs).toISOString();
    }

    const numeric = asFiniteNumber(sample.timestamp);
    if (numeric !== undefined && numeric > 0 && numeric < SECONDS_EPOCH_THRESHOLD) {
      return Math.floor(cutoffMs / 1000);
    }
    return cutoffMs;
  } catch {
    return cutoffMs;
  }
}

/**
 * Read-only SmartFlow SQLite command baseline loader (`~/.smartflow/trace.db`).
 *
 * Strictly opens SQLite with `{ readOnly: true }`, never creates files or mutates
 * tables/indexes, and swallows any DB/schema error into an empty Map.
 */
export class SqliteCommandBaselinesAdapter implements CommandBaselinesPort {
  private readonly dbPath: string;
  private readonly lookbackDays: number;
  private readonly maxRows: number;

  constructor(options?: SqliteCommandBaselinesOptions) {
    this.dbPath = options?.dbPath ?? defaultSmartFlowTraceDbPath();
    const requestedDays = options?.lookbackDays;
    this.lookbackDays =
      typeof requestedDays === 'number' && Number.isFinite(requestedDays) && requestedDays >= 0
        ? requestedDays
        : DEFAULT_LOOKBACK_DAYS;
    const requestedMaxRows = options?.maxRows;
    this.maxRows =
      typeof requestedMaxRows === 'number' && Number.isFinite(requestedMaxRows) && requestedMaxRows > 0
        ? Math.floor(requestedMaxRows)
        : DEFAULT_MAX_ROWS;
  }

  loadBaselines(): ReadonlyMap<string, CommandBaselineStats> {
    if (!existsSync(this.dbPath)) {
      return new Map();
    }

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
      } catch {
        // Ignore PRAGMA errors on read-only handle.
      }
      const cutoffMs = Date.now() - this.lookbackDays * MS_PER_DAY;
      const cutoffParam = resolveTimestampCutoff(db, cutoffMs);

      const hasSessionsTable = hasTable(db, 'sessions');
      const invocationColumns = getTableColumns(db, 'tool_invocations');
      const sessionColumns = hasSessionsTable ? getTableColumns(db, 'sessions') : new Set<string>();
      const canJoinSessions =
        hasSessionsTable &&
        invocationColumns.has('session_id') &&
        sessionColumns.has('session_id');
      const selectSessionCwd =
        canJoinSessions && sessionColumns.has('cwd') ? 's.cwd AS session_cwd' : 'NULL AS session_cwd';
      const selectSessionProjectKey =
        canJoinSessions && sessionColumns.has('project_key')
          ? 's.project_key AS session_project_key'
          : 'NULL AS session_project_key';

      const rows = db
        .prepare(
          canJoinSessions
            ? [
                "SELECT SUBSTR(COALESCE(NULLIF(TRIM(ti.raw_command), ''), ti.cmd_skeleton), 1, 512) AS cmd, ti.duration_ms,",
                `${selectSessionCwd}, ${selectSessionProjectKey}`,
                'FROM tool_invocations ti',
                'LEFT JOIN sessions s ON ti.session_id = s.session_id',
                `WHERE LOWER(ti.tool_name) IN (${COMMAND_BASELINE_TOOL_NAMES_SQL})`,
                '  AND ti.duration_ms IS NOT NULL',
                '  AND ti.duration_ms > 0',
                `  AND ti.duration_ms < ${MAX_DURATION_MS}`,
                '  AND (ti.cmd_skeleton IS NOT NULL OR ti.raw_command IS NOT NULL)',
                '  AND (ti.timestamp IS NULL OR ti.timestamp >= ?)',
                'ORDER BY ti.timestamp DESC',
                'LIMIT ?',
              ].join(' ')
            : [
                "SELECT SUBSTR(COALESCE(NULLIF(TRIM(raw_command), ''), cmd_skeleton), 1, 512) AS cmd, duration_ms,",
                'NULL AS session_cwd, NULL AS session_project_key',
                'FROM tool_invocations',
                `WHERE LOWER(tool_name) IN (${COMMAND_BASELINE_TOOL_NAMES_SQL})`,
                '  AND duration_ms IS NOT NULL',
                '  AND duration_ms > 0',
                `  AND duration_ms < ${MAX_DURATION_MS}`,
                '  AND (cmd_skeleton IS NOT NULL OR raw_command IS NOT NULL)',
                '  AND (timestamp IS NULL OR timestamp >= ?)',
                'ORDER BY timestamp DESC',
                'LIMIT ?',
              ].join(' '),
        )
        .all(cutoffParam, this.maxRows) as readonly RawInvocationRow[];

      const durationsByKey = new Map<string, DurationBucket>();
      const classCache = new Map<string, string | null>();
      for (const row of rows) {
        const commandText = asNonEmptyString(row.cmd);
        if (commandText === undefined) {
          continue;
        }
        const durationMs = asFiniteNumber(row.duration_ms);
        if (durationMs === undefined || durationMs <= 0 || durationMs >= MAX_DURATION_MS) {
          continue;
        }

        let primaryKey = classCache.get(commandText);
        if (primaryKey === undefined) {
          const extracted = extractCommandBaselineKeys(commandText).primaryKey;
          if (extracted === 'shell' || !isValidCommandBaselineKey(extracted)) {
            primaryKey = null;
          } else {
            primaryKey = extracted;
          }
          classCache.set(commandText, primaryKey);
        }
        if (primaryKey === null) {
          continue;
        }

        // Preserve unprefixed global bucket for direct inspection while never emitting familyKey buckets.
        pushDuration(durationsByKey, primaryKey, durationMs);

        const rawCwd = asNonEmptyString(row.session_cwd);
        const normCwd = normalizeCommandCwdKey(rawCwd);
        if (normCwd !== undefined) {
          pushDuration(durationsByKey, makeScopedCommandBaselineKey(normCwd, primaryKey), durationMs);
        }

        const rawProjectKey = asNonEmptyString(row.session_project_key) ?? rawCwd;
        const normProjectKey = normalizeCommandProjectKey(rawProjectKey);
        if (normProjectKey !== undefined && normProjectKey !== normCwd) {
          pushDuration(
            durationsByKey,
            makeScopedCommandBaselineKey(normProjectKey, primaryKey),
            durationMs,
          );
        }
      }

      const baselines = new Map<string, CommandBaselineStats>();
      for (const [key, bucket] of durationsByKey) {
        if (bucket.count < MIN_SAMPLES_PER_KEY || bucket.samples.length < MIN_SAMPLES_PER_KEY) {
          continue;
        }
        bucket.samples.sort((a, b) => a - b);
        const p50Ms = computePercentile(bucket.samples, 0.5);
        const p95Ms = computePercentile(bucket.samples, 0.95);
        const maxMs = Math.round(bucket.samples[bucket.samples.length - 1]!);
        const { dispersionRatio, isReliableForDisplay } = computeBaselineReliability({
          sampleCount: bucket.count,
          p50Ms,
          p95Ms,
          maxMs,
        });
        baselines.set(key, {
          sampleCount: bucket.count,
          p50Ms,
          p95Ms,
          maxMs,
          dispersionRatio,
          isReliableForDisplay,
        });
      }

      return baselines;
    } catch {
      return new Map();
    } finally {
      if (db !== undefined) {
        try {
          db.close();
        } catch {
          // Ignore close errors on read-only handle.
        }
      }
    }
  }
}
