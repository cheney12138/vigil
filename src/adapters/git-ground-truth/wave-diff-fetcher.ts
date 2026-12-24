// ============================================================================
// GitWaveDiffFetcher — Wave-Scoped Read-Only Diff Fetcher Adapter
//
// 职责：只针对当前 WorkWave 实际触达的文件子集（`codeChanges`）抓取只读 unified diff，
// 供 Layer 2 确定性 SilentRisk 雷达进行 0-Token 增量语义扫描。
// 约束：
//   1. 纯只读：GIT_OPTIONAL_LOCKS=0 + execFile('git', [...])，绝不修改工作区或索引。
//   2. 严格作用域与路径安全：拒绝 `..`、工作区外路径、`.git/` 与符号链接逃逸。
//   3. 绝不抛异常：任何 git / fs 异常或超时均降级为返回空数组 `[]`。
// ============================================================================

import { execFile } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { isStructuredSyntaxCheckPath } from '../../domain/file-classifier.js';
import type { WaveFileDiffInput } from '../../domain/types.js';
import type { WaveDiffFetchInput, WaveDiffFetcherPort } from '../../ports/index.js';
import {
  analyzeFileSemantics,
  isSemanticAuditableCodePath,
} from '../semantic-verification/index.js';

const GIT_BINARY = 'git';
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_MAX_FILES = 16;
const DEFAULT_MAX_BYTES_PER_FILE = 32_768;
const DEFAULT_MAX_TOTAL_BYTES = 196_608;
const MAX_SEMANTIC_FILE_BYTES = 128 * 1024;
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface GitWaveDiffFetcherOptions {
  /** 单条 git 命令超时毫秒数，默认 2500。 */
  readonly timeoutMs?: number;
  /** 单次最多抓取的文件数上限，默认 16。 */
  readonly maxFiles?: number;
  /** 单文件 diff 最大 UTF-8 字节数，默认 32_768。 */
  readonly defaultMaxBytesPerFile?: number;
  /** 单次请求总 diff 最大 UTF-8 字节数，默认 196_608。 */
  readonly defaultMaxTotalBytes?: number;
}

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly timedOut: boolean;
}

function positiveIntOrDefault(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  delete env['GIT_PREFIX'];
  env['GIT_OPTIONAL_LOCKS'] = '0';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_PAGER'] = 'cat';
  return env;
}

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  maxBufferBytes: number,
): Promise<GitResult> {
  return new Promise<GitResult>((resolve) => {
    execFile(
      GIT_BINARY,
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: maxBufferBytes,
        encoding: 'utf8',
        windowsHide: true,
        env: buildGitEnv(),
      },
      (error, stdout) => {
        if (error) {
          const timedOut =
            typeof (error as NodeJS.ErrnoException & { killed?: boolean }).killed === 'boolean' &&
            Boolean((error as NodeJS.ErrnoException & { killed?: boolean }).killed);
          resolve({ ok: false, stdout: '', timedOut });
          return;
        }
        resolve({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : String(stdout),
          timedOut: false,
        });
      },
    );
  });
}

async function isExistingDirectory(target: string): Promise<boolean> {
  try {
    const info = await stat(target);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

function isInsideDir(baseDir: string, candidate: string): boolean {
  const rel = path.relative(baseDir, candidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 严格规范化并校验路径：
 * - 将反斜杠转为 `/`、去掉前导 `./`、把 cwd 内的绝对路径转为相对路径；
 * - 拒绝任何包含 `..` 片段、工作区外部路径、空路径、NUL 字节或 `.git/` 路径；
 * - 去重并截断到 `maxFiles`。
 */
function normalizeAndValidatePaths(
  resolvedCwd: string,
  filePaths: readonly string[],
  maxFiles: number,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of filePaths) {
    if (result.length >= maxFiles) {
      break;
    }
    if (typeof rawPath !== 'string') {
      continue;
    }
    const trimmed = rawPath.trim();
    if (trimmed.length === 0 || trimmed.includes('\0')) {
      continue;
    }

    const slashPath = trimmed.replace(/\\/gu, '/');
    const rawSegments = slashPath.split('/');
    if (rawSegments.includes('..')) {
      continue;
    }

    const isAbsoluteInput =
      slashPath.startsWith('/') || /^[A-Za-z]:\//u.test(slashPath);

    let normalizedRel: string;
    if (isAbsoluteInput) {
      const resolvedTarget = path.resolve(slashPath);
      if (!isInsideDir(resolvedCwd, resolvedTarget)) {
        continue;
      }
      normalizedRel = path.relative(resolvedCwd, resolvedTarget).replace(/\\/gu, '/');
    } else {
      let stripped = slashPath;
      while (stripped.startsWith('./')) {
        stripped = stripped.slice(2);
      }
      const posixNorm = path.posix.normalize(stripped);
      if (
        posixNorm.length === 0 ||
        posixNorm === '.' ||
        posixNorm === '..' ||
        posixNorm.startsWith('../') ||
        posixNorm.startsWith('/')
      ) {
        continue;
      }
      const resolvedTarget = path.resolve(resolvedCwd, posixNorm);
      if (!isInsideDir(resolvedCwd, resolvedTarget)) {
        continue;
      }
      normalizedRel = posixNorm;
    }

    const segments = normalizedRel.split('/');
    if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
      continue;
    }
    const firstSegment = (segments[0] ?? '').toLowerCase();
    if (firstSegment === '.git') {
      continue;
    }

    if (!seen.has(normalizedRel)) {
      seen.add(normalizedRel);
      result.push(normalizedRel);
    }
  }

  return result;
}

/** 在不劈开多字节 UTF-8 字符的前提下截取最多 `maxBytes` 字节。 */
function decodeUtf8Prefix(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) {
    return '';
  }
  if (buf.length <= maxBytes) {
    return buf.toString('utf8');
  }
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return end > 0 ? buf.subarray(0, end).toString('utf8') : '';
}

function clipUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return '';
  }
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return text;
  }
  return decodeUtf8Prefix(buf, maxBytes);
}

function resolveChunkCwdPath(
  chunkLines: readonly string[],
  exactHeaderMap: ReadonlyMap<string, string>,
  repoToCwdPath: ReadonlyMap<string, string>,
): string | undefined {
  const headerLine = chunkLines[0];
  if (headerLine === undefined || !headerLine.startsWith('diff --git ')) {
    return undefined;
  }
  const headerRest = headerLine.slice('diff --git '.length);
  const directMatch = exactHeaderMap.get(headerRest);
  if (directMatch !== undefined) {
    return directMatch;
  }

  for (let i = 1; i < chunkLines.length; i += 1) {
    const line = chunkLines[i];
    if (line === undefined || line.startsWith('@@')) {
      break;
    }
    if (line.startsWith('+++ b/')) {
      const candidate = repoToCwdPath.get(line.slice('+++ b/'.length).replace(/\t$/u, ''));
      if (candidate !== undefined) {
        return candidate;
      }
    } else if (line.startsWith('--- a/')) {
      const candidate = repoToCwdPath.get(line.slice('--- a/'.length).replace(/\t$/u, ''));
      if (candidate !== undefined) {
        return candidate;
      }
    } else if (line.startsWith('rename to ')) {
      const candidate = repoToCwdPath.get(line.slice('rename to '.length));
      if (candidate !== undefined) {
        return candidate;
      }
    } else if (line.startsWith('rename from ')) {
      const candidate = repoToCwdPath.get(line.slice('rename from '.length));
      if (candidate !== undefined) {
        return candidate;
      }
    }
  }

  for (const [repoPath, cwdPath] of repoToCwdPath) {
    if (headerRest.endsWith(` b/${repoPath}`) || headerRest.startsWith(`a/${repoPath} `)) {
      return cwdPath;
    }
  }
  return undefined;
}

function splitGitDiffByFile(
  stdout: string,
  repoToCwdPath: ReadonlyMap<string, string>,
): Map<string, string> {
  const result = new Map<string, string>();
  if (stdout.trim().length === 0) {
    return result;
  }

  const exactHeaderMap = new Map<string, string>();
  for (const [repoPath, cwdPath] of repoToCwdPath) {
    exactHeaderMap.set(`a/${repoPath} b/${repoPath}`, cwdPath);
  }

  const lines = stdout.split(/\r?\n/u);
  let currentLines: string[] = [];

  const flushChunk = (): void => {
    if (currentLines.length === 0) {
      return;
    }
    const cwdPath = resolveChunkCwdPath(currentLines, exactHeaderMap, repoToCwdPath);
    if (cwdPath !== undefined) {
      const section = currentLines.join('\n').trimEnd();
      if (section.length > 0) {
        const existing = result.get(cwdPath);
        result.set(cwdPath, existing === undefined ? section : `${existing}\n${section}`);
      }
    }
    currentLines = [];
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushChunk();
      currentLines.push(line);
    } else if (currentLines.length > 0) {
      currentLines.push(line);
    }
  }
  flushChunk();

  return result;
}

function mergeDiffMaps(
  first: ReadonlyMap<string, string>,
  second: ReadonlyMap<string, string>,
): Map<string, string> {
  const merged = new Map<string, string>();
  for (const source of [first, second]) {
    for (const [filePath, diff] of source) {
      if (diff.length === 0) {
        continue;
      }
      const existing = merged.get(filePath);
      merged.set(filePath, existing === undefined ? diff : `${existing}\n${diff}`);
    }
  }
  return merged;
}

async function synthesizeUntrackedFileDiff(
  resolvedCwd: string,
  realCwd: string,
  cwdRelPath: string,
  maxBytesPerFile: number,
): Promise<string | undefined> {
  try {
    const fullPath = path.resolve(resolvedCwd, cwdRelPath);
    if (!isInsideDir(resolvedCwd, fullPath)) {
      return undefined;
    }
    const info = await lstat(fullPath);
    if (!info.isFile() || info.size <= 0 || info.size > maxBytesPerFile * 2) {
      return undefined;
    }
    const realTarget = await realpath(fullPath);
    if (!isInsideDir(realCwd, realTarget)) {
      return undefined;
    }

    const rawBuffer = await readFile(fullPath);
    const slice =
      rawBuffer.length > maxBytesPerFile ? rawBuffer.subarray(0, maxBytesPerFile) : rawBuffer;
    if (slice.length === 0 || slice.includes(0)) {
      return undefined;
    }

    const decoded = decodeUtf8Prefix(slice, maxBytesPerFile);
    if (decoded.length === 0) {
      return undefined;
    }

    const normalized = decoded.replace(/\r\n/gu, '\n');
    const bodyText = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
    const lines = bodyText.split('\n');
    const addedLines = lines.map((line) => `+${line}`).join('\n');
    return `@@ -0,0 +1,${lines.length} @@\n${addedLines}`;
  } catch {
    return undefined;
  }
}

async function readSafeWorkspaceTextFile(
  resolvedCwd: string,
  realCwd: string,
  cwdRelPath: string,
  maxBytes: number,
): Promise<string> {
  try {
    const fullPath = path.resolve(resolvedCwd, cwdRelPath);
    const linkInfo = await lstat(fullPath);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      return '';
    }
    if (linkInfo.size <= 0 || linkInfo.size > maxBytes) {
      return '';
    }
    const realTarget = await realpath(fullPath);
    if (!isInsideDir(realCwd, realTarget)) {
      return '';
    }
    const rawBuffer = await readFile(fullPath);
    if (rawBuffer.length === 0 || rawBuffer.includes(0)) {
      return '';
    }
    return rawBuffer.toString('utf8');
  } catch {
    return '';
  }
}

export class GitWaveDiffFetcher implements WaveDiffFetcherPort {
  private readonly timeoutMs: number;
  private readonly maxFiles: number;
  private readonly defaultMaxBytesPerFile: number;
  private readonly defaultMaxTotalBytes: number;

  constructor(options?: GitWaveDiffFetcherOptions) {
    this.timeoutMs = positiveIntOrDefault(options?.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.maxFiles = positiveIntOrDefault(options?.maxFiles, DEFAULT_MAX_FILES);
    this.defaultMaxBytesPerFile = positiveIntOrDefault(
      options?.defaultMaxBytesPerFile,
      DEFAULT_MAX_BYTES_PER_FILE,
    );
    this.defaultMaxTotalBytes = positiveIntOrDefault(
      options?.defaultMaxTotalBytes,
      DEFAULT_MAX_TOTAL_BYTES,
    );
  }

  async fetchWaveDiffs(input: WaveDiffFetchInput): Promise<readonly WaveFileDiffInput[]> {
    try {
      const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
      if (rawCwd.length === 0) {
        return [];
      }

      const resolvedCwd = path.resolve(rawCwd);
      const validatedPaths = normalizeAndValidatePaths(
        resolvedCwd,
        input.filePaths,
        this.maxFiles,
      );
      if (validatedPaths.length === 0) {
        return [];
      }

      if (!(await isExistingDirectory(resolvedCwd))) {
        return [];
      }

      const maxBytesPerFile = positiveIntOrDefault(
        input.maxBytesPerFile,
        this.defaultMaxBytesPerFile,
      );
      const maxTotalBytes = positiveIntOrDefault(
        input.maxTotalBytes,
        this.defaultMaxTotalBytes,
      );
      const gitMaxBuffer = Math.max(MAX_GIT_OUTPUT_BYTES, maxTotalBytes * 4);

      const topLevelResult = await runGit(
        resolvedCwd,
        ['rev-parse', '--show-toplevel'],
        this.timeoutMs,
        gitMaxBuffer,
      );
      const rawRepoRoot = topLevelResult.ok ? topLevelResult.stdout.trim() : '';
      if (rawRepoRoot.length === 0) {
        return [];
      }

      const [realCwd, realRepoRoot] = await Promise.all([
        safeRealpath(resolvedCwd),
        safeRealpath(rawRepoRoot),
      ]);
      const cwdRelToRepo = path.relative(realRepoRoot, realCwd).replace(/\\/gu, '/');
      if (cwdRelToRepo.startsWith('..') || path.isAbsolute(cwdRelToRepo)) {
        return [];
      }

      const repoToCwdPath = new Map<string, string>();
      for (const cwdPath of validatedPaths) {
        const repoPath = cwdRelToRepo.length === 0 ? cwdPath : `${cwdRelToRepo}/${cwdPath}`;
        repoToCwdPath.set(repoPath, cwdPath);
      }

      let diffByPath: Map<string, string>;
      const headDiff = await runGit(
        resolvedCwd,
        [
          '-c',
          'core.quotePath=false',
          '-c',
          'diff.relative=false',
          'diff',
          '--unified=0',
          '--no-color',
          'HEAD',
          '--',
          ...validatedPaths,
        ],
        this.timeoutMs,
        gitMaxBuffer,
      );

      if (headDiff.ok) {
        diffByPath = splitGitDiffByFile(headDiff.stdout, repoToCwdPath);
      } else if (headDiff.timedOut) {
        return [];
      } else {
        // 仅当 HEAD 尚未诞生（unborn HEAD）时回退到 cached + unstaged 合并。
        const headExists = await runGit(
          resolvedCwd,
          ['rev-parse', '--verify', '--quiet', 'HEAD'],
          this.timeoutMs,
          gitMaxBuffer,
        );
        if (headExists.ok || headExists.timedOut) {
          diffByPath = new Map();
        } else {
          const [cachedDiff, unstagedDiff] = await Promise.all([
            runGit(
              resolvedCwd,
              [
                '-c',
                'core.quotePath=false',
                '-c',
                'diff.relative=false',
                'diff',
                '--cached',
                '--unified=0',
                '--no-color',
                '--',
                ...validatedPaths,
              ],
              this.timeoutMs,
              gitMaxBuffer,
            ),
            runGit(
              resolvedCwd,
              [
                '-c',
                'core.quotePath=false',
                '-c',
                'diff.relative=false',
                'diff',
                '--unified=0',
                '--no-color',
                '--',
                ...validatedPaths,
              ],
              this.timeoutMs,
              gitMaxBuffer,
            ),
          ]);
          diffByPath = mergeDiffMaps(
            cachedDiff.ok ? splitGitDiffByFile(cachedDiff.stdout, repoToCwdPath) : new Map(),
            unstagedDiff.ok ? splitGitDiffByFile(unstagedDiff.stdout, repoToCwdPath) : new Map(),
          );
        }
      }

      const candidateItems: Array<{
        readonly cwdPath: string;
        readonly repoPath: string;
        readonly unifiedDiff: string;
        readonly isUntracked: boolean;
      }> = [];
      const untrackedSet = new Set<string>();
      const missingPaths = validatedPaths.filter((p) => !diffByPath.has(p));
      if (missingPaths.length > 0) {
        const untrackedResult = await runGit(
          resolvedCwd,
          [
            '-c',
            'core.quotePath=false',
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z',
            '--',
            ...missingPaths,
          ],
          this.timeoutMs,
          gitMaxBuffer,
        );
        if (untrackedResult.ok && untrackedResult.stdout.length > 0) {
          const missingSet = new Set(missingPaths);
          const untrackedPaths = untrackedResult.stdout
            .split('\0')
            .filter((entry) => entry.length > 0 && missingSet.has(entry));
          const synthesizedList = await Promise.all(
            untrackedPaths.map(async (cwdRelPath) => ({
              cwdRelPath,
              diff: await synthesizeUntrackedFileDiff(
                resolvedCwd,
                realCwd,
                cwdRelPath,
                maxBytesPerFile,
              ),
            })),
          );
          for (const item of synthesizedList) {
            if (item.diff !== undefined && item.diff.length > 0) {
              diffByPath.set(item.cwdRelPath, item.diff);
              untrackedSet.add(item.cwdRelPath);
            }
          }
        }
      }

      let remainingTotalBytes = maxTotalBytes;
      for (const cwdPath of validatedPaths) {
        if (remainingTotalBytes <= 0) {
          break;
        }
        const rawDiff = diffByPath.get(cwdPath);
        if (rawDiff === undefined || rawDiff.length === 0) {
          continue;
        }
        const budget = Math.min(maxBytesPerFile, remainingTotalBytes);
        const clipped = clipUtf8(rawDiff, budget);
        if (clipped.length === 0) {
          continue;
        }
        remainingTotalBytes -= Buffer.byteLength(clipped, 'utf8');
        const repoPath = cwdRelToRepo.length === 0 ? cwdPath : `${cwdRelToRepo}/${cwdPath}`;
        candidateItems.push({
          cwdPath,
          repoPath,
          unifiedDiff: clipped,
          isUntracked: untrackedSet.has(cwdPath),
        });
      }

      const results = await Promise.all(
        candidateItems.map(async (item): Promise<WaveFileDiffInput> => {
          const needsSyntaxContent = isStructuredSyntaxCheckPath(item.cwdPath);
          if (!isSemanticAuditableCodePath(item.cwdPath)) {
            if (needsSyntaxContent) {
              const afterContent = await readSafeWorkspaceTextFile(
                resolvedCwd,
                realCwd,
                item.cwdPath,
                131_072,
              );
              if (afterContent.length > 0) {
                return {
                  filePath: item.cwdPath,
                  unifiedDiff: item.unifiedDiff,
                  afterContent,
                };
              }
            }
            return {
              filePath: item.cwdPath,
              unifiedDiff: item.unifiedDiff,
            };
          }
          const [beforeResult, afterContent] = await Promise.all([
            item.isUntracked || !headDiff.ok
              ? Promise.resolve<GitResult>({ ok: false, stdout: '', timedOut: false })
              : runGit(
                  resolvedCwd,
                  ['show', `HEAD:${item.repoPath}`],
                  this.timeoutMs,
                  MAX_SEMANTIC_FILE_BYTES * 2,
                ),
            readSafeWorkspaceTextFile(
              resolvedCwd,
              realCwd,
              item.cwdPath,
              MAX_SEMANTIC_FILE_BYTES,
            ),
          ]);
          const beforeContent =
            beforeResult.ok && Buffer.byteLength(beforeResult.stdout, 'utf8') <= MAX_SEMANTIC_FILE_BYTES
              ? beforeResult.stdout
              : '';
          const semantics = analyzeFileSemantics({
            filePath: item.cwdPath,
            beforeContent,
            afterContent,
            unifiedDiff: item.unifiedDiff,
          });
          return {
            filePath: item.cwdPath,
            unifiedDiff: item.unifiedDiff,
            ...(needsSyntaxContent && afterContent.length > 0 ? { afterContent } : {}),
            ...(semantics.semanticFindings.length > 0
              ? { semanticFindings: semantics.semanticFindings }
              : {}),
            ...(semantics.semanticTestAudited ? { semanticTestAudited: true } : {}),
            ...(semantics.contractChanges.length > 0
              ? { contractChanges: semantics.contractChanges }
              : {}),
            ...(semantics.symbolReferences.length > 0
              ? { symbolReferences: semantics.symbolReferences }
              : {}),
          };
        }),
      );

      return results;
    } catch {
      return [];
    }
  }
}
