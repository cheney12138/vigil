// ============================================================================
// auto-compact-backfill — 无头会话历史压缩审计记录一次性幂等回填
//
// 数据来源（均只读， fail-safe，低内存流式扫描）：
// 1. `~/.multica/pi-sessions`（仅顶层 `*.jsonl` 与一层 `run-*/session.jsonl`）：
//    提取 `type === 'compaction'` 条目及紧随其后首条 assistant 消息的 `usage` 作为
//    `tokensAfter` 估算值（`input + cacheRead + cacheWrite`）。
// 2. `~/.agentpulse/auto-compact-state.json`：
//    提取窗口期内 `lastSucceededAt` 对应的 Vigil 主动压缩记录（含精确 tokens 与阈值）。
//
// 去重与幂等保证：
// - 状态账本与 JSONL 同 `sessionId` 且时间戳差 <= 15s 时合并为一条 `vigil_auto` 记录；
// - 写入前反查 `auditStore`（365 天全量窗口），同 `id` 或同 `(sessionId, outcome)`
//   在 15s 内已存在则跳过，保证反复重启 Daemon 零重复写入。
// ============================================================================

import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import readline from 'node:readline';

import {
  parseExternalTaskWorkdirPath,
  resolveProjectNameFromCwd,
} from '../../domain/external-task.js';
import type {
  AutoCompactAuditRecord,
  CompactionTriggerSource,
  SessionAutoCompactStatus,
} from '../../domain/types.js';
import type { AutoCompactAuditStorePort } from '../../ports/context-policy.js';
import {
  defaultAutoCompactStatePath,
  sanitizeSessionAutoCompactStatus,
} from './auto-compact-state-store.js';

export const AUTO_COMPACT_BACKFILL_DEFAULT_WINDOW_DAYS = 30;
export const AUTO_COMPACT_BACKFILL_DEDUPE_WINDOW_MS = 15_000;
export const AUTO_COMPACT_BACKFILL_MAX_FILE_BYTES = 64 * 1024 * 1024;
const AUTO_COMPACT_BACKFILL_EXISTING_LIMIT = 10_000;
const DAY_MS = 86_400_000;

export interface AutoCompactBackfillOptions {
  readonly auditStore: AutoCompactAuditStorePort;
  readonly stateStorePath?: string;
  readonly multicaPiSessionsDir?: string;
  readonly windowDays?: number;
  readonly nowMs?: number;
  readonly onError?: (err: unknown) => void;
}

export interface AutoCompactBackfillResult {
  readonly scannedFiles: number;
  readonly jsonlCandidates: number;
  readonly stateCandidates: number;
  readonly addedCount: number;
  readonly skippedCount: number;
}

interface SessionHeaderMeta {
  readonly sessionId: string;
  readonly projectName?: string;
  readonly externalTaskIdentifier?: string;
}

interface BackfillCandidate {
  id: string;
  ts: number;
  sessionId: string;
  projectName?: string;
  externalTaskIdentifier?: string;
  triggerSource: CompactionTriggerSource;
  tokensBefore?: number;
  tokensAfter?: number;
  thresholdTokens?: number;
  turnIndex?: number;
  circuitState?: SessionAutoCompactStatus['circuitState'];
  merged?: boolean;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

function nonNegativeFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function parseEntryTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function deriveSessionIdFromFileName(filePath: string): string {
  const fileName = basename(filePath);
  const stem = fileName.endsWith('.jsonl') ? fileName.slice(0, -'.jsonl'.length) : fileName;
  const underscore = stem.lastIndexOf('_');
  const candidate = underscore >= 0 ? stem.slice(underscore + 1) : stem;
  return candidate.length > 0 ? candidate : stem;
}

function resolveProjectMetaFromCwd(cwd: string | undefined): {
  readonly projectName?: string;
  readonly externalTaskIdentifier?: string;
} {
  if (cwd === undefined) {
    return {};
  }
  const parsedWorkdir = parseExternalTaskWorkdirPath(cwd);
  const resolved = resolveProjectNameFromCwd(cwd);
  const fallbackBase = nonEmptyString(basename(cwd.replace(/\\/gu, '/').replace(/\/+$/u, '')));
  const projectName =
    resolved !== 'unknown' && resolved.length > 0 ? resolved : fallbackBase;
  const externalTaskIdentifier = nonEmptyString(parsedWorkdir?.taskShortId);
  return {
    ...(projectName === undefined ? {} : { projectName }),
    ...(externalTaskIdentifier === undefined ? {} : { externalTaskIdentifier }),
  };
}

function extractAssistantUsageTokens(parsed: Record<string, unknown>): number | undefined {
  if (parsed['type'] !== 'message') {
    return undefined;
  }
  const message = asPlainObject(parsed['message']);
  if (message === undefined || message['role'] !== 'assistant') {
    return undefined;
  }
  const usage = asPlainObject(message['usage']);
  if (usage === undefined) {
    return undefined;
  }
  const input = nonNegativeFiniteNumber(usage['input']);
  const cacheRead = nonNegativeFiniteNumber(usage['cacheRead']);
  const cacheWrite = nonNegativeFiniteNumber(usage['cacheWrite']);
  if (input === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined;
  }
  const total = Math.round((input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0));
  return total > 0 ? total : undefined;
}

async function listRecentMulticaPiSessionFiles(
  dirPath: string,
  cutoffMs: number,
  onError?: (err: unknown) => void,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    onError?.(error);
    return [];
  }

  const candidatePaths: string[] = [];
  for (const entry of entries) {
    if (entry.isFile()) {
      if (
        entry.name.endsWith('.jsonl') &&
        !entry.name.toLowerCase().endsWith('_transcript.jsonl')
      ) {
        candidatePaths.push(join(dirPath, entry.name));
      }
      continue;
    }
    if (entry.isDirectory() && entry.name.startsWith('run-')) {
      candidatePaths.push(join(dirPath, entry.name, 'session.jsonl'));
    }
  }

  const recentFiles: string[] = [];
  for (const filePath of candidatePaths) {
    try {
      const info = await stat(filePath);
      if (
        !info.isFile() ||
        info.mtimeMs < cutoffMs ||
        info.size > AUTO_COMPACT_BACKFILL_MAX_FILE_BYTES
      ) {
        continue;
      }
      recentFiles.push(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        onError?.(error);
      }
    }
  }
  return recentFiles;
}

async function scanSessionJsonlForCompactions(
  filePath: string,
  cutoffMs: number,
  onError?: (err: unknown) => void,
): Promise<{
  readonly header?: SessionHeaderMeta;
  readonly candidates: BackfillCandidate[];
}> {
  const candidates: BackfillCandidate[] = [];
  let header: SessionHeaderMeta | undefined;
  let sessionId = deriveSessionIdFromFileName(filePath);
  let projectName: string | undefined;
  let externalTaskIdentifier: string | undefined;
  let pendingCandidate: BackfillCandidate | undefined;
  let sawFirstNonEmptyLine = false;

  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line.length === 0) {
        continue;
      }

      if (!sawFirstNonEmptyLine) {
        sawFirstNonEmptyLine = true;
        try {
          const parsedHeader = asPlainObject(JSON.parse(line) as unknown);
          if (parsedHeader !== undefined && parsedHeader['type'] === 'session') {
            const parsedId = nonEmptyString(parsedHeader['id']);
            if (parsedId !== undefined) {
              sessionId = parsedId;
            }
            const meta = resolveProjectMetaFromCwd(nonEmptyString(parsedHeader['cwd']));
            projectName = meta.projectName;
            externalTaskIdentifier = meta.externalTaskIdentifier;
            header = {
              sessionId,
              ...(projectName === undefined ? {} : { projectName }),
              ...(externalTaskIdentifier === undefined ? {} : { externalTaskIdentifier }),
            };
            continue;
          }
        } catch {
          // Malformed header line; continue scanning safely.
        }
      }

      if (pendingCandidate !== undefined && line.includes('"usage"') && line.includes('"assistant"')) {
        try {
          const parsed = asPlainObject(JSON.parse(line) as unknown);
          if (parsed !== undefined) {
            const tokensAfter = extractAssistantUsageTokens(parsed);
            if (tokensAfter !== undefined) {
              pendingCandidate.tokensAfter = tokensAfter;
              pendingCandidate = undefined;
            }
          }
        } catch {
          // Ignore malformed line.
        }
      }

      if (!line.includes('"compaction"')) {
        continue;
      }

      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = asPlainObject(JSON.parse(line) as unknown);
      } catch {
        continue;
      }
      if (parsed === undefined || parsed['type'] !== 'compaction') {
        continue;
      }

      const ts = parseEntryTimestampMs(parsed['timestamp']);
      if (ts === undefined || ts < cutoffMs) {
        continue;
      }

      const entryId = nonEmptyString(parsed['id']);
      const triggerSource: CompactionTriggerSource =
        parsed['fromHook'] === true ? 'vigil_auto' : 'harness_native';
      const tokensBefore = positiveInt(parsed['tokensBefore']);
      const candidate: BackfillCandidate = {
        id: `backfill:pi:${sessionId}:${entryId ?? Math.round(ts)}`,
        ts,
        sessionId,
        ...(projectName === undefined ? {} : { projectName }),
        ...(externalTaskIdentifier === undefined ? {} : { externalTaskIdentifier }),
        triggerSource,
        ...(tokensBefore === undefined ? {} : { tokensBefore }),
      };
      candidates.push(candidate);
      pendingCandidate = candidate;
    }
  } catch (error) {
    onError?.(error);
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    ...(header === undefined ? {} : { header }),
    candidates,
  };
}

function readAutoCompactStateSessions(
  stateStorePath: string,
  onError?: (err: unknown) => void,
): readonly SessionAutoCompactStatus[] {
  if (!existsSync(stateStorePath)) {
    return [];
  }
  try {
    const raw = readFileSync(stateStorePath, 'utf8');
    if (raw.trim().length === 0) {
      return [];
    }
    const parsed = asPlainObject(JSON.parse(raw) as unknown);
    const rawSessions =
      parsed !== undefined && parsed['schemaVersion'] === 1
        ? asPlainObject(parsed['sessions'])
        : undefined;
    if (rawSessions === undefined) {
      return [];
    }
    const statuses: SessionAutoCompactStatus[] = [];
    for (const [key, val] of Object.entries(rawSessions)) {
      const sanitized = sanitizeSessionAutoCompactStatus(key, val);
      if (sanitized !== undefined) {
        statuses.push(sanitized);
      }
    }
    return statuses;
  } catch (error) {
    onError?.(error);
    return [];
  }
}

function toAuditRecord(candidate: BackfillCandidate): AutoCompactAuditRecord {
  const hasTokenDelta =
    candidate.tokensBefore !== undefined &&
    candidate.tokensBefore > 0 &&
    candidate.tokensAfter !== undefined &&
    candidate.tokensAfter >= 0;
  const reclaimedTokens = hasTokenDelta
    ? Math.max(0, candidate.tokensBefore! - candidate.tokensAfter!)
    : undefined;
  const reclaimedRatio =
    hasTokenDelta && reclaimedTokens !== undefined
      ? Number((reclaimedTokens / candidate.tokensBefore!).toFixed(4))
      : undefined;

  return {
    id: candidate.id,
    ts: candidate.ts,
    sessionId: candidate.sessionId,
    agentType: 'pi',
    ...(candidate.projectName === undefined ? {} : { projectName: candidate.projectName }),
    ...(candidate.externalTaskIdentifier === undefined
      ? {}
      : { externalTaskIdentifier: candidate.externalTaskIdentifier }),
    triggerSource: candidate.triggerSource,
    outcome: 'succeeded',
    ...(candidate.circuitState === undefined ? {} : { circuitState: candidate.circuitState }),
    ...(candidate.turnIndex === undefined ? {} : { turnIndex: candidate.turnIndex }),
    ...(candidate.tokensBefore === undefined ? {} : { tokensBefore: candidate.tokensBefore }),
    ...(candidate.tokensAfter === undefined ? {} : { tokensAfter: candidate.tokensAfter }),
    ...(reclaimedTokens === undefined ? {} : { reclaimedTokens }),
    ...(reclaimedRatio === undefined ? {} : { reclaimedRatio }),
    ...(candidate.thresholdTokens === undefined
      ? {}
      : { thresholdTokens: candidate.thresholdTokens }),
  };
}

function isDuplicateOfExisting(
  candidate: BackfillCandidate,
  records: readonly AutoCompactAuditRecord[],
): boolean {
  for (const existing of records) {
    if (existing.id === candidate.id) {
      return true;
    }
    if (
      existing.sessionId === candidate.sessionId &&
      existing.outcome === 'succeeded' &&
      Math.abs(candidate.ts - existing.ts) <= AUTO_COMPACT_BACKFILL_DEDUPE_WINDOW_MS
    ) {
      return true;
    }
  }
  return false;
}

export async function backfillHeadlessAutoCompactAudit(
  options: AutoCompactBackfillOptions,
): Promise<AutoCompactBackfillResult> {
  const { auditStore, onError } = options;
  const windowDays =
    typeof options.windowDays === 'number' &&
    Number.isFinite(options.windowDays) &&
    options.windowDays > 0
      ? Math.max(1, Math.floor(options.windowDays))
      : AUTO_COMPACT_BACKFILL_DEFAULT_WINDOW_DAYS;
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const cutoffMs = nowMs - windowDays * DAY_MS;

  const stateStorePath = nonEmptyString(options.stateStorePath) ?? defaultAutoCompactStatePath();
  const multicaPiSessionsDir =
    nonEmptyString(options.multicaPiSessionsDir) ?? join(homedir(), '.multica', 'pi-sessions');

  // 1. 扫描最近 windowDays 天内的 multica Pi JSONL 会话
  const recentFiles = await listRecentMulticaPiSessionFiles(
    multicaPiSessionsDir,
    cutoffMs,
    onError,
  );
  const jsonlCandidates: BackfillCandidate[] = [];
  const headerBySessionId = new Map<string, SessionHeaderMeta>();

  for (const filePath of recentFiles) {
    const scan = await scanSessionJsonlForCompactions(filePath, cutoffMs, onError);
    if (scan.header !== undefined) {
      headerBySessionId.set(scan.header.sessionId, scan.header);
    }
    for (const candidate of scan.candidates) {
      jsonlCandidates.push(candidate);
    }
  }

  // 2. 读取 auto-compact-state.json 并与 JSONL 候选按 (sessionId, ±15s) 合并去重
  const stateStatuses = readAutoCompactStateSessions(stateStorePath, onError);
  const mergedCandidates: BackfillCandidate[] = [];
  let stateCandidates = 0;

  for (const status of stateStatuses) {
    if (status.lastSucceededAt === undefined || status.lastSucceededAt < cutoffMs) {
      continue;
    }
    stateCandidates += 1;

    let bestMatch: BackfillCandidate | undefined;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const cand of jsonlCandidates) {
      if (cand.merged || cand.sessionId !== status.sessionId) {
        continue;
      }
      const diff = Math.abs(cand.ts - status.lastSucceededAt);
      if (diff <= AUTO_COMPACT_BACKFILL_DEDUPE_WINDOW_MS && diff < bestDiff) {
        bestDiff = diff;
        bestMatch = cand;
      }
    }

    const headerMeta = headerBySessionId.get(status.sessionId);
    const projectName = bestMatch?.projectName ?? headerMeta?.projectName;
    const externalTaskIdentifier =
      bestMatch?.externalTaskIdentifier ?? headerMeta?.externalTaskIdentifier;
    const tokensBefore = status.lastTokensBefore ?? bestMatch?.tokensBefore;
    const tokensAfter = status.lastTokensAfter ?? bestMatch?.tokensAfter;

    if (bestMatch !== undefined) {
      bestMatch.merged = true;
    }

    mergedCandidates.push({
      id: bestMatch?.id ?? `backfill:state:${status.sessionId}:${Math.round(status.lastSucceededAt)}`,
      ts: status.lastSucceededAt,
      sessionId: status.sessionId,
      ...(projectName === undefined ? {} : { projectName }),
      ...(externalTaskIdentifier === undefined ? {} : { externalTaskIdentifier }),
      triggerSource: 'vigil_auto',
      ...(tokensBefore === undefined ? {} : { tokensBefore }),
      ...(tokensAfter === undefined ? {} : { tokensAfter }),
      ...(status.lastThresholdTokens === undefined
        ? {}
        : { thresholdTokens: status.lastThresholdTokens }),
      ...(status.lastAttemptTurnIndex === undefined
        ? {}
        : { turnIndex: status.lastAttemptTurnIndex }),
      circuitState: status.circuitState,
    });
  }

  for (const cand of jsonlCandidates) {
    if (!cand.merged) {
      mergedCandidates.push(cand);
    }
  }

  mergedCandidates.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.id.localeCompare(b.id)));

  // 3. 反查 auditStore 全量记录（365 天窗口）实现严格幂等写入
  const existingSnapshot = auditStore.getSnapshot({
    windowDays: Math.max(365, windowDays),
    limit: AUTO_COMPACT_BACKFILL_EXISTING_LIMIT,
    nowMs,
  });
  const knownRecords: AutoCompactAuditRecord[] = [...existingSnapshot.records];

  let addedCount = 0;
  let skippedCount = 0;
  for (const candidate of mergedCandidates) {
    if (isDuplicateOfExisting(candidate, knownRecords)) {
      skippedCount += 1;
      continue;
    }
    const entry = toAuditRecord(candidate);
    try {
      if (auditStore.record(entry)) {
        knownRecords.push(entry);
        addedCount += 1;
      } else {
        skippedCount += 1;
      }
    } catch (error) {
      onError?.(error);
      skippedCount += 1;
    }
  }

  return {
    scannedFiles: recentFiles.length,
    jsonlCandidates: jsonlCandidates.length,
    stateCandidates,
    addedCount,
    skippedCount,
  };
}
