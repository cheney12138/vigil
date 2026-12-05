// ============================================================================
// 本机 Codex 会话发现器
//
// 目录约定：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
// 性能约束：先按 mtime 排序并截断至 limit，再流式单遍扫描头部与粗略统计。
// ============================================================================

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

import type { DiscoveredSession } from '../../domain/types.js';
import { defaultCodexSessionsDir } from './db-reader.js';
import { CODEX_AGENT_TYPE, sessionIdFromCodexPath } from './parser.js';

const DEFAULT_LIMIT = 50;
const MAX_ESTIMATE_BYTES = 32 * 1024 * 1024;
const HEADER_SCAN_LINES = 200;
const MAX_WALK_DEPTH = 4;

export interface DiscoverCodexSessionsOptions {
  readonly codexRoot?: string;
  readonly sessionsDir?: string;
  readonly limit?: number;
}

interface CandidateFile {
  readonly filePath: string;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

async function collectCodexJsonlFiles(root: string): Promise<CandidateFile[]> {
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
        if (depth >= MAX_WALK_DEPTH) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;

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

  await walk(root, 0);
  return files;
}

interface ScanResult {
  readonly sessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly estimatedTools: number;
  readonly estimatedErrors: number;
}

async function scanCodexSessionFile(file: CandidateFile): Promise<ScanResult> {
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
        (line.includes('"session_meta"') || line.includes('"turn_context"'))
      ) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const type = obj['type'];
            const payload = obj['payload'];
            if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
              const p = payload as Record<string, unknown>;
              if (type === 'session_meta') {
                const sid = p['id'] ?? p['session_id'];
                if (typeof sid === 'string' && sid.length > 0 && sessionId === undefined) {
                  sessionId = sid;
                }
                if (typeof p['cwd'] === 'string' && p['cwd'].length > 0 && cwd === undefined) {
                  cwd = p['cwd'];
                }
              } else if (type === 'turn_context') {
                if (typeof p['cwd'] === 'string' && p['cwd'].length > 0 && cwd === undefined) {
                  cwd = p['cwd'];
                }
              }
            }
          }
        } catch {
          // Ignore malformed header line.
        }
      }

      if (
        line.includes('"function_call"') ||
        line.includes('"custom_tool_call"') ||
        line.includes('"local_shell_call"')
      ) {
        estimatedTools += 1;
      }
      if (
        /\\?"is_error\\?":\s*true/u.test(line) ||
        /\\?"exit_code\\?":\s*(?:-?[1-9]\d*)/u.test(line) ||
        /Exit code:\s*(?:-?[1-9]\d*)/iu.test(line)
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

export async function discoverCodexSessions(
  options?: DiscoverCodexSessionsOptions,
): Promise<readonly DiscoveredSession[]> {
  const sessionsDir = options?.sessionsDir ?? defaultCodexSessionsDir(options?.codexRoot);
  const limit =
    options?.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;

  const candidates = await collectCodexJsonlFiles(sessionsDir);
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const selected = candidates.slice(0, limit);

  const sessions: DiscoveredSession[] = [];
  for (const candidate of selected) {
    const fallbackSessionId = sessionIdFromCodexPath(candidate.filePath);

    if (candidate.sizeBytes > MAX_ESTIMATE_BYTES) {
      sessions.push({
        sessionId: fallbackSessionId,
        agentType: CODEX_AGENT_TYPE,
        sourcePath: candidate.filePath,
        cwd: '',
        modifiedAt: candidate.modifiedAt,
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    const scan = await scanCodexSessionFile(candidate);
    sessions.push({
      sessionId: scan.sessionId ?? fallbackSessionId,
      agentType: CODEX_AGENT_TYPE,
      sourcePath: candidate.filePath,
      cwd: scan.cwd ?? '',
      modifiedAt: candidate.modifiedAt,
      sizeBytes: candidate.sizeBytes,
      estimatedTools: scan.estimatedTools,
      estimatedErrors: scan.estimatedErrors,
    });
  }

  return sessions;
}
