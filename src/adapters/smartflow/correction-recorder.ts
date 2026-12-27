// ============================================================================
// LiveCorrectionRecorder — Real-time Human Correction Event Store (trace.db)
//
// Captures real-time human intervention signals (approval_deny, approval_deny_rule,
// wave_rollback, manual_interrupt, copy_steering) into ~/.smartflow/trace.db
// (`live_correction_events`) and clusters repeated patterns for SmartFlow Asset
// Workbench promotion.
//
// Constraints:
// - Strictly fail-open: never throws or blocks daemon / IPC paths;
// - VITEST isolation: skips default ~/.smartflow/trace.db when dbPath is omitted
//   under VITEST / NODE_ENV=test so tests never pollute the host database.
// ============================================================================

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { LiveCorrectionEventInput, LiveCorrectionKind } from '../../ports/live.js';

export type { LiveCorrectionEventInput, LiveCorrectionKind };

export interface LiveCorrectionSampleEvent {
  readonly eventId: string;
  readonly timestamp: number;
  readonly kind: LiveCorrectionKind;
  readonly agent: string;
  readonly title: string;
  readonly detail?: string;
  readonly command?: string;
  readonly reason?: string;
  readonly sessionId?: string;
}

export interface LiveCorrectionCluster {
  readonly fingerprint: string;
  readonly kind: LiveCorrectionKind;
  readonly projectKey?: string;
  readonly projectName?: string;
  readonly cwd?: string;
  readonly title: string;
  readonly detail?: string;
  readonly command?: string;
  readonly reason?: string;
  readonly count: number;
  readonly distinctSessionCount: number;
  readonly latestTs: number;
  readonly sampleEvents: readonly LiveCorrectionSampleEvent[];
}

export interface ListLiveCorrectionClustersOptions {
  readonly dbPath?: string;
  readonly minCount?: number;
  readonly lookbackDays?: number;
  readonly nowMs?: number;
}

const LIVE_CORRECTION_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS live_correction_events (
  event_id      TEXT PRIMARY KEY,
  timestamp     INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  fingerprint   TEXT NOT NULL,
  agent         TEXT NOT NULL,
  project_key   TEXT,
  project_name  TEXT,
  cwd           TEXT,
  title         TEXT NOT NULL,
  detail        TEXT,
  command       TEXT,
  reason        TEXT,
  session_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_live_corr_fp ON live_correction_events(fingerprint, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_live_corr_ts ON live_correction_events(timestamp DESC);
`;

const VALID_CORRECTION_KINDS: ReadonlySet<string> = new Set<LiveCorrectionKind>([
  'approval_deny',
  'approval_deny_rule',
  'wave_rollback',
  'manual_interrupt',
  'copy_steering',
]);

const WRAPPER_PREFIXES: ReadonlySet<string> = new Set([
  'sudo',
  'env',
  'command',
  'time',
  'nohup',
]);

const MULTI_SUBCOMMAND_TOOLS: ReadonlySet<string> = new Set([
  'git',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'docker',
  'kubectl',
  'cargo',
  'uv',
  'swift',
  'mcak',
  'gh',
  'brew',
  'pip',
  'pip3',
  'python',
  'python3',
  'node',
  'launchctl',
  'systemctl',
  'sqlite3',
]);

const MS_PER_DAY = 86_400_000;

function isTestRuntimeWithoutExplicitDb(dbPath: string | undefined): boolean {
  return (
    dbPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  );
}

function resolveTraceDbPath(dbPath: string | undefined): string {
  return typeof dbPath === 'string' && dbPath.trim().length > 0
    ? dbPath.trim()
    : join(homedir(), '.smartflow', 'trace.db');
}

function normalizeOptionalString(value: string | undefined, maxLen = 240): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asCorrectionKind(value: unknown): LiveCorrectionKind | undefined {
  if (typeof value !== 'string') return undefined;
  return VALID_CORRECTION_KINDS.has(value) ? (value as LiveCorrectionKind) : undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

const LEADING_CD_CHAIN_RE =
  /^cd(?:\s+(?:"[^"]*"|'[^']*'|(?:\\.|[^\s;&|])+))?\s*(?:&&|;)\s*(.+)$/u;

function unwrapLeadingCd(command: string): string {
  let current = command;
  for (let i = 0; i < 8; i += 1) {
    const match = LEADING_CD_CHAIN_RE.exec(current);
    const rest = match?.[1]?.trim();
    if (rest === undefined || rest.length === 0) {
      break;
    }
    current = rest;
  }
  return current;
}

function extractNormalizedCommandKey(command: string): string {
  const collapsed = unwrapLeadingCd(collapseWhitespace(command));
  if (collapsed.length === 0) return '';

  const rawTokens = collapsed.split(' ');
  let idx = 0;
  while (idx < rawTokens.length) {
    const token = rawTokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || WRAPPER_PREFIXES.has(token.toLowerCase())) {
      idx += 1;
      continue;
    }
    break;
  }

  const primaryRaw = rawTokens[idx] ?? rawTokens[0] ?? '';
  const primary = basename(primaryRaw).toLowerCase().replace(/[;&|]+$/gu, '');
  if (primary.length === 0) {
    return collapsed.toLowerCase().slice(0, 120);
  }

  if (MULTI_SUBCOMMAND_TOOLS.has(primary)) {
    for (let j = idx + 1; j < rawTokens.length; j += 1) {
      const next = rawTokens[j]!;
      if (next.startsWith('-')) continue;
      if (next === '&&' || next === '||' || next === ';' || next === '|') break;
      const subcmd = next.toLowerCase().replace(/[;&|]+$/gu, '');
      if (subcmd.length > 0) {
        return `${primary} ${subcmd}`;
      }
      break;
    }
  }

  return primary;
}

function normalizeTextToken(text: string): string {
  return collapseWhitespace(text)
    .toLowerCase()
    .replace(/[。，、；：！？!?.,;:'"`~()[\]{}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function boundFingerprintLength(raw: string): string {
  if (raw.length <= 160) {
    return raw;
  }
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${raw.slice(0, 140)}#${digest}`;
}

/**
 * Computes a deterministic normalized fingerprint for a live human correction event
 * so repeated occurrences of the same mistake cluster cleanly.
 */
export function computeCorrectionFingerprint(input: {
  readonly kind: LiveCorrectionKind;
  readonly command?: string;
  readonly title: string;
  readonly reason?: string;
}): string {
  const cmd = asNonEmptyString(input.command);
  if (cmd !== undefined) {
    const cmdKey = extractNormalizedCommandKey(cmd);
    if (cmdKey.length > 0) {
      return boundFingerprintLength(`${input.kind}:cmd:${cmdKey}`);
    }
  }

  const normTitle = normalizeTextToken(input.title);
  const normReason = asNonEmptyString(input.reason);
  const reasonToken = normReason !== undefined ? normalizeTextToken(normReason) : '';
  const combined =
    reasonToken.length > 0 && reasonToken !== normTitle
      ? `${normTitle}|${reasonToken}`
      : normTitle;
  const fallback = combined.length > 0 ? combined : 'untitled';
  return boundFingerprintLength(`${input.kind}:text:${fallback}`);
}

/**
 * Records a real-time human correction event into `trace.db/live_correction_events`
 * (strictly fail-open; skipped in VITEST/test unless explicit `dbPath` is passed).
 */
export function recordLiveCorrectionBestEffort(
  input: LiveCorrectionEventInput,
  dbPath?: string,
): void {
  if (isTestRuntimeWithoutExplicitDb(dbPath)) {
    return;
  }

  const resolvedDbPath = resolveTraceDbPath(dbPath);
  let db: DatabaseSync | undefined;
  try {
    if (!existsSync(dirname(resolvedDbPath))) {
      return;
    }

    db = new DatabaseSync(resolvedDbPath);
    db.exec('PRAGMA busy_timeout = 500; PRAGMA cache_size = -2000;');
    db.exec(LIVE_CORRECTION_EVENTS_DDL);

    const eventId =
      typeof input.eventId === 'string' && input.eventId.trim().length > 0
        ? input.eventId.trim()
        : `corr_${randomUUID()}`;
    const timestamp =
      typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
        ? Math.trunc(input.timestamp)
        : Date.now();
    const kind = asCorrectionKind(input.kind) ?? 'manual_interrupt';
    const agent = input.agent.trim() || 'unknown';
    const cwd = normalizeOptionalString(input.cwd, 240);
    const projectKey = cwd;
    const projectName =
      normalizeOptionalString(input.projectName, 120) ??
      (cwd !== null ? basename(cwd) || cwd : null);
    const title = normalizeOptionalString(input.title, 200) ?? kind;
    const detail = normalizeOptionalString(input.detail, 500);
    const command = normalizeOptionalString(input.command, 500);
    const reason = normalizeOptionalString(input.reason, 400);
    const sessionId = normalizeOptionalString(input.sessionId, 160);
    const fingerprint = computeCorrectionFingerprint({
      kind,
      ...(command === null ? {} : { command }),
      title,
      ...(reason === null ? {} : { reason }),
    });

    db.prepare(
      `INSERT OR IGNORE INTO live_correction_events (
         event_id, timestamp, kind, fingerprint, agent, project_key,
         project_name, cwd, title, detail, command, reason, session_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      timestamp,
      kind,
      fingerprint,
      agent,
      projectKey,
      projectName,
      cwd,
      title,
      detail,
      command,
      reason,
      sessionId,
    );
  } catch {
    // Fail-open: never block or throw inside daemon / IPC / interaction hooks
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

interface RawCorrectionRow {
  readonly event_id?: unknown;
  readonly timestamp?: unknown;
  readonly kind?: unknown;
  readonly fingerprint?: unknown;
  readonly agent?: unknown;
  readonly project_key?: unknown;
  readonly project_name?: unknown;
  readonly cwd?: unknown;
  readonly title?: unknown;
  readonly detail?: unknown;
  readonly command?: unknown;
  readonly reason?: unknown;
  readonly session_id?: unknown;
}

interface RawCorrectionGroupRow {
  readonly fingerprint?: unknown;
  readonly norm_project_key?: unknown;
  readonly cnt?: unknown;
  readonly latest_ts?: unknown;
}

/**
 * Queries repeated live human correction clusters from `live_correction_events`
 * within the lookback window (strictly fail-open).
 */
export function listLiveCorrectionClusters(
  options?: ListLiveCorrectionClustersOptions,
): readonly LiveCorrectionCluster[] {
  if (isTestRuntimeWithoutExplicitDb(options?.dbPath)) {
    return [];
  }

  const resolvedDbPath = resolveTraceDbPath(options?.dbPath);
  if (!existsSync(resolvedDbPath)) {
    return [];
  }

  const minCount = Math.max(1, Math.trunc(options?.minCount ?? 2));
  const lookbackDays = Math.max(1, options?.lookbackDays ?? 30);
  const nowMs = options?.nowMs ?? Date.now();
  const sinceMs = nowMs - lookbackDays * MS_PER_DAY;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(resolvedDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
    } catch {
      // Ignore PRAGMA errors on read-only handle.
    }
    const tableRow = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'live_correction_events' LIMIT 1",
      )
      .get() as { readonly name?: unknown } | undefined;
    if (tableRow?.name !== 'live_correction_events') {
      return [];
    }

    const groupRows = db
      .prepare(
        `SELECT fingerprint,
                COALESCE(project_key, '') AS norm_project_key,
                COUNT(*) AS cnt,
                MAX(timestamp) AS latest_ts
         FROM live_correction_events
         WHERE timestamp >= ?
         GROUP BY fingerprint, COALESCE(project_key, '')
         HAVING COUNT(*) >= ?
         ORDER BY latest_ts DESC, cnt DESC
         LIMIT 100`,
      )
      .all(sinceMs, minCount) as readonly RawCorrectionGroupRow[];

    if (groupRows.length === 0) {
      return [];
    }

    const eventsByGroupStmt = db.prepare(
      `SELECT event_id, timestamp, kind, fingerprint, agent, project_key,
              project_name, cwd, title, detail, command, reason, session_id
       FROM live_correction_events
       WHERE timestamp >= ?
         AND fingerprint = ?
         AND COALESCE(project_key, '') = ?
       ORDER BY timestamp DESC`,
    );

    const clusters: LiveCorrectionCluster[] = [];
    for (const group of groupRows) {
      const fingerprint = asNonEmptyString(group.fingerprint);
      const normProjectKey = typeof group.norm_project_key === 'string' ? group.norm_project_key : '';
      const count = asFiniteNumber(group.cnt) ?? 0;
      const latestTs = asFiniteNumber(group.latest_ts) ?? 0;
      if (fingerprint === undefined || count < minCount) {
        continue;
      }

      const eventRows = eventsByGroupStmt.all(
        sinceMs,
        fingerprint,
        normProjectKey,
      ) as readonly RawCorrectionRow[];
      if (eventRows.length === 0) {
        continue;
      }

      const latest = eventRows[0]!;
      const kind = asCorrectionKind(latest.kind) ?? 'manual_interrupt';
      const projectKey = asNonEmptyString(latest.project_key);
      const projectName = asNonEmptyString(latest.project_name);
      const cwd = asNonEmptyString(latest.cwd);
      const title = asNonEmptyString(latest.title) ?? kind;
      const detail = asNonEmptyString(latest.detail);
      const command = asNonEmptyString(latest.command);
      const reason = asNonEmptyString(latest.reason);

      const distinctSessions = new Set<string>();
      const sampleEvents: LiveCorrectionSampleEvent[] = [];
      for (const row of eventRows) {
        const sid = asNonEmptyString(row.session_id);
        if (sid !== undefined) {
          distinctSessions.add(sid);
        }
        if (sampleEvents.length < 3) {
          const eventId = asNonEmptyString(row.event_id);
          const ts = asFiniteNumber(row.timestamp);
          const evKind = asCorrectionKind(row.kind) ?? kind;
          const evTitle = asNonEmptyString(row.title) ?? title;
          const evAgent = asNonEmptyString(row.agent) ?? 'unknown';
          if (eventId !== undefined && ts !== undefined) {
            const evDetail = asNonEmptyString(row.detail);
            const evCommand = asNonEmptyString(row.command);
            const evReason = asNonEmptyString(row.reason);
            sampleEvents.push({
              eventId,
              timestamp: ts,
              kind: evKind,
              agent: evAgent,
              title: evTitle,
              ...(evDetail === undefined ? {} : { detail: evDetail }),
              ...(evCommand === undefined ? {} : { command: evCommand }),
              ...(evReason === undefined ? {} : { reason: evReason }),
              ...(sid === undefined ? {} : { sessionId: sid }),
            });
          }
        }
      }

      clusters.push({
        fingerprint,
        kind,
        ...(projectKey === undefined ? {} : { projectKey }),
        ...(projectName === undefined ? {} : { projectName }),
        ...(cwd === undefined ? {} : { cwd }),
        title,
        ...(detail === undefined ? {} : { detail }),
        ...(command === undefined ? {} : { command }),
        ...(reason === undefined ? {} : { reason }),
        count: eventRows.length,
        distinctSessionCount: distinctSessions.size,
        latestTs,
        sampleEvents,
      });
    }

    return clusters;
  } catch {
    return [];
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
 * Fast fail-open query returning policy hit counts keyed by `rule_id` from
 * `trace.db/policy_hits` so P4 rule tables can surface real hit counts.
 */
export function readPolicyHitCountsBestEffort(dbPath?: string): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (isTestRuntimeWithoutExplicitDb(dbPath)) {
    return counts;
  }

  const resolvedDbPath = resolveTraceDbPath(dbPath);
  if (!existsSync(resolvedDbPath)) {
    return counts;
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(resolvedDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
    } catch {
      // Ignore PRAGMA errors on read-only handle.
    }
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'policy_hits' LIMIT 1")
      .get() as { readonly name?: unknown } | undefined;
    if (tableRow?.name !== 'policy_hits') {
      return counts;
    }

    const rows = db
      .prepare('SELECT rule_id, COUNT(*) AS cnt FROM policy_hits GROUP BY rule_id')
      .all() as ReadonlyArray<{ readonly rule_id?: unknown; readonly cnt?: unknown }>;

    for (const row of rows) {
      const ruleId = asNonEmptyString(row.rule_id);
      const cnt = asFiniteNumber(row.cnt);
      if (ruleId !== undefined && cnt !== undefined && cnt > 0) {
        counts.set(ruleId, Math.trunc(cnt));
      }
    }
    return counts;
  } catch {
    return new Map<string, number>();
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
