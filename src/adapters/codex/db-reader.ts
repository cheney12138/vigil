// ============================================================================
// Codex SQLite 状态库只读适配器
//
// Codex CLI / Desktop 将线程记录与派生边落在 `<codexRoot>/state_5.sqlite`
// （或最新的 `state_*.sqlite`）：
// - `thread_spawn_edges (child_thread_id, parent_thread_id)`
// - `threads (id, title, cwd, rollout_path, updated_at, created_at, source, archived, ...)`
// 本模块仅以 readOnly 模式读取，任何缺表/锁表/缺失文件都优雅降级为空结果。
// ============================================================================

import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  classifySqliteReadError,
  isErrnoMissing,
  probeSqliteFileReadable,
  reportAdapterHealthFailure,
  reportAdapterHealthSuccess,
} from '../shared/adapter-health.js';

export interface CodexDbReaderOptions {
  readonly codexRoot?: string;
  readonly dbPath?: string;
}

export interface CodexDesktopThreadOptions {
  readonly dbPath?: string;
  readonly limit?: number;
  readonly activeWithinMs?: number;
  readonly includeArchived?: boolean;
  readonly includeAllSources?: boolean;
  readonly now?: number;
}

export interface CodexDesktopThreadRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly rolloutPath?: string;
  readonly source?: string;
  readonly model?: string;
  readonly archived: boolean;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

const DEFAULT_DESKTOP_THREADS_LIMIT = 50;
const CODEX_APP_PREFIX = 'codexapp:';

export function defaultCodexRoot(): string {
  const envHome = process.env['CODEX_HOME']?.trim();
  return envHome !== undefined && envHome.length > 0
    ? envHome
    : path.join(os.homedir(), '.codex');
}

export function defaultCodexSessionsDir(codexRoot?: string): string {
  return path.join(codexRoot ?? defaultCodexRoot(), 'sessions');
}

const CODEX_HEALTH_HINT = 'Codex 主链路 Hook/JSONL 仍正常工作，仅父子关系与桌面线程增强退化';

type ResolveCodexDbResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'found'; readonly dbPath: string }
  | { readonly kind: 'error'; readonly error: unknown };

function resolveStateDbPath(codexRoot: string): ResolveCodexDbResult {
  let entries: string[];
  try {
    entries = readdirSync(codexRoot);
  } catch (error) {
    if (isErrnoMissing(error)) return { kind: 'missing' };
    return { kind: 'error', error };
  }

  const candidates: Array<{ filePath: string; version: number; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!/^state_.*\.sqlite$/u.test(name)) continue;
    const fullPath = path.join(codexRoot, name);
    try {
      const info = statSync(fullPath);
      if (!info.isFile()) continue;
      const versionMatch = /^state_(\d+)\.sqlite$/u.exec(name);
      const version = versionMatch?.[1] !== undefined ? Number(versionMatch[1]) : -1;
      candidates.push({
        filePath: fullPath,
        version: Number.isFinite(version) ? version : -1,
        mtimeMs: info.mtimeMs,
      });
    } catch {
      // Ignore unreadable or concurrently removed files.
    }
  }

  if (candidates.length === 0) return { kind: 'missing' };
  candidates.sort((a, b) => {
    if (a.version !== b.version) return b.version - a.version;
    return b.mtimeMs - a.mtimeMs;
  });
  const top = candidates[0];
  return top !== undefined ? { kind: 'found', dbPath: top.filePath } : { kind: 'missing' };
}

function resolveAndProbeCodexDb(codexRoot: string, explicitDbPath?: string): string | undefined {
  let dbPath = explicitDbPath;
  if (dbPath === undefined) {
    const resolved = resolveStateDbPath(codexRoot);
    if (resolved.kind === 'missing') return undefined;
    if (resolved.kind === 'error') {
      const classified = classifySqliteReadError(resolved.error, {
        label: 'Codex',
        detailHint: CODEX_HEALTH_HINT,
      });
      reportAdapterHealthFailure('codex', classified);
      return undefined;
    }
    dbPath = resolved.dbPath;
  }

  const probe = probeSqliteFileReadable(dbPath);
  if (probe === 'missing') return undefined;
  if (probe !== 'ok') {
    const classified = classifySqliteReadError(probe.error, {
      label: 'Codex',
      detailHint: CODEX_HEALTH_HINT,
    });
    reportAdapterHealthFailure('codex', classified);
    return undefined;
  }
  return dbPath;
}

/**
 * 读取 `<codexRoot>/state_*.sqlite` 中的 `thread_spawn_edges`（只读）。
 * 返回 `child_thread_id -> parent_thread_id` 映射；异常时静默返回空 Map。
 */
export function readCodexParentEdges(
  codexRootOrOptions?: string | CodexDbReaderOptions,
): ReadonlyMap<string, string> {
  const opts: CodexDbReaderOptions =
    typeof codexRootOrOptions === 'string'
      ? { codexRoot: codexRootOrOptions }
      : (codexRootOrOptions ?? {});
  const codexRoot = opts.codexRoot ?? defaultCodexRoot();
  const dbPath = resolveAndProbeCodexDb(codexRoot, opts.dbPath);
  if (dbPath === undefined) return new Map();

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const stmt = db.prepare(
      'SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges',
    );
    const rows = stmt.all() as ReadonlyArray<Record<string, unknown>>;
    const edges = new Map<string, string>();
    for (const row of rows) {
      const child = row['child_thread_id'];
      const parent = row['parent_thread_id'];
      if (
        typeof child === 'string' &&
        child.length > 0 &&
        typeof parent === 'string' &&
        parent.length > 0
      ) {
        edges.set(child, parent);
      }
    }
    reportAdapterHealthSuccess('codex');
    return edges;
  } catch (error) {
    const classified = classifySqliteReadError(error, {
      label: 'Codex',
      detailHint: CODEX_HEALTH_HINT,
    });
    reportAdapterHealthFailure('codex', classified);
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures on read-only handles.
    }
  }
}

/** `readCodexParentEdges` 的向后兼容别名。 */
export const readCodexSpawnEdges = readCodexParentEdges;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeEpochMs(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'bigint') return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  // Codex SQLite `updated_at` / `created_at` store Unix seconds, while `*_ms` store ms.
  return numeric < 1e11 ? Math.round(numeric * 1000) : Math.round(numeric);
}

function readTableColumns(db: DatabaseSync, tableName: string): ReadonlySet<string> {
  const rows = db
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as ReadonlyArray<Record<string, unknown>>;
  const cols = new Set<string>();
  for (const row of rows) {
    const name = nonEmptyString(row['name']);
    if (name !== undefined) {
      cols.add(name);
    }
  }
  return cols;
}

function buildTimestampSqlExpr(
  columns: ReadonlySet<string>,
  msCol: string,
  secCol: string,
): string | undefined {
  const hasMs = columns.has(msCol);
  const hasSec = columns.has(secCol);
  if (hasMs && hasSec) {
    return `COALESCE(NULLIF(${msCol}, 0), CASE WHEN ${secCol} < 100000000000 THEN ${secCol} * 1000.0 ELSE ${secCol} END)`;
  }
  if (hasMs) {
    return msCol;
  }
  if (hasSec) {
    return `CASE WHEN ${secCol} < 100000000000 THEN ${secCol} * 1000.0 ELSE ${secCol} END`;
  }
  return undefined;
}

function isDesktopThreadSource(source: string | undefined): boolean {
  if (source === undefined) return true;
  if (source === 'vscode' || source === 'appServer' || source === 'desktop') return true;
  return source.startsWith('{"subagent"');
}

/**
 * 读取 `<codexRoot>/state_*.sqlite` 中的 `threads` 表（只读），
 * 通过 `PRAGMA table_info(threads)` 动态适配不同版本的 Codex 数据库结构。
 * 文件缺失、缺表、锁表或异常时优雅返回空数组。
 */
export function readCodexDesktopThreads(
  codexRoot?: string,
  options?: CodexDesktopThreadOptions,
): CodexDesktopThreadRecord[] {
  const resolvedRoot = codexRoot ?? defaultCodexRoot();
  const dbPath = resolveAndProbeCodexDb(resolvedRoot, options?.dbPath);
  if (dbPath === undefined) return [];

  const limit =
    options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_DESKTOP_THREADS_LIMIT;
  const nowMs = options?.now ?? Date.now();
  const activeWithinMs =
    options?.activeWithinMs !== undefined &&
    Number.isFinite(options.activeWithinMs) &&
    options.activeWithinMs > 0
      ? options.activeWithinMs
      : undefined;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const columns = readTableColumns(db, 'threads');
    if (!columns.has('id')) {
      reportAdapterHealthFailure('codex', {
        state: 'schema_mismatch',
        code: 'SQLITE_SCHEMA_DRIFT',
        immediate: true,
        message: `Codex SQLite 缺少 threads 表或 id 列（${CODEX_HEALTH_HINT}）`,
      });
      return [];
    }

    const selectCols: string[] = ['id'];
    const optionalCols = [
      'title',
      'name',
      'cwd',
      'rollout_path',
      'path',
      'source',
      'thread_source',
      'model',
      'archived',
      'updated_at_ms',
      'updated_at',
      'created_at_ms',
      'created_at',
    ] as const;
    for (const col of optionalCols) {
      if (columns.has(col)) {
        selectCols.push(col);
      }
    }

    const whereClauses: string[] = [];
    const params: Array<number | string> = [];

    if (options?.includeArchived !== true && columns.has('archived')) {
      whereClauses.push('(archived IS NULL OR archived = 0)');
    }

    if (options?.includeAllSources !== true && columns.has('source')) {
      whereClauses.push(
        `(source IS NULL OR source = '' OR source IN ('vscode', 'appServer', 'desktop') OR source LIKE '{"subagent"%')`,
      );
    }

    const updatedExpr = buildTimestampSqlExpr(columns, 'updated_at_ms', 'updated_at');
    if (activeWithinMs !== undefined && updatedExpr !== undefined) {
      whereClauses.push(`${updatedExpr} >= ?`);
      params.push(nowMs - activeWithinMs);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const orderSql =
      updatedExpr !== undefined ? `ORDER BY ${updatedExpr} DESC` : 'ORDER BY rowid DESC';
    const sql = `SELECT ${selectCols.join(', ')} FROM threads ${whereSql} ${orderSql} LIMIT ?`;
    params.push(limit);

    const rows = db.prepare(sql).all(...params) as ReadonlyArray<Record<string, unknown>>;
    const results: CodexDesktopThreadRecord[] = [];
    for (const row of rows) {
      const id = nonEmptyString(row['id']);
      if (id === undefined) continue;

      const source = nonEmptyString(row['source']) ?? nonEmptyString(row['thread_source']);
      if (options?.includeAllSources !== true && !isDesktopThreadSource(source)) {
        continue;
      }

      const archivedRaw = row['archived'];
      const archived = archivedRaw === 1 || archivedRaw === true || archivedRaw === '1';
      if (options?.includeArchived !== true && archived) {
        continue;
      }

      const updatedAt =
        normalizeEpochMs(row['updated_at_ms']) ?? normalizeEpochMs(row['updated_at']);
      if (activeWithinMs !== undefined && updatedAt !== undefined && updatedAt < nowMs - activeWithinMs) {
        continue;
      }

      const createdAt =
        normalizeEpochMs(row['created_at_ms']) ?? normalizeEpochMs(row['created_at']);
      const title = nonEmptyString(row['title']) ?? nonEmptyString(row['name']);
      const cwd = nonEmptyString(row['cwd']);
      const rolloutPath = nonEmptyString(row['rollout_path']) ?? nonEmptyString(row['path']);
      const model = nonEmptyString(row['model']);

      results.push({
        id,
        sessionId: id.startsWith(CODEX_APP_PREFIX) ? id : `${CODEX_APP_PREFIX}${id}`,
        ...(title !== undefined ? { title } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(rolloutPath !== undefined ? { rolloutPath } : {}),
        ...(source !== undefined ? { source } : {}),
        ...(model !== undefined ? { model } : {}),
        archived,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      });
    }
    reportAdapterHealthSuccess('codex');
    return results;
  } catch (error) {
    const classified = classifySqliteReadError(error, {
      label: 'Codex',
      detailHint: CODEX_HEALTH_HINT,
    });
    reportAdapterHealthFailure('codex', classified);
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures on read-only handles.
    }
  }
}
