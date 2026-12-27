import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { SqliteTraceStore } from '../../packages/smartflow-adapters/storage/sqlite-store.js';
import { SqliteTrapMemoryAdapter } from '../../src/adapters/smartflow/trap-memory.js';
import { openReadWriteDb } from '../../src/adapters/smartflow/workbench/workbench-types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-track-a-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Track A SQLite lifecycle & FD leak safety', () => {
  it('SqliteTrapMemoryAdapter closes read-only handle after idleCloseMs and transparently reopens', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE signals (
          signal_id TEXT PRIMARY KEY,
          signal_type TEXT NOT NULL,
          project_key TEXT,
          fingerprint TEXT NOT NULL,
          detected_at INTEGER NOT NULL,
          evidence_ids_json TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE tool_invocations (
          invocation_id TEXT PRIMARY KEY,
          action_kind TEXT,
          primary_target TEXT
        );
      `);
    } finally {
      db.close();
    }

    const adapter = new SqliteTrapMemoryAdapter({ dbPath, idleCloseMs: 30 });
    const internal = adapter as unknown as { db: DatabaseSync | undefined };
    expect(internal.db).toBeUndefined();

    // First query opens the handle.
    adapter.lookup({ toolName: 'bash', command: 'npm test', errorText: 'boom' });
    expect(internal.db).toBeDefined();

    // Idle timer automatically closes the handle.
    await sleep(80);
    expect(internal.db).toBeUndefined();

    // Next query transparently reopens the handle.
    adapter.lookup({ toolName: 'bash', command: 'npm test', errorText: 'boom' });
    expect(internal.db).toBeDefined();

    // close() is idempotent and prevents further opens.
    adapter.close();
    adapter.close();
    expect(internal.db).toBeUndefined();
    adapter.lookup({ toolName: 'bash', command: 'npm test', errorText: 'boom' });
    expect(internal.db).toBeUndefined();
  });

  it('openReadWriteDb caches schema per file signature and re-ensures after file recreation', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');

    const db1 = openReadWriteDb(dbPath);
    try {
      const cols = db1.prepare('PRAGMA table_info(assets)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'meta_json')).toBe(true);
    } finally {
      db1.close();
    }

    // Reopen same file: works without error and keeps schema intact.
    const db2 = openReadWriteDb(dbPath);
    try {
      const cacheSize = db2.prepare('PRAGMA cache_size').get() as { cache_size?: number };
      expect(cacheSize.cache_size).toBe(-4000);
    } finally {
      db2.close();
    }

    // Recreate file at same path without assets table -> signature changes, schema is recreated.
    rmSync(dbPath, { force: true });
    writeFileSync(dbPath, '');
    const db3 = openReadWriteDb(dbPath);
    try {
      const row = db3
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'assets' LIMIT 1")
        .get() as { ok?: number } | undefined;
      expect(row?.ok).toBe(1);
    } finally {
      db3.close();
    }
  });

  it('openReadWriteDb and SqliteTraceStore throw cleanly without hanging on corrupt DB files', () => {
    const dir = makeTempDir();
    const badPath = join(dir, 'corrupt.db');
    writeFileSync(badPath, 'not a valid sqlite database file!');

    expect(() => openReadWriteDb(badPath)).toThrow();
    expect(() => new SqliteTraceStore(badPath)).toThrow();
  });
});
