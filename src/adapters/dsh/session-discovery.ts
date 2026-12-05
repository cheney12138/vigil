// ============================================================================
// 本机 DeepSeek Harness (`dsh`) 会话发现器
//
// 目录约定：
// - `$DSH_HOME`（非空且去空白）或 `~/.dsh`；
// - 会话文件位于 `<dshRoot>/sessions/`（支持 `sessions/<workspace>/<session>/session*.jsonl`
//   及 `.jsonl.zstd`，按 `mtime` 倒序返回）。
// ============================================================================

import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import type { DiscoveredSession } from '../../domain/types.js';
import {
  DSH_AGENT_TYPE,
  decodeDshSessionBuffer,
  inspectDshSourcePath,
  isDshZstdPath,
} from './parser.js';

const DEFAULT_LIMIT = 50;
const MAX_ESTIMATE_BYTES = 32 * 1024 * 1024;
const HEADER_SCAN_LINES = 40;
const MAX_WALK_DEPTH = 4;

export function defaultDshRoot(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env['DSH_HOME']?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return path.join(homeDir, '.dsh');
}

export function defaultDshSessionsDir(dshRoot?: string): string {
  return path.join(dshRoot ?? defaultDshRoot(), 'sessions');
}

export function isDshSessionFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith('.jsonl') || lower.endsWith('.jsonl.zstd');
}

export interface DiscoverDshSessionsOptions {
  readonly dshRoot?: string;
  readonly sessionsDir?: string;
  readonly limit?: number;
}

interface CandidateFile {
  readonly filePath: string;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

export async function collectDshSessionFiles(
  sessionsDir: string,
  activeThresholdMs?: number,
): Promise<CandidateFile[]> {
  const files: CandidateFile[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) {
          await walk(fullPath, depth + 1);
        }
        continue;
      }
      if (!entry.isFile() || !isDshSessionFileName(entry.name)) continue;

      try {
        const info = await stat(fullPath);
        if (activeThresholdMs !== undefined && info.mtimeMs < activeThresholdMs) {
          continue;
        }
        files.push({
          filePath: fullPath,
          modifiedAt: info.mtimeMs,
          sizeBytes: info.size,
        });
      } catch {
        // Ignore concurrently removed files.
      }
    }
  };

  await walk(sessionsDir, 0);
  return files;
}

interface ScanResult {
  readonly sessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly startedAt: number | undefined;
  readonly estimatedTools: number;
  readonly estimatedErrors: number;
}

function extractHeaderMetadata(
  obj: Record<string, unknown>,
  acc: { sessionId?: string; cwd?: string; startedAt?: number },
): void {
  const nestedData =
    typeof obj['data'] === 'object' && obj['data'] !== null && !Array.isArray(obj['data'])
      ? (obj['data'] as Record<string, unknown>)
      : undefined;
  const sources = nestedData !== undefined ? [nestedData, obj] : [obj];

  for (const src of sources) {
    if (acc.sessionId === undefined) {
      const sid = src['id'] ?? src['sessionId'] ?? src['session_id'];
      if (typeof sid === 'string' && sid.trim().length > 0 && typeof obj['type'] !== 'string') {
        acc.sessionId = sid.trim();
      } else if (
        typeof sid === 'string' &&
        sid.trim().length > 0 &&
        (obj['type'] === 'session_header' ||
          obj['type'] === 'session/header' ||
          obj['type'] === 'header' ||
          obj['type'] === 'session')
      ) {
        acc.sessionId = sid.trim();
      }
    }

    if (acc.cwd === undefined) {
      for (const key of ['cwd', 'workspace', 'projectDir', 'project_dir', 'workingDirectory']) {
        const val = src[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          acc.cwd = val.trim();
          break;
        }
      }
    }

    if (acc.startedAt === undefined) {
      for (const key of ['createdAt', 'created_at', 'time', 'ts', 'timestamp']) {
        const rawTs = src[key];
        if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
          acc.startedAt = rawTs < 1e12 ? Math.round(rawTs * 1000) : Math.round(rawTs);
          break;
        }
        if (typeof rawTs === 'string' && rawTs.length > 0) {
          const parsed = Date.parse(rawTs);
          if (Number.isFinite(parsed)) {
            acc.startedAt = parsed;
            break;
          }
        }
      }
    }
  }
}

function scanTextLines(lines: Iterable<string>): ScanResult {
  const meta: { sessionId?: string; cwd?: string; startedAt?: number } = {};
  let estimatedTools = 0;
  let estimatedErrors = 0;
  let lineNo = 0;

  for (const rawLine of lines) {
    lineNo += 1;
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (
      lineNo <= HEADER_SCAN_LINES &&
      (meta.sessionId === undefined || meta.cwd === undefined || meta.startedAt === undefined)
    ) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          extractHeaderMetadata(parsed as Record<string, unknown>, meta);
        }
      } catch {
        // Ignore malformed header line.
      }
    }

    if (line.includes('"tool/call"') || line.includes('"tool_call"')) {
      estimatedTools += 1;
    }
    if (
      line.includes('"isError":true') ||
      line.includes('"isError": true') ||
      line.includes('"is_error":true') ||
      line.includes('"is_error": true')
    ) {
      estimatedErrors += 1;
    }
  }

  return {
    sessionId: meta.sessionId,
    cwd: meta.cwd,
    startedAt: meta.startedAt,
    estimatedTools,
    estimatedErrors,
  };
}

async function scanDshSessionFile(file: CandidateFile): Promise<ScanResult> {
  if (isDshZstdPath(file.filePath)) {
    try {
      const buf = await readFile(file.filePath);
      const decoded = decodeDshSessionBuffer(buf, file.filePath);
      if (decoded.text.length === 0) {
        return {
          sessionId: undefined,
          cwd: undefined,
          startedAt: undefined,
          estimatedTools: 0,
          estimatedErrors: 0,
        };
      }
      return scanTextLines(decoded.text.split(/\r?\n/u));
    } catch {
      return {
        sessionId: undefined,
        cwd: undefined,
        startedAt: undefined,
        estimatedTools: 0,
        estimatedErrors: 0,
      };
    }
  }

  const meta: { sessionId?: string; cwd?: string; startedAt?: number } = {};
  let estimatedTools = 0;
  let estimatedErrors = 0;
  let scannedLines = 0;

  const stream = createReadStream(file.filePath, { encoding: 'utf8' });
  stream.on('error', () => undefined);
  const rl = readline.createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });

  try {
    for await (const line of rl) {
      scannedLines += 1;
      if (
        scannedLines <= HEADER_SCAN_LINES &&
        (meta.sessionId === undefined || meta.cwd === undefined || meta.startedAt === undefined)
      ) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            extractHeaderMetadata(parsed as Record<string, unknown>, meta);
          }
        } catch {
          // Ignore malformed header line.
        }
      }
      if (line.includes('"tool/call"') || line.includes('"tool_call"')) {
        estimatedTools += 1;
      }
      if (
        line.includes('"isError":true') ||
        line.includes('"isError": true') ||
        line.includes('"is_error":true') ||
        line.includes('"is_error": true')
      ) {
        estimatedErrors += 1;
      }
    }
  } catch {
    // Keep partial scan result on concurrent truncation.
  } finally {
    rl.close();
    stream.close();
  }

  return {
    sessionId: meta.sessionId,
    cwd: meta.cwd,
    startedAt: meta.startedAt,
    estimatedTools,
    estimatedErrors,
  };
}

export async function discoverDshSessions(
  options?: DiscoverDshSessionsOptions,
): Promise<readonly DiscoveredSession[]> {
  const sessionsDir = options?.sessionsDir ?? defaultDshSessionsDir(options?.dshRoot);
  const limit =
    options?.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;

  const candidates = await collectDshSessionFiles(sessionsDir);
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const selected = candidates.slice(0, limit);

  const sessions: DiscoveredSession[] = [];
  for (const candidate of selected) {
    const fallback = inspectDshSourcePath(candidate.filePath);

    if (candidate.sizeBytes > MAX_ESTIMATE_BYTES) {
      sessions.push({
        sessionId: fallback.sessionId,
        agentType: DSH_AGENT_TYPE,
        sourcePath: candidate.filePath,
        cwd: '',
        modifiedAt: candidate.modifiedAt,
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    const scan = await scanDshSessionFile(candidate);
    sessions.push({
      sessionId: scan.sessionId ?? fallback.sessionId,
      agentType: DSH_AGENT_TYPE,
      sourcePath: candidate.filePath,
      cwd: scan.cwd ?? '',
      ...(scan.startedAt !== undefined ? { startedAt: scan.startedAt } : {}),
      modifiedAt: candidate.modifiedAt,
      sizeBytes: candidate.sizeBytes,
      estimatedTools: scan.estimatedTools,
      estimatedErrors: scan.estimatedErrors,
    });
  }

  return sessions;
}
