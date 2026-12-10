// ============================================================================
// GitWorktreeManager — 隔离 Git Worktree 生命周期与安全合回适配器
//
// 安全红线（不可逾越）：
//   1. 零 shell 拼接：所有 git 命令均走 execFile('git', args, { cwd, timeout })。
//   2. 主仓脏区保护：mergeWorktreeBack 前检查主仓 git status --porcelain，非空拒绝。
//   3. Worktree 脏区保护：mergeWorktreeBack 与非 force removeWorktree 均检查 worktree 脏区。
//   4. 强制安全快照：mergeWorktreeBack 执行合回前必须先调用 checkpointAdapter.capture，
//      失败则中止合回，严禁盲合并。
//   5. 冲突自动回滚：git merge 失败时立即提取 conflictFiles 并执行 git merge --abort
//      （squash 场景执行 git reset --merge），保证主仓 100% 干净。
//   6. 严禁移除主仓：removeWorktree 显式拦截 worktreePath === mainRepoRoot。
// ============================================================================

import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type {
  GitWorktreePort,
  WorktreeActionResult,
  WorktreeCreateInput,
  WorktreeDiffSummary,
  WorktreeInspectInput,
  WorktreeMergeBackInput,
  WorktreeMergeStrategy,
  WorktreeRemoveInput,
} from '../../ports/index.js';
import { GitWaveCheckpointAdapter } from './wave-checkpoint.js';

const GIT_BINARY = 'git';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_SLUG_LENGTH = 32;
const MAX_UNTRACKED_LINE_COUNT_FILES = 32;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 4096;

export interface GitWorktreeManagerOptions {
  readonly checkpointAdapter?: Pick<GitWaveCheckpointAdapter, 'capture'>;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

interface GitCmdResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface PorcelainEntry {
  readonly path: string;
  readonly untracked: boolean;
  readonly unmerged: boolean;
}

function positiveIntOrDefault(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function buildGitEnv(readOnly: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  delete env['GIT_PREFIX'];
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_PAGER'] = 'cat';
  if (readOnly) {
    env['GIT_OPTIONAL_LOCKS'] = '0';
  } else {
    delete env['GIT_OPTIONAL_LOCKS'];
  }
  return env;
}

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  options?: { readonly readOnly?: boolean },
): Promise<GitCmdResult> {
  const readOnly = options?.readOnly ?? true;
  return new Promise<GitCmdResult>((resolve) => {
    execFile(
      GIT_BINARY,
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        env: buildGitEnv(readOnly),
      },
      (error, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (error) {
          const code = (error as { code?: unknown }).code;
          resolve({
            ok: false,
            exitCode: typeof code === 'number' ? code : null,
            stdout: outStr,
            stderr: errStr.trim(),
          });
          return;
        }
        resolve({
          ok: true,
          exitCode: 0,
          stdout: outStr,
          stderr: errStr.trim(),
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

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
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

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function sanitizeSlug(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/gu, '');
  return normalized.length > 0 ? normalized : 'task';
}

function formatShortTs(nowMs: number): string {
  const safeMs = Number.isFinite(nowMs) ? Math.max(0, Math.floor(nowMs)) : Date.now();
  return safeMs.toString(36);
}

function parsePorcelainEntries(stdout: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  const fields = stdout.split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field === undefined || field.length < 4) continue;
    const x = field[0] ?? ' ';
    const y = field[1] ?? ' ';
    const filePath = field.slice(3);
    if (filePath.length === 0) continue;
    if (x === '!' && y === '!') continue;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
    const untracked = x === '?' && y === '?';
    const unmerged =
      x === 'U' ||
      y === 'U' ||
      (x === 'A' && y === 'A') ||
      (x === 'D' && y === 'D');
    entries.push({ path: filePath, untracked, unmerged });
  }
  return entries;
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

function parseNumstatTotals(stdout: string): {
  readonly files: Set<string>;
  readonly addedLines: number;
  readonly removedLines: number;
} {
  const files = new Set<string>();
  let addedLines = 0;
  let removedLines = 0;
  for (const rawLine of stdout.split('\n')) {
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
    if (Number.isFinite(added)) addedLines += added;
    if (Number.isFinite(removed)) removedLines += removed;
    const filePath = resolveNumstatRenamePath(pathRaw);
    if (filePath.length > 0) {
      files.add(filePath);
    }
  }
  return { files, addedLines, removedLines };
}

async function countUntrackedFileLinesSafe(fullPath: string): Promise<number> {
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

function sortUniqueStrings(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export class GitWorktreeManager implements GitWorktreePort {
  private readonly checkpointAdapter: Pick<GitWaveCheckpointAdapter, 'capture'>;
  private readonly timeoutMs: number;
  private readonly nowFn: () => number;

  constructor(options: GitWorktreeManagerOptions = {}) {
    this.checkpointAdapter = options.checkpointAdapter ?? new GitWaveCheckpointAdapter();
    this.timeoutMs = positiveIntOrDefault(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.nowFn = options.now ?? (() => Date.now());
  }

  async createIsolatedWorktree(input: WorktreeCreateInput): Promise<WorktreeActionResult> {
    const repoRootInput = nonEmpty(input.repoRoot);
    if (repoRootInput === undefined) {
      return {
        action: 'create',
        ok: false,
        summary: '缺少 repoRoot 参数',
        error: 'INVALID_REQUEST',
      };
    }

    const resolved = await this.resolveRepoPaths(repoRootInput);
    if (resolved === null) {
      return {
        action: 'create',
        ok: false,
        summary: '目标目录不是有效的 Git 仓库',
        error: 'NOT_A_GIT_REPO',
      };
    }

    const { mainRepoRoot } = resolved;
    const baseRef = nonEmpty(input.baseRef) ?? 'HEAD';
    const baseVerify = await runGit(
      mainRepoRoot,
      ['rev-parse', '--verify', `${baseRef}^{commit}`],
      this.timeoutMs,
    );
    if (!baseVerify.ok) {
      return {
        action: 'create',
        ok: false,
        summary: `基线引用无效或仓库尚无提交：${baseRef}`,
        mainRepoRoot,
        error: baseVerify.stderr || 'INVALID_BASE_REF',
      };
    }

    const slug = sanitizeSlug(input.branchSlug);
    const shortTs = formatShortTs(this.nowFn());
    const explicitTargetDir = nonEmpty(input.targetDir);
    const repoBaseName = path.basename(mainRepoRoot);
    const defaultParent = path.join(path.dirname(mainRepoRoot), '.vigil-worktrees');

    let branch = `vigil/${slug}-${shortTs}`;
    let targetPath =
      explicitTargetDir !== undefined
        ? path.resolve(mainRepoRoot, explicitTargetDir)
        : path.join(defaultParent, `${repoBaseName}-${slug}-${shortTs}`);

    for (let attempt = 0; attempt < 50; attempt += 1) {
      const suffix = attempt === 0 ? shortTs : `${shortTs}-${attempt}`;
      branch = `vigil/${slug}-${suffix}`;
      const branchExists = await runGit(
        mainRepoRoot,
        ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
        this.timeoutMs,
      );
      if (explicitTargetDir === undefined) {
        targetPath = path.join(defaultParent, `${repoBaseName}-${slug}-${suffix}`);
        const dirOccupied = await pathExists(targetPath);
        if (!branchExists.ok && !dirOccupied) {
          break;
        }
      } else if (!branchExists.ok) {
        break;
      }
      if (attempt === 49) {
        return {
          action: 'create',
          ok: false,
          summary: '无法分配不冲突的 Worktree 分支或路径',
          mainRepoRoot,
          error: 'WORKTREE_NAME_COLLISION',
        };
      }
    }

    try {
      await mkdir(path.dirname(targetPath), { recursive: true });
    } catch (error) {
      return {
        action: 'create',
        ok: false,
        summary: '创建 Worktree 父目录失败',
        mainRepoRoot,
        branch,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const addResult = await runGit(
      mainRepoRoot,
      ['worktree', 'add', '-b', branch, targetPath, baseRef],
      this.timeoutMs,
      { readOnly: false },
    );
    if (!addResult.ok) {
      return {
        action: 'create',
        ok: false,
        summary: `创建隔离 Worktree 失败：${addResult.stderr || 'git worktree add 执行失败'}`,
        mainRepoRoot,
        branch,
        error: addResult.stderr || 'GIT_WORKTREE_ADD_FAILED',
      };
    }

    const canonicalWorktreePath = await safeRealpath(targetPath);
    return {
      action: 'create',
      ok: true,
      summary: `已创建隔离 Worktree（分支 ${branch}）`,
      worktreePath: canonicalWorktreePath,
      mainRepoRoot,
      branch,
    };
  }

  async inspectWorktreeDiff(input: WorktreeInspectInput): Promise<WorktreeActionResult> {
    const worktreeInput = nonEmpty(input.worktreePath);
    if (worktreeInput === undefined) {
      return {
        action: 'inspect',
        ok: false,
        summary: '缺少 worktreePath 参数',
        error: 'INVALID_REQUEST',
      };
    }

    const resolved = await this.resolveRepoPaths(worktreeInput);
    if (resolved === null) {
      return {
        action: 'inspect',
        ok: false,
        summary: '目标路径不是有效的 Git Worktree',
        worktreePath: worktreeInput,
        error: 'NOT_A_GIT_REPO',
      };
    }

    const { topLevel, mainRepoRoot } = resolved;
    const branchResult = await runGit(
      topLevel,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      this.timeoutMs,
    );
    const branch = branchResult.ok ? nonEmpty(branchResult.stdout) : undefined;

    const baseRef = await this.resolveInspectBaseRef(topLevel, input.baseRef);
    if (baseRef === null) {
      return {
        action: 'inspect',
        ok: false,
        summary: `无法解析基线引用：${input.baseRef ?? 'HEAD'}`,
        worktreePath: topLevel,
        mainRepoRoot,
        ...(branch === undefined ? {} : { branch }),
        error: 'INVALID_BASE_REF',
      };
    }

    const [revListResult, statusResult, numstatResult] = await Promise.all([
      runGit(topLevel, ['rev-list', '--count', `${baseRef}..HEAD`], this.timeoutMs),
      runGit(topLevel, ['status', '--porcelain=v1', '-uall', '-z'], this.timeoutMs),
      runGit(topLevel, ['diff', '--numstat', baseRef], this.timeoutMs),
    ]);

    const aheadRaw = Number.parseInt(revListResult.stdout.trim(), 10);
    const aheadCommitCount = revListResult.ok && Number.isFinite(aheadRaw) ? aheadRaw : 0;

    const statusEntries = statusResult.ok ? parsePorcelainEntries(statusResult.stdout) : [];
    const dirtyFileCount = statusEntries.length;

    const numstat = numstatResult.ok
      ? parseNumstatTotals(numstatResult.stdout)
      : { files: new Set<string>(), addedLines: 0, removedLines: 0 };

    const untrackedFiles = statusEntries
      .filter((entry) => entry.untracked)
      .map((entry) => entry.path);
    const untrackedLineCounts = await Promise.all(
      untrackedFiles
        .slice(0, MAX_UNTRACKED_LINE_COUNT_FILES)
        .map((relPath) => countUntrackedFileLinesSafe(path.join(topLevel, relPath))),
    );
    const untrackedAddedLines = untrackedLineCounts.reduce((sum, count) => sum + count, 0);

    const changedFiles = sortUniqueStrings([
      ...numstat.files,
      ...statusEntries.map((entry) => entry.path),
    ]);
    const addedLines = numstat.addedLines + untrackedAddedLines;
    const removedLines = numstat.removedLines;

    const diffSummary: WorktreeDiffSummary = {
      worktreePath: topLevel,
      ...(branch === undefined ? {} : { branch }),
      baseRef,
      aheadCommitCount,
      dirtyFileCount,
      changedFiles,
      addedLines,
      removedLines,
    };

    const dirtyNote = dirtyFileCount > 0 ? `，含 ${dirtyFileCount} 个未提交变更` : '';
    return {
      action: 'inspect',
      ok: true,
      summary: `领先 ${aheadCommitCount} 个提交，变更 ${changedFiles.length} 个文件（+${addedLines}/-${removedLines}）${dirtyNote}`,
      worktreePath: topLevel,
      mainRepoRoot,
      ...(branch === undefined ? {} : { branch }),
      diffSummary,
    };
  }

  async mergeWorktreeBack(input: WorktreeMergeBackInput): Promise<WorktreeActionResult> {
    const mainRepoInput = nonEmpty(input.mainRepoRoot);
    const worktreeInput = nonEmpty(input.worktreePath);
    const branch = nonEmpty(input.branch);
    const strategy: WorktreeMergeStrategy = input.strategy ?? 'merge_no_ff';

    if (mainRepoInput === undefined || worktreeInput === undefined || branch === undefined) {
      return {
        action: 'merge_back',
        ok: false,
        summary: '合回参数不完整（缺少 mainRepoRoot / worktreePath / branch）',
        error: 'INVALID_REQUEST',
      };
    }

    const resolvedMain = await this.resolveRepoPaths(mainRepoInput);
    if (resolvedMain === null) {
      return {
        action: 'merge_back',
        ok: false,
        summary: '主仓目录不存在或不是有效的 Git 仓库',
        mainRepoRoot: mainRepoInput,
        worktreePath: worktreeInput,
        branch,
        error: 'MAIN_REPO_NOT_FOUND',
      };
    }
    const { mainRepoRoot } = resolvedMain;
    const canonicalWorktree = (await isExistingDirectory(worktreeInput))
      ? await safeRealpath(worktreeInput)
      : path.resolve(worktreeInput);

    // 校验待合回分支存在
    const branchVerify = await runGit(
      mainRepoRoot,
      ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
      this.timeoutMs,
    );
    if (!branchVerify.ok) {
      const revVerify = await runGit(
        mainRepoRoot,
        ['rev-parse', '--verify', `${branch}^{commit}`],
        this.timeoutMs,
      );
      if (!revVerify.ok) {
        return {
          action: 'merge_back',
          ok: false,
          summary: `待合回分支不存在：${branch}`,
          mainRepoRoot,
          worktreePath: canonicalWorktree,
          branch,
          error: 'BRANCH_NOT_FOUND',
        };
      }
    }

    // 红线 2：主仓脏区保护
    const mainStatus = await runGit(
      mainRepoRoot,
      ['status', '--porcelain=v1', '-uall'],
      this.timeoutMs,
    );
    if (!mainStatus.ok) {
      return {
        action: 'merge_back',
        ok: false,
        summary: '无法检查主仓工作区状态，已中止合回',
        mainRepoRoot,
        worktreePath: canonicalWorktree,
        branch,
        error: mainStatus.stderr || 'MAIN_STATUS_FAILED',
      };
    }
    if (mainStatus.stdout.trim().length > 0) {
      const msg = '主仓存在未提交变更，请先提交或暂存后再合回';
      return {
        action: 'merge_back',
        ok: false,
        summary: msg,
        mainRepoRoot,
        worktreePath: canonicalWorktree,
        branch,
        error: msg,
      };
    }

    // 隔离 Worktree 脏区保护（防止用户误以为未提交改动也合回了）
    if (await isExistingDirectory(canonicalWorktree)) {
      const wtStatus = await runGit(
        canonicalWorktree,
        ['status', '--porcelain=v1', '-uall'],
        this.timeoutMs,
      );
      if (!wtStatus.ok) {
        return {
          action: 'merge_back',
          ok: false,
          summary: '无法检查隔离 Worktree 工作区状态，已中止合回',
          mainRepoRoot,
          worktreePath: canonicalWorktree,
          branch,
          error: wtStatus.stderr || 'WORKTREE_STATUS_FAILED',
        };
      }
      if (wtStatus.stdout.trim().length > 0) {
        const msg = '隔离 Worktree 内仍有未提交改动，请先在 Worktree 内提交后再合回';
        return {
          action: 'merge_back',
          ok: false,
          summary: msg,
          mainRepoRoot,
          worktreePath: canonicalWorktree,
          branch,
          error: msg,
        };
      }
    }

    // 红线 1：合回前强制拍安全快照，失败严禁盲合并
    const shortTs = formatShortTs(this.nowFn());
    let checkpointRef: string | undefined;
    try {
      const captured = await this.checkpointAdapter.capture(
        mainRepoRoot,
        `worktree-merge-${shortTs}`,
      );
      if (captured === null || nonEmpty(captured.checkpointId) === undefined) {
        return {
          action: 'merge_back',
          ok: false,
          summary: '主仓安全快照创建失败，已中止合回',
          mainRepoRoot,
          worktreePath: canonicalWorktree,
          branch,
          error: '主仓安全快照创建失败，已中止合回',
        };
      }
      checkpointRef = captured.checkpointId;
    } catch {
      return {
        action: 'merge_back',
        ok: false,
        summary: '主仓安全快照创建失败，已中止合回',
        mainRepoRoot,
        worktreePath: canonicalWorktree,
        branch,
        error: '主仓安全快照创建失败，已中止合回',
      };
    }

    // 执行合并
    if (strategy === 'squash') {
      const squashResult = await runGit(
        mainRepoRoot,
        ['merge', '--squash', branch],
        this.timeoutMs,
        { readOnly: false },
      );
      if (!squashResult.ok) {
        return await this.abortConflictedMerge(
          mainRepoRoot,
          canonicalWorktree,
          branch,
          checkpointRef,
          'squash',
          squashResult.stderr,
        );
      }

      const stagedCheck = await runGit(
        mainRepoRoot,
        ['diff', '--cached', '--quiet'],
        this.timeoutMs,
      );
      if (!stagedCheck.ok) {
        const commitResult = await runGit(
          mainRepoRoot,
          ['commit', '-m', `chore(vigil): squash merge ${branch}`],
          this.timeoutMs,
          { readOnly: false },
        );
        if (!commitResult.ok) {
          await runGit(mainRepoRoot, ['reset', '--merge'], this.timeoutMs, { readOnly: false });
          return {
            action: 'merge_back',
            ok: false,
            summary: 'Squash 合并提交失败，已回滚主仓暂存区',
            mainRepoRoot,
            worktreePath: canonicalWorktree,
            branch,
            checkpointRef,
            error: commitResult.stderr || 'SQUASH_COMMIT_FAILED',
          };
        }
      }

      return {
        action: 'merge_back',
        ok: true,
        summary: `已通过 Squash 将分支 ${branch} 安全合回主仓`,
        mainRepoRoot,
        worktreePath: canonicalWorktree,
        branch,
        checkpointRef,
      };
    }

    const mergeResult = await runGit(
      mainRepoRoot,
      ['merge', '--no-ff', '--no-edit', branch],
      this.timeoutMs,
      { readOnly: false },
    );
    if (!mergeResult.ok) {
      return await this.abortConflictedMerge(
        mainRepoRoot,
        canonicalWorktree,
        branch,
        checkpointRef,
        'merge_no_ff',
        mergeResult.stderr,
      );
    }

    return {
      action: 'merge_back',
      ok: true,
      summary: `已将分支 ${branch} 安全合回主仓`,
      mainRepoRoot,
      worktreePath: canonicalWorktree,
      branch,
      checkpointRef,
    };
  }

  async removeWorktree(input: WorktreeRemoveInput): Promise<WorktreeActionResult> {
    const mainRepoInput = nonEmpty(input.mainRepoRoot);
    const worktreeInput = nonEmpty(input.worktreePath);
    if (mainRepoInput === undefined || worktreeInput === undefined) {
      return {
        action: 'remove',
        ok: false,
        summary: '移除 Worktree 缺少 mainRepoRoot 或 worktreePath',
        error: 'INVALID_REQUEST',
      };
    }

    const resolvedMain = await this.resolveRepoPaths(mainRepoInput);
    if (resolvedMain === null) {
      return {
        action: 'remove',
        ok: false,
        summary: '主仓目录不存在或不是有效的 Git 仓库',
        mainRepoRoot: mainRepoInput,
        worktreePath: worktreeInput,
        error: 'MAIN_REPO_NOT_FOUND',
      };
    }

    const { mainRepoRoot } = resolvedMain;
    const targetWorktree = await safeRealpath(worktreeInput);

    // 严禁移除主仓
    if (targetWorktree === mainRepoRoot) {
      const msg = '严禁移除主仓库工作区';
      return {
        action: 'remove',
        ok: false,
        summary: msg,
        mainRepoRoot,
        worktreePath: targetWorktree,
        error: 'CANNOT_REMOVE_MAIN_REPO',
      };
    }

    if (!(await isExistingDirectory(targetWorktree))) {
      return {
        action: 'remove',
        ok: false,
        summary: '目标 Worktree 目录不存在',
        mainRepoRoot,
        worktreePath: targetWorktree,
        error: 'WORKTREE_NOT_FOUND',
      };
    }

    const branchResult = await runGit(
      targetWorktree,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      this.timeoutMs,
    );
    const branch = branchResult.ok ? nonEmpty(branchResult.stdout) : undefined;

    const force = input.force === true;
    if (!force) {
      const wtStatus = await runGit(
        targetWorktree,
        ['status', '--porcelain=v1', '-uall'],
        this.timeoutMs,
      );
      if (!wtStatus.ok) {
        return {
          action: 'remove',
          ok: false,
          summary: '无法检查 Worktree 工作区状态，已拒绝移除',
          mainRepoRoot,
          worktreePath: targetWorktree,
          ...(branch === undefined ? {} : { branch }),
          error: wtStatus.stderr || 'WORKTREE_STATUS_FAILED',
        };
      }
      if (wtStatus.stdout.trim().length > 0) {
        return {
          action: 'remove',
          ok: false,
          summary: 'Worktree 内存在未提交改动，已拒绝移除',
          mainRepoRoot,
          worktreePath: targetWorktree,
          ...(branch === undefined ? {} : { branch }),
          error: 'DIRTY_WORKTREE',
        };
      }
    }

    const removeArgs = force
      ? ['worktree', 'remove', '--force', targetWorktree]
      : ['worktree', 'remove', targetWorktree];
    const removeResult = await runGit(mainRepoRoot, removeArgs, this.timeoutMs, {
      readOnly: false,
    });
    if (!removeResult.ok) {
      return {
        action: 'remove',
        ok: false,
        summary: `移除 Worktree 失败：${removeResult.stderr || 'git worktree remove 执行失败'}`,
        mainRepoRoot,
        worktreePath: targetWorktree,
        ...(branch === undefined ? {} : { branch }),
        error: removeResult.stderr || 'GIT_WORKTREE_REMOVE_FAILED',
      };
    }

    let summary = '已移除隔离 Worktree';
    if (input.deleteBranch === true && branch !== undefined) {
      const deleteResult = await runGit(
        mainRepoRoot,
        ['branch', '-d', branch],
        this.timeoutMs,
        { readOnly: false },
      );
      if (deleteResult.ok) {
        summary = `${summary}，并已清理分支 ${branch}`;
      } else {
        summary = `${summary}（分支 ${branch} 未能自动删除：${deleteResult.stderr || '仍有未合并提交'}）`;
      }
    }

    return {
      action: 'remove',
      ok: true,
      summary,
      mainRepoRoot,
      worktreePath: targetWorktree,
      ...(branch === undefined ? {} : { branch }),
    };
  }

  private async resolveRepoPaths(
    cwd: string,
  ): Promise<{ readonly topLevel: string; readonly mainRepoRoot: string } | null> {
    if (!(await isExistingDirectory(cwd))) {
      return null;
    }

    const topLevelResult = await runGit(cwd, ['rev-parse', '--show-toplevel'], this.timeoutMs);
    if (!topLevelResult.ok) {
      return null;
    }
    const rawTopLevel = nonEmpty(topLevelResult.stdout);
    if (rawTopLevel === undefined) {
      return null;
    }
    const topLevel = await safeRealpath(rawTopLevel);

    const commonDirResult = await runGit(cwd, ['rev-parse', '--git-common-dir'], this.timeoutMs);
    if (!commonDirResult.ok) {
      return { topLevel, mainRepoRoot: topLevel };
    }
    const rawCommonDir = nonEmpty(commonDirResult.stdout);
    if (rawCommonDir === undefined) {
      return { topLevel, mainRepoRoot: topLevel };
    }

    const resolvedCommonDir = path.resolve(cwd, rawCommonDir);
    const mainRepoRoot =
      path.basename(resolvedCommonDir) === '.git'
        ? await safeRealpath(path.dirname(resolvedCommonDir))
        : topLevel;

    return { topLevel, mainRepoRoot };
  }

  private async resolveInspectBaseRef(
    worktreePath: string,
    requestedBaseRef?: string,
  ): Promise<string | null> {
    const explicit = nonEmpty(requestedBaseRef);
    if (explicit !== undefined) {
      const check = await runGit(
        worktreePath,
        ['rev-parse', '--verify', `${explicit}^{commit}`],
        this.timeoutMs,
      );
      return check.ok ? explicit : null;
    }

    for (const candidate of ['main', 'master', 'origin/main', 'origin/master', 'HEAD']) {
      const check = await runGit(
        worktreePath,
        ['rev-parse', '--verify', `${candidate}^{commit}`],
        this.timeoutMs,
      );
      if (check.ok) {
        return candidate;
      }
    }
    return null;
  }

  private async abortConflictedMerge(
    mainRepoRoot: string,
    worktreePath: string,
    branch: string,
    checkpointRef: string,
    strategy: WorktreeMergeStrategy,
    mergeStderr: string,
  ): Promise<WorktreeActionResult> {
    const [unmergedDiff, statusPorcelain] = await Promise.all([
      runGit(mainRepoRoot, ['diff', '--name-only', '--diff-filter=U'], this.timeoutMs),
      runGit(mainRepoRoot, ['status', '--porcelain=v1', '-z'], this.timeoutMs),
    ]);

    const diffFiles = unmergedDiff.ok
      ? unmergedDiff.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : [];
    const statusUnmerged = statusPorcelain.ok
      ? parsePorcelainEntries(statusPorcelain.stdout)
          .filter((entry) => entry.unmerged)
          .map((entry) => entry.path)
      : [];
    const conflictFiles = sortUniqueStrings([...diffFiles, ...statusUnmerged]);

    if (strategy === 'squash') {
      await runGit(mainRepoRoot, ['reset', '--merge'], this.timeoutMs, { readOnly: false });
    } else {
      const abortResult = await runGit(
        mainRepoRoot,
        ['merge', '--abort'],
        this.timeoutMs,
        { readOnly: false },
      );
      if (!abortResult.ok) {
        await runGit(mainRepoRoot, ['reset', '--merge'], this.timeoutMs, { readOnly: false });
      }
    }

    return {
      action: 'merge_back',
      ok: false,
      summary: '合回存在冲突，已自动中止并保持主仓干净',
      mainRepoRoot,
      worktreePath,
      branch,
      checkpointRef,
      conflictFiles,
      error:
        conflictFiles.length > 0
          ? `合回冲突文件：${conflictFiles.join(', ')}`
          : mergeStderr || '合回冲突，已自动中止',
    };
  }
}
