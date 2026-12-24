// ============================================================================
// Antigravity (AGY) 会话元信息只读适配器
//
// AGY 把「有哪些会话、每个会话在哪个工作区、当前是 RUNNING 还是 IDLE」
// 落在 ~/.gemini/antigravity/conversation_summaries.db 里。本模块只用
// Node 22 内置的 node:sqlite 以 **readOnly** 方式打开它，做一次 SELECT：
//
//   - 绝不写入、绝不加锁、绝不创建任何文件（readOnly 由 SQLite 强制）；
//   - 数据库不存在 / 被 AGY 独占锁 / 表结构变更 → 一律优雅降级返回空数组，
//     让上层（AntigravityLiveTailer）回退到 brain/ 目录扫描，永不崩溃；
//   - 支持自定义 dbPath，方便测试注入临时库。
// ============================================================================

import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { AdapterHealthStatus } from '../../ports/live.js';
import {
  classifySqliteReadError,
  probeSqliteFileReadable,
  reportAdapterHealthFailure,
  reportAdapterHealthSuccess,
} from '../shared/adapter-health.js';

export interface AntigravityConversationMeta {
  readonly conversationId: string;
  readonly title: string;
  /** 解析自 workspace_uris 首条 file:// URI 的本地路径；无法解析时为空串。 */
  readonly cwd: string;
  /** 原始 status 字符串（如 CASCADE_RUN_STATUS_RUNNING / CASCADE_RUN_STATUS_IDLE）。 */
  readonly status: string;
  readonly isRunning: boolean;
  readonly lastModifiedAt: number;
  readonly parentConversationId?: string;
  /** AGY Swarm / 具名代理角色名（来自 `agent_name` 列，旧版库缺失时为 undefined）。 */
  readonly agentName?: string;
}

export interface AntigravityDbReaderOptions {
  /** 数据库路径，默认 `<antigravityRoot>/conversation_summaries.db`。 */
  readonly dbPath?: string;
  /** AGY 根目录，默认 `~/.gemini/antigravity`。 */
  readonly antigravityRoot?: string;
  /** 最多返回多少条会话（默认 64），避免一次拉全量历史。 */
  readonly limit?: number;
  /** 可选的健康探测状态回调。 */
  readonly onHealth?: (status: AdapterHealthStatus) => void;
}

export interface AntigravityDbReadResult {
  readonly status: 'ok' | 'missing' | 'error';
  readonly metas: readonly AntigravityConversationMeta[];
}

const RUNNING_STATUS = 'CASCADE_RUN_STATUS_RUNNING';
const DEFAULT_LIMIT = 64;
const SQLITE_BUSY_TIMEOUT_MS = 150;
/** 数据库缺失等错误的统一空结果（调用方无需 try/catch）。 */
const EMPTY: readonly AntigravityConversationMeta[] = [];

export function defaultAntigravityRoot(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function defaultAntigravityDbPath(antigravityRoot: string = defaultAntigravityRoot()): string {
  return path.join(antigravityRoot, 'conversation_summaries.db');
}

// ----------------------------------------------------------------------------
// 宽松取值
// ----------------------------------------------------------------------------

type SqlRow = Record<string, unknown>;

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * AGY 的 datetime 以 text 存储：`2026-11-30 08:35:58.212837+00:00`。
 * V8 能容忍空格分隔，但 6 位小数并非所有实现都接受，这里统一裁到毫秒。
 */
export function parseAntigravityTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return 0;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const text = asString(value)?.trim();
  if (text === undefined || text.length === 0) return 0;

  const normalized = text
    .replace(/^(\d{4}-\d{2}-\d{2})[ ]/, '$1T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/([+-]\d{2}:\d{2})$/, '$1');
  const withZone = /[Zz]$|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
  const parsed = Date.parse(withZone);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 解析 workspace_uris（JSON 字符串数组，如 `["file:///Users/foo/proj"]`），
 * 把首条 `file://` URI 转成本地路径。
 */
export function parseWorkspaceCwd(workspaceUris: unknown): string {
  const raw = asString(workspaceUris);
  if (raw === undefined || raw.trim().length === 0) return '';

  let candidates: readonly unknown[] = [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    candidates = Array.isArray(parsed) ? (parsed as readonly unknown[]) : [parsed];
  } catch {
    // 不是合法 JSON：退化为「从原始文本里抠出第一条 file://」。
    candidates = [raw];
  }

  for (const candidate of candidates) {
    const uri = asString(candidate);
    if (uri === undefined) continue;
    const cwd = fileUriToPath(uri.trim());
    if (cwd.length > 0) return cwd;
  }
  return '';
}

/** `file:///Users/foo/proj` → `/Users/foo/proj`（decodeURIComponent + 去协议）。 */
export function fileUriToPath(uri: string): string {
  if (!uri.startsWith('file://')) {
    // 有些 AGY 版本直接写绝对路径。
    return uri.startsWith('/') ? uri : '';
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri.slice('file://'.length));
  } catch {
    decoded = uri.slice('file://'.length);
  }
  // `file:///Users/...` → `/Users/...`；Windows 盘符 `file:///C:/x` → `C:/x`。
  if (/^\/[A-Za-z]:[/\\]/.test(decoded)) {
    return decoded.slice(1);
  }
  return decoded;
}

export function isAntigravityRunning(status: string, notFullyIdle: unknown): boolean {
  if (status === RUNNING_STATUS) return true;
  const flag = asFiniteNumber(notFullyIdle);
  return flag !== undefined && flag === 1;
}

function toMeta(row: SqlRow): AntigravityConversationMeta | undefined {
  const conversationId = asString(row['conversation_id']);
  if (conversationId === undefined || conversationId.length === 0) return undefined;

  const status = asString(row['status']) ?? '';
  const parentConversationId = asString(row['parent_conversation_id']) ?? '';
  const agentName = asString(row['agent_name'])?.trim() ?? '';
  return {
    conversationId,
    title: asString(row['title']) ?? '',
    cwd: parseWorkspaceCwd(row['workspace_uris']),
    status,
    isRunning: isAntigravityRunning(status, row['not_fully_idle']),
    lastModifiedAt: parseAntigravityTimestamp(row['last_modified_time']),
    ...(parentConversationId.length === 0 ? {} : { parentConversationId }),
    ...(agentName.length === 0 ? {} : { agentName }),
  };
}

// ----------------------------------------------------------------------------
// 主入口
// ----------------------------------------------------------------------------

/**
 * 读取 AGY 近期会话元信息（只读），同时区分：
 * - `ok`：数据库存在且查询成功（`metas` 为空代表库健康但无未杀会话，上层不应扫盘复活）；
 * - `missing`：数据库文件不存在（上层可回退到 brain 目录扫描）；
 * - `error`：数据库存在但发生瞬态锁（SQLITE_BUSY）、权限或结构异常（上层应保留上次快照并重试）。
 */
export function readAntigravityConversationsDetailed(
  options?: AntigravityDbReaderOptions,
): AntigravityDbReadResult {
  const dbPath =
    options?.dbPath ?? defaultAntigravityDbPath(options?.antigravityRoot ?? defaultAntigravityRoot());
  const limit =
    options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_LIMIT;

  const probe = probeSqliteFileReadable(dbPath);
  if (probe === 'missing') {
    return { status: 'missing', metas: EMPTY };
  }
  if (probe !== 'ok') {
    const classified = classifySqliteReadError(probe.error, {
      label: 'Antigravity',
      detailHint: '将保留上次成功读取的会话快照，并在下轮轮询重试',
    });
    const health = reportAdapterHealthFailure('antigravity', classified);
    options?.onHealth?.(health);
    return { status: 'error', metas: EMPTY };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    const tableInfo = db
      .prepare('PRAGMA table_info(conversation_summaries)')
      .all() as readonly SqlRow[];
    const hasAgentName = tableInfo.some((col) => asString(col['name']) === 'agent_name');
    const selectColumns = [
      'conversation_id',
      'title',
      'status',
      'not_fully_idle',
      'last_modified_time',
      'workspace_uris',
      'parent_conversation_id',
      ...(hasAgentName ? ['agent_name'] : []),
    ].join(', ');
    const statement = db.prepare(
      [
        `SELECT ${selectColumns}`,
        'FROM conversation_summaries',
        'WHERE killed = 0',
        "ORDER BY (CASE WHEN status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1 THEN 1 ELSE 0 END) DESC, last_modified_time DESC",
        'LIMIT ?',
      ].join(' '),
    );

    const rows = statement.all(limit) as readonly SqlRow[];
    const metas: AntigravityConversationMeta[] = [];
    for (const row of rows) {
      const meta = toMeta(row);
      if (meta !== undefined) metas.push(meta);
    }
    const health = reportAdapterHealthSuccess('antigravity');
    options?.onHealth?.(health);
    return { status: 'ok', metas: metas.length === 0 ? EMPTY : metas };
  } catch (error) {
    // 只读观测绝不能把宿主（CLI / 测试）拖崩，但必须上报结构漂移或权限异常。
    const classified = classifySqliteReadError(error, {
      label: 'Antigravity',
      detailHint: '将保留上次成功读取的会话快照，并在下轮轮询重试',
    });
    const health = reportAdapterHealthFailure('antigravity', classified);
    options?.onHealth?.(health);
    return { status: 'error', metas: EMPTY };
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败同样忽略。
    }
  }
}

/**
 * 读取 AGY 近期会话元信息（只读）。
 *
 * 任何异常（文件不存在、SQLITE_BUSY 锁表、表缺失、schema 漂移）都返回空数组，
 * 调用方不需要 try/catch。需要区分缺失/错误/健康空库时请用 `readAntigravityConversationsDetailed`。
 */
export function readAntigravityConversations(
  options?: AntigravityDbReaderOptions,
): readonly AntigravityConversationMeta[] {
  return readAntigravityConversationsDetailed(options).metas;
}
