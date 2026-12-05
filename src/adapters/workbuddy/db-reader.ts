// ============================================================================
// WorkBuddy SQLite 元数据只读适配器
//
// WorkBuddy 将会话元数据持久化在 `<workBuddyRoot>/workbuddy.db` 的 `sessions` 表。
// 本模块仅以 readOnly 模式读取，缺失文件、缺表或锁表时优雅降级为空 Map。
// ============================================================================

import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface WorkBuddyDbSessionMeta {
  readonly id: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly customTitle?: string;
  readonly status?: string;
  readonly model?: string;
}

export interface WorkBuddyDbReaderOptions {
  readonly workBuddyRoot?: string;
  readonly dbPath?: string;
}

export function defaultWorkBuddyRoot(): string {
  const envHome = process.env['WORKBUDDY_HOME']?.trim();
  return envHome !== undefined && envHome.length > 0
    ? envHome
    : path.join(os.homedir(), '.workbuddy');
}

export function defaultWorkBuddyProjectsDir(workBuddyRoot?: string): string {
  return path.join(workBuddyRoot ?? defaultWorkBuddyRoot(), 'projects');
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 读取 `<workBuddyRoot>/workbuddy.db` 中的 `sessions` 表（只读）。
 * 返回 `sessionId -> WorkBuddyDbSessionMeta` 映射；异常时静默返回空 Map。
 */
export function readWorkBuddySessions(
  workBuddyRootOrOptions?: string | WorkBuddyDbReaderOptions,
): ReadonlyMap<string, WorkBuddyDbSessionMeta> {
  const opts: WorkBuddyDbReaderOptions =
    typeof workBuddyRootOrOptions === 'string'
      ? { workBuddyRoot: workBuddyRootOrOptions }
      : (workBuddyRootOrOptions ?? {});
  const workBuddyRoot = opts.workBuddyRoot ?? defaultWorkBuddyRoot();
  const dbPath = opts.dbPath ?? path.join(workBuddyRoot, 'workbuddy.db');

  try {
    const info = statSync(dbPath);
    if (!info.isFile()) return new Map();
  } catch {
    return new Map();
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const stmt = db.prepare(
      'SELECT id, cwd, title, custom_title, status, model FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200',
    );
    const rows = stmt.all() as ReadonlyArray<Record<string, unknown>>;
    const sessions = new Map<string, WorkBuddyDbSessionMeta>();
    for (const row of rows) {
      const id = nonEmptyString(row['id']);
      if (id === undefined) continue;
      const cwd = nonEmptyString(row['cwd']);
      const title = nonEmptyString(row['title']);
      const customTitle = nonEmptyString(row['custom_title']);
      const status = nonEmptyString(row['status']);
      const model = nonEmptyString(row['model']);
      sessions.set(id, {
        id,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(customTitle !== undefined ? { customTitle } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(model !== undefined ? { model } : {}),
      });
    }
    return sessions;
  } catch {
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures on read-only handles.
    }
  }
}
