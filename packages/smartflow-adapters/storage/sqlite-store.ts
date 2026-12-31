/**
 * Driven Adapter · SQLite TraceStore（Node 22 原生 node:sqlite + WAL + FTS5）
 */
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  capString,
  compactArgsJsonForStorage,
  tryParseJsonObj,
} from "../sources/common.js";
import {
  emptyTokenAmount,
  isTransientAgentSlip,
  normalizeAdoptionAgent,
  toErrorFingerprint,
  type ActionKind,
  type AgentKind,
  type AgentStatsRow,
  type AssetLevel,
  type AssetRecord,
  type AssetScope,
  type AssetStatus,
  type AssetTier,
  type EvidenceBundle,
  type ExportTarget,
  type HarnessAdoptionAction,
  type HarnessAdoptionEvent,
  type IngestCursor,
  type InteractionCategory,
  type InteractionVerdict,
  type InteractionVerdictEvidence,
  type ParsedTraceBatch,
  type PolicyHitRecord,
  type PolicyHitStatRow,
  type ResumeContext,
  type SearchHit,
  type SearchQuery,
  type Signal,
  type SignalStatus,
  type SignalType,
  type StatsReport,
  type SubagentRun,
  type ToolInvocation,
  type TopErrorRow,
  type TraceSession,
  type TraceStore,
  type TraceTurn,
  type TurnRole,
} from "@smartflow/core";

const FTS_TABLES_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  text_content,
  content='turns',
  content_rowid='rowid',
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS invocations_fts USING fts5(
  raw_command,
  primary_target,
  error_snippet,
  content='tool_invocations',
  content_rowid='rowid',
  tokenize = 'unicode61'
);
`;

const FTS_TRIGGERS_DDL = `
CREATE TRIGGER IF NOT EXISTS turns_fts_ai AFTER INSERT ON turns BEGIN
  INSERT INTO turns_fts(rowid, text_content) VALUES (new.rowid, new.text_content);
END;
CREATE TRIGGER IF NOT EXISTS turns_fts_ad AFTER DELETE ON turns BEGIN
  INSERT INTO turns_fts(turns_fts, rowid, text_content) VALUES ('delete', old.rowid, old.text_content);
END;
CREATE TRIGGER IF NOT EXISTS turns_fts_au AFTER UPDATE OF text_content ON turns BEGIN
  INSERT INTO turns_fts(turns_fts, rowid, text_content) VALUES ('delete', old.rowid, old.text_content);
  INSERT INTO turns_fts(rowid, text_content) VALUES (new.rowid, new.text_content);
END;

CREATE TRIGGER IF NOT EXISTS invocations_fts_ai AFTER INSERT ON tool_invocations BEGIN
  INSERT INTO invocations_fts(rowid, raw_command, primary_target, error_snippet)
  VALUES (new.rowid, new.raw_command, new.primary_target, new.error_snippet);
END;
CREATE TRIGGER IF NOT EXISTS invocations_fts_ad AFTER DELETE ON tool_invocations BEGIN
  INSERT INTO invocations_fts(invocations_fts, rowid, raw_command, primary_target, error_snippet)
  VALUES ('delete', old.rowid, old.raw_command, old.primary_target, old.error_snippet);
END;
CREATE TRIGGER IF NOT EXISTS invocations_fts_au AFTER UPDATE OF raw_command, primary_target, error_snippet ON tool_invocations BEGIN
  INSERT INTO invocations_fts(invocations_fts, rowid, raw_command, primary_target, error_snippet)
  VALUES ('delete', old.rowid, old.raw_command, old.primary_target, old.error_snippet);
  INSERT INTO invocations_fts(rowid, raw_command, primary_target, error_snippet)
  VALUES (new.rowid, new.raw_command, new.primary_target, new.error_snippet);
END;
`;

const MAX_TURN_TEXT_CHARS = 6000;
const TURN_TEXT_HEAD_CHARS = 4500;
const TURN_TEXT_TAIL_CHARS = 1200;
const TURN_TEXT_TRUNCATE_MARKER = "\n…[truncated]…\n";
const MS_PER_DAY = 86_400_000;
const DEFAULT_RETAIN_DAYS = 45;
const COMPACT_BATCH_SIZE = 500;

function capTurnTextForStorage(text: string | undefined): string | null {
  if (text == null) return null;
  if (text.length <= MAX_TURN_TEXT_CHARS) return text;
  return (
    text.slice(0, TURN_TEXT_HEAD_CHARS) +
    TURN_TEXT_TRUNCATE_MARKER +
    text.slice(-TURN_TEXT_TAIL_CHARS)
  );
}

function compactLegacyMutateArgs(
  rawToolName: string,
  primaryTarget: string | null,
  argsJson: string,
): string | null {
  const compacted = compactArgsJsonForStorage(
    "file_mutate",
    rawToolName,
    argsJson,
    undefined,
    primaryTarget ?? undefined,
  );
  if (compacted !== undefined) {
    return compacted;
  }
  if (argsJson.includes('"edits"') && !tryParseJsonObj(argsJson)) {
    const pathRe =
      /"(?:path|file|file_path|filePath|TargetFile|AbsolutePath)"\s*:\s*"([^"]+)"/g;
    const paths: string[] = [];
    const seen = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = pathRe.exec(argsJson)) !== null) {
      const p = m[1]?.trim();
      if (p && !seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
    if (paths.length >= 2) {
      return (
        capString(JSON.stringify({ edits: paths.map((p) => ({ path: p })) }), 512) ??
        null
      );
    }
    if (primaryTarget && primaryTarget.trim()) {
      return null;
    }
    if (paths.length === 1) {
      return JSON.stringify({ path: paths[0] });
    }
  }
  return null;
}

const SCHEMA_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS ingest_cursors (
  file_path        TEXT PRIMARY KEY,
  agent            TEXT NOT NULL,
  file_size        INTEGER NOT NULL DEFAULT 0,
  mtime_ms         INTEGER NOT NULL DEFAULT 0,
  byte_offset      INTEGER NOT NULL DEFAULT 0,
  last_synced_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id       TEXT PRIMARY KEY,
  agent            TEXT NOT NULL,
  file_path        TEXT NOT NULL,
  cwd              TEXT,
  project_key      TEXT,
  git_branch       TEXT,
  title            TEXT,
  parent_session_id TEXT,
  subagent_type    TEXT,
  started_at       INTEGER NOT NULL,
  last_active_at   INTEGER NOT NULL,
  turn_count       INTEGER NOT NULL DEFAULT 0,
  burn_input       INTEGER NOT NULL DEFAULT 0,
  burn_output      INTEGER NOT NULL DEFAULT 0,
  burn_reasoning   INTEGER NOT NULL DEFAULT 0,
  cache_read       INTEGER NOT NULL DEFAULT 0,
  cache_write      INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL
);
CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(last_active_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_key, last_active_at DESC);

CREATE TABLE IF NOT EXISTS turns (
  turn_id          TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  seq              INTEGER NOT NULL,
  role             TEXT NOT NULL,
  timestamp        INTEGER NOT NULL,
  model            TEXT,
  provider         TEXT,
  text_content     TEXT,
  stop_reason      TEXT,
  burn_input       INTEGER NOT NULL DEFAULT 0,
  burn_output      INTEGER NOT NULL DEFAULT 0,
  burn_reasoning   INTEGER NOT NULL DEFAULT 0,
  cache_read       INTEGER NOT NULL DEFAULT 0,
  cache_write      INTEGER NOT NULL DEFAULT 0,
  raw_byte_offset  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_turns_role_ts ON turns(role, timestamp DESC);

CREATE TABLE IF NOT EXISTS tool_invocations (
  invocation_id     TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  turn_id           TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
  seq               INTEGER NOT NULL,
  timestamp         INTEGER NOT NULL,
  tool_name         TEXT NOT NULL,
  raw_tool_name     TEXT NOT NULL,
  action_kind       TEXT NOT NULL,
  raw_command       TEXT,
  cmd_skeleton      TEXT,
  primary_target    TEXT,
  args_json         TEXT,
  is_error          INTEGER NOT NULL DEFAULT 0,
  exit_code         INTEGER,
  error_fingerprint TEXT,
  error_snippet     TEXT,
  duration_ms       INTEGER,
  result_bytes      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inv_session_seq ON tool_invocations(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_inv_turn_id ON tool_invocations(turn_id);
CREATE INDEX IF NOT EXISTS idx_inv_skeleton ON tool_invocations(cmd_skeleton, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_inv_err_fp ON tool_invocations(error_fingerprint, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_inv_target ON tool_invocations(primary_target);
CREATE INDEX IF NOT EXISTS idx_inv_ts ON tool_invocations(timestamp DESC);

${FTS_TABLES_DDL}

CREATE TABLE IF NOT EXISTS signals (
  signal_id         TEXT PRIMARY KEY,
  signal_type       TEXT NOT NULL,
  project_key       TEXT,
  fingerprint       TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  detected_at       INTEGER NOT NULL,
  confidence        REAL NOT NULL DEFAULT 1.0,
  evidence_ids_json TEXT NOT NULL,
  payload_json      TEXT NOT NULL,
  llm_verdict_json  TEXT,
  status            TEXT NOT NULL DEFAULT 'raw'
);
CREATE INDEX IF NOT EXISTS idx_signals_fp ON signals(signal_type, fingerprint, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_signals_detected_at ON signals(detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_signals_type_detected ON signals(signal_type, detected_at DESC);

CREATE TABLE IF NOT EXISTS assets (
  asset_id               TEXT PRIMARY KEY,
  level                  TEXT NOT NULL,
  scope                  TEXT NOT NULL,
  project_key            TEXT,
  title                  TEXT NOT NULL,
  fingerprint            TEXT NOT NULL,
  signal_fingerprint     TEXT,
  target_paths_json      TEXT NOT NULL,
  content_hash           TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'draft',
  evidence_signal_ids    TEXT NOT NULL,
  violation_count        INTEGER NOT NULL DEFAULT 0,
  last_hit_at            INTEGER,
  created_at             INTEGER NOT NULL,
  adopted_at             INTEGER,
  ai_review_json         TEXT,
  ai_reviewed_at         INTEGER,
  source_digest          TEXT,
  final_content          TEXT,
  dismiss_reason         TEXT
);
CREATE INDEX IF NOT EXISTS idx_assets_fp ON assets(fingerprint, status);

CREATE TABLE IF NOT EXISTS interaction_verdicts (
  episode_id          TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL,
  project_key         TEXT,
  user_turn_id        TEXT NOT NULL,
  prompt_version      TEXT NOT NULL,
  model_id            TEXT NOT NULL,
  tier                TEXT NOT NULL DEFAULT 'repo_rule',
  feature_key         TEXT,
  category            TEXT NOT NULL,
  scope               TEXT NOT NULL,
  canonical_topic     TEXT NOT NULL,
  human_summary       TEXT NOT NULL,
  export_target       TEXT NOT NULL,
  draft_content       TEXT NOT NULL,
  confidence          REAL NOT NULL,
  evidence_json       TEXT NOT NULL,
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_iv_cat_topic ON interaction_verdicts(category, canonical_topic);
CREATE INDEX IF NOT EXISTS idx_iv_proj ON interaction_verdicts(project_key, category);

CREATE TABLE IF NOT EXISTS harness_adoptions (
  adoption_id   TEXT PRIMARY KEY,
  agent         TEXT NOT NULL,
  pack_version  TEXT NOT NULL,
  action        TEXT NOT NULL,
  target_path   TEXT,
  adopted_at    INTEGER NOT NULL,
  note          TEXT
);
CREATE INDEX IF NOT EXISTS idx_harness_adoptions_agent_ts
  ON harness_adoptions(agent, adopted_at DESC);

CREATE TABLE IF NOT EXISTS subagent_runs (
  run_id            TEXT PRIMARY KEY,
  parent_session_id TEXT NOT NULL,
  agent             TEXT NOT NULL,
  model             TEXT NOT NULL,
  burn_input        INTEGER NOT NULL DEFAULT 0,
  burn_output       INTEGER NOT NULL DEFAULT 0,
  burn_reasoning    INTEGER NOT NULL DEFAULT 0,
  cache_read        INTEGER NOT NULL DEFAULT 0,
  cache_write       INTEGER NOT NULL DEFAULT 0,
  cost_usd          REAL,
  turns             INTEGER NOT NULL DEFAULT 0,
  exit_code         INTEGER NOT NULL DEFAULT 0,
  timestamp         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_subagent_runs_ts ON subagent_runs(timestamp);

CREATE TABLE IF NOT EXISTS policy_hits (
  hit_id      TEXT PRIMARY KEY,
  timestamp   INTEGER NOT NULL,
  agent       TEXT NOT NULL,
  project_key TEXT,
  rule_id     TEXT NOT NULL,
  rule_kind   TEXT NOT NULL,
  decision    TEXT NOT NULL,
  tool_name   TEXT,
  target      TEXT,
  asset_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_policy_hits_rule ON policy_hits(rule_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_policy_hits_ts ON policy_hits(timestamp DESC);
`;

function sanitizeFtsQuery(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Split whitespace while keeping quoted phrases
  const tokens: string[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    const val = (m[1] ?? m[2] ?? "").trim();
    if (!val) continue;
    const escaped = val.replace(/"/g, '""');
    tokens.push(`"${escaped}"`);
  }
  return tokens.length > 0 ? tokens.join(" ") : null;
}

function rowToSession(r: Record<string, unknown>): TraceSession {
  const reasoning = Number(r.burn_reasoning ?? 0);
  return {
    sessionId: String(r.session_id),
    agent: r.agent as AgentKind,
    filePath: String(r.file_path),
    cwd: r.cwd != null ? String(r.cwd) : undefined,
    projectKey: r.project_key != null ? String(r.project_key) : undefined,
    gitBranch: r.git_branch != null ? String(r.git_branch) : undefined,
    title: r.title != null ? String(r.title) : undefined,
    parentSessionId:
      r.parent_session_id != null ? String(r.parent_session_id) : undefined,
    subagentType:
      r.subagent_type != null ? String(r.subagent_type) : undefined,
    startedAt: Number(r.started_at),
    lastActiveAt: Number(r.last_active_at),
    turnCount: Number(r.turn_count ?? 0),
    tokens: {
      burn: {
        input: Number(r.burn_input ?? 0),
        output: Number(r.burn_output ?? 0),
        ...(reasoning > 0 ? { reasoning } : {}),
      },
      cache: {
        read: Number(r.cache_read ?? 0),
        write: Number(r.cache_write ?? 0),
      },
    },
    costUsd: r.cost_usd != null ? Number(r.cost_usd) : undefined,
  };
}

function rowToTurn(r: Record<string, unknown>): TraceTurn {
  const reasoning = Number(r.burn_reasoning ?? 0);
  return {
    turnId: String(r.turn_id),
    sessionId: String(r.session_id),
    seq: Number(r.seq),
    role: r.role as TurnRole,
    timestamp: Number(r.timestamp),
    model: r.model != null ? String(r.model) : undefined,
    provider: r.provider != null ? String(r.provider) : undefined,
    textContent: r.text_content != null ? String(r.text_content) : undefined,
    stopReason: r.stop_reason != null ? String(r.stop_reason) : undefined,
    tokens: {
      burn: {
        input: Number(r.burn_input ?? 0),
        output: Number(r.burn_output ?? 0),
        ...(reasoning > 0 ? { reasoning } : {}),
      },
      cache: {
        read: Number(r.cache_read ?? 0),
        write: Number(r.cache_write ?? 0),
      },
    },
    rawByteOffset: r.raw_byte_offset != null ? Number(r.raw_byte_offset) : undefined,
  };
}

function rowToInvocation(r: Record<string, unknown>): ToolInvocation {
  return {
    invocationId: String(r.invocation_id),
    sessionId: String(r.session_id),
    turnId: String(r.turn_id),
    seq: Number(r.seq),
    timestamp: Number(r.timestamp),
    toolName: String(r.tool_name),
    rawToolName: String(r.raw_tool_name),
    actionKind: r.action_kind as ActionKind,
    rawCommand: r.raw_command != null ? String(r.raw_command) : undefined,
    cmdSkeleton: r.cmd_skeleton != null ? String(r.cmd_skeleton) : undefined,
    primaryTarget: r.primary_target != null ? String(r.primary_target) : undefined,
    argsJson: r.args_json != null ? String(r.args_json) : undefined,
    isError: Number(r.is_error ?? 0),
    exitCode: r.exit_code != null ? Number(r.exit_code) : undefined,
    errorFingerprint:
      r.error_fingerprint != null ? String(r.error_fingerprint) : undefined,
    errorSnippet: r.error_snippet != null ? String(r.error_snippet) : undefined,
    durationMs: r.duration_ms != null ? Number(r.duration_ms) : undefined,
    resultBytes: r.result_bytes != null ? Number(r.result_bytes) : undefined,
  };
}

function rowToSubagentRun(r: Record<string, unknown>): SubagentRun {
  const reasoning = Number(r.burn_reasoning ?? 0);
  return {
    runId: String(r.run_id),
    parentSessionId: String(r.parent_session_id),
    agent: String(r.agent),
    model: String(r.model),
    tokens: {
      burn: {
        input: Number(r.burn_input ?? 0),
        output: Number(r.burn_output ?? 0),
        ...(reasoning > 0 ? { reasoning } : {}),
      },
      cache: {
        read: Number(r.cache_read ?? 0),
        write: Number(r.cache_write ?? 0),
      },
    },
    cost: r.cost_usd != null ? Number(r.cost_usd) : undefined,
    turns: Number(r.turns ?? 0),
    exitCode: Number(r.exit_code ?? 0),
    timestamp: Number(r.timestamp),
  };
}

function rowToSignal(r: Record<string, unknown>): Signal {
  return {
    signalId: String(r.signal_id),
    signalType: r.signal_type as SignalType,
    projectKey: r.project_key != null ? String(r.project_key) : null,
    fingerprint: String(r.fingerprint),
    sessionId: String(r.session_id),
    detectedAt: Number(r.detected_at),
    confidence: Number(r.confidence ?? 1),
    evidenceIds: JSON.parse(String(r.evidence_ids_json)) as string[],
    payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    llmVerdict:
      r.llm_verdict_json != null
        ? (JSON.parse(String(r.llm_verdict_json)) as Record<string, unknown>)
        : undefined,
    status: r.status as SignalStatus,
  };
}

export interface SqliteTraceStoreOptions {
  readonly readOnly?: boolean;
  readonly busyTimeoutMs?: number;
}

export interface TraceStorageCompactOptions {
  readonly retainDays?: number;
  readonly prune?: boolean;
  readonly deduplicateLegacy?: boolean;
  readonly vacuum?: boolean;
  readonly nowMs?: number;
}

export interface TraceStorageCompactResult {
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly savedBytes: number;
  readonly migratedFts: boolean;
  readonly dedupedExecArgs: number;
  readonly trimmedMutateArgs: number;
  readonly trimmedTurns: number;
  readonly prunedSessions: number;
  readonly prunedTurns: number;
  readonly prunedInvocations: number;
  readonly prunedSignals: number;
  readonly vacuumed: boolean;
}

export class SqliteTraceStore implements TraceStore {
  readonly db: DatabaseSync;
  private readonly dbPath: string;
  private migratedFtsOnOpen = false;

  constructor(dbPath: string, options: SqliteTraceStoreOptions = {}) {
    this.dbPath = dbPath;
    const readOnly = options.readOnly === true;
    const busyTimeoutMs =
      typeof options.busyTimeoutMs === "number" &&
      Number.isFinite(options.busyTimeoutMs) &&
      options.busyTimeoutMs >= 0
        ? Math.floor(options.busyTimeoutMs)
        : 3000;

    if (readOnly) {
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        this.db.exec(
          `PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA cache_size = -4000; PRAGMA temp_store = DEFAULT;`,
        );
      } catch {
        // Ignore pragma failures on read-only handles.
      }
      return;
    }

    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(
        `PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA cache_size = -4000; PRAGMA temp_store = DEFAULT;`,
      );
      this.db.exec(SCHEMA_DDL);
      this.migrateInteractionVerdictsSchema();
      this.migrateTraceSchema();
      this.migratedFtsOnOpen = this.migrateExternalContentFts();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors while unwinding failed setup.
      }
      throw err;
    }
  }

  private migrateExternalContentFts(): boolean {
    const ftsTables = this.db
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'table' AND name IN ('turns_fts', 'invocations_fts')`,
      )
      .all() as Array<{ name: string; sql: string | null }>;

    const needsMigration =
      ftsTables.length < 2 ||
      ftsTables.some(
        (row) => typeof row.sql !== "string" || !/content\s*=/i.test(row.sql),
      );

    if (needsMigration) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existingTriggers = this.db
          .prepare(
            `SELECT name, sql FROM sqlite_master
             WHERE type = 'trigger' AND tbl_name IN ('turns', 'tool_invocations')`,
          )
          .all() as Array<{ name: string; sql: string | null }>;
        for (const trig of existingTriggers) {
          if (
            typeof trig.sql === "string" &&
            (/\bturns_fts\b/i.test(trig.sql) || /\binvocations_fts\b/i.test(trig.sql))
          ) {
            const safeName = trig.name.replace(/"/g, '""');
            this.db.exec(`DROP TRIGGER IF EXISTS "${safeName}"`);
          }
        }

        this.db.exec(`
          DROP TRIGGER IF EXISTS turns_fts_ai;
          DROP TRIGGER IF EXISTS turns_fts_ad;
          DROP TRIGGER IF EXISTS turns_fts_au;
          DROP TRIGGER IF EXISTS invocations_fts_ai;
          DROP TRIGGER IF EXISTS invocations_fts_ad;
          DROP TRIGGER IF EXISTS invocations_fts_au;
          DROP TABLE IF EXISTS turns_fts;
          DROP TABLE IF EXISTS invocations_fts;
          ${FTS_TABLES_DDL}
          ${FTS_TRIGGERS_DDL}
          INSERT INTO turns_fts(turns_fts) VALUES('rebuild');
          INSERT INTO invocations_fts(invocations_fts) VALUES('rebuild');
        `);
        this.db.exec("COMMIT");
        return true;
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    this.db.exec(FTS_TRIGGERS_DDL);
    return false;
  }

  private measureDbBytes(checkpointFirst: boolean): number {
    if (this.dbPath !== ":memory:") {
      if (checkpointFirst) {
        try {
          this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
        } catch {
          // Ignore checkpoint contention; statSync still reads main DB size.
        }
      }
      try {
        return statSync(this.dbPath).size;
      } catch {
        // Fallback to page_count * page_size if file stat fails.
      }
    }
    const countRow = this.db.prepare(`PRAGMA page_count`).get() as
      | { page_count?: number }
      | undefined;
    const sizeRow = this.db.prepare(`PRAGMA page_size`).get() as
      | { page_size?: number }
      | undefined;
    return Number(countRow?.page_count ?? 0) * Number(sizeRow?.page_size ?? 4096);
  }

  private migrateTraceSchema(): void {
    const sessionCols = this.db
      .prepare(`PRAGMA table_info(sessions)`)
      .all() as Array<{ name: string }>;
    const sessionColNames = new Set(sessionCols.map((c) => c.name));
    if (!sessionColNames.has("parent_session_id")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN parent_session_id TEXT`);
    }
    if (!sessionColNames.has("subagent_type")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN subagent_type TEXT`);
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)`,
    );

    const invCols = this.db
      .prepare(`PRAGMA table_info(tool_invocations)`)
      .all() as Array<{ name: string }>;
    const invColNames = new Set(invCols.map((c) => c.name));
    if (!invColNames.has("result_bytes")) {
      this.db.exec(`ALTER TABLE tool_invocations ADD COLUMN result_bytes INTEGER`);
    }

    const assetCols = this.db
      .prepare(`PRAGMA table_info(assets)`)
      .all() as Array<{ name: string }>;
    const assetColNames = new Set(assetCols.map((c) => c.name));
    const assetMissingCols: Array<[string, string]> = [
      ["signal_fingerprint", "TEXT"],
      ["ai_review_json", "TEXT"],
      ["ai_reviewed_at", "INTEGER"],
      ["source_digest", "TEXT"],
      ["final_content", "TEXT"],
      ["dismiss_reason", "TEXT"],
    ];
    for (const [col, colType] of assetMissingCols) {
      if (!assetColNames.has(col)) {
        this.db.exec(`ALTER TABLE assets ADD COLUMN ${col} ${colType}`);
      }
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_assets_signal_fp ON assets(signal_fingerprint, status)`,
    );
  }

  private migrateInteractionVerdictsSchema(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(interaction_verdicts)`)
      .all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    if (!names.has("tier")) {
      this.db.exec(
        `ALTER TABLE interaction_verdicts ADD COLUMN tier TEXT NOT NULL DEFAULT 'repo_rule'`,
      );
    }
    if (!names.has("feature_key")) {
      this.db.exec(
        `ALTER TABLE interaction_verdicts ADD COLUMN feature_key TEXT`,
      );
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_iv_tier ON interaction_verdicts(tier, project_key)`,
    );
  }

  close(): void {
    this.db.close();
  }

  resetTraceData(): void {
    this.db.exec(`
      BEGIN IMMEDIATE;
      DELETE FROM tool_invocations;
      DELETE FROM turns;
      DELETE FROM sessions;
      DELETE FROM subagent_runs;
      DELETE FROM ingest_cursors;
      DELETE FROM signals WHERE status = 'raw' AND llm_verdict_json IS NULL;
      INSERT INTO turns_fts(turns_fts) VALUES('rebuild');
      INSERT INTO invocations_fts(invocations_fts) VALUES('rebuild');
      COMMIT;
    `);
  }

  compactStorage(options: TraceStorageCompactOptions = {}): TraceStorageCompactResult {
    const retainDays = options.retainDays ?? DEFAULT_RETAIN_DAYS;
    const shouldPrune = options.prune !== false && retainDays > 0;
    const shouldDedup = options.deduplicateLegacy !== false;
    const shouldVacuum = options.vacuum !== false;
    const nowMs = options.nowMs ?? Date.now();

    const beforeBytes = this.measureDbBytes(true);
    const migratedNow = this.migrateExternalContentFts();
    const migratedFts = this.migratedFtsOnOpen || migratedNow;
    this.migratedFtsOnOpen = false;

    let dedupedExecArgs = 0;
    let trimmedMutateArgs = 0;
    let trimmedTurns = 0;
    let prunedSessions = 0;
    let prunedTurns = 0;
    let prunedInvocations = 0;
    let prunedSignals = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (shouldPrune) {
        const cutoffMs = nowMs - retainDays * MS_PER_DAY;
        const turnCountRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM turns
             WHERE session_id IN (SELECT session_id FROM sessions WHERE last_active_at < ?)`,
          )
          .get(cutoffMs) as { cnt?: number } | undefined;
        const invCountRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM tool_invocations
             WHERE session_id IN (SELECT session_id FROM sessions WHERE last_active_at < ?)`,
          )
          .get(cutoffMs) as { cnt?: number } | undefined;
        prunedTurns = Number(turnCountRow?.cnt ?? 0);
        prunedInvocations = Number(invCountRow?.cnt ?? 0);

        const sessRes = this.db
          .prepare(`DELETE FROM sessions WHERE last_active_at < ?`)
          .run(cutoffMs);
        prunedSessions = Number(sessRes.changes ?? 0);

        const sigRes = this.db
          .prepare(`DELETE FROM signals WHERE status = 'raw' AND detected_at < ?`)
          .run(cutoffMs);
        prunedSignals = Number(sigRes.changes ?? 0);

        this.db
          .prepare(`DELETE FROM ingest_cursors WHERE mtime_ms < ?`)
          .run(cutoffMs);

        const existingTables = new Set(
          (
            this.db
              .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
              .all() as Array<{ name: string }>
          ).map((r) => r.name),
        );
        for (const table of [
          "policy_hits",
          "immune_traces",
          "live_correction_events",
          "subagent_runs",
        ]) {
          if (existingTables.has(table)) {
            this.db.prepare(`DELETE FROM ${table} WHERE timestamp < ?`).run(cutoffMs);
          }
        }
      }

      if (shouldDedup) {
        const execRes = this.db
          .prepare(
            `UPDATE tool_invocations
             SET args_json = NULL
             WHERE action_kind = 'exec'
               AND raw_command IS NOT NULL
               AND raw_command != ''
               AND args_json IS NOT NULL`,
          )
          .run();
        dedupedExecArgs = Number(execRes.changes ?? 0);

        const bulkMutateRes = this.db
          .prepare(
            `UPDATE tool_invocations
             SET args_json = NULL
             WHERE action_kind = 'file_mutate'
               AND args_json IS NOT NULL
               AND length(args_json) > 512
               AND primary_target IS NOT NULL
               AND instr(args_json, '"edits"') = 0
               AND instr(args_json, '*** ') = 0`,
          )
          .run();
        trimmedMutateArgs += Number(bulkMutateRes.changes ?? 0);

        const selectMutateBatch = this.db.prepare(
          `SELECT rowid, raw_tool_name, primary_target, args_json
           FROM tool_invocations
           WHERE rowid > ?
             AND action_kind = 'file_mutate'
             AND args_json IS NOT NULL
             AND length(args_json) > 512
           ORDER BY rowid ASC
           LIMIT ${COMPACT_BATCH_SIZE}`,
        );
        const updateMutateArgs = this.db.prepare(
          `UPDATE tool_invocations SET args_json = ? WHERE rowid = ?`,
        );

        let lastMutateRowId = 0;
        while (true) {
          const rows = selectMutateBatch.all(lastMutateRowId) as Array<{
            rowid: number;
            raw_tool_name: string;
            primary_target: string | null;
            args_json: string;
          }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            lastMutateRowId = Number(row.rowid);
            const nextVal = compactLegacyMutateArgs(
              row.raw_tool_name,
              row.primary_target,
              row.args_json,
            );
            if (nextVal !== row.args_json) {
              updateMutateArgs.run(nextVal, row.rowid);
              trimmedMutateArgs++;
            }
          }
          if (rows.length < COMPACT_BATCH_SIZE) break;
        }

        const selectTurnBatch = this.db.prepare(
          `SELECT rowid, text_content
           FROM turns
           WHERE rowid > ?
             AND text_content IS NOT NULL
             AND length(text_content) > ${MAX_TURN_TEXT_CHARS}
           ORDER BY rowid ASC
           LIMIT ${COMPACT_BATCH_SIZE}`,
        );
        const updateTurnText = this.db.prepare(
          `UPDATE turns SET text_content = ? WHERE rowid = ?`,
        );

        let lastTurnRowId = 0;
        while (true) {
          const rows = selectTurnBatch.all(lastTurnRowId) as Array<{
            rowid: number;
            text_content: string;
          }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            lastTurnRowId = Number(row.rowid);
            const nextText = capTurnTextForStorage(row.text_content);
            if (nextText !== null && nextText !== row.text_content) {
              updateTurnText.run(nextText, row.rowid);
              trimmedTurns++;
            }
          }
          if (rows.length < COMPACT_BATCH_SIZE) break;
        }
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    let vacuumed = false;
    if (shouldVacuum) {
      const autoVacRow = this.db.prepare(`PRAGMA auto_vacuum`).get() as
        | { auto_vacuum?: number }
        | undefined;
      const autoVacMode = Number(autoVacRow?.auto_vacuum ?? 0);
      const pageCountRow = this.db.prepare(`PRAGMA page_count`).get() as
        | { page_count?: number }
        | undefined;
      const freelistCountRow = this.db.prepare(`PRAGMA freelist_count`).get() as
        | { freelist_count?: number }
        | undefined;
      const pageSizeRow = this.db.prepare(`PRAGMA page_size`).get() as
        | { page_size?: number }
        | undefined;
      const pageCount = Math.max(1, Number(pageCountRow?.page_count ?? 0));
      const freelistCount = Math.max(0, Number(freelistCountRow?.freelist_count ?? 0));
      const pageSize = Math.max(512, Number(pageSizeRow?.page_size ?? 4096));
      const freelistRatio = freelistCount / pageCount;
      const freelistBytes = freelistCount * pageSize;

      const needsFullVacuum =
        autoVacMode !== 2 ||
        (freelistRatio >= 0.2 && freelistBytes >= 16 * 1024 * 1024);

      if (needsFullVacuum) {
        if (autoVacMode !== 2) {
          this.db.exec(`PRAGMA auto_vacuum = INCREMENTAL;`);
        }
        this.db.exec(`VACUUM;`);
      } else {
        this.db.exec(`PRAGMA incremental_vacuum;`);
      }
      if (this.dbPath !== ":memory:") {
        try {
          this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
        } catch {
          // Ignore checkpoint error if WAL is already truncated.
        }
      }
      vacuumed = true;
    }

    const afterBytes = this.measureDbBytes(false);
    return {
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      migratedFts,
      dedupedExecArgs,
      trimmedMutateArgs,
      trimmedTurns,
      prunedSessions,
      prunedTurns,
      prunedInvocations,
      prunedSignals,
      vacuumed,
    };
  }

  getCursor(filePath: string): IngestCursor | null {
    const row = this.db
      .prepare(
        `SELECT file_path, agent, file_size, mtime_ms, byte_offset, last_synced_at
         FROM ingest_cursors WHERE file_path = ?`,
      )
      .get(filePath) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      filePath: String(row.file_path),
      agent: row.agent as AgentKind,
      fileSize: Number(row.file_size),
      mtimeMs: Number(row.mtime_ms),
      byteOffset: Number(row.byte_offset),
      lastSyncedAt: Number(row.last_synced_at),
    };
  }

  getResumeContext(filePath: string): ResumeContext | null {
    const sRow = this.db
      .prepare(
        `SELECT session_id, cwd, project_key FROM sessions WHERE file_path = ? LIMIT 1`,
      )
      .get(filePath) as Record<string, unknown> | undefined;
    if (!sRow) return null;
    const sessionId = String(sRow.session_id);

    const tAgg = this.db
      .prepare(`SELECT COALESCE(MAX(seq), -1) AS max_seq FROM turns WHERE session_id = ?`)
      .get(sessionId) as Record<string, unknown>;
    const iAgg = this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), -1) AS max_seq FROM tool_invocations WHERE session_id = ?`,
      )
      .get(sessionId) as Record<string, unknown>;
    const lastModelRow = this.db
      .prepare(
        `SELECT model, provider FROM turns WHERE session_id = ? AND model IS NOT NULL ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;

    return {
      sessionId,
      nextTurnSeq: Number(tAgg.max_seq) + 1,
      nextInvocationSeq: Number(iAgg.max_seq) + 1,
      cwd: sRow.cwd != null ? String(sRow.cwd) : undefined,
      projectKey: sRow.project_key != null ? String(sRow.project_key) : undefined,
      lastModel: lastModelRow?.model != null ? String(lastModelRow.model) : undefined,
      lastProvider:
        lastModelRow?.provider != null ? String(lastModelRow.provider) : undefined,
    };
  }

  commitFileBatch(cursor: IngestCursor, batch: ParsedTraceBatch): void {
    const s = batch.session;
    const now = cursor.lastSyncedAt;

    const isSubagentMetaOnly =
      batch.turns.length === 0 &&
      batch.invocations.length === 0 &&
      batch.pendingResults.length === 0 &&
      ((batch.subagentRuns?.length ?? 0) > 0 || s.filePath.endsWith("_meta.json"));

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!isSubagentMetaOnly) {
        // 1. Upsert session row (preserve existing fields on incremental append)
        const startedAt = s.startedAt ?? now;
        const lastActiveAt = s.lastActiveAt ?? startedAt;
        const costDelta = s.costUsd ?? null;

        this.db
          .prepare(
            `INSERT INTO sessions (
               session_id, agent, file_path, cwd, project_key, git_branch, title,
               parent_session_id, subagent_type,
               started_at, last_active_at, turn_count,
               burn_input, burn_output, burn_reasoning, cache_read, cache_write, cost_usd
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, ?)
             ON CONFLICT(session_id) DO UPDATE SET
               file_path = excluded.file_path,
               cwd = COALESCE(excluded.cwd, sessions.cwd),
               project_key = COALESCE(excluded.project_key, sessions.project_key),
               git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
               title = COALESCE(sessions.title, excluded.title),
               parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
               subagent_type = COALESCE(excluded.subagent_type, sessions.subagent_type),
               started_at = CASE WHEN excluded.started_at > 0 AND excluded.started_at < sessions.started_at THEN excluded.started_at ELSE sessions.started_at END,
               last_active_at = MAX(sessions.last_active_at, excluded.last_active_at),
               cost_usd = CASE
                 WHEN excluded.cost_usd IS NULL THEN sessions.cost_usd
                 ELSE COALESCE(sessions.cost_usd, 0) + excluded.cost_usd
               END`,
          )
          .run(
            s.sessionId,
            s.agent,
            s.filePath,
            s.cwd ?? null,
            s.projectKey ?? null,
            s.gitBranch ?? null,
            s.title ?? null,
            s.parentSessionId ?? null,
            s.subagentType ?? null,
            startedAt,
            lastActiveAt,
            costDelta,
          );

        // 2. Upsert turns (external-content turns_fts maintained by AFTER INSERT/UPDATE triggers)
        const upsertTurn = this.db.prepare(
          `INSERT INTO turns (
             turn_id, session_id, seq, role, timestamp, model, provider,
             text_content, stop_reason, burn_input, burn_output, burn_reasoning,
             cache_read, cache_write, raw_byte_offset
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(turn_id) DO UPDATE SET
             seq = excluded.seq,
             role = excluded.role,
             timestamp = excluded.timestamp,
             model = COALESCE(excluded.model, turns.model),
             provider = COALESCE(excluded.provider, turns.provider),
             text_content = COALESCE(excluded.text_content, turns.text_content),
             stop_reason = COALESCE(excluded.stop_reason, turns.stop_reason),
             burn_input = excluded.burn_input,
             burn_output = excluded.burn_output,
             burn_reasoning = excluded.burn_reasoning,
             cache_read = excluded.cache_read,
             cache_write = excluded.cache_write,
             raw_byte_offset = COALESCE(excluded.raw_byte_offset, turns.raw_byte_offset)`,
        );

        for (const t of batch.turns) {
          const tok = t.tokens ?? emptyTokenAmount();
          upsertTurn.run(
            t.turnId,
            t.sessionId,
            t.seq,
            t.role,
            t.timestamp,
            t.model ?? null,
            t.provider ?? null,
            capTurnTextForStorage(t.textContent),
            t.stopReason ?? null,
            tok.burn.input,
            tok.burn.output,
            tok.burn.reasoning ?? 0,
            tok.cache.read,
            tok.cache.write,
            t.rawByteOffset ?? null,
          );
        }

        // 3. Upsert tool_invocations (external-content invocations_fts maintained by triggers)
        const upsertInv = this.db.prepare(
          `INSERT INTO tool_invocations (
             invocation_id, session_id, turn_id, seq, timestamp,
             tool_name, raw_tool_name, action_kind, raw_command, cmd_skeleton,
             primary_target, args_json, is_error, exit_code,
             error_fingerprint, error_snippet, duration_ms, result_bytes
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(invocation_id) DO UPDATE SET
             is_error = CASE WHEN excluded.is_error != -1 THEN excluded.is_error ELSE tool_invocations.is_error END,
             exit_code = COALESCE(excluded.exit_code, tool_invocations.exit_code),
             error_fingerprint = COALESCE(excluded.error_fingerprint, tool_invocations.error_fingerprint),
             error_snippet = COALESCE(excluded.error_snippet, tool_invocations.error_snippet),
             duration_ms = COALESCE(excluded.duration_ms, tool_invocations.duration_ms),
             result_bytes = COALESCE(excluded.result_bytes, tool_invocations.result_bytes)`,
        );

        for (const inv of batch.invocations) {
          upsertInv.run(
            inv.invocationId,
            inv.sessionId,
            inv.turnId,
            inv.seq,
            inv.timestamp,
            inv.toolName,
            inv.rawToolName,
            inv.actionKind,
            inv.rawCommand ?? null,
            inv.cmdSkeleton ?? null,
            inv.primaryTarget ?? null,
            inv.argsJson ?? null,
            inv.isError,
            inv.exitCode ?? null,
            inv.errorFingerprint ?? null,
            inv.errorSnippet ?? null,
            inv.durationMs ?? null,
            inv.resultBytes ?? null,
          );
        }

        // 4. Close any cross-batch tool results (invocations_fts_au trigger handles FTS update)
        if (batch.pendingResults.length > 0) {
          const selectInv = this.db.prepare(
            `SELECT invocation_id, tool_name, cmd_skeleton, timestamp
             FROM tool_invocations WHERE invocation_id = ?`,
          );
          const updateInv = this.db.prepare(
            `UPDATE tool_invocations
             SET is_error = ?, exit_code = ?, error_fingerprint = ?, error_snippet = ?, duration_ms = ?,
                 result_bytes = COALESCE(?, result_bytes)
             WHERE invocation_id = ?`,
          );

          for (const res of batch.pendingResults) {
            const invId = `${res.sessionId}:${res.toolCallId}`;
            const existing = selectInv.get(invId) as Record<string, unknown> | undefined;
            if (!existing) continue;
            const isErrorNum = res.isError ? 1 : 0;
            const errFp =
              res.isError && res.errorSnippet
                ? toErrorFingerprint(
                    String(existing.tool_name),
                    String(existing.cmd_skeleton ?? ""),
                    res.errorSnippet,
                  )
                : null;
            const durationMs =
              res.durationMs ??
              Math.max(0, res.timestamp - Number(existing.timestamp));

            updateInv.run(
              isErrorNum,
              res.exitCode ?? null,
              errFp || null,
              res.errorSnippet ?? null,
              durationMs,
              res.resultBytes ?? null,
              invId,
            );
          }
        }

        // 5. Recompute session aggregate totals from turns for exact idempotency
        this.db
          .prepare(
            `UPDATE sessions SET
               turn_count = (SELECT COUNT(*) FROM turns WHERE session_id = sessions.session_id),
               burn_input = COALESCE((SELECT SUM(burn_input) FROM turns WHERE session_id = sessions.session_id), 0),
               burn_output = COALESCE((SELECT SUM(burn_output) FROM turns WHERE session_id = sessions.session_id), 0),
               burn_reasoning = COALESCE((SELECT SUM(burn_reasoning) FROM turns WHERE session_id = sessions.session_id), 0),
               cache_read = COALESCE((SELECT SUM(cache_read) FROM turns WHERE session_id = sessions.session_id), 0),
               cache_write = COALESCE((SELECT SUM(cache_write) FROM turns WHERE session_id = sessions.session_id), 0)
             WHERE session_id = ?`,
          )
          .run(s.sessionId);
      }

      // 5b. Upsert standalone subagent runs if present in batch
      if (batch.subagentRuns && batch.subagentRuns.length > 0) {
        this.writeSubagentRuns(batch.subagentRuns);
      }

      // 6. Save ingest cursor
      this.db
        .prepare(
          `INSERT INTO ingest_cursors (
             file_path, agent, file_size, mtime_ms, byte_offset, last_synced_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(file_path) DO UPDATE SET
             agent = excluded.agent,
             file_size = excluded.file_size,
             mtime_ms = excluded.mtime_ms,
             byte_offset = excluded.byte_offset,
             last_synced_at = excluded.last_synced_at`,
        )
        .run(
          cursor.filePath,
          cursor.agent,
          cursor.fileSize,
          cursor.mtimeMs,
          cursor.byteOffset,
          cursor.lastSyncedAt,
        );

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  search(query: SearchQuery): SearchHit[] {
    const ftsQuery = sanitizeFtsQuery(query.query);
    if (!ftsQuery) return [];
    const limit = query.limit ?? 20;

    const invConds: string[] = ["invocations_fts MATCH ?"];
    const invParams: (string | number)[] = [ftsQuery];
    if (query.status === "ok") invConds.push("i.is_error = 0");
    else if (query.status === "err") invConds.push("i.is_error = 1");
    if (query.agent) {
      invConds.push("s.agent = ?");
      invParams.push(query.agent);
    }
    if (query.projectKey) {
      invConds.push("s.project_key = ?");
      invParams.push(query.projectKey);
    }
    invParams.push(limit);

    const invRows = this.db
      .prepare(
        `SELECT i.invocation_id, i.session_id, s.agent, s.project_key, i.timestamp,
                i.tool_name, i.action_kind, i.raw_command, i.cmd_skeleton,
                i.primary_target, i.is_error, i.error_fingerprint, i.error_snippet
         FROM invocations_fts f
         JOIN tool_invocations i ON i.rowid = f.rowid
         JOIN sessions s ON s.session_id = i.session_id
         WHERE ${invConds.join(" AND ")}
         ORDER BY i.timestamp DESC
         LIMIT ?`,
      )
      .all(...invParams) as Record<string, unknown>[];

    const hits: SearchHit[] = invRows.map((r) => ({
      kind: "invocation",
      id: String(r.invocation_id),
      sessionId: String(r.session_id),
      agent: r.agent as AgentKind,
      projectKey: r.project_key != null ? String(r.project_key) : undefined,
      timestamp: Number(r.timestamp),
      toolName: String(r.tool_name),
      actionKind: r.action_kind as ActionKind,
      rawCommand: r.raw_command != null ? String(r.raw_command) : undefined,
      cmdSkeleton: r.cmd_skeleton != null ? String(r.cmd_skeleton) : undefined,
      primaryTarget: r.primary_target != null ? String(r.primary_target) : undefined,
      isError: Number(r.is_error),
      errorFingerprint:
        r.error_fingerprint != null ? String(r.error_fingerprint) : undefined,
      errorSnippet: r.error_snippet != null ? String(r.error_snippet) : undefined,
    }));

    // Include turn FTS matches only when status is not filtered to ok/err
    if (!query.status || query.status === "all") {
      const turnConds: string[] = ["turns_fts MATCH ?"];
      const turnParams: (string | number)[] = [ftsQuery];
      if (query.agent) {
        turnConds.push("s.agent = ?");
        turnParams.push(query.agent);
      }
      if (query.projectKey) {
        turnConds.push("s.project_key = ?");
        turnParams.push(query.projectKey);
      }
      turnParams.push(limit);

      const turnRows = this.db
        .prepare(
          `SELECT t.turn_id, t.session_id, s.agent, s.project_key, t.timestamp,
                  t.role, t.text_content
           FROM turns_fts f
           JOIN turns t ON t.rowid = f.rowid
           JOIN sessions s ON s.session_id = t.session_id
           WHERE ${turnConds.join(" AND ")}
           ORDER BY t.timestamp DESC
           LIMIT ?`,
        )
        .all(...turnParams) as Record<string, unknown>[];

      for (const r of turnRows) {
        hits.push({
          kind: "turn",
          id: String(r.turn_id),
          sessionId: String(r.session_id),
          agent: r.agent as AgentKind,
          projectKey: r.project_key != null ? String(r.project_key) : undefined,
          timestamp: Number(r.timestamp),
          role: String(r.role),
          textContent: r.text_content != null ? String(r.text_content) : undefined,
        });
      }
    }

    hits.sort((a, b) => b.timestamp - a.timestamp);
    return hits.slice(0, limit);
  }

  getStats(
    sinceMs?: number,
    days: number | null = 30,
    options: { rawErrors?: boolean } = {},
  ): StatsReport {
    const rawErrors = options.rawErrors ?? false;
    const hasSince = sinceMs != null;
    const sessWhere = hasSince ? "WHERE last_active_at >= ?" : "";
    const sessParams = hasSince ? [sinceMs] : [];

    const agentRows = this.db
      .prepare(
        `SELECT s.agent,
                COUNT(DISTINCT s.session_id) AS sessions,
                COALESCE(SUM(s.turn_count), 0) AS turns,
                COALESCE(SUM(s.burn_input), 0) AS burn_input,
                COALESCE(SUM(s.burn_output), 0) AS burn_output,
                COALESCE(SUM(s.burn_reasoning), 0) AS burn_reasoning,
                COALESCE(SUM(s.cache_read), 0) AS cache_read,
                COALESCE(SUM(s.cache_write), 0) AS cache_write,
                COALESCE(SUM(COALESCE(s.cost_usd, 0)), 0) AS cost_usd
         FROM sessions s
         ${sessWhere}
         GROUP BY s.agent
         ORDER BY burn_input + burn_output DESC`,
      )
      .all(...sessParams) as Record<string, unknown>[];

    const invCountWhere = hasSince ? "WHERE s.last_active_at >= ?" : "";
    const invCountRows = this.db
      .prepare(
        `SELECT s.agent,
                COUNT(i.invocation_id) AS invocations,
                COALESCE(SUM(CASE WHEN i.is_error = 1 THEN 1 ELSE 0 END), 0) AS errors
         FROM sessions s
         LEFT JOIN tool_invocations i ON i.session_id = s.session_id
         ${invCountWhere}
         GROUP BY s.agent`,
      )
      .all(...sessParams) as Record<string, unknown>[];

    const invByAgent = new Map(
      invCountRows.map((r) => [
        String(r.agent),
        { invocations: Number(r.invocations ?? 0), errors: Number(r.errors ?? 0) },
      ]),
    );

    const agents: AgentStatsRow[] = agentRows.map((r) => {
      const agent = r.agent as AgentKind;
      const ic = invByAgent.get(agent) ?? { invocations: 0, errors: 0 };
      return {
        agent,
        sessions: Number(r.sessions ?? 0),
        turns: Number(r.turns ?? 0),
        invocations: ic.invocations,
        errors: ic.errors,
        burnInput: Number(r.burn_input ?? 0),
        burnOutput: Number(r.burn_output ?? 0),
        burnReasoning: Number(r.burn_reasoning ?? 0),
        cacheRead: Number(r.cache_read ?? 0),
        cacheWrite: Number(r.cache_write ?? 0),
        costUsd: Number(r.cost_usd ?? 0),
      };
    });

    const totals = agents.reduce(
      (acc, a) => ({
        sessions: acc.sessions + a.sessions,
        turns: acc.turns + a.turns,
        invocations: acc.invocations + a.invocations,
        errors: acc.errors + a.errors,
        burnInput: acc.burnInput + a.burnInput,
        burnOutput: acc.burnOutput + a.burnOutput,
        burnReasoning: acc.burnReasoning + a.burnReasoning,
        cacheRead: acc.cacheRead + a.cacheRead,
        cacheWrite: acc.cacheWrite + a.cacheWrite,
        costUsd: acc.costUsd + a.costUsd,
      }),
      {
        sessions: 0,
        turns: 0,
        invocations: 0,
        errors: 0,
        burnInput: 0,
        burnOutput: 0,
        burnReasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
      },
    );

    const projRows = this.db
      .prepare(
        `SELECT COALESCE(s.project_key, '(unknown)') AS project_key,
                COUNT(DISTINCT s.session_id) AS sessions,
                COUNT(i.invocation_id) AS invocations,
                COALESCE(SUM(s.burn_input + s.burn_output), 0) AS burn_tokens
         FROM (
           SELECT session_id, project_key, burn_input, burn_output, last_active_at
           FROM sessions ${sessWhere}
         ) s
         LEFT JOIN tool_invocations i ON i.session_id = s.session_id
         GROUP BY project_key
         ORDER BY sessions DESC, burn_tokens DESC
         LIMIT 10`,
      )
      .all(...sessParams) as Record<string, unknown>[];

    // Note: joining tool_invocations multiplies session burn_tokens if summed after join; fix with subquery!
    const projRowsExact = this.db
      .prepare(
        `SELECT COALESCE(s.project_key, '(unknown)') AS project_key,
                COUNT(*) AS sessions,
                COALESCE(SUM(s.burn_input + s.burn_output), 0) AS burn_tokens,
                COALESCE(SUM(COALESCE(ic.cnt, 0)), 0) AS invocations
         FROM sessions s
         LEFT JOIN (
           SELECT session_id, COUNT(*) AS cnt FROM tool_invocations GROUP BY session_id
         ) ic ON ic.session_id = s.session_id
         ${sessWhere}
         GROUP BY project_key
         ORDER BY burn_tokens DESC, sessions DESC
         LIMIT 10`,
      )
      .all(...sessParams) as Record<string, unknown>[];
    void projRows;

    const invWhere = hasSince ? "WHERE i.timestamp >= ?" : "";
    const toolRows = this.db
      .prepare(
        `SELECT i.tool_name, i.action_kind,
                COUNT(*) AS calls,
                COALESCE(SUM(CASE WHEN i.is_error = 1 THEN 1 ELSE 0 END), 0) AS errors
         FROM tool_invocations i
         ${invWhere}
         GROUP BY i.tool_name, i.action_kind
         ORDER BY calls DESC
         LIMIT 12`,
      )
      .all(...sessParams) as Record<string, unknown>[];

    const errWhere = hasSince
      ? "WHERE i.is_error = 1 AND i.error_fingerprint IS NOT NULL AND i.timestamp >= ?"
      : "WHERE i.is_error = 1 AND i.error_fingerprint IS NOT NULL";
    const errRows = this.db
      .prepare(
        `SELECT i.error_fingerprint,
                MAX(i.tool_name) AS tool_name,
                MAX(i.action_kind) AS action_kind,
                COUNT(*) AS cnt,
                MAX(i.error_snippet) AS sample_snippet,
                MAX(i.cmd_skeleton) AS sample_skeleton,
                MAX(i.raw_command) AS sample_command
         FROM tool_invocations i
         ${errWhere}
         GROUP BY i.error_fingerprint
         ORDER BY cnt DESC
         LIMIT 200`,
      )
      .all(...sessParams) as Record<string, unknown>[];

    let suppressedErrorGroups = 0;
    let suppressedErrorHits = 0;
    const filteredErrors: TopErrorRow[] = [];

    for (const r of errRows) {
      const toolName = String(r.tool_name ?? "unknown");
      const actionKind = (r.action_kind ?? "other") as ActionKind;
      const cnt = Number(r.cnt ?? 0);
      const sampleSnippet =
        r.sample_snippet != null ? String(r.sample_snippet) : undefined;
      const sampleSkeleton =
        r.sample_skeleton != null ? String(r.sample_skeleton) : undefined;
      const sampleCommand =
        r.sample_command != null ? String(r.sample_command) : undefined;

      if (
        !rawErrors &&
        isTransientAgentSlip(
          toolName,
          sampleCommand ?? sampleSkeleton,
          sampleSnippet,
          actionKind,
        )
      ) {
        suppressedErrorGroups++;
        suppressedErrorHits += cnt;
        continue;
      }

      if (filteredErrors.length < 10) {
        filteredErrors.push({
          errorFingerprint: String(r.error_fingerprint),
          toolName,
          actionKind,
          count: cnt,
          sampleSnippet,
          sampleSkeleton,
        });
      }
    }

    return {
      days,
      sinceMs: sinceMs ?? null,
      agents,
      totals,
      topProjects: projRowsExact.map((r) => ({
        projectKey: String(r.project_key),
        sessions: Number(r.sessions ?? 0),
        invocations: Number(r.invocations ?? 0),
        burnTokens: Number(r.burn_tokens ?? 0),
      })),
      topTools: toolRows.map((r) => ({
        toolName: String(r.tool_name),
        actionKind: r.action_kind as ActionKind,
        calls: Number(r.calls ?? 0),
        errors: Number(r.errors ?? 0),
      })),
      topErrors: filteredErrors,
      rawErrors,
      suppressedErrorGroups,
      suppressedErrorHits,
    };
  }

  listSessionsWithData(options: { projectKey?: string; sinceMs?: number } = {}): Array<{
    session: TraceSession;
    turns: TraceTurn[];
    invocations: ToolInvocation[];
  }> {
    const conds: string[] = [];
    const params: (string | number)[] = [];
    if (options.projectKey) {
      conds.push("project_key = ?");
      params.push(options.projectKey);
    }
    if (options.sinceMs != null) {
      conds.push("last_active_at >= ?");
      params.push(options.sinceMs);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const sessionRows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY last_active_at DESC`)
      .all(...params) as Record<string, unknown>[];

    if (sessionRows.length === 0) return [];

    const sessions = sessionRows.map(rowToSession);
    const selectTurns = this.db.prepare(
      `SELECT * FROM turns WHERE session_id = ? ORDER BY seq ASC`,
    );
    const selectInvs = this.db.prepare(
      `SELECT * FROM tool_invocations WHERE session_id = ? ORDER BY seq ASC`,
    );

    return sessions.map((session) => ({
      session,
      turns: (selectTurns.all(session.sessionId) as Record<string, unknown>[]).map(
        rowToTurn,
      ),
      invocations: (selectInvs.all(session.sessionId) as Record<string, unknown>[]).map(
        rowToInvocation,
      ),
    }));
  }

  private writeSubagentRuns(runs: readonly SubagentRun[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO subagent_runs (
         run_id, parent_session_id, agent, model,
         burn_input, burn_output, burn_reasoning, cache_read, cache_write,
         cost_usd, turns, exit_code, timestamp
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         parent_session_id = excluded.parent_session_id,
         agent = excluded.agent,
         model = excluded.model,
         burn_input = excluded.burn_input,
         burn_output = excluded.burn_output,
         burn_reasoning = excluded.burn_reasoning,
         cache_read = excluded.cache_read,
         cache_write = excluded.cache_write,
         cost_usd = excluded.cost_usd,
         turns = excluded.turns,
         exit_code = excluded.exit_code,
         timestamp = excluded.timestamp`,
    );
    for (const r of runs) {
      const tok = r.tokens ?? emptyTokenAmount();
      stmt.run(
        r.runId,
        r.parentSessionId,
        r.agent,
        r.model,
        tok.burn.input,
        tok.burn.output,
        tok.burn.reasoning ?? 0,
        tok.cache.read,
        tok.cache.write,
        r.cost ?? null,
        r.turns,
        r.exitCode,
        r.timestamp,
      );
    }
  }

  upsertSubagentRuns(runs: readonly SubagentRun[]): void {
    if (runs.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.writeSubagentRuns(runs);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listSubagentRuns(
    options: { sinceMs?: number; parentSessionId?: string } = {},
  ): SubagentRun[] {
    const conds: string[] = [];
    const params: (string | number)[] = [];
    if (options.sinceMs != null) {
      conds.push("timestamp >= ?");
      params.push(options.sinceMs);
    }
    if (options.parentSessionId) {
      conds.push("parent_session_id = ?");
      params.push(options.parentSessionId);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM subagent_runs ${where} ORDER BY timestamp DESC, run_id ASC`,
        )
        .all(...params) as Record<string, unknown>[];
      return rows.map(rowToSubagentRun);
    } catch (err) {
      if (err instanceof Error && /no such table/i.test(err.message)) {
        return [];
      }
      throw err;
    }
  }

  replaceRawSignals(signals: readonly Signal[], projectKey?: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (projectKey) {
        this.db
          .prepare(
            `DELETE FROM signals WHERE status = 'raw' AND llm_verdict_json IS NULL AND project_key = ?`,
          )
          .run(projectKey);
      } else {
        this.db
          .prepare(
            `DELETE FROM signals WHERE status = 'raw' AND llm_verdict_json IS NULL`,
          )
          .run();
      }
      if (signals.length > 0) {
        const stmt = this.db.prepare(
          `INSERT INTO signals (
             signal_id, signal_type, project_key, fingerprint, session_id,
             detected_at, confidence, evidence_ids_json, payload_json, llm_verdict_json, status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(signal_id) DO UPDATE SET
             project_key = excluded.project_key,
             detected_at = excluded.detected_at,
             confidence = excluded.confidence,
             evidence_ids_json = excluded.evidence_ids_json,
             payload_json = excluded.payload_json,
             llm_verdict_json = COALESCE(excluded.llm_verdict_json, signals.llm_verdict_json)`,
        );
        for (const s of signals) {
          stmt.run(
            s.signalId,
            s.signalType,
            s.projectKey ?? null,
            s.fingerprint,
            s.sessionId,
            s.detectedAt,
            s.confidence,
            JSON.stringify(s.evidenceIds),
            JSON.stringify(s.payload),
            s.llmVerdict ? JSON.stringify(s.llmVerdict) : null,
            s.status,
          );
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  upsertSignals(signals: readonly Signal[]): void {
    if (signals.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO signals (
         signal_id, signal_type, project_key, fingerprint, session_id,
         detected_at, confidence, evidence_ids_json, payload_json, llm_verdict_json, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(signal_id) DO UPDATE SET
         project_key = excluded.project_key,
         detected_at = excluded.detected_at,
         confidence = excluded.confidence,
         evidence_ids_json = excluded.evidence_ids_json,
         payload_json = excluded.payload_json,
         llm_verdict_json = COALESCE(excluded.llm_verdict_json, signals.llm_verdict_json)`,
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of signals) {
        stmt.run(
          s.signalId,
          s.signalType,
          s.projectKey ?? null,
          s.fingerprint,
          s.sessionId,
          s.detectedAt,
          s.confidence,
          JSON.stringify(s.evidenceIds),
          JSON.stringify(s.payload),
          s.llmVerdict ? JSON.stringify(s.llmVerdict) : null,
          s.status,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listSignals(
    options: { projectKey?: string; signalType?: SignalType; status?: SignalStatus } = {},
  ): Signal[] {
    const conds: string[] = [];
    const params: string[] = [];
    if (options.projectKey) {
      conds.push("project_key = ?");
      params.push(options.projectKey);
    }
    if (options.signalType) {
      conds.push("signal_type = ?");
      params.push(options.signalType);
    }
    if (options.status) {
      conds.push("status = ?");
      params.push(options.status);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM signals ${where} ORDER BY detected_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToSignal);
  }

  getSignal(signalId: string): Signal | null {
    const row = this.db
      .prepare(`SELECT * FROM signals WHERE signal_id = ?`)
      .get(signalId) as Record<string, unknown> | undefined;
    return row ? rowToSignal(row) : null;
  }

  getSignalsByFingerprint(signalType: SignalType, fingerprint: string): Signal[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM signals WHERE signal_type = ? AND fingerprint = ? ORDER BY detected_at DESC`,
      )
      .all(signalType, fingerprint) as Record<string, unknown>[];
    return rows.map(rowToSignal);
  }

  getActiveAssetByFingerprint(fingerprint: string): AssetRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM assets
         WHERE (fingerprint = ? OR signal_fingerprint = ?)
           AND status IN ('active', 'violated')
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC
         LIMIT 1`,
      )
      .get(fingerprint, fingerprint) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      assetId: String(row.asset_id),
      level: row.level as AssetLevel,
      scope: row.scope as AssetScope,
      projectKey: row.project_key != null ? String(row.project_key) : null,
      title: String(row.title),
      fingerprint: String(row.fingerprint),
      signalFingerprint:
        row.signal_fingerprint != null ? String(row.signal_fingerprint) : undefined,
      targetPaths: JSON.parse(String(row.target_paths_json)) as string[],
      contentHash: String(row.content_hash),
      status: row.status as AssetStatus,
      evidenceSignalIds: JSON.parse(String(row.evidence_signal_ids)) as string[],
      violationCount: Number(row.violation_count ?? 0),
      lastHitAt: row.last_hit_at != null ? Number(row.last_hit_at) : undefined,
      createdAt: Number(row.created_at),
      adoptedAt: row.adopted_at != null ? Number(row.adopted_at) : undefined,
    };
  }

  markAssetViolated(assetId: string, violationCount: number, hitAt: number): void {
    this.db
      .prepare(
        `UPDATE assets SET status = 'violated', violation_count = ?, last_hit_at = ? WHERE asset_id = ?`,
      )
      .run(violationCount, hitAt, assetId);
  }

  upsertAsset(asset: AssetRecord): void {
    this.db
      .prepare(
        `INSERT INTO assets (
           asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint,
           target_paths_json, content_hash, status, evidence_signal_ids,
           violation_count, last_hit_at, created_at, adopted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET
           level = excluded.level,
           signal_fingerprint = COALESCE(excluded.signal_fingerprint, assets.signal_fingerprint),
           status = excluded.status,
           violation_count = excluded.violation_count,
           last_hit_at = excluded.last_hit_at,
           adopted_at = excluded.adopted_at`,
      )
      .run(
        asset.assetId,
        asset.level,
        asset.scope,
        asset.projectKey ?? null,
        asset.title,
        asset.fingerprint,
        asset.signalFingerprint ?? null,
        JSON.stringify(asset.targetPaths),
        asset.contentHash,
        asset.status,
        JSON.stringify(asset.evidenceSignalIds),
        asset.violationCount,
        asset.lastHitAt ?? null,
        asset.createdAt,
        asset.adoptedAt ?? null,
      );
  }

  getEvidenceBundle(signalId: string): EvidenceBundle | null {
    const signal = this.getSignal(signalId);
    if (!signal) return null;

    const sessionRow = this.db
      .prepare(`SELECT * FROM sessions WHERE session_id = ?`)
      .get(signal.sessionId) as Record<string, unknown> | undefined;
    const session = sessionRow ? rowToSession(sessionRow) : undefined;

    const relatedSignals = this.getSignalsByFingerprint(
      signal.signalType,
      signal.fingerprint,
    );

    const turns: TraceTurn[] = [];
    const invocations: ToolInvocation[] = [];
    const seenTurnIds = new Set<string>();
    const seenInvIds = new Set<string>();

    const getInv = this.db.prepare(
      `SELECT * FROM tool_invocations WHERE invocation_id = ?`,
    );
    const getTurn = this.db.prepare(`SELECT * FROM turns WHERE turn_id = ?`);

    for (const eid of signal.evidenceIds) {
      const invRow = getInv.get(eid) as Record<string, unknown> | undefined;
      if (invRow) {
        const inv = rowToInvocation(invRow);
        if (!seenInvIds.has(inv.invocationId)) {
          seenInvIds.add(inv.invocationId);
          invocations.push(inv);
        }
        if (!seenTurnIds.has(inv.turnId)) {
          const tRow = getTurn.get(inv.turnId) as Record<string, unknown> | undefined;
          if (tRow) {
            seenTurnIds.add(inv.turnId);
            turns.push(rowToTurn(tRow));
          }
        }
        continue;
      }
      const turnRow = getTurn.get(eid) as Record<string, unknown> | undefined;
      if (turnRow) {
        const t = rowToTurn(turnRow);
        if (!seenTurnIds.has(t.turnId)) {
          seenTurnIds.add(t.turnId);
          turns.push(t);
        }
      }
    }

    turns.sort((a, b) => a.seq - b.seq);
    invocations.sort((a, b) => a.seq - b.seq);

    return {
      signal,
      session,
      turns,
      invocations,
      relatedSignals,
      occurrenceCount: relatedSignals.length,
      distinctSessionCount: new Set(relatedSignals.map((s) => s.sessionId)).size,
    };
  }

  private rowToInteractionVerdict(r: Record<string, unknown>): InteractionVerdict {
    const scope = (r.scope === "global" ? "global" : "project") as "project" | "global";
    const rawTier = r.tier != null ? String(r.tier) : "";
    const tier: AssetTier =
      rawTier === "feature_brief" ||
      rawTier === "repo_rule" ||
      rawTier === "global_stage" ||
      rawTier === "none"
        ? rawTier
        : scope === "global"
          ? "global_stage"
          : "repo_rule";
    return {
      episodeId: String(r.episode_id),
      sessionId: String(r.session_id),
      projectKey: r.project_key != null ? String(r.project_key) : null,
      userTurnId: String(r.user_turn_id),
      promptVersion: String(r.prompt_version),
      modelId: String(r.model_id),
      tier,
      featureKey: r.feature_key != null ? String(r.feature_key) : undefined,
      category: r.category as InteractionCategory,
      scope,
      canonicalTopic: String(r.canonical_topic),
      humanSummary: String(r.human_summary),
      exportTarget: r.export_target as ExportTarget,
      draftContent: String(r.draft_content),
      confidence: Number(r.confidence ?? 0),
      evidence: JSON.parse(String(r.evidence_json)) as InteractionVerdictEvidence,
      createdAt: Number(r.created_at),
    };
  }

  getInteractionVerdicts(
    episodeIds: readonly string[],
    promptVersion: string,
  ): Map<string, InteractionVerdict> {
    const map = new Map<string, InteractionVerdict>();
    if (episodeIds.length === 0) return map;

    // Chunk IN (...) safely under SQLite param limit
    for (let i = 0; i < episodeIds.length; i += 400) {
      const slice = episodeIds.slice(i, i + 400);
      const placeholders = slice.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT * FROM interaction_verdicts
           WHERE prompt_version = ? AND episode_id IN (${placeholders})`,
        )
        .all(promptVersion, ...slice) as Record<string, unknown>[];
      for (const r of rows) {
        const v = this.rowToInteractionVerdict(r);
        map.set(v.episodeId, v);
      }
    }
    return map;
  }

  getInteractionVerdictByEpisodeId(episodeId: string): InteractionVerdict | null {
    const row = this.db
      .prepare(`SELECT * FROM interaction_verdicts WHERE episode_id = ? LIMIT 1`)
      .get(episodeId) as Record<string, unknown> | undefined;
    return row ? this.rowToInteractionVerdict(row) : null;
  }

  listAllInteractionVerdicts(
    options: { promptVersion?: string; projectKey?: string; sinceMs?: number } = {},
  ): InteractionVerdict[] {
    const conds: string[] = [];
    const params: (string | number)[] = [];
    if (options.promptVersion) {
      conds.push("prompt_version = ?");
      params.push(options.promptVersion);
    }
    if (options.projectKey) {
      conds.push("project_key = ?");
      params.push(options.projectKey);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM interaction_verdicts ${where} ORDER BY created_at DESC`)
      .all(...params) as Record<string, unknown>[];
    const list = rows.map((r) => this.rowToInteractionVerdict(r));
    if (options.sinceMs != null) {
      return list.filter((v) => v.evidence.timestamp >= options.sinceMs!);
    }
    return list;
  }

  listProjectCwds(): Array<{ projectKey: string; cwd: string }> {
    const rows = this.db
      .prepare(
        `SELECT project_key, MAX(cwd) AS cwd
         FROM sessions
         WHERE project_key IS NOT NULL AND cwd IS NOT NULL
         GROUP BY project_key
         ORDER BY MAX(last_active_at) DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      projectKey: String(r.project_key),
      cwd: String(r.cwd),
    }));
  }

  listKnownInteractionTopics(projectKey?: string): string[] {
    const rows = projectKey
      ? (this.db
          .prepare(
            `SELECT DISTINCT canonical_topic FROM interaction_verdicts
             WHERE category NOT IN ('one_off', 'chatter')
               AND (project_key = ? OR scope = 'global')
             ORDER BY canonical_topic ASC
             LIMIT 100`,
          )
          .all(projectKey) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT DISTINCT canonical_topic FROM interaction_verdicts
             WHERE category NOT IN ('one_off', 'chatter')
             ORDER BY canonical_topic ASC
             LIMIT 100`,
          )
          .all() as Record<string, unknown>[]);
    return rows.map((r) => String(r.canonical_topic)).filter(Boolean);
  }

  saveInteractionVerdicts(verdicts: readonly InteractionVerdict[]): void {
    if (verdicts.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO interaction_verdicts (
         episode_id, session_id, project_key, user_turn_id, prompt_version, model_id,
         tier, feature_key, category, scope, canonical_topic, human_summary, export_target, draft_content,
         confidence, evidence_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(episode_id) DO UPDATE SET
         prompt_version = excluded.prompt_version,
         model_id = excluded.model_id,
         tier = excluded.tier,
         feature_key = excluded.feature_key,
         category = excluded.category,
         scope = excluded.scope,
         canonical_topic = excluded.canonical_topic,
         human_summary = excluded.human_summary,
         export_target = excluded.export_target,
         draft_content = excluded.draft_content,
         confidence = excluded.confidence,
         evidence_json = excluded.evidence_json,
         created_at = excluded.created_at`,
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const v of verdicts) {
        stmt.run(
          v.episodeId,
          v.sessionId,
          v.projectKey ?? null,
          v.userTurnId,
          v.promptVersion,
          v.modelId,
          v.tier,
          v.featureKey ?? null,
          v.category,
          v.scope,
          v.canonicalTopic,
          v.humanSummary,
          v.exportTarget,
          v.draftContent,
          v.confidence,
          JSON.stringify(v.evidence),
          v.createdAt,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  recordHarnessAdoption(event: HarnessAdoptionEvent): void {
    const normalizedAgent = normalizeAdoptionAgent(event.agent);
    this.db
      .prepare(
        `INSERT INTO harness_adoptions (
           adoption_id, agent, pack_version, action, target_path, adopted_at, note
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(adoption_id) DO UPDATE SET
           agent = excluded.agent,
           pack_version = excluded.pack_version,
           action = excluded.action,
           target_path = excluded.target_path,
           adopted_at = excluded.adopted_at,
           note = excluded.note`,
      )
      .run(
        event.adoptionId,
        normalizedAgent,
        event.packVersion,
        event.action,
        event.targetPath ?? null,
        event.adoptedAt,
        event.note ?? null,
      );
  }

  listHarnessAdoptions(
    options: { agent?: string } = {},
  ): HarnessAdoptionEvent[] {
    let rows: Record<string, unknown>[];
    try {
      rows = options.agent
        ? (this.db
            .prepare(
              `SELECT * FROM harness_adoptions
               WHERE agent = ?
               ORDER BY adopted_at ASC, adoption_id ASC`,
            )
            .all(normalizeAdoptionAgent(options.agent)) as Record<
            string,
            unknown
          >[])
        : (this.db
            .prepare(
              `SELECT * FROM harness_adoptions
               ORDER BY adopted_at ASC, adoption_id ASC`,
            )
            .all() as Record<string, unknown>[]);
    } catch (err) {
      if (err instanceof Error && /no such table/i.test(err.message)) {
        return [];
      }
      throw err;
    }

    return rows.map((r) => ({
      adoptionId: String(r.adoption_id),
      agent: String(r.agent),
      packVersion: String(r.pack_version),
      action: r.action as HarnessAdoptionAction,
      ...(r.target_path != null ? { targetPath: String(r.target_path) } : {}),
      adoptedAt: Number(r.adopted_at),
      ...(r.note != null ? { note: String(r.note) } : {}),
    }));
  }

  recordPolicyHit(hit: PolicyHitRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO policy_hits (
           hit_id, timestamp, agent, project_key, rule_id, rule_kind, decision, tool_name, target, asset_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        hit.hitId,
        hit.timestamp,
        hit.agent,
        hit.projectKey ?? null,
        hit.ruleId,
        hit.ruleKind,
        hit.decision,
        hit.toolName ?? null,
        hit.target ?? null,
        hit.assetId ?? null,
      );
  }

  listPolicyHitStats(options: { sinceMs?: number } = {}): PolicyHitStatRow[] {
    const hasSince = options.sinceMs != null;
    const where = hasSince ? "WHERE timestamp >= ?" : "";
    const params = hasSince ? [options.sinceMs!] : [];
    try {
      const rows = this.db
        .prepare(
          `SELECT rule_id,
                  MAX(rule_kind) AS rule_kind,
                  COALESCE(SUM(CASE WHEN decision = 'deny' THEN 1 ELSE 0 END), 0) AS deny_count,
                  COALESCE(SUM(CASE WHEN decision = 'confirm' THEN 1 ELSE 0 END), 0) AS confirm_count,
                  COALESCE(SUM(CASE WHEN decision = 'allow' THEN 1 ELSE 0 END), 0) AS allow_count,
                  MAX(timestamp) AS last_hit_at
           FROM policy_hits
           ${where}
           GROUP BY rule_id
           ORDER BY (deny_count + confirm_count + allow_count) DESC, last_hit_at DESC, rule_id ASC`,
        )
        .all(...params) as Record<string, unknown>[];
      return rows.map((r) => ({
        ruleId: String(r.rule_id),
        ruleKind: String(r.rule_kind),
        denyCount: Number(r.deny_count ?? 0),
        confirmCount: Number(r.confirm_count ?? 0),
        allowCount: Number(r.allow_count ?? 0),
        lastHitAt: Number(r.last_hit_at ?? 0),
      }));
    } catch (err) {
      if (err instanceof Error && /no such table/i.test(err.message)) {
        return [];
      }
      throw err;
    }
  }

  listRecentPolicyHits(
    options: { sinceMs?: number; ruleKind?: string; limit?: number } = {},
  ): PolicyHitRecord[] {
    const conditions: string[] = [];
    const params: Array<number | string> = [];
    if (options.sinceMs != null) {
      conditions.push("timestamp >= ?");
      params.push(options.sinceMs);
    }
    if (options.ruleKind != null && options.ruleKind.length > 0) {
      conditions.push("rule_kind = ?");
      params.push(options.ruleKind);
    }
    const rawLimit = options.limit ?? 200;
    const limit = Math.max(
      1,
      Math.min(500, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 200),
    );
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    try {
      const rows = this.db
        .prepare(
          `SELECT hit_id, timestamp, agent, project_key, rule_id, rule_kind,
                  decision, tool_name, target, asset_id
           FROM policy_hits
           ${where}
           ORDER BY timestamp DESC, hit_id ASC
           LIMIT ?`,
        )
        .all(...params, limit) as Record<string, unknown>[];
      return rows.map((r) => ({
        hitId: String(r.hit_id),
        timestamp: Number(r.timestamp),
        agent: String(r.agent),
        ...(r.project_key != null ? { projectKey: String(r.project_key) } : {}),
        ruleId: String(r.rule_id),
        ruleKind: String(r.rule_kind) as PolicyHitRecord["ruleKind"],
        decision: String(r.decision) as PolicyHitRecord["decision"],
        ...(r.tool_name != null ? { toolName: String(r.tool_name) } : {}),
        ...(r.target != null ? { target: String(r.target) } : {}),
        ...(r.asset_id != null ? { assetId: String(r.asset_id) } : {}),
      }));
    } catch (err) {
      if (err instanceof Error && /no such table/i.test(err.message)) {
        return [];
      }
      throw err;
    }
  }
}
