// ============================================================================
// GitWaveCheckpointAdapter — Zero-Pollution Private Git Tree Snapshot Adapter
//
// 职责：为每次 WorkWave 自动建立可逆 Git Tree 快照，并支持作用域精确回退与无损撤销回退。
// 不可逾越的零污染纪律：
//   1. 绝不触碰用户工作区 `.git/index`（所有暂存操作均隔离在临时 GIT_INDEX_FILE）。
//   2. 绝不在任何分支执行 `git commit`、绝不修改 `HEAD`、绝不写 `git stash` / `git tag`。
//   3. 所有快照对象均锚定在私有命名空间 `refs/vigil/checkpoints/*`，对 `git log` /
//      `git branch` / `git stash list` / `git status` 完全不可见。
//   4. 任何回退前必须先对当前工作区拍一份安全快照；安全快照失败则立即中止，绝不改用户文件。
// ============================================================================

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  WaveCheckpointCaptureResult,
  WaveCheckpointPort,
  WaveCheckpointRollbackRequest,
  WaveCheckpointRollbackResult,
} from '../../ports/index.js';

const GIT_BINARY = 'git';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETAINED_CHECKPOINTS = 25;
const MAX_TEXT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const LS_TREE_CHUNK_SIZE = 100;
const CHECKPOINT_REF_PREFIX = 'refs/vigil/checkpoints/';

export interface GitWaveCheckpointAdapterOptions {
  /** 快照元数据 JSON 落盘目录，默认 `~/.agentpulse/checkpoints`。 */
  readonly metadataDir?: string;
  /** 每个仓库最多保留的常规波次快照数，默认 25。 */
  readonly maxRetainedCheckpoints?: number;
  /** 单条 git 子进程命令超时（毫秒），默认 15000。 */
  readonly timeoutMs?: number;
  /** 可注入时钟（测试用）。 */
  readonly now?: () => number;
}

interface RollbackSafetyMetadata {
  readonly safetyCheckpointId: string;
  readonly safetyTreeSha: string;
  readonly affectedPaths: readonly string[];
  readonly rolledBackAt: number;
}

interface PersistedCheckpointRecord {
  readonly checkpointId: string;
  readonly waveId: string;
  readonly cwd: string;
  readonly repoRoot: string;
  readonly treeSha: string;
  readonly commitSha: string;
  readonly headCommit?: string;
  readonly capturedAt: number;
  readonly isSafetySnapshot?: boolean;
  readonly lastRollback?: RollbackSafetyMetadata;
}

interface PersistedRepoMetadataFile {
  readonly version: 1;
  readonly repoRoot: string;
  readonly records: readonly PersistedCheckpointRecord[];
}

interface GitTextResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

interface GitBufferResult {
  readonly ok: boolean;
  readonly buffer: Buffer;
}

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly objectSha: string;
}

function positiveIntOrDefault(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function buildBaseGitEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  delete env['GIT_PREFIX'];
  env['GIT_OPTIONAL_LOCKS'] = '0';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_PAGER'] = 'cat';
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value;
    }
  }
  return env;
}

function runGitText(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<GitTextResult> {
  return new Promise<GitTextResult>((resolve) => {
    execFile(
      GIT_BINARY,
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_TEXT_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        env: buildBaseGitEnv(extraEnv),
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
          });
          return;
        }
        resolve({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : String(stdout),
          stderr: typeof stderr === 'string' ? stderr : String(stderr),
        });
      },
    );
  });
}

function runGitBuffer(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<GitBufferResult> {
  return new Promise<GitBufferResult>((resolve) => {
    execFile(
      GIT_BINARY,
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_BLOB_BYTES,
        encoding: 'buffer',
        windowsHide: true,
        env: buildBaseGitEnv(),
      },
      (error, stdout) => {
        if (error) {
          resolve({ ok: false, buffer: Buffer.alloc(0) });
          return;
        }
        resolve({
          ok: true,
          buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), 'utf8'),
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

/**
 * 解析目标路径的真实规范路径：即使叶子文件/父目录尚未存在（或已被删除），
 * 也会沿着最深已存在祖先解析 `realpath`（处理 macOS `/var` -> `/private/var` 与符号链接逃逸）。
 */
async function resolveWithRealAncestor(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const tailSegments: string[] = [];

  while (true) {
    try {
      const resolved = await realpath(current);
      return tailSegments.length === 0
        ? resolved
        : path.join(resolved, ...tailSegments.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(targetPath);
      }
      tailSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function isInsideDir(baseDir: string, candidate: string): boolean {
  const rel = path.relative(baseDir, candidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isInsideDirOrSame(baseDir: string, candidate: string): boolean {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sanitizeRefId(raw: string): string {
  let cleaned = raw.replace(/[^a-zA-Z0-9._-]/gu, '-');
  while (cleaned.includes('..')) {
    cleaned = cleaned.replace(/\.\./gu, '-');
  }
  cleaned = cleaned.replace(/^[.-]+|[.-]+$/gu, '');
  if (cleaned.endsWith('.lock')) {
    cleaned = `${cleaned.slice(0, -5)}-lock`;
  }
  cleaned = cleaned.slice(0, 80).replace(/^[.-]+|[.-]+$/gu, '');
  return cleaned.length > 0 ? cleaned : 'wave';
}

function hashRepoRoot(repoRoot: string): string {
  return createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
}

function parseLsTreeZOutput(stdout: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  if (stdout.length === 0) {
    return entries;
  }
  const records = stdout.split('\0');
  for (const record of records) {
    if (record.length === 0) {
      continue;
    }
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) {
      continue;
    }
    const meta = record.slice(0, tabIdx);
    const entryPath = record.slice(tabIdx + 1);
    if (entryPath.length === 0) {
      continue;
    }
    const parts = meta.split(' ');
    const mode = parts[0];
    const type = parts[1];
    const objectSha = parts[2];
    if (mode !== undefined && type !== undefined && objectSha !== undefined) {
      entries.set(entryPath, { mode, type, objectSha });
    }
  }
  return entries;
}

function isDisallowedRepoRelativePath(relPath: string): boolean {
  if (relPath.length === 0 || relPath === '.' || relPath.includes('\0')) {
    return true;
  }
  const segments = relPath.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    return true;
  }
  const firstSegment = (segments[0] ?? '').toLowerCase();
  return firstSegment === '.git';
}

function formatRollbackSummary(restoredCount: number, removedCount: number): string {
  if (restoredCount > 0 && removedCount > 0) {
    return `已回退 ${restoredCount} 个文件，清理 ${removedCount} 个新建文件`;
  }
  if (restoredCount > 0) {
    return `已回退 ${restoredCount} 个工作区文件`;
  }
  if (removedCount > 0) {
    return `已清理 ${removedCount} 个新建文件`;
  }
  return '已完成工作区文件回退';
}

function formatUndoSummary(restoredCount: number, removedCount: number): string {
  if (restoredCount > 0 && removedCount > 0) {
    return `已撤销回退：恢复 ${restoredCount} 个文件，移除 ${removedCount} 个文件`;
  }
  if (restoredCount > 0) {
    return `已撤销回退，恢复 ${restoredCount} 个文件至回退前状态`;
  }
  if (removedCount > 0) {
    return `已撤销回退，移除 ${removedCount} 个文件`;
  }
  return '已撤销回退';
}

export class GitWaveCheckpointAdapter implements WaveCheckpointPort {
  private readonly metadataDir: string;
  private readonly maxRetainedCheckpoints: number;
  private readonly timeoutMs: number;
  private readonly nowFn: () => number;
  private readonly memoryRecords = new Map<string, PersistedCheckpointRecord>();
  private static readonly sharedRepoLocks = new Map<string, Promise<void>>();

  constructor(options: GitWaveCheckpointAdapterOptions = {}) {
    this.metadataDir =
      options.metadataDir !== undefined && options.metadataDir.trim().length > 0
        ? path.resolve(options.metadataDir)
        : path.join(os.homedir(), '.agentpulse', 'checkpoints');
    this.maxRetainedCheckpoints = positiveIntOrDefault(
      options.maxRetainedCheckpoints,
      DEFAULT_MAX_RETAINED_CHECKPOINTS,
    );
    this.timeoutMs = positiveIntOrDefault(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.nowFn = options.now ?? (() => Date.now());
  }

  async capture(cwd: string, waveId: string): Promise<WaveCheckpointCaptureResult | null> {
    const repoRoot = await this.resolveRepoRoot(cwd);
    if (repoRoot === null) {
      return null;
    }
    const cleanWaveId = waveId.trim();
    if (cleanWaveId.length === 0) {
      return null;
    }

    return await this.withRepoLock(repoRoot, async () => {
      const checkpointId = sanitizeRefId(`ckpt-${cleanWaveId}-${randomUUID().slice(0, 8)}`);
      const snapshot = await this.captureTreeAndPinRef(repoRoot, checkpointId, false);
      if (snapshot === null) {
        return null;
      }

      try {
        const headResult = await runGitText(
          repoRoot,
          ['rev-parse', '--verify', 'HEAD'],
          this.timeoutMs,
        );
        const headCommit =
          headResult.ok && headResult.stdout.trim().length > 0
            ? headResult.stdout.trim()
            : undefined;

        const record: PersistedCheckpointRecord = {
          checkpointId,
          waveId: cleanWaveId,
          cwd,
          repoRoot,
          treeSha: snapshot.treeSha,
          commitSha: snapshot.commitSha,
          ...(headCommit === undefined ? {} : { headCommit }),
          capturedAt: snapshot.capturedAt,
        };

        const store = await this.loadRepoMetadata(repoRoot);
        const nextRecords = [...store.records, record];
        const pruned = await this.pruneAndPersist(repoRoot, nextRecords);
        this.syncMemoryRecords(pruned);

        return {
          checkpointId: record.checkpointId,
          waveId: record.waveId,
          cwd: record.cwd,
          repoRoot: record.repoRoot,
          treeSha: record.treeSha,
          ...(record.headCommit === undefined ? {} : { headCommit: record.headCommit }),
          capturedAt: record.capturedAt,
        };
      } catch (error) {
        await this.deleteCheckpointRefBestEffort(repoRoot, checkpointId);
        throw error;
      }
    });
  }

  async rollback(request: WaveCheckpointRollbackRequest): Promise<WaveCheckpointRollbackResult> {
    const cleanId = request.checkpointId.trim();
    if (cleanId.length === 0) {
      return {
        ok: false,
        checkpointId: request.checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '未找到对应的波次快照基线',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    const memRecord = this.memoryRecords.get(cleanId);
    const lockRepoRoot = memRecord?.repoRoot ?? (await this.resolveRepoRoot(request.cwd));
    if (lockRepoRoot === null) {
      return {
        ok: false,
        checkpointId: request.checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '未找到对应的波次快照基线',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    return await this.withRepoLock(lockRepoRoot, async () => {
      const record = await this.findCheckpointRecord(request.checkpointId, request.cwd);
      if (record === undefined) {
        return {
          ok: false,
          checkpointId: request.checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '未找到对应的波次快照基线',
          error: 'CHECKPOINT_NOT_FOUND',
        };
      }

      const repoRoot = record.repoRoot;
      if (!(await isExistingDirectory(repoRoot))) {
        return {
          ok: false,
          checkpointId: request.checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '工作区仓库目录不存在',
          error: 'REPO_NOT_FOUND',
        };
      }

      const relPaths = await this.normalizeAndValidateFilePaths(
        repoRoot,
        request.cwd,
        request.filePaths,
      );
      if (relPaths.length === 0) {
        return {
          ok: false,
          checkpointId: request.checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '本轮无可回退的工作区文件',
          error: 'NO_VALID_FILES',
        };
      }

      // 强制在修改任何用户文件前拍一份当前工作区状态的安全快照；失败立即中止。
      const safetyId = sanitizeRefId(
        `safety-${record.checkpointId}-${randomUUID().slice(0, 8)}`,
      );
      const safetySnapshot = await this.captureTreeAndPinRef(repoRoot, safetyId, true);
      if (safetySnapshot === null) {
        return {
          ok: false,
          checkpointId: request.checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '回退前安全快照创建失败，已中止回退',
          error: 'SAFETY_SNAPSHOT_FAILED',
        };
      }

      try {
        const safetyRecord: PersistedCheckpointRecord = {
          checkpointId: safetyId,
          waveId: `${record.waveId}:safety`,
          cwd: record.cwd,
          repoRoot,
          treeSha: safetySnapshot.treeSha,
          commitSha: safetySnapshot.commitSha,
          capturedAt: safetySnapshot.capturedAt,
          isSafetySnapshot: true,
        };

        const baselineEntries = await this.queryTreeEntries(repoRoot, record.treeSha, relPaths);
        if (baselineEntries === null) {
          await this.deleteCheckpointRefBestEffort(repoRoot, safetyId);
          return {
            ok: false,
            checkpointId: request.checkpointId,
            restoredFiles: [],
            removedNewFiles: [],
            summary: '读取快照基线文件树失败，已中止回退',
            error: 'TREE_INSPECT_FAILED',
          };
        }

        const applied = await this.applyTreeEntriesToDisk(repoRoot, relPaths, baselineEntries);
        if (!applied.ok) {
          const mutatedAnyFile =
            applied.restoredFiles.length > 0 || applied.removedNewFiles.length > 0;
          if (!mutatedAnyFile) {
            await this.deleteCheckpointRefBestEffort(repoRoot, safetyId);
          }
          return {
            ok: false,
            checkpointId: request.checkpointId,
            restoredFiles: applied.restoredFiles,
            removedNewFiles: applied.removedNewFiles,
            ...(mutatedAnyFile ? { safetyCheckpointId: safetyId } : {}),
            summary: `部分文件回退失败：${applied.error ?? 'UNKNOWN_ERROR'}`,
            error: applied.error ?? 'RESTORE_FAILED',
          };
        }

        const updatedRecord: PersistedCheckpointRecord = {
          ...record,
          lastRollback: {
            safetyCheckpointId: safetyId,
            safetyTreeSha: safetySnapshot.treeSha,
            affectedPaths: relPaths,
            rolledBackAt: this.nowFn(),
          },
        };

        const store = await this.loadRepoMetadata(repoRoot);
        const filtered = store.records.filter(
          (item) => item.checkpointId !== record.checkpointId && item.checkpointId !== safetyId,
        );
        const pruned = await this.pruneAndPersist(repoRoot, [
          ...filtered,
          updatedRecord,
          safetyRecord,
        ]);
        this.syncMemoryRecords(pruned);

        return {
          ok: true,
          checkpointId: request.checkpointId,
          restoredFiles: applied.restoredFiles,
          removedNewFiles: applied.removedNewFiles,
          safetyCheckpointId: safetyId,
          summary: formatRollbackSummary(applied.restoredFiles.length, applied.removedNewFiles.length),
        };
      } catch (error) {
        await this.deleteCheckpointRefBestEffort(repoRoot, safetyId);
        throw error;
      }
    });
  }

  async undoRollback(
    checkpointId: string,
    cwd: string,
  ): Promise<WaveCheckpointRollbackResult> {
    const cleanId = checkpointId.trim();
    if (cleanId.length === 0) {
      return {
        ok: false,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '未找到对应的波次快照',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    const memRecord = this.memoryRecords.get(cleanId);
    const lockRepoRoot = memRecord?.repoRoot ?? (await this.resolveRepoRoot(cwd));
    if (lockRepoRoot === null) {
      return {
        ok: false,
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '未找到对应的波次快照',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    return await this.withRepoLock(lockRepoRoot, async () => {
      const record = await this.findCheckpointRecord(checkpointId, cwd);
      if (record === undefined) {
        return {
          ok: false,
          checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '未找到对应的波次快照',
          error: 'CHECKPOINT_NOT_FOUND',
        };
      }

      const lastRollback = record.lastRollback;
      if (lastRollback === undefined || lastRollback.affectedPaths.length === 0) {
        return {
          ok: false,
          checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '当前没有可撤销的回退记录',
          error: 'NO_ROLLBACK_TO_UNDO',
        };
      }

      const repoRoot = record.repoRoot;
      const safetyEntries = await this.queryTreeEntries(
        repoRoot,
        lastRollback.safetyTreeSha,
        lastRollback.affectedPaths,
      );
      if (safetyEntries === null) {
        return {
          ok: false,
          checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          safetyCheckpointId: lastRollback.safetyCheckpointId,
          summary: '读取回退前安全快照失败',
          error: 'SAFETY_TREE_INSPECT_FAILED',
        };
      }

      const applied = await this.applyTreeEntriesToDisk(
        repoRoot,
        lastRollback.affectedPaths,
        safetyEntries,
      );
      if (!applied.ok) {
        return {
          ok: false,
          checkpointId,
          restoredFiles: applied.restoredFiles,
          removedNewFiles: applied.removedNewFiles,
          safetyCheckpointId: lastRollback.safetyCheckpointId,
          summary: `撤销回退失败：${applied.error ?? 'UNKNOWN_ERROR'}`,
          error: applied.error ?? 'UNDO_FAILED',
        };
      }

      const { lastRollback: _cleared, ...recordWithoutRollback } = record;
      const store = await this.loadRepoMetadata(repoRoot);
      const nextRecords = store.records.map((item) =>
        item.checkpointId === record.checkpointId ? recordWithoutRollback : item,
      );
      const pruned = await this.pruneAndPersist(repoRoot, nextRecords);
      this.syncMemoryRecords(pruned);

      return {
        ok: true,
        checkpointId,
        restoredFiles: applied.restoredFiles,
        removedNewFiles: applied.removedNewFiles,
        safetyCheckpointId: lastRollback.safetyCheckpointId,
        summary: formatUndoSummary(applied.restoredFiles.length, applied.removedNewFiles.length),
      };
    });
  }

  private async resolveRepoRoot(cwd: string): Promise<string | null> {
    if (cwd.trim().length === 0 || !(await isExistingDirectory(cwd))) {
      return null;
    }
    const result = await runGitText(
      cwd,
      ['rev-parse', '--show-toplevel'],
      this.timeoutMs,
    );
    if (!result.ok) {
      return null;
    }
    const rawRoot = result.stdout.trim();
    if (rawRoot.length === 0) {
      return null;
    }
    return safeRealpath(rawRoot);
  }

  /**
   * 零污染捕获：使用独占临时 GIT_INDEX_FILE 执行 `git add -A` + `git write-tree`，
   * 再用 `git commit-tree` + `git update-ref refs/vigil/checkpoints/<id>` 钉住对象防 GC。
   */
  private async captureTreeAndPinRef(
    repoRoot: string,
    checkpointId: string,
    isSafety: boolean,
  ): Promise<{
    readonly treeSha: string;
    readonly commitSha: string;
    readonly capturedAt: number;
  } | null> {
    // 重要：不要预先创建空 0 字节文件，Git 会拒绝 0 字节的 index 文件。
    const tmpIdx = path.join(os.tmpdir(), `vigil-ckpt-idx-${randomUUID()}`);
    try {
      const addRes = await runGitText(repoRoot, ['add', '-A'], this.timeoutMs, {
        GIT_INDEX_FILE: tmpIdx,
      });
      if (!addRes.ok) {
        return null;
      }

      const treeRes = await runGitText(repoRoot, ['write-tree'], this.timeoutMs, {
        GIT_INDEX_FILE: tmpIdx,
      });
      if (!treeRes.ok) {
        return null;
      }
      const treeSha = treeRes.stdout.trim();
      if (!/^[0-9a-f]{40,64}$/iu.test(treeSha)) {
        return null;
      }

      const commitMessage = isSafety
        ? `vigil safety checkpoint ${checkpointId}`
        : `vigil checkpoint ${checkpointId}`;
      const commitRes = await runGitText(
        repoRoot,
        ['-c', 'commit.gpgsign=false', 'commit-tree', treeSha, '-m', commitMessage],
        this.timeoutMs,
        {
          GIT_AUTHOR_NAME: 'Vigil',
          GIT_AUTHOR_EMAIL: 'vigil@local',
          GIT_COMMITTER_NAME: 'Vigil',
          GIT_COMMITTER_EMAIL: 'vigil@local',
        },
      );
      if (!commitRes.ok) {
        return null;
      }
      const commitSha = commitRes.stdout.trim();
      if (!/^[0-9a-f]{40,64}$/iu.test(commitSha)) {
        return null;
      }

      const refName = `${CHECKPOINT_REF_PREFIX}${checkpointId}`;
      let refCreated = false;
      try {
        const refRes = await runGitText(
          repoRoot,
          ['update-ref', refName, commitSha],
          this.timeoutMs,
        );
        if (!refRes.ok) {
          return null;
        }
        refCreated = true;

        return {
          treeSha,
          commitSha,
          capturedAt: this.nowFn(),
        };
      } catch (error) {
        if (refCreated) {
          await this.deleteCheckpointRefBestEffort(repoRoot, checkpointId);
        }
        throw error;
      }
    } finally {
      await rm(tmpIdx, { force: true }).catch(() => undefined);
    }
  }

  private async deleteCheckpointRefBestEffort(
    repoRoot: string,
    checkpointId: string,
  ): Promise<void> {
    await runGitText(
      repoRoot,
      ['update-ref', '-d', `${CHECKPOINT_REF_PREFIX}${checkpointId}`],
      this.timeoutMs,
    ).catch(() => undefined);
  }

  private async normalizeAndValidateFilePaths(
    repoRoot: string,
    cwd: string,
    filePaths: readonly string[],
  ): Promise<string[]> {
    const realRepoRoot = await safeRealpath(repoRoot);
    const realCwd = (await isExistingDirectory(cwd))
      ? await safeRealpath(cwd)
      : realRepoRoot;
    const cwdRelFromRepo = path.relative(realRepoRoot, realCwd).replace(/\\/gu, '/');
    const cwdInsideRepo =
      cwdRelFromRepo === '' ||
      (!cwdRelFromRepo.startsWith('..') && !path.isAbsolute(cwdRelFromRepo));

    const result: string[] = [];
    const seen = new Set<string>();

    for (const rawPath of filePaths) {
      if (typeof rawPath !== 'string') {
        continue;
      }
      const trimmed = rawPath.trim();
      if (trimmed.length === 0 || trimmed.includes('\0')) {
        continue;
      }

      const slashPath = trimmed.replace(/\\/gu, '/');
      if (slashPath.split('/').includes('..')) {
        continue;
      }

      const isAbsoluteInput =
        slashPath.startsWith('/') || /^[A-Za-z]:\//u.test(slashPath);

      let relPath: string;
      if (isAbsoluteInput) {
        const resolvedTarget = await resolveWithRealAncestor(slashPath);
        if (!isInsideDir(realRepoRoot, resolvedTarget)) {
          continue;
        }
        relPath = path.relative(realRepoRoot, resolvedTarget).replace(/\\/gu, '/');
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

        if (cwdInsideRepo && cwdRelFromRepo.length > 0) {
          const alreadyPrefixed =
            posixNorm === cwdRelFromRepo || posixNorm.startsWith(`${cwdRelFromRepo}/`);
          relPath = alreadyPrefixed ? posixNorm : path.posix.join(cwdRelFromRepo, posixNorm);
        } else {
          relPath = posixNorm;
        }

        const absCandidate = path.resolve(realRepoRoot, relPath);
        const resolvedCandidate = await resolveWithRealAncestor(absCandidate);
        if (!isInsideDir(realRepoRoot, resolvedCandidate)) {
          continue;
        }
      }

      if (isDisallowedRepoRelativePath(relPath)) {
        continue;
      }

      // 确保父目录不存在符号链接逃逸到仓库外
      const absTarget = path.resolve(realRepoRoot, relPath);
      const realParent = await resolveWithRealAncestor(path.dirname(absTarget));
      if (!isInsideDirOrSame(realRepoRoot, realParent)) {
        continue;
      }

      if (!seen.has(relPath)) {
        seen.add(relPath);
        result.push(relPath);
      }
    }

    return result;
  }

  private async queryTreeEntries(
    repoRoot: string,
    treeSha: string,
    relPaths: readonly string[],
  ): Promise<Map<string, TreeEntry> | null> {
    const allEntries = new Map<string, TreeEntry>();
    for (let offset = 0; offset < relPaths.length; offset += LS_TREE_CHUNK_SIZE) {
      const chunk = relPaths.slice(offset, offset + LS_TREE_CHUNK_SIZE);
      const res = await runGitText(
        repoRoot,
        ['ls-tree', '-r', '-z', treeSha, '--', ...chunk],
        this.timeoutMs,
      );
      if (!res.ok) {
        return null;
      }
      const parsed = parseLsTreeZOutput(res.stdout);
      for (const [entryPath, entry] of parsed) {
        allEntries.set(entryPath, entry);
      }
    }
    return allEntries;
  }

  private async applyTreeEntriesToDisk(
    repoRoot: string,
    relPaths: readonly string[],
    treeEntries: ReadonlyMap<string, TreeEntry>,
  ): Promise<{
    readonly ok: boolean;
    readonly restoredFiles: readonly string[];
    readonly removedNewFiles: readonly string[];
    readonly error?: string;
  }> {
    const restoredFiles: string[] = [];
    const removedNewFiles: string[] = [];

    for (const relPath of relPaths) {
      const absPath = path.resolve(repoRoot, relPath);
      const realParent = await resolveWithRealAncestor(path.dirname(absPath));
      if (!isInsideDirOrSame(repoRoot, realParent)) {
        return {
          ok: false,
          restoredFiles,
          removedNewFiles,
          error: `SYMLINK_ESCAPE:${relPath}`,
        };
      }

      const entry = treeEntries.get(relPath);
      if (entry !== undefined) {
        if (entry.type !== 'blob') {
          // 子模块 (commit/160000) 或目录树 (tree) 条目：不可当作普通 blob 覆盖，更严禁落入删除分支
          continue;
        }
        try {
          if (entry.mode === '120000') {
            const linkRes = await runGitBuffer(
              repoRoot,
              ['cat-file', 'blob', entry.objectSha],
              this.timeoutMs,
            );
            if (!linkRes.ok) {
              return {
                ok: false,
                restoredFiles,
                removedNewFiles,
                error: `READ_BLOB_FAILED:${relPath}`,
              };
            }
            const target = linkRes.buffer.toString('utf8');
            await mkdir(path.dirname(absPath), { recursive: true });
            await rm(absPath, { force: true, recursive: true });
            await symlink(target, absPath);
            restoredFiles.push(relPath);
          } else {
            const blobRes = await runGitBuffer(
              repoRoot,
              ['cat-file', 'blob', entry.objectSha],
              this.timeoutMs,
            );
            if (!blobRes.ok) {
              return {
                ok: false,
                restoredFiles,
                removedNewFiles,
                error: `READ_BLOB_FAILED:${relPath}`,
              };
            }
            await mkdir(path.dirname(absPath), { recursive: true });
            const existingStat = await lstat(absPath).catch(() => null);
            if (existingStat !== null && (existingStat.isSymbolicLink() || existingStat.isDirectory())) {
              await rm(absPath, { force: true, recursive: true });
            }
            const tmpTarget = path.join(
              path.dirname(absPath),
              `.vigil-restore-${randomUUID()}`,
            );
            await writeFile(tmpTarget, blobRes.buffer);
            if (entry.mode === '100755') {
              await chmod(tmpTarget, 0o755);
            } else if (existingStat !== null && (existingStat.mode & 0o111) !== 0) {
              await chmod(tmpTarget, 0o644);
            }
            await rename(tmpTarget, absPath);
            restoredFiles.push(relPath);
          }
        } catch (error) {
          return {
            ok: false,
            restoredFiles,
            removedNewFiles,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      } else {
        // 基线树中不存在该文件 -> 属于本波次新建的文件，从工作区移除（内容已保存在 safetyCheckpointId 中）
        // 安全护栏：仅移除非目录节点（普通文件或符号链接），严禁递归删除目录（避免误删子模块或未入树目录）。
        try {
          const existingStat = await lstat(absPath).catch(() => null);
          if (existingStat !== null && !existingStat.isDirectory()) {
            await rm(absPath, { force: true });
            removedNewFiles.push(relPath);
          }
        } catch (error) {
          return {
            ok: false,
            restoredFiles,
            removedNewFiles,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }

    return {
      ok: true,
      restoredFiles,
      removedNewFiles,
    };
  }

  private async findCheckpointRecord(
    checkpointId: string,
    cwd: string,
  ): Promise<PersistedCheckpointRecord | undefined> {
    const cleanId = checkpointId.trim();
    if (cleanId.length === 0) {
      return undefined;
    }

    const fromMem = this.memoryRecords.get(cleanId);
    if (fromMem !== undefined) {
      return fromMem;
    }

    const repoRoot = await this.resolveRepoRoot(cwd);
    if (repoRoot === null) {
      return undefined;
    }

    const store = await this.loadRepoMetadata(repoRoot);
    this.syncMemoryRecords(store.records);
    return store.records.find((item) => item.checkpointId === cleanId);
  }

  private metadataFilePath(repoRoot: string): string {
    return path.join(this.metadataDir, `${hashRepoRoot(repoRoot)}.json`);
  }

  private async loadRepoMetadata(repoRoot: string): Promise<PersistedRepoMetadataFile> {
    const filePath = this.metadataFilePath(repoRoot);
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedRepoMetadataFile>;
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.records)) {
        return {
          version: 1,
          repoRoot: typeof parsed.repoRoot === 'string' ? parsed.repoRoot : repoRoot,
          records: parsed.records,
        };
      }
    } catch {
      /* ignore missing/corrupt file and start fresh */
    }
    return {
      version: 1,
      repoRoot,
      records: [],
    };
  }

  private async pruneAndPersist(
    repoRoot: string,
    allRecords: readonly PersistedCheckpointRecord[],
  ): Promise<readonly PersistedCheckpointRecord[]> {
    const regularRecords = allRecords
      .filter((item) => item.isSafetySnapshot !== true)
      .sort((a, b) => b.capturedAt - a.capturedAt);

    const retainedRegular = regularRecords.slice(0, this.maxRetainedCheckpoints);
    const droppedRegular = regularRecords.slice(this.maxRetainedCheckpoints);

    const referencedSafetyIds = new Set<string>();
    for (const item of retainedRegular) {
      if (item.lastRollback?.safetyCheckpointId !== undefined) {
        referencedSafetyIds.add(item.lastRollback.safetyCheckpointId);
      }
    }

    const safetyRecords = allRecords.filter((item) => item.isSafetySnapshot === true);
    const retainedSafety: PersistedCheckpointRecord[] = [];
    const droppedSafety: PersistedCheckpointRecord[] = [];
    for (const item of safetyRecords) {
      if (referencedSafetyIds.has(item.checkpointId)) {
        retainedSafety.push(item);
      } else {
        droppedSafety.push(item);
      }
    }

    for (const dropped of [...droppedRegular, ...droppedSafety]) {
      this.memoryRecords.delete(dropped.checkpointId);
      await runGitText(
        repoRoot,
        ['update-ref', '-d', `${CHECKPOINT_REF_PREFIX}${dropped.checkpointId}`],
        this.timeoutMs,
      ).catch(() => undefined);
    }

    const nextRecords = [...retainedRegular, ...retainedSafety];
    const payload: PersistedRepoMetadataFile = {
      version: 1,
      repoRoot,
      records: nextRecords,
    };

    await mkdir(this.metadataDir, { recursive: true });
    const targetFile = this.metadataFilePath(repoRoot);
    const tmpFile = `${targetFile}.tmp-${randomUUID()}`;
    await writeFile(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await rename(tmpFile, targetFile);
    return nextRecords;
  }

  private syncMemoryRecords(records: readonly PersistedCheckpointRecord[]): void {
    for (const item of records) {
      this.memoryRecords.set(item.checkpointId, item);
    }
  }

  private async withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    const locks = GitWaveCheckpointAdapter.sharedRepoLocks;
    const prev = locks.get(repoRoot) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    locks.set(repoRoot, chained);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (locks.get(repoRoot) === chained) {
        locks.delete(repoRoot);
      }
    }
  }
}
