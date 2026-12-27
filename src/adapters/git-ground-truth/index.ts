// ============================================================================
// GitGroundTruthAdapter — 只读 Git 工作区地面真值适配器
//
// 职责：给「Agent 声称自己改了什么」提供一份不可辩驳的外部事实对照。
// 约束（不可逾越）：
//   1. 纯只读：只跑 rev-parse / status / diff，绝不 add / commit / stash；
//      GIT_OPTIONAL_LOCKS=0 关闭 index.lock 写入，连锁文件都不碰。
//   2. 零 shell 拼接：全部走 execFile('git', [args...])，路径里的引号/分号/
//      反引号都只是普通字节，杜绝命令注入。
//   3. 绝不抛异常：目录不存在、不是 git 仓库、超时、git 未安装，统统降级为
//      isGitRepo: false 的空真值，让上层叙事层永远有东西可渲染。
// ============================================================================

import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type { GitFileDelta, GitFileStatus, WorkspaceGroundTruth } from '../../domain/types.js';
import type { GroundTruthPort } from '../../ports/index.js';

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_CONCURRENT_GIT_INSPECTS = 4;
/** 单个 git 命令的 stdout 上限；超限按失败处理（宁缺毋滥，不截断成假事实）。 */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const GIT_BINARY = 'git';
const MAX_UNTRACKED_LINE_COUNT_FILES = 24;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 4096;

export interface GitGroundTruthAdapterOptions {
  /** 单条 git 命令的超时毫秒数，默认 5000。 */
  readonly timeoutMs?: number;
  /** 最大并发 git inspect 数量，默认 4。 */
  readonly maxConcurrentInspects?: number;
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.createRelease();
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    return this.createRelease();
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next !== undefined) {
        next();
        return;
      }
      this.active = Math.max(0, this.active - 1);
    };
  }
}

const defaultInspectSemaphore = new AsyncSemaphore(MAX_CONCURRENT_GIT_INSPECTS);

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
}

interface StatusDigest {
  readonly modifiedFiles: readonly string[];
  readonly untrackedFiles: readonly string[];
  readonly statusesByPath: ReadonlyMap<string, GitFileStatus>;
}

interface NumstatCounts {
  readonly addedLines: number;
  readonly removedLines: number;
}

/**
 * 构造隔离的 git 环境变量：
 * - 清掉 GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / GIT_PREFIX，避免外层环境把
 *   「该看哪个仓库」重定向走，保证读到的是 cwd 自己的真值；
 * - 关掉分页与交互提示，任何情况下都不会挂住等待输入。
 */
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

/** 执行一条只读 git 命令；任何失败（非零退出 / 超时 / spawn 失败）都返回 ok:false。 */
function runGit(cwd: string, args: readonly string[], timeoutMs: number): Promise<GitResult> {
  return new Promise<GitResult>((resolve) => {
    execFile(
      GIT_BINARY,
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        env: buildGitEnv(),
      },
      (error, stdout) => {
        if (error) {
          resolve({ ok: false, stdout: '' });
          return;
        }
        resolve({ ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout) });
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

async function realpathSafe(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function resolveGitDirPath(
  target: string,
  flag: '--git-dir' | '--git-common-dir',
  timeoutMs: number,
  prefetched: GitResult,
): Promise<string | undefined> {
  const rawAbs = prefetched.ok ? prefetched.stdout.trim() : '';
  if (rawAbs.length > 0) {
    return realpathSafe(path.resolve(target, rawAbs));
  }
  const fallback = await runGit(target, ['rev-parse', flag], timeoutMs);
  const rawRel = fallback.ok ? fallback.stdout.trim() : '';
  if (rawRel.length === 0) {
    return undefined;
  }
  return realpathSafe(path.resolve(target, rawRel));
}

function stripHeadsPrefix(raw: string): string {
  return raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length) : raw;
}

/**
 * Pure predicate distinguishing Vigil-managed temporary isolation worktrees
 * (created under `.vigil-worktrees/` or on a `vigil/` branch) from user worktrees.
 */
export function isVigilManagedWorktreePath(
  canonicalRepoRoot: string,
  branch?: string,
): boolean {
  const segments = canonicalRepoRoot.split(/[\\/]+/u);
  if (segments.includes('.vigil-worktrees')) {
    return true;
  }
  if (branch !== undefined) {
    const normalizedBranch = stripHeadsPrefix(branch.trim());
    if (normalizedBranch.startsWith('vigil/')) {
      return true;
    }
  }
  return false;
}

function sortPaths(paths: Iterable<string>): string[] {
  return [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function classifyPorcelainStatus(indexStatus: string, worktreeStatus: string): GitFileStatus {
  if (indexStatus === 'D' || worktreeStatus === 'D') {
    return 'deleted';
  }
  if (indexStatus === 'R' || worktreeStatus === 'R') {
    return 'renamed';
  }
  if (
    indexStatus === 'A' ||
    worktreeStatus === 'A' ||
    indexStatus === 'C' ||
    worktreeStatus === 'C'
  ) {
    return 'added';
  }
  return 'modified';
}

/**
 * 解析 `git status --porcelain=v1 -uall -z`。
 * 之所以带 `-z`：路径里含空格/中文/引号时不会被加引号转义，且重命名条目
 * 会把旧路径单独放一个 NUL 字段（`RM new\0old\0`），解析无需猜 `->`。
 * 路径保持 git 原样（相对仓库根目录），与 `git status` 人类输出一致。
 */
function parsePorcelainStatus(stdout: string): StatusDigest {
  const modified = new Set<string>();
  const untracked = new Set<string>();
  const statusesByPath = new Map<string, GitFileStatus>();
  const fields = stdout.split('\0');

  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    // 最短合法条目形如 "M  a"（XY + 空格 + 至少 1 字符路径）。
    if (field === undefined || field.length < 4) continue;

    const indexStatus = field[0] ?? ' ';
    const worktreeStatus = field[1] ?? ' ';
    const filePath = field.slice(3);
    if (filePath.length === 0) continue;

    if (indexStatus === '?' && worktreeStatus === '?') {
      untracked.add(filePath);
      if (!statusesByPath.has(filePath)) {
        statusesByPath.set(filePath, 'untracked');
      }
      continue;
    }
    // `!!` 是 .gitignore 命中的忽略文件，不属于工作区变更。
    if (indexStatus === '!' && worktreeStatus === '!') continue;

    if (
      indexStatus === 'R' ||
      indexStatus === 'C' ||
      worktreeStatus === 'R' ||
      worktreeStatus === 'C'
    ) {
      // -z 下重命名/复制后紧跟一个字段是原路径，跳过它（真值只记当前路径）。
      i += 1;
    }

    // 其余全部算「已跟踪文件的变更」：M 修改 / A 新增 / D 删除 / T 类型变化 / U 冲突。
    modified.add(filePath);
    statusesByPath.set(filePath, classifyPorcelainStatus(indexStatus, worktreeStatus));
  }

  return {
    modifiedFiles: sortPaths(modified),
    untrackedFiles: sortPaths(untracked),
    statusesByPath,
  };
}

function resolveNumstatRenamePath(rawPath: string): string {
  let resolved = rawPath;
  if (/\{[^{}]* => [^{}]*\}/u.test(resolved)) {
    resolved = resolved
      .replace(/\{[^{}]* => ([^{}]*)\}/gu, '$1')
      .replace(/\/{2,}/gu, '/')
      .replace(/^\/+/u, '');
  } else {
    const arrowIndex = resolved.lastIndexOf(' => ');
    if (arrowIndex >= 0) {
      resolved = resolved.slice(arrowIndex + 4);
    }
  }
  return resolved;
}

function parseNumstat(stdout: string): Map<string, NumstatCounts> {
  const counts = new Map<string, NumstatCounts>();
  const lines = stdout.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/u, '');
    if (line.length === 0) continue;
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/u.exec(line);
    if (match === null) continue;
    const addedRaw = match[1];
    const removedRaw = match[2];
    const pathRaw = match[3];
    if (addedRaw === undefined || removedRaw === undefined || pathRaw === undefined) continue;

    const added = addedRaw === '-' ? 0 : Number.parseInt(addedRaw, 10);
    const removed = removedRaw === '-' ? 0 : Number.parseInt(removedRaw, 10);
    const filePath = resolveNumstatRenamePath(pathRaw);
    if (filePath.length === 0) continue;

    const existing = counts.get(filePath);
    counts.set(filePath, {
      addedLines: (existing?.addedLines ?? 0) + (Number.isFinite(added) ? added : 0),
      removedLines: (existing?.removedLines ?? 0) + (Number.isFinite(removed) ? removed : 0),
    });
  }
  return counts;
}

function mergeNumstats(
  first: ReadonlyMap<string, NumstatCounts>,
  second: ReadonlyMap<string, NumstatCounts>,
): Map<string, NumstatCounts> {
  const merged = new Map<string, NumstatCounts>();
  for (const source of [first, second]) {
    for (const [filePath, delta] of source) {
      const existing = merged.get(filePath);
      merged.set(filePath, {
        addedLines: (existing?.addedLines ?? 0) + delta.addedLines,
        removedLines: (existing?.removedLines ?? 0) + delta.removedLines,
      });
    }
  }
  return merged;
}

async function countFileLinesSafe(fullPath: string): Promise<number> {
  try {
    const info = await stat(fullPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_UNTRACKED_FILE_BYTES) {
      return 0;
    }
    const content = await readFile(fullPath);
    if (content.length === 0 || content.length > MAX_UNTRACKED_FILE_BYTES) {
      return 0;
    }
    const sniffEnd = Math.min(content.length, BINARY_SNIFF_BYTES);
    if (content.subarray(0, sniffEnd).includes(0)) {
      return 0;
    }
    let lines = 0;
    for (let i = 0; i < content.length; i += 1) {
      if (content[i] === 0x0a) {
        lines += 1;
      }
    }
    if (content[content.length - 1] !== 0x0a) {
      lines += 1;
    }
    return lines;
  } catch {
    return 0;
  }
}

async function countUntrackedFileLines(
  repoRoot: string,
  untrackedFiles: readonly string[],
): Promise<Map<string, number>> {
  const capped = untrackedFiles.slice(0, MAX_UNTRACKED_LINE_COUNT_FILES);
  const counts = await Promise.all(
    capped.map(async (relPath) => ({
      relPath,
      lines: await countFileLinesSafe(path.join(repoRoot, relPath)),
    })),
  );
  const map = new Map<string, number>();
  for (const item of counts) {
    map.set(item.relPath, item.lines);
  }
  return map;
}

function buildFileDeltas(
  statusesByPath: ReadonlyMap<string, GitFileStatus>,
  numstats: ReadonlyMap<string, NumstatCounts>,
  untrackedLines: ReadonlyMap<string, number>,
): GitFileDelta[] {
  const byPath = new Map<string, GitFileDelta>();
  for (const [filePath, counts] of numstats) {
    byPath.set(filePath, {
      path: filePath,
      status: statusesByPath.get(filePath) ?? 'modified',
      addedLines: counts.addedLines,
      removedLines: counts.removedLines,
    });
  }
  for (const [filePath, status] of statusesByPath) {
    if (status === 'untracked') {
      byPath.set(filePath, {
        path: filePath,
        status: 'untracked',
        addedLines: untrackedLines.get(filePath) ?? 0,
        removedLines: 0,
      });
    } else if (!byPath.has(filePath)) {
      byPath.set(filePath, {
        path: filePath,
        status,
        addedLines: 0,
        removedLines: 0,
      });
    }
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * 从 `git diff --stat` 输出里取最后一行汇总（如
 * `3 files changed, 42 insertions(+), 8 deletions(-)`）。
 * 不做逐文件列表——地面真值只需要「改了多大一片」，完整明细交给 status。
 */
function extractDiffStatSummary(stdout: string): string | undefined {
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? '').trim();
    if (line.length === 0) continue;
    if (!/^\d+ files? changed/.test(line)) continue;
    return line.replace(/\s+/g, ' ');
  }
  return undefined;
}

/**
 * 只读 Git 地面真值适配器。
 * 任何失败路径都返回 isGitRepo: false 的空真值，调用方无需 try/catch。
 */
export class GitGroundTruthAdapter implements GroundTruthPort {
  private readonly timeoutMs: number;
  private readonly inspectSemaphore: AsyncSemaphore;

  constructor(options?: GitGroundTruthAdapterOptions) {
    const requested = options?.timeoutMs;
    this.timeoutMs =
      typeof requested === 'number' && Number.isFinite(requested) && requested > 0
        ? Math.floor(requested)
        : DEFAULT_TIMEOUT_MS;
    const requestedMaxConcurrent = options?.maxConcurrentInspects;
    this.inspectSemaphore =
      typeof requestedMaxConcurrent === 'number' &&
      Number.isFinite(requestedMaxConcurrent) &&
      requestedMaxConcurrent > 0
        ? new AsyncSemaphore(Math.floor(requestedMaxConcurrent))
        : defaultInspectSemaphore;
  }

  async inspect(cwd: string): Promise<WorkspaceGroundTruth> {
    const capturedAt = Date.now();
    const empty: WorkspaceGroundTruth = {
      cwd,
      isGitRepo: false,
      modifiedFiles: [],
      untrackedFiles: [],
      capturedAt,
    };

    const target = typeof cwd === 'string' ? cwd : '';
    if (target.length === 0) return empty;

    try {
      // 目录不存在 / 不是目录：直接判定非仓库，绝不交给 git 去报错。
      if (!(await isExistingDirectory(target))) return empty;

      const release = await this.inspectSemaphore.acquire();
      try {
        // Phase 1: 合并仓库元数据探测（严禁把 HEAD 混入此处，否则 unborn HEAD 会退出 128）。
        const metaResult = await runGit(
          target,
          ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-dir', '--git-common-dir'],
          this.timeoutMs,
        );
        if (!metaResult.ok) return empty;
        const metaLines = metaResult.stdout.split(/\r?\n/u);
        if (metaLines[0]?.trim() !== 'true') return empty;

        const rawTopLevel = metaLines[1]?.trim() ?? '';
        const rawGitDir = metaLines[2]?.trim() ?? '';
        const rawGitCommonDir = metaLines[3]?.trim() ?? '';
        const repoRoot = rawTopLevel.length > 0 ? rawTopLevel : target;

        const gitDirResult: GitResult = { ok: rawGitDir.length > 0, stdout: rawGitDir };
        const gitCommonDirResult: GitResult = {
          ok: rawGitCommonDir.length > 0,
          stdout: rawGitCommonDir,
        };

        // Phase 2: --abbrev-ref 与 --short 为粘性参数，必须保持独立调用。
        const [branchResult, headCommitResult, statusResult] = await Promise.all([
          runGit(target, ['rev-parse', '--abbrev-ref', 'HEAD'], this.timeoutMs),
          runGit(target, ['rev-parse', '--short', 'HEAD'], this.timeoutMs),
          runGit(target, ['status', '--porcelain=v1', '-uall', '-z'], this.timeoutMs),
        ]);

        // 分支探测失败（空仓库 / 无提交 / 超时）不推翻仓库判定，只是拿不到分支名。
        const rawBranch = branchResult.ok ? branchResult.stdout.trim() : '';
        // detached HEAD 时 abbrev-ref 返回 "HEAD"，那不是分支名。
        const branch = rawBranch.length > 0 && rawBranch !== 'HEAD' ? rawBranch : undefined;

        const rawHeadCommit = headCommitResult.ok ? headCommitResult.stdout.trim() : '';
        const headCommit = rawHeadCommit.length > 0 ? rawHeadCommit : undefined;

        const [resolvedGitDir, resolvedGitCommonDir, canonicalRepoRoot] = await Promise.all([
          resolveGitDirPath(target, '--git-dir', this.timeoutMs, gitDirResult),
          resolveGitDirPath(target, '--git-common-dir', this.timeoutMs, gitCommonDirResult),
          realpathSafe(repoRoot),
        ]);
        const isWorktree =
          resolvedGitDir !== undefined && resolvedGitCommonDir !== undefined
            ? resolvedGitDir !== resolvedGitCommonDir
            : undefined;
        const mainRepoRoot =
          isWorktree === false
            ? canonicalRepoRoot
            : isWorktree === true && resolvedGitCommonDir !== undefined
              ? path.basename(resolvedGitCommonDir) === '.git'
                ? path.dirname(resolvedGitCommonDir)
                : resolvedGitCommonDir
              : undefined;

        let mainBranch: string | undefined;
        let isVigilManagedWorktree: boolean | undefined;
        if (isWorktree === true && mainRepoRoot !== undefined) {
          const mainBranchResult = await runGit(
            mainRepoRoot,
            ['rev-parse', '--abbrev-ref', 'HEAD'],
            this.timeoutMs,
          );
          const rawMainBranch = mainBranchResult.ok
            ? stripHeadsPrefix(mainBranchResult.stdout.trim())
            : '';
          mainBranch =
            rawMainBranch.length > 0 && rawMainBranch !== 'HEAD' ? rawMainBranch : undefined;
          isVigilManagedWorktree = isVigilManagedWorktreePath(canonicalRepoRoot, branch);
        }

        const digest: StatusDigest = statusResult.ok
          ? parsePorcelainStatus(statusResult.stdout)
          : { modifiedFiles: [], untrackedFiles: [], statusesByPath: new Map() };

        let diffStatSummary: string | undefined;
        let numstatMap: Map<string, NumstatCounts>;
        if (statusResult.ok && digest.modifiedFiles.length === 0) {
          // Clean tracked worktree fast path: skip git diff --stat and git diff --numstat HEAD.
          diffStatSummary = undefined;
          numstatMap = new Map();
        } else {
          const [diffResult, numstatHeadResult] = await Promise.all([
            runGit(target, ['diff', '--stat'], this.timeoutMs),
            runGit(
              target,
              [
                '-c',
                'core.quotePath=false',
                '-c',
                'diff.relative=false',
                'diff',
                '--numstat',
                'HEAD',
              ],
              this.timeoutMs,
            ),
          ]);
          diffStatSummary = diffResult.ok ? extractDiffStatSummary(diffResult.stdout) : undefined;

          if (numstatHeadResult.ok) {
            numstatMap = parseNumstat(numstatHeadResult.stdout);
          } else {
            // unborn HEAD（新 init 尚未有提交）时回退到 cached + unstaged numstat 合并。
            const [cachedNumstat, unstagedNumstat] = await Promise.all([
              runGit(
                target,
                [
                  '-c',
                  'core.quotePath=false',
                  '-c',
                  'diff.relative=false',
                  'diff',
                  '--cached',
                  '--numstat',
                ],
                this.timeoutMs,
              ),
              runGit(
                target,
                ['-c', 'core.quotePath=false', '-c', 'diff.relative=false', 'diff', '--numstat'],
                this.timeoutMs,
              ),
            ]);
            numstatMap = mergeNumstats(
              cachedNumstat.ok ? parseNumstat(cachedNumstat.stdout) : new Map(),
              unstagedNumstat.ok ? parseNumstat(unstagedNumstat.stdout) : new Map(),
            );
          }
        }

        const untrackedLines = await countUntrackedFileLines(repoRoot, digest.untrackedFiles);
        const fileDeltas = buildFileDeltas(digest.statusesByPath, numstatMap, untrackedLines);

        return {
          cwd,
          isGitRepo: true,
          ...(branch !== undefined ? { branch } : {}),
          ...(headCommit !== undefined ? { headCommit } : {}),
          ...(resolvedGitCommonDir !== undefined ? { gitCommonDir: resolvedGitCommonDir } : {}),
          ...(isWorktree !== undefined ? { isWorktree } : {}),
          ...(mainRepoRoot !== undefined ? { mainRepoRoot } : {}),
          ...(mainBranch !== undefined ? { mainBranch } : {}),
          ...(isVigilManagedWorktree !== undefined ? { isVigilManagedWorktree } : {}),
          modifiedFiles: digest.modifiedFiles,
          untrackedFiles: digest.untrackedFiles,
          fileDeltas,
          ...(diffStatSummary !== undefined ? { diffStatSummary } : {}),
          capturedAt,
        };
      } finally {
        release();
      }
    } catch {
      // 兜底：任何意外（权限、ENOTDIR、git 崩溃）都降级为「不是 git 仓库」。
      return empty;
    }
  }
}
