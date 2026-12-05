// ============================================================================
// 本机 WorkBuddy 会话发现器
//
// 目录约定：~/.workbuddy/projects/<sanitized-cwd>/<sessionId>.jsonl
// 注意：
// - 跳过 `*.file-rollback.ndjson` 与 `tool-results/` 目录；
// - 跳过 `subagents/` 目录（discoverSessions 只列顶层主会话）；
// - 结合 `workbuddy.db` 元数据补全 `cwd`（即便 JSONL 头部尚未携带 `cwd`）。
// ============================================================================

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

import type { DiscoveredSession } from '../../domain/types.js';
import {
  defaultWorkBuddyProjectsDir,
  defaultWorkBuddyRoot,
  readWorkBuddySessions,
} from './db-reader.js';
import { inspectWorkBuddySourcePath, WORKBUDDY_AGENT_TYPE } from './parser.js';

const DEFAULT_LIMIT = 50;
const MAX_ESTIMATE_BYTES = 32 * 1024 * 1024;
const HEADER_SCAN_LINES = 200;
const MAX_WALK_DEPTH = 3;

export interface DiscoverWorkBuddySessionsOptions {
  readonly workBuddyRoot?: string;
  readonly projectsDir?: string;
  readonly limit?: number;
}

interface CandidateFile {
  readonly filePath: string;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

async function collectTopLevelWorkBuddySessions(
  projectsDir: string,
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
      if (entry.name === 'tool-results' || entry.name === 'subagents') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= MAX_WALK_DEPTH) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (
        !entry.isFile() ||
        !entry.name.endsWith('.jsonl') ||
        entry.name.endsWith('.file-rollback.ndjson')
      ) {
        continue;
      }

      try {
        const info = await stat(fullPath);
        files.push({
          filePath: fullPath,
          modifiedAt: info.mtimeMs,
          sizeBytes: info.size,
        });
      } catch {
        // Ignore files removed concurrently.
      }
    }
  };

  await walk(projectsDir, 0);
  return files;
}

interface ScanResult {
  readonly sessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly estimatedTools: number;
  readonly estimatedErrors: number;
}

async function scanWorkBuddySessionFile(file: CandidateFile): Promise<ScanResult> {
  let sessionId: string | undefined;
  let cwd: string | undefined;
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
        (sessionId === undefined || cwd === undefined) &&
        scannedLines <= HEADER_SCAN_LINES &&
        (line.includes('"sessionId"') ||
          line.includes('"session-meta"') ||
          line.includes('"cwd"'))
      ) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const sid =
              typeof obj['sessionId'] === 'string' && obj['sessionId'].length > 0
                ? obj['sessionId']
                : obj['type'] === 'session-meta' &&
                    typeof obj['id'] === 'string' &&
                    obj['id'].length > 0
                  ? obj['id']
                  : undefined;
            if (sid !== undefined && sessionId === undefined) {
              sessionId = sid;
            }
            const directCwd = obj['cwd'];
            if (typeof directCwd === 'string' && directCwd.length > 0 && cwd === undefined) {
              cwd = directCwd;
            }
          }
        } catch {
          // Ignore malformed header line.
        }
      }

      if (line.includes('"type":"function_call"') || line.includes('"type": "function_call"')) {
        estimatedTools += 1;
      }
      if (
        (line.includes('"type":"function_call_result"') ||
          line.includes('"type": "function_call_result"')) &&
        (line.includes('"status":"failed"') ||
          line.includes('"status": "failed"') ||
          line.includes('"isError":true') ||
          line.includes('"is_error":true') ||
          /"error"\s*:\s*(?!"?null\b|false\b)/u.test(line))
      ) {
        estimatedErrors += 1;
      }
    }
  } catch {
    // Keep partial scan result if file is truncated mid-scan.
  } finally {
    rl.close();
    stream.close();
  }

  return { sessionId, cwd, estimatedTools, estimatedErrors };
}

export async function discoverWorkBuddySessions(
  options?: DiscoverWorkBuddySessionsOptions,
): Promise<readonly DiscoveredSession[]> {
  const workBuddyRoot = options?.workBuddyRoot ?? defaultWorkBuddyRoot();
  const projectsDir = options?.projectsDir ?? defaultWorkBuddyProjectsDir(workBuddyRoot);
  const limit =
    options?.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;

  const candidates = await collectTopLevelWorkBuddySessions(projectsDir);
  if (candidates.length === 0) return [];

  const dbSessions = readWorkBuddySessions({ workBuddyRoot });

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const selected = candidates.slice(0, limit);

  const sessions: DiscoveredSession[] = [];
  for (const candidate of selected) {
    const fallbackInfo = inspectWorkBuddySourcePath(candidate.filePath);

    if (candidate.sizeBytes > MAX_ESTIMATE_BYTES) {
      const dbMeta = dbSessions.get(fallbackInfo.sessionId);
      sessions.push({
        sessionId: fallbackInfo.sessionId,
        agentType: WORKBUDDY_AGENT_TYPE,
        sourcePath: candidate.filePath,
        cwd: dbMeta?.cwd ?? '',
        modifiedAt: candidate.modifiedAt,
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    const scan = await scanWorkBuddySessionFile(candidate);
    const resolvedSessionId = scan.sessionId ?? fallbackInfo.sessionId;
    const dbMeta = dbSessions.get(resolvedSessionId) ?? dbSessions.get(fallbackInfo.sessionId);

    sessions.push({
      sessionId: resolvedSessionId,
      agentType: WORKBUDDY_AGENT_TYPE,
      sourcePath: candidate.filePath,
      cwd: scan.cwd ?? dbMeta?.cwd ?? '',
      modifiedAt: candidate.modifiedAt,
      sizeBytes: candidate.sizeBytes,
      estimatedTools: scan.estimatedTools,
      estimatedErrors: scan.estimatedErrors,
    });
  }

  return sessions;
}
