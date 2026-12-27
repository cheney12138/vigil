import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  commandPrefix,
  isTransientAgentSlip,
  normalizeTool,
  toCommandSkeleton,
  toErrorFingerprint,
} from '@smartflow/core';
import type { HistoricalTrapMatch } from '../../domain/types.js';

export interface TrapLookupQuery {
  readonly toolName: string;
  readonly command?: string;
  readonly errorText: string;
  readonly projectName?: string;
}

export interface TrapMemoryPort {
  lookup(query: TrapLookupQuery): HistoricalTrapMatch | undefined;
  close(): void;
}

export interface SqliteTrapMemoryOptions {
  readonly dbPath?: string;
  readonly idleCloseMs?: number;
}

interface RawSignalRow {
  readonly signal_id?: unknown;
  readonly project_key?: unknown;
  readonly fingerprint?: unknown;
  readonly detected_at?: unknown;
  readonly evidence_ids_json?: unknown;
  readonly payload_json?: unknown;
}

interface RawCountRow {
  readonly c?: unknown;
}

interface RawTargetRow {
  readonly primary_target?: unknown;
}

interface ParsedTrapPayload {
  readonly cmdPrefix?: unknown;
  readonly hasFileMutate?: unknown;
  readonly cmdChanged?: unknown;
  readonly act1?: {
    readonly rawCommand?: unknown;
    readonly cmdSkeleton?: unknown;
    readonly errorSnippet?: unknown;
  };
  readonly act3?: {
    readonly rawCommand?: unknown;
    readonly cmdSkeleton?: unknown;
  };
}

const NOISY_CMD_PREFIX_RE = /^(?:echo|printf|cat|ls|sleep|pwd)(?:$|\s|>)/i;
const ABORTED_ERROR_RE = /command aborted|interrupted by user|user rejected|cancelled by user/i;
const MAX_FIX_SUMMARY_CHARS = 90;
const MAX_FIX_COMMAND_CHARS = 240;
const MAX_ERROR_SNIPPET_CHARS = 180;
const MAX_EDITED_FILES = 3;
const MAX_SIGNAL_CANDIDATES = 8;
const DEFAULT_IDLE_CLOSE_MS = 60_000;

export function defaultSmartflowDbPath(): string {
  return join(homedir(), '.smartflow', 'trace.db');
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function collapseWs(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatDateYmd(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) {
    return '历史会话';
  }
  try {
    return new Date(tsMs).toISOString().slice(0, 10);
  } catch {
    return '历史会话';
  }
}

function parseJsonObject(raw: unknown): ParsedTrapPayload | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as ParsedTrapPayload) : undefined;
  } catch {
    return undefined;
  }
}

function parseEvidenceIds(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const ids: string[] = [];
    for (const item of parsed) {
      const id = asNonEmptyString(item);
      if (id !== undefined) {
        ids.push(id);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

function stripCdPrelude(command: string): string {
  const collapsed = collapseWs(command);
  const stripped = collapsed.replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u, '').trim();
  return stripped.length > 0 ? stripped : collapsed;
}

function formatFilesClause(editedFiles: readonly string[]): string | undefined {
  if (editedFiles.length === 0) {
    return undefined;
  }
  const joined = editedFiles.join('、');
  if (joined.length <= 36) {
    return joined;
  }
  const first = editedFiles[0]!;
  if (editedFiles.length === 1) {
    return clipText(first, 36);
  }
  return `${clipText(first, 26)} 等 ${editedFiles.length} 文件`;
}

function buildFixSummary(
  fixCommand: string | undefined,
  editedFiles: readonly string[],
): string {
  const filesClause = formatFilesClause(editedFiles);
  if (fixCommand !== undefined && filesClause !== undefined) {
    const displayCmd = stripCdPrelude(fixCommand);
    const suffix = `\` 并修改 ${filesClause} 后通过`;
    const budgetForCmd = MAX_FIX_SUMMARY_CHARS - 6 - suffix.length;
    if (budgetForCmd >= 14) {
      const shortCmd = clipText(displayCmd, budgetForCmd);
      return `改用命令 \`${shortCmd}${suffix}`;
    }
    return clipText(`修改 ${filesClause} 后重跑通过`, MAX_FIX_SUMMARY_CHARS);
  }
  if (fixCommand !== undefined) {
    const displayCmd = stripCdPrelude(fixCommand);
    const shortCmd = clipText(displayCmd, MAX_FIX_SUMMARY_CHARS - 11);
    return `改用命令 \`${shortCmd}\` 后通过`;
  }
  if (filesClause !== undefined) {
    return clipText(`修改 ${filesClause} 后重跑通过`, MAX_FIX_SUMMARY_CHARS);
  }
  return '修改相关文件并重跑后通过';
}

function buildSuggestionPrompt(params: {
  readonly solvedAt: number;
  readonly projectName: string;
  readonly occurrenceCount: number;
  readonly errorSnippet: string;
  readonly fixCommand?: string;
  readonly editedFiles: readonly string[];
}): string {
  const dateLabel = formatDateYmd(params.solvedAt);
  const shortErr = clipText(collapseWs(params.errorSnippet), 120);
  const filesClause =
    params.editedFiles.length > 0 ? `修改 ${params.editedFiles.join('、')}` : undefined;
  const cmdClause =
    params.fixCommand !== undefined
      ? `改用命令 \`${clipText(collapseWs(params.fixCommand), 180)}\``
      : undefined;

  let solutionClause: string;
  if (filesClause !== undefined && cmdClause !== undefined) {
    solutionClause = `${filesClause} 并${cmdClause}`;
  } else if (cmdClause !== undefined) {
    solutionClause = cmdClause;
  } else if (filesClause !== undefined) {
    solutionClause = `${filesClause} 后重跑原命令`;
  } else {
    solutionClause = '参考历史修复并重跑校验';
  }

  return (
    `命中历史同类报错（${dateLabel} · ${params.projectName}，累计 ${params.occurrenceCount} 次）：` +
    `「${shortErr}」。` +
    `上次验证通过的做法：${solutionClause}。` +
    `请先核对当前上下文是否适用该方案，若适用请直接按此修改并验证，避免重复试错。`
  );
}

/**
 * Read-only SmartFlow SQLite trap memory adapter (`~/.smartflow/trace.db`).
 *
 * Strictly opens SQLite with `{ readOnly: true }`, never creates or mutates any
 * database file, and fails silently to `undefined` on missing DB or schema mismatch.
 */
export class SqliteTrapMemoryAdapter implements TrapMemoryPort {
  private readonly dbPath: string;
  private readonly idleCloseMs: number;
  private db: DatabaseSync | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(options?: SqliteTrapMemoryOptions) {
    this.dbPath = options?.dbPath ?? defaultSmartflowDbPath();
    const requestedIdle = options?.idleCloseMs;
    this.idleCloseMs =
      typeof requestedIdle === 'number' && Number.isFinite(requestedIdle) && requestedIdle > 0
        ? Math.floor(requestedIdle)
        : DEFAULT_IDLE_CLOSE_MS;
  }

  lookup(query: TrapLookupQuery): HistoricalTrapMatch | undefined {
    if (this.closed) {
      return undefined;
    }
    const rawError = asNonEmptyString(query.errorText);
    if (rawError === undefined) {
      return undefined;
    }

    const normTool = normalizeTool(query.toolName);
    const rawCommand = query.command ?? '';
    const cmdSkeleton = toCommandSkeleton(rawCommand);
    const fp = toErrorFingerprint(normTool.toolName, cmdSkeleton, rawError);
    if (!fp) {
      return undefined;
    }

    if (isTransientAgentSlip(normTool.toolName, rawCommand, rawError, normTool.actionKind)) {
      return undefined;
    }

    const db = this.ensureOpen();
    if (db === undefined) {
      return undefined;
    }

    try {
      this.scheduleIdleClose();
      const rows = db
        .prepare(
          [
            'SELECT signal_id, project_key, fingerprint, detected_at, evidence_ids_json, payload_json',
            'FROM signals',
            "WHERE signal_type = 'trap' AND fingerprint = ?",
            'ORDER BY (CASE WHEN project_key = ? THEN 0 ELSE 1 END), detected_at DESC',
            `LIMIT ${MAX_SIGNAL_CANDIDATES}`,
          ].join(' '),
        )
        .all(fp, query.projectName ?? '') as readonly RawSignalRow[];

      if (rows.length === 0) {
        return undefined;
      }

      const countRow = db
        .prepare("SELECT COUNT(*) AS c FROM signals WHERE signal_type = 'trap' AND fingerprint = ?")
        .get(fp) as RawCountRow | undefined;
      const occurrenceCount = Math.max(1, asFiniteNumber(countRow?.c) ?? rows.length);

      for (const row of rows) {
        const match = this.evaluateCandidate(db, row, fp, cmdSkeleton, rawError, query.projectName, occurrenceCount);
        if (match !== undefined) {
          return match;
        }
      }
      return undefined;
    } catch {
      // Schema mismatch (e.g. missing `signals` table) or SQLITE_BUSY: fail safe.
      return undefined;
    }
  }

  close(): void {
    this.closed = true;
    this.clearIdleTimer();
    this.closeHandle();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private closeHandle(): void {
    if (this.db !== undefined) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors on read-only handle.
      }
      this.db = undefined;
    }
  }

  private scheduleIdleClose(): void {
    if (this.closed) {
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.closed) {
        this.closeHandle();
      }
    }, this.idleCloseMs);
    const timer = this.idleTimer as { unref?: () => void };
    timer.unref?.();
  }

  private ensureOpen(): DatabaseSync | undefined {
    if (this.closed) {
      return undefined;
    }
    if (this.db !== undefined) {
      return this.db;
    }
    try {
      if (!existsSync(this.dbPath)) {
        return undefined;
      }
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000;');
      } catch {
        // Ignore PRAGMA errors on read-only handle.
      }
      const hasSignals = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'signals' LIMIT 1")
        .get();
      if (hasSignals === undefined) {
        this.closeHandle();
        return undefined;
      }
      return this.db;
    } catch {
      this.closeHandle();
      return undefined;
    }
  }

  private evaluateCandidate(
    db: DatabaseSync,
    row: RawSignalRow,
    fp: string,
    cmdSkeleton: string,
    fallbackError: string,
    queryProjectName: string | undefined,
    occurrenceCount: number,
  ): HistoricalTrapMatch | undefined {
    const payload = parseJsonObject(row.payload_json);
    if (payload === undefined) {
      return undefined;
    }

    const act1 = payload.act1;
    const act3 = payload.act3;
    const rawPrefix =
      asNonEmptyString(payload.cmdPrefix) ??
      asNonEmptyString(commandPrefix(asNonEmptyString(act1?.cmdSkeleton) ?? cmdSkeleton)) ??
      '';
    if (rawPrefix.length === 0 || NOISY_CMD_PREFIX_RE.test(rawPrefix)) {
      return undefined;
    }

    const act1Error = asNonEmptyString(act1?.errorSnippet) ?? '';
    if (ABORTED_ERROR_RE.test(act1Error)) {
      return undefined;
    }

    const act1Cmd = asNonEmptyString(act1?.rawCommand) ?? '';
    const act3Cmd = asNonEmptyString(act3?.rawCommand) ?? '';
    const hasMeaningfulCmdChange =
      payload.cmdChanged === true &&
      act3Cmd.length > 0 &&
      collapseWs(act3Cmd) !== collapseWs(act1Cmd);
    const hasFileMutate = payload.hasFileMutate === true;

    if (!hasMeaningfulCmdChange && !hasFileMutate) {
      return undefined;
    }

    const editedFiles = hasFileMutate
      ? this.loadEditedBasenames(db, parseEvidenceIds(row.evidence_ids_json))
      : [];

    const fixCommand = hasMeaningfulCmdChange
      ? clipText(collapseWs(act3Cmd), MAX_FIX_COMMAND_CHARS)
      : undefined;
    const projectName =
      asNonEmptyString(row.project_key) ?? asNonEmptyString(queryProjectName) ?? '历史项目';
    const solvedAt = asFiniteNumber(row.detected_at) ?? 0;
    const errorSnippet = clipText(
      collapseWs(act1Error.length > 0 ? act1Error : fallbackError),
      MAX_ERROR_SNIPPET_CHARS,
    );
    const fixSummary = buildFixSummary(fixCommand, editedFiles);
    const suggestionPrompt = buildSuggestionPrompt({
      solvedAt,
      projectName,
      occurrenceCount,
      errorSnippet,
      ...(fixCommand === undefined ? {} : { fixCommand }),
      editedFiles,
    });

    return {
      fingerprint: asNonEmptyString(row.fingerprint) ?? fp,
      projectName,
      solvedAt,
      cmdPrefix: rawPrefix,
      errorSnippet,
      fixSummary,
      ...(fixCommand === undefined ? {} : { fixCommand }),
      ...(editedFiles.length === 0 ? {} : { editedFiles }),
      suggestionPrompt,
      occurrenceCount,
    };
  }

  private loadEditedBasenames(db: DatabaseSync, evidenceIds: readonly string[]): string[] {
    if (evidenceIds.length === 0) {
      return [];
    }
    try {
      const placeholders = evidenceIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT DISTINCT primary_target FROM tool_invocations WHERE invocation_id IN (${placeholders}) AND action_kind = 'file_mutate' AND primary_target IS NOT NULL`,
        )
        .all(...evidenceIds) as readonly RawTargetRow[];

      const files: string[] = [];
      for (const row of rows) {
        const target = asNonEmptyString(row.primary_target);
        if (target === undefined) {
          continue;
        }
        const name = basename(target);
        if (name.length > 0 && !files.includes(name)) {
          files.push(name);
          if (files.length >= MAX_EDITED_FILES) {
            break;
          }
        }
      }
      return files;
    } catch {
      return [];
    }
  }
}
