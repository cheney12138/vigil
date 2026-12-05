// ============================================================================
// 本机 Claude Code 会话发现器
//
// 目录约定：~/.claude/projects/<encoded-cwd>/<uuid>.jsonl
// 注意：
// - 跳过 `*claude-mem-observer-sessions*` 目录；
// - 跳过 `subagents/agent-*.jsonl` 侧链文件（discoverSessions 只列顶层主会话）。
// ============================================================================

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import type { DiscoveredSession } from '../../domain/types.js';
import { CLAUDE_CODE_AGENT_TYPE, inspectClaudeSourcePath } from './parser.js';

const DEFAULT_LIMIT = 50;
const MAX_ESTIMATE_BYTES = 32 * 1024 * 1024;
const HEADER_SCAN_LINES = 200;
const MAX_WALK_DEPTH = 3;

export function defaultClaudeRoot(): string {
  const envDir = process.env['CLAUDE_CONFIG_DIR']?.trim();
  return envDir !== undefined && envDir.length > 0
    ? envDir
    : path.join(os.homedir(), '.claude');
}

export function defaultClaudeProjectsDir(claudeRoot?: string): string {
  return path.join(claudeRoot ?? defaultClaudeRoot(), 'projects');
}

export interface DiscoverClaudeSessionsOptions {
  readonly claudeRoot?: string;
  readonly projectsDir?: string;
  readonly limit?: number;
}

interface CandidateFile {
  readonly filePath: string;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

async function collectTopLevelClaudeSessions(projectsDir: string): Promise<CandidateFile[]> {
  const files: CandidateFile[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.includes('claude-mem-observer-sessions')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Discover top-level sessions only: skip nested subagents/ directories.
        if (entry.name === 'subagents') continue;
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

  await walk(projectsDir, 0);
  return files;
}

interface ScanResult {
  readonly sessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly estimatedTools: number;
  readonly estimatedErrors: number;
}

async function scanClaudeSessionFile(file: CandidateFile): Promise<ScanResult> {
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
        (line.includes('"sessionId"') || line.includes('"cwd"') || line.includes('"workingDirectory"'))
      ) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            if (obj['isSidechain'] === true) continue;
            const sid = obj['sessionId'];
            if (typeof sid === 'string' && sid.length > 0 && sessionId === undefined) {
              sessionId = sid;
            }
            const directCwd = obj['cwd'];
            if (typeof directCwd === 'string' && directCwd.length > 0 && cwd === undefined) {
              cwd = directCwd;
            }
            if (cwd === undefined && obj['type'] === 'attachment') {
              const att = obj['attachment'];
              const snap =
                typeof att === 'object' && att !== null && !Array.isArray(att)
                  ? (att as Record<string, unknown>)['snapshot']
                  : undefined;
              const workDir =
                typeof snap === 'object' && snap !== null && !Array.isArray(snap)
                  ? (snap as Record<string, unknown>)['workingDirectory']
                  : undefined;
              if (typeof workDir === 'string' && workDir.length > 0) {
                cwd = workDir;
              }
            }
          }
        } catch {
          // Ignore malformed header line.
        }
      }

      if (line.includes('"type":"tool_use"') || line.includes('"type": "tool_use"')) {
        estimatedTools += 1;
      }
      if (line.includes('"is_error":true') || line.includes('"is_error": true')) {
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

export async function discoverClaudeSessions(
  options?: DiscoverClaudeSessionsOptions,
): Promise<readonly DiscoveredSession[]> {
  const projectsDir = options?.projectsDir ?? defaultClaudeProjectsDir(options?.claudeRoot);
  const limit =
    options?.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;

  const candidates = await collectTopLevelClaudeSessions(projectsDir);
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const selected = candidates.slice(0, limit);

  const sessions: DiscoveredSession[] = [];
  for (const candidate of selected) {
    const fallbackInfo = inspectClaudeSourcePath(candidate.filePath);

    if (candidate.sizeBytes > MAX_ESTIMATE_BYTES) {
      sessions.push({
        sessionId: fallbackInfo.sessionId,
        agentType: CLAUDE_CODE_AGENT_TYPE,
        sourcePath: candidate.filePath,
        cwd: '',
        modifiedAt: candidate.modifiedAt,
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    const scan = await scanClaudeSessionFile(candidate);
    sessions.push({
      sessionId: scan.sessionId ?? fallbackInfo.sessionId,
      agentType: CLAUDE_CODE_AGENT_TYPE,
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
