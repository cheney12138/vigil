// ============================================================================
// PolicyHitRecorder — L3 Hook 拦截记录最佳努力回流 ~/.smartflow/trace.db
//
// 约束：
// - 严格 fail-open：仅在 trace.db 所在目录存在时写入，全程 try/catch 静默吞异常，
//   绝不阻塞或抛错影响任何 Hook；
// - VITEST 隔离：测试环境未显式传入 dbPath 时直接跳过，避免污染宿主 ~/.smartflow/trace.db。
// ============================================================================

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface PolicyHitRecordInput {
  readonly agent: string;
  readonly projectKey?: string;
  readonly ruleId: string;
  readonly ruleKind:
    | 'code_rule'
    | 'command_guard'
    | 'delivery_contract'
    | 'efficiency_guard'
    | 'security_guard'
    | 'skill_runtime'
    | 'file_hint'
    | 'other';
  readonly decision: 'deny' | 'confirm' | 'allow' | 'warn';
  readonly toolName?: string;
  readonly target?: string;
  readonly assetId?: string;
  readonly timestamp?: number;
  readonly hitId?: string;
}

const POLICY_HITS_DDL = `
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

function normalizeOptionalString(value: string | undefined, maxLen = 240): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * 将 L3 硬门禁真实拦截记录最佳努力写入 `trace.db/policy_hits` 表（fail-open）。
 */
export function recordPolicyHitBestEffort(
  hit: PolicyHitRecordInput,
  dbPath?: string,
): void {
  if (
    dbPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return;
  }

  const resolvedDbPath =
    typeof dbPath === 'string' && dbPath.trim().length > 0
      ? dbPath.trim()
      : join(homedir(), '.smartflow', 'trace.db');

  let db: DatabaseSync | undefined;
  try {
    if (!existsSync(dirname(resolvedDbPath))) {
      return;
    }
    db = new DatabaseSync(resolvedDbPath);
    db.exec('PRAGMA busy_timeout = 500; PRAGMA cache_size = -2000;');
    db.exec(POLICY_HITS_DDL);

    const hitId =
      typeof hit.hitId === 'string' && hit.hitId.trim().length > 0
        ? hit.hitId.trim()
        : `hit_${randomUUID()}`;
    const timestamp =
      typeof hit.timestamp === 'number' && Number.isFinite(hit.timestamp)
        ? Math.trunc(hit.timestamp)
        : Date.now();
    const agent = hit.agent.trim() || 'unknown';
    const ruleId = hit.ruleId.trim() || 'unknown';

    db.prepare(
      `INSERT OR IGNORE INTO policy_hits (
         hit_id, timestamp, agent, project_key, rule_id, rule_kind,
         decision, tool_name, target, asset_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      hitId,
      timestamp,
      agent,
      normalizeOptionalString(hit.projectKey, 160),
      ruleId,
      hit.ruleKind,
      hit.decision,
      normalizeOptionalString(hit.toolName, 120),
      normalizeOptionalString(hit.target, 240),
      normalizeOptionalString(hit.assetId, 160),
    );
  } catch {
    // Fail-open: never block or throw inside a PreToolUse / PermissionRequest hook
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
