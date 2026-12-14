// ============================================================================
// 共享适配器健康状态跟踪器（Anti-Silent-Blindness Probe）
//
// 职责：
// 1. 跟踪各个数据源私有通道（SQLite / RPC / AX 等）的运行健康态；
// 2. 区分：
//    - 正常缺失（ENOENT）→ 不报故障（避免未安装工具时误报警）；
//    - 立即阻断故障（schema_mismatch / permission_denied / immediate=true）→ 首错即显；
//    - 瞬时锁表/读取抖动（immediate=false）→ 连续 >= 3 次才切为 degraded；
// 3. 任何一次健康读取立即清零 consecutiveFailures 并恢复 healthy。
// ============================================================================

import { accessSync, constants, statSync } from 'node:fs';

import type { ManagedAgentSourceId } from '../../domain/types.js';
import type { AdapterHealthState, AdapterHealthStatus } from '../../ports/live.js';

export type AdapterHealthFailureState = Exclude<AdapterHealthState, 'healthy'>;

export interface AdapterHealthFailureReport {
  readonly state: AdapterHealthFailureState;
  readonly code: string;
  readonly message: string;
  readonly immediate?: boolean;
  readonly nowMs?: number;
}

export interface SqliteReadErrorClassification {
  readonly state: AdapterHealthFailureState;
  readonly code: string;
  readonly message: string;
  readonly immediate: boolean;
}

export type SqliteFileProbeResult = 'ok' | 'missing' | { readonly error: unknown };

const DEFAULT_DEGRADE_THRESHOLD = 3;

const healthRegistry = new Map<ManagedAgentSourceId, AdapterHealthStatus>();

/**
 * 标记适配器健康读取成功：清零连续失败计数，恢复 `healthy` 并记录 `lastHealthyAt`。
 */
export function reportAdapterHealthSuccess(
  sourceId: ManagedAgentSourceId,
  nowMs: number = Date.now(),
): AdapterHealthStatus {
  const next: AdapterHealthStatus = {
    state: 'healthy',
    consecutiveFailures: 0,
    lastHealthyAt: nowMs,
  };
  healthRegistry.set(sourceId, next);
  return next;
}

/**
 * 上报适配器失败。
 * - `immediate: true`（如 `SQLITE_SCHEMA_DRIFT`、`DB_PERMISSION_DENIED`、`AX_PERMISSION_DENIED`）
 *   会立刻将有效状态切到 `params.state`。
 * - 非立即故障（如临时 `SQLITE_BUSY` / 读取失败）在连续失败达到 3 次前保持 `healthy`，
 *   但保留递增的 `consecutiveFailures` 计数，避免单次瞬时锁表引发误报。
 */
export function reportAdapterHealthFailure(
  sourceId: ManagedAgentSourceId,
  params: AdapterHealthFailureReport,
): AdapterHealthStatus {
  const ts = params.nowMs ?? Date.now();
  const prev = healthRegistry.get(sourceId);
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const triggered = params.immediate === true || consecutiveFailures >= DEFAULT_DEGRADE_THRESHOLD;
  const prevDegraded = prev !== undefined && prev.state !== 'healthy';

  let next: AdapterHealthStatus;
  if (triggered) {
    next = {
      state: params.state,
      code: params.code,
      message: params.message,
      consecutiveFailures,
      ...(prev?.lastHealthyAt !== undefined ? { lastHealthyAt: prev.lastHealthyAt } : {}),
      degradedSince: prevDegraded ? (prev.degradedSince ?? ts) : ts,
    };
  } else if (prevDegraded) {
    next = {
      ...prev,
      consecutiveFailures,
    };
  } else {
    next = {
      state: 'healthy',
      consecutiveFailures,
      ...(prev?.lastHealthyAt !== undefined ? { lastHealthyAt: prev.lastHealthyAt } : {}),
    };
  }

  healthRegistry.set(sourceId, next);
  return next;
}

/**
 * 读取某个数据源当前的适配器健康状态；若尚未上报过健康事件则返回 `undefined`。
 */
export function getAdapterHealthStatus(
  sourceId: ManagedAgentSourceId,
): AdapterHealthStatus | undefined {
  return healthRegistry.get(sourceId);
}

/**
 * 清理进程内健康状态缓存（供单元测试隔离使用）。
 */
export function clearAdapterHealth(sourceId?: ManagedAgentSourceId): void {
  if (sourceId !== undefined) {
    healthRegistry.delete(sourceId);
    return;
  }
  healthRegistry.clear();
}

function extractErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function extractSqliteErrCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const errcode = (error as { errcode?: unknown }).errcode;
  return typeof errcode === 'number' && Number.isFinite(errcode) ? errcode : undefined;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return String(error);
}

export function isErrnoMissing(error: unknown): boolean {
  const code = extractErrorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function isErrnoPermissionDenied(error: unknown): boolean {
  const code = extractErrorCode(error);
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * 检查 SQLite 文件是否可读，将「文件不存在（ENOENT）」与「存在但无权限（EACCES/EPERM）」区分开。
 */
export function probeSqliteFileReadable(dbPath: string): SqliteFileProbeResult {
  try {
    const info = statSync(dbPath);
    if (!info.isFile()) return 'missing';
  } catch (error) {
    if (isErrnoMissing(error)) return 'missing';
    return { error };
  }

  try {
    accessSync(dbPath, constants.R_OK);
    return 'ok';
  } catch (error) {
    if (isErrnoMissing(error)) return 'missing';
    return { error };
  }
}

/**
 * 将 SQLite 打开/查询异常统一分类为可读的 `AdapterHealthFailureReport`。
 */
export function classifySqliteReadError(
  error: unknown,
  context: {
    readonly label: string;
    readonly detailHint?: string;
  },
): SqliteReadErrorClassification {
  const detail = extractErrorMessage(error);
  const hint = context.detailHint !== undefined ? `（${context.detailHint}）` : '';
  const sqliteErrcode = extractSqliteErrCode(error);

  if (
    isErrnoPermissionDenied(error) ||
    sqliteErrcode === 3 ||
    sqliteErrcode === 23 ||
    /permission denied|EACCES|EPERM|authorization denied/iu.test(detail)
  ) {
    return {
      state: 'permission_denied',
      code: 'DB_PERMISSION_DENIED',
      immediate: true,
      message: `无权限读取 ${context.label} 本地数据库：${detail}${hint}`,
    };
  }

  if (/no such (?:table|column)|has no column named/iu.test(detail)) {
    return {
      state: 'schema_mismatch',
      code: 'SQLITE_SCHEMA_DRIFT',
      immediate: true,
      message: `${context.label} SQLite 表结构已变更：${detail}${hint}`,
    };
  }

  return {
    state: 'degraded',
    code: 'SQLITE_READ_ERROR',
    immediate: false,
    message: `读取 ${context.label} SQLite 数据库失败：${detail}${hint}`,
  };
}
