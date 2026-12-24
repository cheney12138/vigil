import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { extractCommandBaselineKeys, isValidCommandBaselineKey } from '../../domain/command-slo.js';
import type { CommandBaselineStats } from '../../domain/types.js';
import type { CommandBaselinesPort } from '../../ports/index.js';

const DEFAULT_LOOKBACK_DAYS = 60;
const MIN_SAMPLES_PER_KEY = 5;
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
}

interface RawInvocationRow {
  readonly cmd?: unknown;
  readonly duration_ms?: unknown;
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

function pushDuration(
  durationsByKey: Map<string, number[]>,
  key: string,
  durationMs: number,
): void {
  let bucket = durationsByKey.get(key);
  if (bucket === undefined) {
    bucket = [];
    durationsByKey.set(key, bucket);
  }
  bucket.push(durationMs);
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

  constructor(options?: SqliteCommandBaselinesOptions) {
    this.dbPath = options?.dbPath ?? defaultSmartFlowTraceDbPath();
    const requestedDays = options?.lookbackDays;
    this.lookbackDays =
      typeof requestedDays === 'number' && Number.isFinite(requestedDays) && requestedDays >= 0
        ? requestedDays
        : DEFAULT_LOOKBACK_DAYS;
  }

  loadBaselines(): ReadonlyMap<string, CommandBaselineStats> {
    if (!existsSync(this.dbPath)) {
      return new Map();
    }

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
      } catch {
        // Ignore PRAGMA errors on read-only handle.
      }
      const cutoffMs = Date.now() - this.lookbackDays * MS_PER_DAY;
      const cutoffParam = resolveTimestampCutoff(db, cutoffMs);

      const rows = db
        .prepare(
          [
            "SELECT SUBSTR(COALESCE(NULLIF(TRIM(raw_command), ''), cmd_skeleton), 1, 1024) AS cmd, duration_ms",
            'FROM tool_invocations',
            `WHERE LOWER(tool_name) IN (${COMMAND_BASELINE_TOOL_NAMES_SQL})`,
            '  AND duration_ms IS NOT NULL',
            '  AND duration_ms > 0',
            `  AND duration_ms < ${MAX_DURATION_MS}`,
            '  AND (cmd_skeleton IS NOT NULL OR raw_command IS NOT NULL)',
            '  AND (timestamp IS NULL OR timestamp >= ?)',
            'ORDER BY timestamp DESC',
            'LIMIT 25000',
          ].join(' '),
        )
        .all(cutoffParam) as readonly RawInvocationRow[];

      const durationsByKey = new Map<string, number[]>();
      for (const row of rows) {
        const commandText = asNonEmptyString(row.cmd);
        if (commandText === undefined) {
          continue;
        }
        const durationMs = asFiniteNumber(row.duration_ms);
        if (durationMs === undefined || durationMs <= 0 || durationMs >= MAX_DURATION_MS) {
          continue;
        }

        const { primaryKey, familyKey } = extractCommandBaselineKeys(commandText);
        if (primaryKey === 'shell' || !isValidCommandBaselineKey(primaryKey)) {
          continue;
        }
        pushDuration(durationsByKey, primaryKey, durationMs);
        if (
          familyKey !== undefined &&
          familyKey !== primaryKey &&
          familyKey !== 'shell' &&
          isValidCommandBaselineKey(familyKey)
        ) {
          pushDuration(durationsByKey, familyKey, durationMs);
        }
      }

      const baselines = new Map<string, CommandBaselineStats>();
      for (const [key, durations] of durationsByKey) {
        if (durations.length < MIN_SAMPLES_PER_KEY) {
          continue;
        }
        durations.sort((a, b) => a - b);
        baselines.set(key, {
          sampleCount: durations.length,
          p50Ms: computePercentile(durations, 0.5),
          p95Ms: computePercentile(durations, 0.95),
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
