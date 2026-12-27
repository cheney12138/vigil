import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type HarnessAdoptionAction = 'enabled' | 'disabled';

export interface HarnessAdoptionRecordInput {
  readonly agent: string;
  readonly packVersion: string;
  readonly action: HarnessAdoptionAction;
  readonly targetPath?: string;
  readonly adoptedAt?: number;
  readonly note?: string;
}

export interface HarnessAdoptionRecorderPort {
  record(input: HarnessAdoptionRecordInput): void;
}

export interface SqliteHarnessAdoptionRecorderOptions {
  readonly dbPath?: string;
}

const HARNESS_ADOPTIONS_SCHEMA_SQL = `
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
`;

export function normalizeSmartflowAgent(raw: string): string {
  const s = raw.trim().toLowerCase();
  return s === 'claude-code' ? 'claude' : s;
}

function resolveHarnessAdoptionDbPath(override?: string): string {
  if (override !== undefined && override.trim().length > 0) {
    return override.trim();
  }
  const fromEnv = process.env['AGENT_PULSE_SMARTFLOW_DB_PATH'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  return join(homedir(), '.smartflow', 'trace.db');
}

/**
 * Lightweight SmartFlow SQLite adoption recorder (`~/.smartflow/trace.db`).
 *
 * Opens and closes `DatabaseSync` per write so long-running daemons never hold
 * SQLite write locks across idle intervals, and stores only sanitized metadata.
 */
export class SqliteHarnessAdoptionRecorder implements HarnessAdoptionRecorderPort {
  private readonly dbPath: string;

  constructor(options?: SqliteHarnessAdoptionRecorderOptions) {
    this.dbPath = resolveHarnessAdoptionDbPath(options?.dbPath);
  }

  record(input: HarnessAdoptionRecordInput): void {
    const adoptedAt =
      input.adoptedAt !== undefined && Number.isFinite(input.adoptedAt)
        ? Math.trunc(input.adoptedAt)
        : Date.now();
    const agent = normalizeSmartflowAgent(input.agent);
    const adoptionId = `${agent}:${input.action}:${adoptedAt}:${randomUUID().slice(0, 8)}`;

    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
      db.exec(HARNESS_ADOPTIONS_SCHEMA_SQL);
      db.prepare(
        `INSERT INTO harness_adoptions (
          adoption_id,
          agent,
          pack_version,
          action,
          target_path,
          adopted_at,
          note
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        adoptionId,
        agent,
        input.packVersion,
        input.action,
        input.targetPath ?? null,
        adoptedAt,
        input.note ?? null,
      );
    } finally {
      db.close();
    }
  }
}
