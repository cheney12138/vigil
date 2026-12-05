// ============================================================================
// 本机 GitHub Copilot CLI (`copilot`) 会话发现器
//
// 目录约定：
// - `$COPILOT_HOME`（非空且去空白）或 `~/.copilot`；
// - 会话文件位于 `<copilotRoot>/session-state/*/events.jsonl`（按 `mtime` 倒序返回）。
// ============================================================================

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import type { DiscoveredSession } from '../../domain/types.js';
import { COPILOT_AGENT_TYPE, inspectCopilotSourcePath } from './parser.js';

const DEFAULT_LIMIT = 50;
const MAX_ESTIMATE_BYTES = 32 * 1024 * 1024;
const HEADER_SCAN_LINES = 40;
const MAX_WALK_DEPTH = 3;

export function defaultCopilotRoot(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env['COPILOT_HOME']?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return path.join(homeDir, '.copilot');
}

export function defaultCopilotSessionStateDir(copilotRoot?: string): string {
  return path.join(copilotRoot ?? defaultCopilotRoot(), 'session-state');
}

export function isCopilotSessionFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower === 'events.jsonl' || lower.endsWith('.jsonl');
}

export interface DiscoverCopilotSessionsOptions {
  readonly copilotRoot?: string;
  readonly sessionStateDir?: string;
  readonly limit?: number;
}

interface CandidateFile {
  readonly filePath: string;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

export async function collectCopilotSessionFiles(
  sessionStateDir: string,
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
      if (!entry.isFile() || entry.name.toLowerCase() !== 'events.jsonl') continue;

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

  await walk(sessionStateDir, 0);
  return files;
}

interface ScanResult {
  readonly sessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly estimatedTools: number;
  readonly estimatedErrors: number;
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function extractHeaderMetadata(
  obj: Record<string, unknown>,
  acc: { sessionId?: string; cwd?: string },
): void {
  const nestedData = asObj(obj['data']) ?? asObj(obj['payload']);
  const nestedContext = asObj(nestedData?.['context']) ?? asObj(nestedData?.['workspace']);
  const sources = [nestedContext, nestedData, obj].filter(
    (s): s is Record<string, unknown> => s !== undefined,
  );

  for (const src of sources) {
    if (acc.sessionId === undefined) {
      const sid = src['sessionId'] ?? src['session_id'];
      if (typeof sid === 'string' && sid.trim().length > 0) {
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
  }
}

async function scanCopilotSessionFile(file: CandidateFile): Promise<ScanResult> {
  const meta: { sessionId?: string; cwd?: string } = {};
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
        (meta.sessionId === undefined || meta.cwd === undefined)
      ) {
        try {
          const parsed = JSON.parse(line) as unknown;
          const obj = asObj(parsed);
          if (obj !== undefined) {
            extractHeaderMetadata(obj, meta);
          }
        } catch {
          // Ignore malformed header line.
        }
      }
      if (line.includes('"tool.execution_start"') || line.includes('"tool_execution_start"')) {
        estimatedTools += 1;
      }
      if (
        line.includes('"success":false') ||
        line.includes('"success": false') ||
        line.includes('"isError":true') ||
        line.includes('"isError": true') ||
        line.includes('"session.error"') ||
        line.includes('"session_error"')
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
    estimatedTools,
    estimatedErrors,
  };
}

export async function discoverCopilotSessions(
  options?: DiscoverCopilotSessionsOptions,
): Promise<readonly DiscoveredSession[]> {
  const sessionStateDir =
    options?.sessionStateDir ?? defaultCopilotSessionStateDir(options?.copilotRoot);
  const limit =
    options?.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;

  const candidates = await collectCopilotSessionFiles(sessionStateDir);
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const selected = candidates.slice(0, limit);

  const sessions: DiscoveredSession[] = [];
  for (const candidate of selected) {
    const fallback = inspectCopilotSourcePath(candidate.filePath);

    if (candidate.sizeBytes > MAX_ESTIMATE_BYTES) {
      sessions.push({
        sessionId: fallback.sessionId,
        agentType: COPILOT_AGENT_TYPE,
        sourcePath: candidate.filePath,
        cwd: '',
        modifiedAt: candidate.modifiedAt,
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    const scan = await scanCopilotSessionFile(candidate);
    sessions.push({
      sessionId: scan.sessionId ?? fallback.sessionId,
      agentType: COPILOT_AGENT_TYPE,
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
