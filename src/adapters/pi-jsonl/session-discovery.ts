// ============================================================================
// 本机 Pi 会话发现器
//
// 目录约定：~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl
//           ~/.multica/pi-sessions/.../<timestamp>_<session-id>.jsonl
// 性能约束：对每个文件只做「一次流式单遍扫描」，同时拿到 session 头（sessionId /
// cwd）与粗略的工具/错误计数；先排序截断再扫描，避免对全量历史做大 IO。
// ============================================================================

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import type { DiscoveredSession } from '../../domain/types.js';

const PI_AGENT_TYPE = 'pi';
const DEFAULT_LIMIT = 50;
/** 超过该体量的文件跳过估算扫描（仍会返回基础元信息），防止卡住发现流程。 */
const MAX_ESTIMATE_BYTES = 32 * 1024 * 1024;
/** 只在文件头部若干行内寻找 session 头行。 */
const HEADER_SCAN_LINES = 200;
const MAX_WALK_DEPTH = 3;

export interface DiscoverPiSessionsOptions {
  sessionsRoot?: string;
  sessionsRoots?: readonly string[];
  homeDir?: string;
  limit?: number;
}

interface CandidateFile {
  readonly filePath: string;
  readonly dirName: string;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
}

function defaultSessionsRoots(homeDir = os.homedir()): readonly string[] {
  return [
    path.join(homeDir, '.pi', 'agent', 'sessions'),
    path.join(homeDir, '.multica', 'pi-sessions'),
  ];
}

/** `--Users-foo-bar--` → `/Users/foo/bar`（`-` 与 `/` 不可区分，仅尽力还原）。 */
function decodeCwdFromDirName(dirName: string): string {
  if (!dirName.startsWith('--') || !dirName.endsWith('--') || dirName.length <= 4) return '';
  const inner = dirName.slice(2, -2);
  return inner.length > 0 ? `/${inner.replace(/-/g, '/')}` : '';
}

export function isIgnoredPiSessionDirName(dirName: string): boolean {
  return dirName.toLowerCase() === 'subagent-artifacts';
}

export function isIgnoredPiSessionFileName(fileName: string): boolean {
  return !fileName.endsWith('.jsonl') || fileName.toLowerCase().endsWith('_transcript.jsonl');
}

function sessionIdFromFileName(fileName: string): string {
  const stem = fileName.endsWith('.jsonl') ? fileName.slice(0, -'.jsonl'.length) : fileName;
  const underscore = stem.lastIndexOf('_');
  const candidate = underscore >= 0 ? stem.slice(underscore + 1) : stem;
  return candidate.length > 0 ? candidate : stem;
}

async function collectJsonlFiles(root: string): Promise<CandidateFile[]> {
  const files: CandidateFile[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // 目录不可读：静默跳过，发现器本身不允许崩溃。
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (isIgnoredPiSessionDirName(entry.name) || depth >= MAX_WALK_DEPTH) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || isIgnoredPiSessionFileName(entry.name)) continue;

      try {
        const info = await stat(fullPath);
        files.push({
          filePath: fullPath,
          dirName: path.basename(path.dirname(fullPath)),
          modifiedAt: info.mtimeMs,
          sizeBytes: info.size,
        });
      } catch {
        // stat 失败（并发删除等）：跳过单个文件。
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

/**
 * 单遍流式扫描：抓首行 session 头 + 统计 toolResult / isError 出现次数。
 * 任何读取错误都降级为「仅基础元信息」，绝不抛出。
 */
async function scanSessionFile(file: CandidateFile): Promise<ScanResult> {
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let estimatedTools = 0;
  let estimatedErrors = 0;
  let scannedLines = 0;

  const stream = createReadStream(file.filePath, { encoding: 'utf8' });
  // 防止底层流 error 事件在 readline 未挂监听时变成未捕获异常。
  stream.on('error', () => undefined);
  const rl = readline.createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });

  try {
    for await (const line of rl) {
      scannedLines += 1;

      if (
        sessionId === undefined &&
        scannedLines <= HEADER_SCAN_LINES &&
        line.includes('"type":"session"')
      ) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const id = obj['id'];
            const cwdValue = obj['cwd'];
            if (typeof id === 'string' && id.length > 0) sessionId = id;
            if (typeof cwdValue === 'string' && cwdValue.length > 0) cwd = cwdValue;
          }
        } catch {
          // 头行损坏：继续扫描，最终回退到文件名/目录名推断。
        }
      }

      if (line.includes('"role":"toolResult"')) estimatedTools += 1;
      if (line.includes('"isError":true')) estimatedErrors += 1;
    }
  } catch {
    // 流读取中断（文件被并发截断等）：保留已扫描到的部分结果。
  } finally {
    rl.close();
    stream.close();
  }

  return { sessionId, cwd, estimatedTools, estimatedErrors };
}

export async function discoverPiSessions(
  options?: DiscoverPiSessionsOptions,
): Promise<readonly DiscoveredSession[]> {
  const roots =
    options?.sessionsRoot !== undefined
      ? [options.sessionsRoot]
      : options?.sessionsRoots !== undefined && options.sessionsRoots.length > 0
        ? [...options.sessionsRoots]
        : defaultSessionsRoots(options?.homeDir ?? os.homedir());
  const limit =
    options?.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : DEFAULT_LIMIT;

  const seenPaths = new Set<string>();
  const candidates: CandidateFile[] = [];
  for (const root of roots) {
    const found = await collectJsonlFiles(root);
    for (const file of found) {
      if (seenPaths.has(file.filePath)) continue;
      seenPaths.add(file.filePath);
      candidates.push(file);
    }
  }
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const selected = candidates.slice(0, limit);

  const sessions: DiscoveredSession[] = [];
  for (const candidate of selected) {
    const fallbackSessionId = sessionIdFromFileName(path.basename(candidate.filePath));
    const fallbackCwd = decodeCwdFromDirName(candidate.dirName);

    if (candidate.sizeBytes > MAX_ESTIMATE_BYTES) {
      sessions.push({
        sessionId: fallbackSessionId,
        agentType: PI_AGENT_TYPE,
        sourcePath: candidate.filePath,
        cwd: fallbackCwd,
        modifiedAt: candidate.modifiedAt,
        sizeBytes: candidate.sizeBytes,
      });
      continue;
    }

    const scan = await scanSessionFile(candidate);
    sessions.push({
      sessionId: scan.sessionId ?? fallbackSessionId,
      agentType: PI_AGENT_TYPE,
      sourcePath: candidate.filePath,
      cwd: scan.cwd ?? fallbackCwd,
      modifiedAt: candidate.modifiedAt,
      sizeBytes: candidate.sizeBytes,
      estimatedTools: scan.estimatedTools,
      estimatedErrors: scan.estimatedErrors,
    });
  }

  return sessions;
}
