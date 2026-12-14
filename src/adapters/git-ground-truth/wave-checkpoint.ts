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
  open,
  readdir,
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
  FlightAnchorDiffFile,
  FlightAnchorDiffResult,
  FlightAnchorDiffSummary,
  FlightAnchorFactRange,
  FlightAnchorKind,
  FlightAnchorTopologySummary,
} from '../../domain/types.js';
import type {
  WaveCheckpointCaptureOptions,
  WaveCheckpointCaptureResult,
  WaveCheckpointPersistedSummary,
  WaveCheckpointPort,
  WaveCheckpointRollbackRequest,
  WaveCheckpointRollbackResult,
} from '../../ports/index.js';

const GIT_BINARY = 'git';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETAINED_CHECKPOINTS = 40;
const DEFAULT_DIFF_MAX_FILES = 30;
const DEFAULT_DIFF_MAX_PATCH_CHARS = 12_000;
const DIFF_FROM_PREV_SAMPLE_LIMIT = 6;
const MAX_TEXT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 5 * 1024 * 1024;
const MAX_RECORDED_SKIPPED_UNTRACKED = 50;
const LS_TREE_CHUNK_SIZE = 100;
const CHECKPOINT_REF_PREFIX = 'refs/vigil/checkpoints/';
const METADATA_LOCK_WAIT_TIMEOUT_MS = 3_000;
const METADATA_LOCK_POLL_MS = 30;
const METADATA_LOCK_STALE_MS = 30_000;
const DEFAULT_EXCLUDED_UNTRACKED_SEGMENTS: ReadonlySet<string> = new Set([
  'node_modules',
  '.build',
  'dist',
  'target',
  'DerivedData',
]);
const DEFAULT_EXCLUDED_UNTRACKED_EXTENSIONS = ['.dmg', '.zip'] as const;

export interface GitWaveCheckpointAdapterOptions {
  /** 快照元数据 JSON 落盘目录，默认 `~/.agentpulse/checkpoints`。 */
  readonly metadataDir?: string;
  /** 每个仓库最多保留的常规波次快照数，默认 40。 */
  readonly maxRetainedCheckpoints?: number;
  /** 未跟踪普通文件允许进入快照的最大字节数，默认 5 MB。 */
  readonly maxUntrackedFileBytes?: number;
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
  readonly refName?: string;
  readonly headCommit?: string;
  readonly capturedAt: number;
  readonly isSafetySnapshot?: boolean;
  readonly lastRollback?: RollbackSafetyMetadata;
  readonly lastUndoSafetyCheckpointId?: string;
  readonly anchorKind?: FlightAnchorKind;
  readonly sessionId?: string;
  readonly label?: string;
  readonly noCodeDiff?: boolean;
  readonly factRange?: FlightAnchorFactRange;
  readonly topologySummary?: FlightAnchorTopologySummary;
  readonly diffFromPrev?: FlightAnchorDiffSummary;
  readonly skippedOversizedUntracked?: readonly string[];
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

function runGitCheckIgnore(
  cwd: string,
  paths: readonly string[],
  timeoutMs: number,
): Promise<ReadonlySet<string> | null> {
  return new Promise<ReadonlySet<string> | null>((resolve) => {
    const child = execFile(
      GIT_BINARY,
      ['check-ignore', '-z', '--stdin'],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_TEXT_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        env: buildBaseGitEnv(),
      },
      (error, stdout) => {
        if (error === null) {
          const matched = new Set<string>();
          if (typeof stdout === 'string' && stdout.length > 0) {
            for (const item of stdout.split('\0')) {
              if (item.length > 0) {
                matched.add(item);
              }
            }
          }
          resolve(matched);
          return;
        }
        const execErr = error as {
          code?: unknown;
          killed?: unknown;
          signal?: unknown;
        };
        if (
          execErr.code === 1 &&
          execErr.killed !== true &&
          (execErr.signal === undefined || execErr.signal === null)
        ) {
          resolve(new Set<string>());
          return;
        }
        resolve(null);
      },
    );
    child.stdin?.on('error', () => {
      /* ignore EPIPE if git exits early */
    });
    child.stdin?.end(`${paths.join('\0')}\0`, 'utf8');
  });
}

function runGitWithStdin(
  cwd: string,
  args: readonly string[],
  stdinData: Buffer | string,
  timeoutMs: number,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<GitTextResult> {
  return new Promise<GitTextResult>((resolve) => {
    const child = execFile(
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
    child.stdin?.on('error', () => {
      /* ignore EPIPE if git exits early */
    });
    child.stdin?.end(stdinData);
  });
}

function isDefaultExcludedUntrackedPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/gu, '/');
  for (const seg of normalized.split('/')) {
    if (DEFAULT_EXCLUDED_UNTRACKED_SEGMENTS.has(seg)) {
      return true;
    }
  }
  const lower = normalized.toLowerCase();
  return DEFAULT_EXCLUDED_UNTRACKED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

async function resolveDiskRelativeCasePath(
  repoRoot: string,
  relPath: string,
): Promise<string | null> {
  const segments = relPath.split('/');
  let currentAbs = repoRoot;
  const resolvedSegments: string[] = [];

  for (const seg of segments) {
    let entries: string[];
    try {
      entries = await readdir(currentAbs);
    } catch {
      return null;
    }
    let matched: string | undefined;
    if (entries.includes(seg)) {
      matched = seg;
    } else {
      const lowerSeg = seg.toLowerCase();
      matched = entries.find((entry) => entry.toLowerCase() === lowerSeg);
    }
    if (matched === undefined) {
      return null;
    }
    resolvedSegments.push(matched);
    currentAbs = path.join(currentAbs, matched);
  }

  return resolvedSegments.join('/');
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseDiffTreeNameStatusZ(
  stdout: string,
): Array<{ readonly oldPath: string; readonly newPath: string }> {
  const renames: Array<{ readonly oldPath: string; readonly newPath: string }> = [];
  if (stdout.length === 0) {
    return renames;
  }
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (status === undefined || status.length === 0) {
      i += 1;
      continue;
    }
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (
        kind === 'R' &&
        oldPath !== undefined &&
        newPath !== undefined &&
        oldPath.length > 0 &&
        newPath.length > 0
      ) {
        renames.push({ oldPath, newPath });
      }
    } else {
      i += 2;
    }
  }
  return renames;
}

interface DiffNameStatusEntry {
  readonly path: string;
  readonly changeKind: 'added' | 'modified' | 'deleted';
}

function parseDiffTreeNameStatusNoRenameZ(stdout: string): DiffNameStatusEntry[] {
  const entries: DiffNameStatusEntry[] = [];
  if (stdout.length === 0) {
    return entries;
  }
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (status === undefined || status.length === 0) {
      i += 1;
      continue;
    }
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (kind === 'R' && oldPath !== undefined && oldPath.length > 0) {
        entries.push({ path: oldPath, changeKind: 'deleted' });
      }
      if (newPath !== undefined && newPath.length > 0) {
        entries.push({ path: newPath, changeKind: 'added' });
      }
      continue;
    }

    const filePath = tokens[i + 1];
    i += 2;
    if (filePath === undefined || filePath.length === 0) {
      continue;
    }
    const changeKind: 'added' | 'modified' | 'deleted' =
      kind === 'A' ? 'added' : kind === 'D' ? 'deleted' : 'modified';
    entries.push({ path: filePath, changeKind });
  }
  return entries;
}

function parseDiffTreeNumstatZ(
  stdout: string,
): Map<string, { readonly additions: number; readonly deletions: number }> {
  const stats = new Map<string, { readonly additions: number; readonly deletions: number }>();
  if (stdout.length === 0) {
    return stats;
  }
  const records = stdout.split('\0');
  for (const record of records) {
    if (record.length === 0) {
      continue;
    }
    const firstTab = record.indexOf('\t');
    if (firstTab <= 0) {
      continue;
    }
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (secondTab <= firstTab) {
      continue;
    }
    const addRaw = record.slice(0, firstTab);
    const delRaw = record.slice(firstTab + 1, secondTab);
    const filePath = record.slice(secondTab + 1);
    if (filePath.length === 0) {
      continue;
    }
    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10);
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10);
    stats.set(filePath, {
      additions: Number.isFinite(additions) && additions >= 0 ? additions : 0,
      deletions: Number.isFinite(deletions) && deletions >= 0 ? deletions : 0,
    });
  }
  return stats;
}

function buildDiffSummary(entries: readonly DiffNameStatusEntry[]): FlightAnchorDiffSummary {
  let addedCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;
  for (const entry of entries) {
    if (entry.changeKind === 'added') {
      addedCount += 1;
    } else if (entry.changeKind === 'deleted') {
      deletedCount += 1;
    } else {
      modifiedCount += 1;
    }
  }
  return {
    changedFileCount: entries.length,
    addedCount,
    modifiedCount,
    deletedCount,
    sampleFiles: entries.slice(0, DIFF_FROM_PREV_SAMPLE_LIMIT).map((entry) => entry.path),
  };
}

function formatAnchorDiffSummaryText(
  compareTarget: 'working_tree' | 'previous_anchor',
  summary: FlightAnchorDiffSummary,
): string {
  if (summary.changedFileCount === 0) {
    return compareTarget === 'working_tree'
      ? '与当前工作区完全一致'
      : '与对比锚点代码树完全一致';
  }
  const prefix = compareTarget === 'working_tree' ? '相对当前工作区' : '相对对比锚点';
  return `${prefix}：修改 ${summary.modifiedCount}、新增 ${summary.addedCount}、删除 ${summary.deletedCount} 个文件`;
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
  private readonly maxUntrackedFileBytes: number;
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
    this.maxUntrackedFileBytes = positiveIntOrDefault(
      options.maxUntrackedFileBytes,
      DEFAULT_MAX_UNTRACKED_FILE_BYTES,
    );
    this.timeoutMs = positiveIntOrDefault(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.nowFn = options.now ?? (() => Date.now());
  }

  async capture(
    cwd: string,
    waveId: string,
    options?: WaveCheckpointCaptureOptions,
  ): Promise<WaveCheckpointCaptureResult | null> {
    const repoRoot = await this.resolveRepoRoot(cwd);
    if (repoRoot === null) {
      return null;
    }
    const cleanWaveId = waveId.trim();
    if (cleanWaveId.length === 0) {
      return null;
    }

    const anchorKind: FlightAnchorKind = options?.anchorKind ?? 'wave_start';
    const cleanSessionId =
      options?.sessionId !== undefined && options.sessionId.trim().length > 0
        ? options.sessionId.trim()
        : undefined;
    const cleanLabel =
      options?.label !== undefined && options.label.trim().length > 0
        ? options.label.trim()
        : undefined;

    return await this.withRepoLock(repoRoot, async () => {
      const checkpointId = sanitizeRefId(`ckpt-${cleanWaveId}-${randomUUID().slice(0, 8)}`);
      const capturedTree = await this.captureWorkingTreeSha(repoRoot);
      if (capturedTree === null) {
        return null;
      }
      const { treeSha, skippedOversizedUntracked } = capturedTree;
      const capturedAt = this.nowFn();

      const existingStore = await this.loadRepoMetadata(repoRoot);
      const prevAnchor = existingStore.records
        .filter((item) => item.isSafetySnapshot !== true)
        .sort((a, b) => b.capturedAt - a.capturedAt)[0];

      let diffFromPrev: FlightAnchorDiffSummary | undefined;
      let noCodeDiff: boolean | undefined;
      let commitSha: string;
      let refName: string;
      let createdNewRef = false;

      if (prevAnchor !== undefined && prevAnchor.treeSha === treeSha) {
        diffFromPrev = {
          changedFileCount: 0,
          addedCount: 0,
          modifiedCount: 0,
          deletedCount: 0,
          sampleFiles: [],
        };
        noCodeDiff = true;
      } else if (prevAnchor !== undefined) {
        diffFromPrev =
          (await this.computeDiffSummaryBetweenTrees(repoRoot, prevAnchor.treeSha, treeSha)) ??
          undefined;
      }

      const reusedRef =
        options?.dedupeUnchangedTree === true &&
        prevAnchor !== undefined &&
        prevAnchor.treeSha === treeSha
          ? await this.resolveExistingRefForRecord(repoRoot, prevAnchor)
          : null;

      if (reusedRef !== null && prevAnchor !== undefined) {
        commitSha = prevAnchor.commitSha;
        refName = reusedRef;
      } else {
        const pinned = await this.pinTreeCommitAndRef(repoRoot, checkpointId, treeSha, false);
        if (pinned === null) {
          return null;
        }
        commitSha = pinned.commitSha;
        refName = pinned.refName;
        createdNewRef = true;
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
          treeSha,
          commitSha,
          refName,
          ...(headCommit === undefined ? {} : { headCommit }),
          capturedAt,
          anchorKind,
          ...(cleanSessionId === undefined ? {} : { sessionId: cleanSessionId }),
          ...(cleanLabel === undefined ? {} : { label: cleanLabel }),
          ...(noCodeDiff === undefined ? {} : { noCodeDiff }),
          ...(options?.factRange === undefined ? {} : { factRange: options.factRange }),
          ...(options?.topologySummary === undefined
            ? {}
            : { topologySummary: options.topologySummary }),
          ...(diffFromPrev === undefined ? {} : { diffFromPrev }),
          ...(skippedOversizedUntracked.length > 0 ? { skippedOversizedUntracked } : {}),
        };

        const pruned = await this.withMetadataFileLock(repoRoot, async () => {
          const store = await this.loadRepoMetadata(repoRoot);
          const nextRecords = [record, ...store.records];
          return await this.pruneAndPersist(repoRoot, nextRecords);
        });
        this.syncMemoryRecords(pruned);

        return {
          checkpointId: record.checkpointId,
          waveId: record.waveId,
          cwd: record.cwd,
          repoRoot: record.repoRoot,
          treeSha: record.treeSha,
          ...(record.headCommit === undefined ? {} : { headCommit: record.headCommit }),
          capturedAt: record.capturedAt,
          anchorKind,
          ...(cleanSessionId === undefined ? {} : { sessionId: cleanSessionId }),
          ...(cleanLabel === undefined ? {} : { label: cleanLabel }),
          ...(noCodeDiff === undefined ? {} : { noCodeDiff }),
          ...(diffFromPrev === undefined ? {} : { diffFromPrev }),
          ...(skippedOversizedUntracked.length > 0 ? { skippedOversizedUntracked } : {}),
        };
      } catch (error) {
        if (createdNewRef) {
          await this.deleteCheckpointRefBestEffort(repoRoot, checkpointId, refName);
        }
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
          refName: safetySnapshot.refName,
          capturedAt: safetySnapshot.capturedAt,
          isSafetySnapshot: true,
        };

        const effectiveRelPaths = await this.expandRenamePaths(
          repoRoot,
          record.treeSha,
          safetySnapshot.treeSha,
          relPaths,
        );

        const resolved = await this.resolveTreeEntriesWithCaseFallback(
          repoRoot,
          record.treeSha,
          effectiveRelPaths,
        );
        if (resolved === null) {
          await this.deleteCheckpointRefBestEffort(repoRoot, safetyId, safetySnapshot.refName);
          return {
            ok: false,
            checkpointId: request.checkpointId,
            restoredFiles: [],
            removedNewFiles: [],
            summary: '读取快照基线文件树失败，已中止回退',
            error: 'TREE_INSPECT_FAILED',
          };
        }

        const {
          entries: baselineEntries,
          resolvedRelPaths,
          diskCaseByCanonicalPath,
        } = resolved;

        const missingFromBaseline = resolvedRelPaths.filter((p) => !baselineEntries.has(p));
        const skippedIgnoredFiles: string[] = [];
        let applyRelPaths: readonly string[] = resolvedRelPaths;

        if (missingFromBaseline.length > 0) {
          const checkIgnoreInput = missingFromBaseline.map(
            (p) => diskCaseByCanonicalPath.get(p) ?? p,
          );
          const ignoredSet = await this.queryIgnoredPaths(repoRoot, checkIgnoreInput);
          if (ignoredSet === null) {
            await this.deleteCheckpointRefBestEffort(repoRoot, safetyId, safetySnapshot.refName);
            return {
              ok: false,
              checkpointId: request.checkpointId,
              restoredFiles: [],
              removedNewFiles: [],
              summary: '检查 .gitignore 忽略规则失败，已中止回退',
              error: 'CHECK_IGNORE_FAILED',
            };
          }

          if (ignoredSet.size > 0) {
            const ignoredCanonical = new Set<string>();
            for (const p of missingFromBaseline) {
              const checkPath = diskCaseByCanonicalPath.get(p) ?? p;
              if (ignoredSet.has(checkPath) || ignoredSet.has(p)) {
                ignoredCanonical.add(p);
                skippedIgnoredFiles.push(p);
              }
            }
            applyRelPaths = resolvedRelPaths.filter((p) => !ignoredCanonical.has(p));
          }
        }

        if (applyRelPaths.length === 0 && skippedIgnoredFiles.length > 0) {
          await this.deleteCheckpointRefBestEffort(repoRoot, safetyId, safetySnapshot.refName);
          return {
            ok: false,
            checkpointId: request.checkpointId,
            restoredFiles: [],
            removedNewFiles: [],
            skippedIgnoredFiles,
            summary: '目标文件均受 .gitignore 保护，已跳过回退以避免误删',
            error: 'IGNORED_FILES_ONLY',
          };
        }

        const applied = await this.applyTreeEntriesToDisk(
          repoRoot,
          applyRelPaths,
          baselineEntries,
          diskCaseByCanonicalPath,
        );
        if (!applied.ok) {
          const mutatedPaths = [...applied.restoredFiles, ...applied.removedNewFiles];
          if (mutatedPaths.length === 0) {
            await this.deleteCheckpointRefBestEffort(repoRoot, safetyId, safetySnapshot.refName);
            return {
              ok: false,
              checkpointId: request.checkpointId,
              restoredFiles: [],
              removedNewFiles: [],
              ...(skippedIgnoredFiles.length > 0 ? { skippedIgnoredFiles } : {}),
              summary: `部分文件回退失败：${applied.error ?? 'UNKNOWN_ERROR'}`,
              error: applied.error ?? 'RESTORE_FAILED',
            };
          }

          const safetyEntries = await this.queryTreeEntries(
            repoRoot,
            safetySnapshot.treeSha,
            mutatedPaths,
          );
          let autoRecovered = false;
          if (safetyEntries !== null) {
            const recovery = await this.applyTreeEntriesToDisk(
              repoRoot,
              mutatedPaths,
              safetyEntries,
            );
            autoRecovered = recovery.ok;
          }

          if (autoRecovered) {
            await this.deleteCheckpointRefBestEffort(repoRoot, safetyId, safetySnapshot.refName);
            return {
              ok: false,
              checkpointId: request.checkpointId,
              restoredFiles: [],
              removedNewFiles: [],
              ...(skippedIgnoredFiles.length > 0 ? { skippedIgnoredFiles } : {}),
              summary: '回退中断，已自动恢复已改动的文件',
              error: applied.error ?? 'RESTORE_FAILED',
            };
          }

          const failedRollbackRecord: PersistedCheckpointRecord = {
            ...record,
            lastRollback: {
              safetyCheckpointId: safetyId,
              safetyTreeSha: safetySnapshot.treeSha,
              affectedPaths: mutatedPaths,
              rolledBackAt: this.nowFn(),
            },
          };
          const pruned = await this.withMetadataFileLock(repoRoot, async () => {
            const store = await this.loadRepoMetadata(repoRoot);
            const filtered = store.records.filter(
              (item) => item.checkpointId !== record.checkpointId && item.checkpointId !== safetyId,
            );
            return await this.pruneAndPersist(repoRoot, [
              ...filtered,
              failedRollbackRecord,
              safetyRecord,
            ]);
          });
          this.syncMemoryRecords(pruned);

          return {
            ok: false,
            checkpointId: request.checkpointId,
            restoredFiles: applied.restoredFiles,
            removedNewFiles: applied.removedNewFiles,
            ...(skippedIgnoredFiles.length > 0 ? { skippedIgnoredFiles } : {}),
            safetyCheckpointId: safetyId,
            summary: `部分文件回退失败：${applied.error ?? 'UNKNOWN_ERROR'}`,
            error: applied.error ?? 'RESTORE_FAILED',
          };
        }

        if (
          applied.restoredFiles.length === 0 &&
          applied.removedNewFiles.length === 0 &&
          skippedIgnoredFiles.length > 0
        ) {
          await this.deleteCheckpointRefBestEffort(repoRoot, safetyId, safetySnapshot.refName);
          return {
            ok: false,
            checkpointId: request.checkpointId,
            restoredFiles: [],
            removedNewFiles: [],
            skippedIgnoredFiles,
            summary: '目标文件均受 .gitignore 保护，已跳过回退以避免误删',
            error: 'IGNORED_FILES_ONLY',
          };
        }

        const affectedPaths = [...applied.restoredFiles, ...applied.removedNewFiles];
        const updatedRecord: PersistedCheckpointRecord = {
          ...record,
          lastRollback: {
            safetyCheckpointId: safetyId,
            safetyTreeSha: safetySnapshot.treeSha,
            affectedPaths,
            rolledBackAt: this.nowFn(),
          },
        };

        const pruned = await this.withMetadataFileLock(repoRoot, async () => {
          const store = await this.loadRepoMetadata(repoRoot);
          const filtered = store.records.filter(
            (item) => item.checkpointId !== record.checkpointId && item.checkpointId !== safetyId,
          );
          return await this.pruneAndPersist(repoRoot, [
            ...filtered,
            updatedRecord,
            safetyRecord,
          ]);
        });
        this.syncMemoryRecords(pruned);

        const baseSummary = formatRollbackSummary(
          applied.restoredFiles.length,
          applied.removedNewFiles.length,
        );
        const summary =
          skippedIgnoredFiles.length > 0
            ? `${baseSummary}（已跳过 ${skippedIgnoredFiles.length} 个 .gitignore 忽略文件）`
            : baseSummary;

        return {
          ok: true,
          checkpointId: request.checkpointId,
          restoredFiles: applied.restoredFiles,
          removedNewFiles: applied.removedNewFiles,
          ...(skippedIgnoredFiles.length > 0 ? { skippedIgnoredFiles } : {}),
          safetyCheckpointId: safetyId,
          summary,
        };
      } catch (error) {
        await this.deleteCheckpointRefBestEffort(repoRoot, safetyId, safetySnapshot.refName);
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
      if (!(await isExistingDirectory(repoRoot))) {
        return {
          ok: false,
          checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '工作区仓库目录不存在',
          error: 'REPO_NOT_FOUND',
        };
      }

      // 恢复前先拍一份当前工作区保护快照，防止覆盖用户在回退后所做的手动改动。
      const preUndoId = sanitizeRefId(
        `preundo-${record.checkpointId}-${randomUUID().slice(0, 8)}`,
      );
      const preUndoSnapshot = await this.captureTreeAndPinRef(repoRoot, preUndoId, true);
      if (preUndoSnapshot === null) {
        return {
          ok: false,
          checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '恢复前安全快照创建失败，已中止恢复',
          error: 'SAFETY_SNAPSHOT_FAILED',
        };
      }

      try {
        const preUndoRecord: PersistedCheckpointRecord = {
          checkpointId: preUndoId,
          waveId: `${record.waveId}:preundo`,
          cwd: record.cwd,
          repoRoot,
          treeSha: preUndoSnapshot.treeSha,
          commitSha: preUndoSnapshot.commitSha,
          refName: preUndoSnapshot.refName,
          capturedAt: preUndoSnapshot.capturedAt,
          isSafetySnapshot: true,
        };

        const resolvedSafety = await this.resolveTreeEntriesWithCaseFallback(
          repoRoot,
          lastRollback.safetyTreeSha,
          lastRollback.affectedPaths,
        );
        if (resolvedSafety === null) {
          await this.deleteCheckpointRefBestEffort(repoRoot, preUndoId, preUndoSnapshot.refName);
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
          resolvedSafety.resolvedRelPaths,
          resolvedSafety.entries,
          resolvedSafety.diskCaseByCanonicalPath,
        );
        if (!applied.ok) {
          const mutatedPaths = [...applied.restoredFiles, ...applied.removedNewFiles];
          if (mutatedPaths.length === 0) {
            await this.deleteCheckpointRefBestEffort(repoRoot, preUndoId, preUndoSnapshot.refName);
            return {
              ok: false,
              checkpointId,
              restoredFiles: [],
              removedNewFiles: [],
              safetyCheckpointId: lastRollback.safetyCheckpointId,
              summary: `撤销回退失败：${applied.error ?? 'UNKNOWN_ERROR'}`,
              error: applied.error ?? 'UNDO_FAILED',
            };
          }

          const preUndoEntries = await this.queryTreeEntries(
            repoRoot,
            preUndoSnapshot.treeSha,
            mutatedPaths,
          );
          let autoRecovered = false;
          if (preUndoEntries !== null) {
            const recovery = await this.applyTreeEntriesToDisk(
              repoRoot,
              mutatedPaths,
              preUndoEntries,
            );
            autoRecovered = recovery.ok;
          }

          if (autoRecovered) {
            await this.deleteCheckpointRefBestEffort(repoRoot, preUndoId, preUndoSnapshot.refName);
            return {
              ok: false,
              checkpointId,
              restoredFiles: [],
              removedNewFiles: [],
              safetyCheckpointId: lastRollback.safetyCheckpointId,
              summary: '撤销回退中断，已自动恢复已改动的文件',
              error: applied.error ?? 'UNDO_FAILED',
            };
          }

          const failedUndoRecord: PersistedCheckpointRecord = {
            ...record,
            lastUndoSafetyCheckpointId: preUndoId,
          };
          const pruned = await this.withMetadataFileLock(repoRoot, async () => {
            const store = await this.loadRepoMetadata(repoRoot);
            const filtered = store.records.filter(
              (item) => item.checkpointId !== record.checkpointId && item.checkpointId !== preUndoId,
            );
            return await this.pruneAndPersist(repoRoot, [
              ...filtered,
              failedUndoRecord,
              preUndoRecord,
            ]);
          });
          this.syncMemoryRecords(pruned);

          return {
            ok: false,
            checkpointId,
            restoredFiles: applied.restoredFiles,
            removedNewFiles: applied.removedNewFiles,
            safetyCheckpointId: preUndoId,
            summary: `撤销回退失败：${applied.error ?? 'UNKNOWN_ERROR'}`,
            error: applied.error ?? 'UNDO_FAILED',
          };
        }

        const { lastRollback: _cleared, ...recordWithoutRollback } = record;
        const updatedRecord: PersistedCheckpointRecord = {
          ...recordWithoutRollback,
          lastUndoSafetyCheckpointId: preUndoId,
        };
        const pruned = await this.withMetadataFileLock(repoRoot, async () => {
          const store = await this.loadRepoMetadata(repoRoot);
          const filtered = store.records.filter(
            (item) => item.checkpointId !== record.checkpointId && item.checkpointId !== preUndoId,
          );
          return await this.pruneAndPersist(repoRoot, [
            ...filtered,
            updatedRecord,
            preUndoRecord,
          ]);
        });
        this.syncMemoryRecords(pruned);

        return {
          ok: true,
          checkpointId,
          restoredFiles: applied.restoredFiles,
          removedNewFiles: applied.removedNewFiles,
          safetyCheckpointId: preUndoId,
          summary: formatUndoSummary(applied.restoredFiles.length, applied.removedNewFiles.length),
        };
      } catch (error) {
        await this.deleteCheckpointRefBestEffort(repoRoot, preUndoId, preUndoSnapshot.refName);
        throw error;
      }
    });
  }

  async diffFromAnchor(
    cwd: string,
    checkpointId: string,
    options?: {
      readonly compareToCheckpointId?: string;
      readonly maxFiles?: number;
      readonly maxPatchChars?: number;
    },
  ): Promise<FlightAnchorDiffResult> {
    const compareTarget: 'working_tree' | 'previous_anchor' =
      options?.compareToCheckpointId !== undefined && options.compareToCheckpointId.trim().length > 0
        ? 'previous_anchor'
        : 'working_tree';
    const maxFiles = positiveIntOrDefault(options?.maxFiles, DEFAULT_DIFF_MAX_FILES);
    const maxPatchChars = positiveIntOrDefault(
      options?.maxPatchChars,
      DEFAULT_DIFF_MAX_PATCH_CHARS,
    );

    const cleanId = checkpointId.trim();
    if (cleanId.length === 0) {
      return {
        ok: false,
        checkpointId,
        compareTarget,
        totalChangedFiles: 0,
        files: [],
        truncated: false,
        summary: '未找到对应的黑匣子锚点',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    const memRecord = this.memoryRecords.get(cleanId);
    const lockRepoRoot = memRecord?.repoRoot ?? (await this.resolveRepoRoot(cwd));
    if (lockRepoRoot === null) {
      return {
        ok: false,
        checkpointId,
        compareTarget,
        totalChangedFiles: 0,
        files: [],
        truncated: false,
        summary: '未找到对应的黑匣子锚点',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    return await this.withRepoLock(lockRepoRoot, async () => {
      const anchorRecord = await this.findCheckpointRecord(cleanId, cwd);
      if (anchorRecord === undefined) {
        return {
          ok: false,
          checkpointId,
          compareTarget,
          totalChangedFiles: 0,
          files: [],
          truncated: false,
          summary: '未找到对应的黑匣子锚点',
          error: 'CHECKPOINT_NOT_FOUND',
        };
      }

      const repoRoot = anchorRecord.repoRoot;
      if (!(await isExistingDirectory(repoRoot))) {
        return {
          ok: false,
          checkpointId,
          compareTarget,
          totalChangedFiles: 0,
          files: [],
          truncated: false,
          summary: '工作区仓库目录不存在',
          error: 'REPO_NOT_FOUND',
        };
      }

      let fromTreeSha: string;
      let toTreeSha: string;

      if (compareTarget === 'previous_anchor') {
        const compareId = options?.compareToCheckpointId?.trim() ?? '';
        const compareRecord = await this.findCheckpointRecord(compareId, cwd);
        if (compareRecord === undefined) {
          return {
            ok: false,
            checkpointId,
            compareTarget,
            totalChangedFiles: 0,
            files: [],
            truncated: false,
            summary: '未找到用于对比的历史锚点',
            error: 'COMPARE_CHECKPOINT_NOT_FOUND',
          };
        }
        fromTreeSha = compareRecord.treeSha;
        toTreeSha = anchorRecord.treeSha;
      } else {
        const currentTree = await this.captureWorkingTreeSha(repoRoot);
        if (currentTree === null) {
          return {
            ok: false,
            checkpointId,
            compareTarget,
            totalChangedFiles: 0,
            files: [],
            truncated: false,
            summary: '读取当前工作区文件树失败',
            error: 'TREE_INSPECT_FAILED',
          };
        }
        fromTreeSha = anchorRecord.treeSha;
        toTreeSha = currentTree.treeSha;
      }

      if (fromTreeSha === toTreeSha) {
        const zeroSummary: FlightAnchorDiffSummary = {
          changedFileCount: 0,
          addedCount: 0,
          modifiedCount: 0,
          deletedCount: 0,
          sampleFiles: [],
        };
        return {
          ok: true,
          checkpointId,
          compareTarget,
          totalChangedFiles: 0,
          files: [],
          truncated: false,
          summary: formatAnchorDiffSummaryText(compareTarget, zeroSummary),
        };
      }

      const entries = await this.queryDiffEntriesBetweenTrees(repoRoot, fromTreeSha, toTreeSha);
      if (entries === null) {
        return {
          ok: false,
          checkpointId,
          compareTarget,
          totalChangedFiles: 0,
          files: [],
          truncated: false,
          summary: '计算锚点文件差异失败',
          error: 'TREE_DIFF_FAILED',
        };
      }

      const numstatRes = await runGitText(
        repoRoot,
        ['-c', 'diff.renames=false', 'diff-tree', '-r', '--numstat', '--no-renames', '-z', fromTreeSha, toTreeSha],
        this.timeoutMs,
      );
      const numstatMap = numstatRes.ok
        ? parseDiffTreeNumstatZ(numstatRes.stdout)
        : new Map<string, { readonly additions: number; readonly deletions: number }>();

      const diffSummary = buildDiffSummary(entries);
      const totalChangedFiles = entries.length;
      let truncated = totalChangedFiles > maxFiles;
      const selectedEntries = entries.slice(0, maxFiles);

      let remainingPatchChars = maxPatchChars;
      const files: FlightAnchorDiffFile[] = [];

      for (const entry of selectedEntries) {
        const stat = numstatMap.get(entry.path);
        const additions = stat?.additions ?? 0;
        const deletions = stat?.deletions ?? 0;
        let patchPreview: string | undefined;

        if (remainingPatchChars <= 0) {
          truncated = true;
        } else {
          const patchRes = await runGitText(
            repoRoot,
            [
              '-c',
              'core.quotePath=false',
              '-c',
              'diff.renames=false',
              'diff-tree',
              '-p',
              '--no-renames',
              '-U3',
              fromTreeSha,
              toTreeSha,
              '--',
              entry.path,
            ],
            this.timeoutMs,
          );
          if (patchRes.ok) {
            const rawPatch = patchRes.stdout.trimEnd();
            if (rawPatch.length > 0) {
              if (rawPatch.length > remainingPatchChars) {
                const suffix = '\n... (已截断)';
                if (remainingPatchChars > suffix.length) {
                  patchPreview = `${rawPatch.slice(0, remainingPatchChars - suffix.length)}${suffix}`;
                } else {
                  patchPreview = rawPatch.slice(0, remainingPatchChars);
                }
                remainingPatchChars = 0;
                truncated = true;
              } else {
                patchPreview = rawPatch;
                remainingPatchChars -= rawPatch.length;
              }
            }
          }
        }

        files.push({
          path: entry.path,
          changeKind: entry.changeKind,
          additions,
          deletions,
          ...(patchPreview !== undefined ? { patchPreview } : {}),
        });
      }

      return {
        ok: true,
        checkpointId,
        compareTarget,
        totalChangedFiles,
        files,
        truncated,
        summary: formatAnchorDiffSummaryText(compareTarget, diffSummary),
      };
    });
  }

  async rollbackToAnchor(
    cwd: string,
    checkpointId: string,
    options?: {
      readonly filePaths?: readonly string[];
      readonly sessionTouchedPaths?: readonly string[];
      readonly protectedPeerPaths?: readonly string[];
      readonly allowPeerOverlap?: boolean;
    },
  ): Promise<WaveCheckpointRollbackResult> {
    const cleanId = checkpointId.trim();
    if (cleanId.length === 0) {
      return {
        ok: false,
        status: 'error',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '未找到对应的黑匣子锚点',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    const record = await this.findCheckpointRecord(cleanId, cwd);
    if (record === undefined) {
      return {
        ok: false,
        status: 'error',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '未找到对应的黑匣子锚点',
        error: 'CHECKPOINT_NOT_FOUND',
      };
    }

    const repoRoot = record.repoRoot;
    if (!(await isExistingDirectory(repoRoot))) {
      return {
        ok: false,
        status: 'error',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '工作区仓库目录不存在',
        error: 'REPO_NOT_FOUND',
      };
    }

    const currentSnapshot = await this.captureWorkingTreeSha(repoRoot);
    if (currentSnapshot === null) {
      return {
        ok: false,
        status: 'error',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '读取当前工作区文件树失败，已中止回滚',
        error: 'TREE_INSPECT_FAILED',
      };
    }
    const currentTreeSha = currentSnapshot.treeSha;

    const hasExplicitFilePaths =
      options?.filePaths !== undefined && options.filePaths.length > 0;

    let computedPaths: readonly string[] = [];
    if (currentTreeSha !== record.treeSha) {
      const diffEntries = await this.queryDiffEntriesBetweenTrees(
        repoRoot,
        record.treeSha,
        currentTreeSha,
      );
      if (diffEntries === null) {
        return {
          ok: false,
          status: 'error',
          checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '计算锚点差异文件失败，已中止回滚',
          error: 'TREE_DIFF_FAILED',
        };
      }
      computedPaths = diffEntries.map((entry) => entry.path);
    } else if (!hasExplicitFilePaths) {
      return {
        ok: true,
        status: 'ok',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '当前工作区已与该锚点完全一致，无需回滚',
      };
    }

    const computedSet = new Set(computedPaths);
    const normalizedFilePaths = hasExplicitFilePaths
      ? await this.normalizeRollbackCandidatePaths(
          repoRoot,
          cwd,
          options.filePaths!,
          computedSet,
        )
      : [];
    if (hasExplicitFilePaths && normalizedFilePaths.length === 0) {
      return {
        ok: false,
        status: 'error',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '本轮无可回退的工作区文件',
        error: 'NO_VALID_FILES',
      };
    }

    const candidatePaths = hasExplicitFilePaths ? normalizedFilePaths : computedPaths;
    if (candidatePaths.length === 0) {
      return {
        ok: true,
        status: 'ok',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: '当前工作区已与该锚点完全一致，无需回滚',
      };
    }

    const normalizedProtectedPeerPaths =
      options?.protectedPeerPaths !== undefined && options.protectedPeerPaths.length > 0
        ? await this.normalizeRollbackCandidatePaths(
            repoRoot,
            cwd,
            options.protectedPeerPaths,
            computedSet,
          )
        : [];
    const normalizedSessionTouchedPaths =
      options?.sessionTouchedPaths !== undefined && options.sessionTouchedPaths.length > 0
        ? await this.normalizeRollbackCandidatePaths(
            repoRoot,
            cwd,
            options.sessionTouchedPaths,
            computedSet,
          )
        : [];

    const peerSet = new Set(normalizedProtectedPeerPaths);
    const peerConflictPaths = candidatePaths.filter((p) => peerSet.has(p));
    const safeRollbackPaths = candidatePaths.filter((p) => !peerSet.has(p));
    const touchedSet = new Set(normalizedSessionTouchedPaths);
    const bashUntrackedPaths =
      normalizedSessionTouchedPaths.length > 0
        ? safeRollbackPaths.filter((p) => !touchedSet.has(p))
        : [];

    if (peerConflictPaths.length > 0 && options?.allowPeerOverlap !== true) {
      return {
        ok: false,
        status: 'blocked_by_peer_conflict',
        checkpointId,
        restoredFiles: [],
        removedNewFiles: [],
        summary: `检测到同仓另有活跃会话正在修改 ${peerConflictPaths.length} 个重叠文件，已阻止全量回滚以避免覆盖队友改动`,
        error: 'PEER_CONFLICT_BLOCKED',
        peerConflictPaths,
        safeRollbackPaths,
        ...(bashUntrackedPaths.length > 0 ? { bashUntrackedPaths } : {}),
      };
    }

    const rbResult = await this.rollback({
      checkpointId,
      cwd: repoRoot,
      filePaths: candidatePaths,
    });
    if (!rbResult.ok) {
      return {
        ...rbResult,
        status: 'error',
        ...(bashUntrackedPaths.length > 0 ? { bashUntrackedPaths } : {}),
      };
    }
    return {
      ...rbResult,
      status: 'ok',
      ...(bashUntrackedPaths.length > 0
        ? {
            bashUntrackedPaths,
            summary: `${rbResult.summary}（含 ${bashUntrackedPaths.length} 个终端脚本改动文件）`,
          }
        : {}),
    };
  }

  async listForRepo(cwd: string): Promise<readonly WaveCheckpointPersistedSummary[]> {
    const repoRoot = await this.resolveRepoRoot(cwd);
    if (repoRoot === null) {
      return [];
    }
    const store = await this.loadRepoMetadata(repoRoot);
    this.syncMemoryRecords(store.records);

    return store.records
      .filter((record) => record.isSafetySnapshot !== true)
      .slice()
      .sort((a, b) => b.capturedAt - a.capturedAt)
      .map((record): WaveCheckpointPersistedSummary => ({
        checkpointId: record.checkpointId,
        waveId: record.waveId,
        cwd: record.cwd,
        capturedAt: record.capturedAt,
        status: record.lastRollback !== undefined ? 'rolled_back' : 'ready',
        rollbackFiles: record.lastRollback?.affectedPaths ?? [],
        canUndoRollback: record.lastRollback !== undefined,
        ...(record.lastRollback !== undefined
          ? { lastActionAt: record.lastRollback.rolledBackAt }
          : {}),
        anchorKind: record.anchorKind ?? 'wave_start',
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        ...(record.label !== undefined ? { label: record.label } : {}),
        ...(record.treeSha !== undefined ? { treeSha: record.treeSha } : {}),
        ...(record.noCodeDiff !== undefined ? { noCodeDiff: record.noCodeDiff } : {}),
        ...(record.factRange !== undefined ? { factRange: record.factRange } : {}),
        ...(record.topologySummary !== undefined
          ? { topologySummary: record.topologySummary }
          : {}),
        ...(record.diffFromPrev !== undefined ? { diffFromPrev: record.diffFromPrev } : {}),
        ...(record.lastRollback?.safetyCheckpointId !== undefined
          ? { safetyCheckpointId: record.lastRollback.safetyCheckpointId }
          : {}),
        ...(record.skippedOversizedUntracked !== undefined &&
        record.skippedOversizedUntracked.length > 0
          ? { skippedOversizedUntracked: record.skippedOversizedUntracked }
          : {}),
      }));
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

  private checkpointRefName(repoRoot: string, checkpointId: string): string {
    return `${CHECKPOINT_REF_PREFIX}${hashRepoRoot(repoRoot)}/${checkpointId}`;
  }

  private legacyCheckpointRefName(checkpointId: string): string {
    return `${CHECKPOINT_REF_PREFIX}${checkpointId}`;
  }

  /**
   * 零污染捕获当前工作区树 SHA：使用独占临时 GIT_INDEX_FILE 分别装入已跟踪文件
   * (`git read-tree HEAD` + `git add -u`) 与过滤后的未跟踪文件 (`git update-index --add -z --stdin`)，
   * 再执行 `git write-tree`。跳过默认构建/缓存目录与超大未跟踪文件以防 `.git/objects` 膨胀。
   * 绝不触碰真实 `.git/index`，并立即销毁临时索引文件。
   */
  private async captureWorkingTreeSha(repoRoot: string): Promise<{
    readonly treeSha: string;
    readonly skippedOversizedUntracked: readonly string[];
  } | null> {
    // 重要：不要预先创建空 0 字节文件，Git 会拒绝 0 字节的 index 文件。
    const tmpIdx = path.join(os.tmpdir(), `vigil-ckpt-idx-${randomUUID()}`);
    const idxEnv = { GIT_INDEX_FILE: tmpIdx };
    const skippedOversizedUntracked: string[] = [];
    const recordSkipped = (relPath: string): void => {
      if (skippedOversizedUntracked.length < MAX_RECORDED_SKIPPED_UNTRACKED) {
        skippedOversizedUntracked.push(relPath);
      }
    };

    try {
      const headRes = await runGitText(
        repoRoot,
        ['rev-parse', '--verify', 'HEAD'],
        this.timeoutMs,
      );
      if (headRes.ok) {
        const readTreeRes = await runGitText(
          repoRoot,
          ['read-tree', 'HEAD'],
          this.timeoutMs,
          idxEnv,
        );
        if (!readTreeRes.ok) {
          return null;
        }
        const addUpdateRes = await runGitText(
          repoRoot,
          ['add', '-u'],
          this.timeoutMs,
          idxEnv,
        );
        if (!addUpdateRes.ok) {
          return null;
        }
      } else {
        // 无 HEAD 的空/未提交仓库：若真实索引中已有暂存文件，先将其存在工作区的条目装入 tmpIdx
        const stagedRes = await runGitText(repoRoot, ['ls-files', '-z'], this.timeoutMs);
        if (stagedRes.ok && stagedRes.stdout.length > 0) {
          const stagedPaths: string[] = [];
          for (const rawPath of stagedRes.stdout.split('\0')) {
            if (rawPath.length === 0 || rawPath.endsWith('/')) {
              continue;
            }
            const st = await lstat(path.resolve(repoRoot, rawPath)).catch(() => null);
            if (st !== null && !st.isDirectory()) {
              stagedPaths.push(rawPath);
            }
          }
          if (stagedPaths.length > 0) {
            const seedRes = await runGitWithStdin(
              repoRoot,
              ['update-index', '--add', '-z', '--stdin'],
              Buffer.from(`${stagedPaths.join('\0')}\0`, 'utf8'),
              this.timeoutMs,
              idxEnv,
            );
            if (!seedRes.ok) {
              return null;
            }
          }
        }
      }

      const othersRes = await runGitText(
        repoRoot,
        ['ls-files', '--others', '--exclude-standard', '-z'],
        this.timeoutMs,
        idxEnv,
      );
      if (!othersRes.ok) {
        return null;
      }

      const allowedUntracked: string[] = [];
      if (othersRes.stdout.length > 0) {
        for (const rawPath of othersRes.stdout.split('\0')) {
          if (rawPath.length === 0 || rawPath.endsWith('/')) {
            continue;
          }
          if (isDefaultExcludedUntrackedPath(rawPath)) {
            recordSkipped(rawPath);
            continue;
          }
          const st = await lstat(path.resolve(repoRoot, rawPath)).catch(() => null);
          if (st === null || st.isDirectory()) {
            continue;
          }
          if (st.isFile() && st.size > this.maxUntrackedFileBytes) {
            recordSkipped(rawPath);
            continue;
          }
          allowedUntracked.push(rawPath);
        }
      }

      if (allowedUntracked.length > 0) {
        const addOthersRes = await runGitWithStdin(
          repoRoot,
          ['update-index', '--add', '-z', '--stdin'],
          Buffer.from(`${allowedUntracked.join('\0')}\0`, 'utf8'),
          this.timeoutMs,
          idxEnv,
        );
        if (!addOthersRes.ok) {
          return null;
        }
      }

      const treeRes = await runGitText(repoRoot, ['write-tree'], this.timeoutMs, idxEnv);
      if (!treeRes.ok) {
        return null;
      }
      const treeSha = treeRes.stdout.trim();
      if (!/^[0-9a-f]{40,64}$/iu.test(treeSha)) {
        return null;
      }
      return {
        treeSha,
        skippedOversizedUntracked,
      };
    } finally {
      await rm(tmpIdx, { force: true }).catch(() => undefined);
    }
  }

  private async pinTreeCommitAndRef(
    repoRoot: string,
    checkpointId: string,
    treeSha: string,
    isSafety: boolean,
  ): Promise<{
    readonly commitSha: string;
    readonly refName: string;
  } | null> {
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

    const refName = this.checkpointRefName(repoRoot, checkpointId);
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
        commitSha,
        refName,
      };
    } catch (error) {
      if (refCreated) {
        await this.deleteCheckpointRefBestEffort(repoRoot, checkpointId, refName);
      }
      throw error;
    }
  }

  private async resolveExistingRefForRecord(
    repoRoot: string,
    record: PersistedCheckpointRecord,
  ): Promise<string | null> {
    const candidates =
      record.refName !== undefined && record.refName.length > 0
        ? [record.refName]
        : [
            this.checkpointRefName(repoRoot, record.checkpointId),
            this.legacyCheckpointRefName(record.checkpointId),
          ];
    for (const candidate of candidates) {
      const verifyRes = await runGitText(
        repoRoot,
        ['show-ref', '--verify', '--quiet', candidate],
        this.timeoutMs,
      );
      if (verifyRes.ok) {
        return candidate;
      }
    }
    return null;
  }

  private async queryDiffEntriesBetweenTrees(
    repoRoot: string,
    fromTreeSha: string,
    toTreeSha: string,
  ): Promise<DiffNameStatusEntry[] | null> {
    const res = await runGitText(
      repoRoot,
      [
        '-c',
        'diff.renames=false',
        'diff-tree',
        '-r',
        '--name-status',
        '--no-renames',
        '-z',
        fromTreeSha,
        toTreeSha,
      ],
      this.timeoutMs,
    );
    if (!res.ok) {
      return null;
    }
    return parseDiffTreeNameStatusNoRenameZ(res.stdout);
  }

  private async computeDiffSummaryBetweenTrees(
    repoRoot: string,
    fromTreeSha: string,
    toTreeSha: string,
  ): Promise<FlightAnchorDiffSummary | null> {
    const entries = await this.queryDiffEntriesBetweenTrees(repoRoot, fromTreeSha, toTreeSha);
    if (entries === null) {
      return null;
    }
    return buildDiffSummary(entries);
  }

  /**
   * 零污染捕获：使用独占临时 GIT_INDEX_FILE 执行 `git add -A` + `git write-tree`，
   * 再用 `git commit-tree` + `git update-ref refs/vigil/checkpoints/<repoHash>/<id>` 钉住对象防 GC。
   */
  private async captureTreeAndPinRef(
    repoRoot: string,
    checkpointId: string,
    isSafety: boolean,
  ): Promise<{
    readonly treeSha: string;
    readonly commitSha: string;
    readonly refName: string;
    readonly capturedAt: number;
  } | null> {
    const capturedTree = await this.captureWorkingTreeSha(repoRoot);
    if (capturedTree === null) {
      return null;
    }
    const { treeSha } = capturedTree;
    const pinned = await this.pinTreeCommitAndRef(repoRoot, checkpointId, treeSha, isSafety);
    if (pinned === null) {
      return null;
    }
    return {
      treeSha,
      commitSha: pinned.commitSha,
      refName: pinned.refName,
      capturedAt: this.nowFn(),
    };
  }

  private async deleteCheckpointRefBestEffort(
    repoRoot: string,
    checkpointId: string,
    refName?: string,
  ): Promise<void> {
    if (refName !== undefined && refName.length > 0) {
      await runGitText(
        repoRoot,
        ['update-ref', '-d', refName],
        this.timeoutMs,
      ).catch(() => undefined);
      return;
    }

    const candidates = [
      this.checkpointRefName(repoRoot, checkpointId),
      this.legacyCheckpointRefName(checkpointId),
    ];
    for (const candidate of candidates) {
      await runGitText(
        repoRoot,
        ['update-ref', '-d', candidate],
        this.timeoutMs,
      ).catch(() => undefined);
    }
  }

  private async isSafeRepoRelativePath(repoRoot: string, relPath: string): Promise<boolean> {
    if (isDisallowedRepoRelativePath(relPath)) {
      return false;
    }
    const realRepoRoot = await safeRealpath(repoRoot);
    const absTarget = path.resolve(realRepoRoot, relPath);
    const resolvedTarget = await resolveWithRealAncestor(absTarget);
    if (!isInsideDir(realRepoRoot, resolvedTarget)) {
      return false;
    }
    const realParent = await resolveWithRealAncestor(path.dirname(absTarget));
    return isInsideDirOrSame(realRepoRoot, realParent);
  }

  private async expandRenamePaths(
    repoRoot: string,
    baselineTreeSha: string,
    safetyTreeSha: string,
    relPaths: readonly string[],
  ): Promise<readonly string[]> {
    try {
      const diffRes = await runGitText(
        repoRoot,
        ['diff-tree', '-r', '-M', '--name-status', '-z', baselineTreeSha, safetyTreeSha],
        this.timeoutMs,
      );
      if (!diffRes.ok) {
        return relPaths;
      }
      const renames = parseDiffTreeNameStatusZ(diffRes.stdout);
      if (renames.length === 0) {
        return relPaths;
      }
      const expanded = [...relPaths];
      const seen = new Set(relPaths);
      for (const { oldPath, newPath } of renames) {
        if (seen.has(newPath) && !seen.has(oldPath)) {
          if (await this.isSafeRepoRelativePath(repoRoot, oldPath)) {
            seen.add(oldPath);
            expanded.push(oldPath);
          }
        } else if (seen.has(oldPath) && !seen.has(newPath)) {
          if (await this.isSafeRepoRelativePath(repoRoot, newPath)) {
            seen.add(newPath);
            expanded.push(newPath);
          }
        }
      }
      return expanded;
    } catch {
      return relPaths;
    }
  }

  private async normalizeRollbackCandidatePaths(
    repoRoot: string,
    cwd: string,
    rawPaths: readonly string[],
    computedSet: ReadonlySet<string>,
  ): Promise<string[]> {
    const result: string[] = [];
    const seen = new Set<string>();

    for (const rawPath of rawPaths) {
      if (typeof rawPath !== 'string') {
        continue;
      }
      const trimmed = rawPath.trim();
      if (trimmed.length === 0 || trimmed.includes('\0')) {
        continue;
      }

      const slashPath = trimmed.replace(/\\/gu, '/');
      const isAbsoluteInput =
        slashPath.startsWith('/') || /^[A-Za-z]:\//u.test(slashPath);

      let resolvedList: string[];
      if (isAbsoluteInput) {
        resolvedList = await this.normalizeAndValidateFilePaths(repoRoot, repoRoot, [trimmed]);
      } else {
        resolvedList = await this.normalizeAndValidateFilePaths(repoRoot, cwd, [trimmed]);
        let stripped = slashPath;
        while (stripped.startsWith('./')) {
          stripped = stripped.slice(2);
        }
        const posixNorm = path.posix.normalize(stripped);
        const cwdMapped = resolvedList[0];
        if (
          posixNorm.length > 0 &&
          posixNorm !== '.' &&
          !posixNorm.startsWith('..') &&
          !posixNorm.startsWith('/') &&
          computedSet.has(posixNorm) &&
          (cwdMapped === undefined || !computedSet.has(cwdMapped))
        ) {
          resolvedList = await this.normalizeAndValidateFilePaths(repoRoot, repoRoot, [posixNorm]);
        }
      }

      for (const normalized of resolvedList) {
        if (!seen.has(normalized)) {
          seen.add(normalized);
          result.push(normalized);
        }
      }
    }

    return result;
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

  private async isCaseInsensitiveRepo(repoRoot: string): Promise<boolean> {
    const res = await runGitText(
      repoRoot,
      ['config', '--bool', 'core.ignorecase'],
      this.timeoutMs,
    );
    if (res.ok) {
      const normalized = res.stdout.trim().toLowerCase();
      if (normalized === 'true') {
        return true;
      }
      if (normalized === 'false') {
        return false;
      }
    }
    return process.platform === 'darwin';
  }

  private async queryIgnoredPaths(
    repoRoot: string,
    relPaths: readonly string[],
  ): Promise<ReadonlySet<string> | null> {
    const ignored = new Set<string>();
    for (let offset = 0; offset < relPaths.length; offset += LS_TREE_CHUNK_SIZE) {
      const chunk = relPaths.slice(offset, offset + LS_TREE_CHUNK_SIZE);
      const chunkIgnored = await runGitCheckIgnore(repoRoot, chunk, this.timeoutMs);
      if (chunkIgnored === null) {
        return null;
      }
      for (const item of chunkIgnored) {
        ignored.add(item);
      }
    }
    return ignored;
  }

  private async resolveTreeEntriesWithCaseFallback(
    repoRoot: string,
    treeSha: string,
    relPaths: readonly string[],
  ): Promise<{
    readonly entries: Map<string, TreeEntry>;
    readonly resolvedRelPaths: readonly string[];
    readonly diskCaseByCanonicalPath: ReadonlyMap<string, string>;
  } | null> {
    const entries = await this.queryTreeEntries(repoRoot, treeSha, relPaths);
    if (entries === null) {
      return null;
    }

    const diskCaseByCanonicalPath = new Map<string, string>();
    const missingPaths = relPaths.filter((p) => !entries.has(p));
    if (missingPaths.length === 0) {
      return {
        entries,
        resolvedRelPaths: relPaths,
        diskCaseByCanonicalPath,
      };
    }

    const caseInsensitive = await this.isCaseInsensitiveRepo(repoRoot);
    if (!caseInsensitive) {
      return {
        entries,
        resolvedRelPaths: relPaths,
        diskCaseByCanonicalPath,
      };
    }

    const canonicalByInput = new Map<string, string>();
    const diskPathByInput = new Map<string, string>();
    const diskPathsToQuery: string[] = [];

    for (const missingPath of missingPaths) {
      const diskPath = await resolveDiskRelativeCasePath(repoRoot, missingPath);
      if (diskPath !== null) {
        diskPathByInput.set(missingPath, diskPath);
        if (
          diskPath !== missingPath &&
          !entries.has(diskPath) &&
          !diskPathsToQuery.includes(diskPath)
        ) {
          diskPathsToQuery.push(diskPath);
        }
      }
    }

    if (diskPathsToQuery.length > 0) {
      const diskEntries = await this.queryTreeEntries(repoRoot, treeSha, diskPathsToQuery);
      if (diskEntries === null) {
        return null;
      }
      for (const [entryPath, entry] of diskEntries) {
        entries.set(entryPath, entry);
      }
    }

    const stillMissing: string[] = [];
    for (const missingPath of missingPaths) {
      const diskPath = diskPathByInput.get(missingPath);
      if (diskPath !== undefined && entries.has(diskPath)) {
        canonicalByInput.set(missingPath, diskPath);
      } else {
        stillMissing.push(missingPath);
      }
    }

    if (stillMissing.length > 0) {
      const fullRes = await runGitText(
        repoRoot,
        ['ls-tree', '-r', '-z', treeSha],
        this.timeoutMs,
      );
      if (fullRes.ok) {
        const fullEntries = parseLsTreeZOutput(fullRes.stdout);
        const lowerToCanonical = new Map<string, string>();
        for (const entryPath of fullEntries.keys()) {
          const lower = entryPath.toLowerCase();
          if (!lowerToCanonical.has(lower)) {
            lowerToCanonical.set(lower, entryPath);
          }
        }
        for (const missingPath of stillMissing) {
          const canonical = lowerToCanonical.get(missingPath.toLowerCase());
          if (canonical !== undefined) {
            const entry = fullEntries.get(canonical);
            if (entry !== undefined) {
              entries.set(canonical, entry);
              canonicalByInput.set(missingPath, canonical);
            }
          }
        }
      }
    }

    const resolvedRelPaths: string[] = [];
    const seen = new Set<string>();
    for (const relPath of relPaths) {
      const canonical = canonicalByInput.get(relPath) ?? relPath;
      const diskPath = diskPathByInput.get(relPath);
      if (diskPath !== undefined && diskPath !== canonical) {
        diskCaseByCanonicalPath.set(canonical, diskPath);
      }
      if (!seen.has(canonical)) {
        seen.add(canonical);
        resolvedRelPaths.push(canonical);
      }
    }

    return {
      entries,
      resolvedRelPaths,
      diskCaseByCanonicalPath,
    };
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
    diskCaseByCanonicalPath?: ReadonlyMap<string, string>,
  ): Promise<{
    readonly ok: boolean;
    readonly restoredFiles: readonly string[];
    readonly removedNewFiles: readonly string[];
    readonly error?: string;
  }> {
    type PreparedApplyOp =
      | {
          readonly kind: 'restore_symlink';
          readonly relPath: string;
          readonly absPath: string;
          readonly diskAbsPath?: string;
          readonly target: string;
          readonly hasExisting: boolean;
        }
      | {
          readonly kind: 'restore_file';
          readonly relPath: string;
          readonly absPath: string;
          readonly diskAbsPath?: string;
          readonly mode: string;
          readonly buffer: Buffer;
          readonly existingFileMode?: number;
          readonly existingIsSymlink: boolean;
        }
      | {
          readonly kind: 'remove';
          readonly relPath: string;
          readonly absPath: string;
        };

    const realRepoRoot = await safeRealpath(repoRoot);
    const ops: PreparedApplyOp[] = [];

    // Phase 1: Pre-flight 校验与预读（任何异常均在修改用户文件前中止）
    for (const relPath of relPaths) {
      const absPath = path.resolve(repoRoot, relPath);
      const realParent = await resolveWithRealAncestor(path.dirname(absPath));
      if (!isInsideDirOrSame(realRepoRoot, realParent)) {
        return {
          ok: false,
          restoredFiles: [],
          removedNewFiles: [],
          error: `SYMLINK_ESCAPE:${relPath}`,
        };
      }

      const entry = treeEntries.get(relPath);
      if (entry !== undefined) {
        if (entry.type !== 'blob') {
          // 子模块 (commit/160000) 或目录树 (tree) 条目：不可当作普通 blob 覆盖，更严禁落入删除分支
          continue;
        }

        const relDir = path.posix.dirname(relPath);
        if (relDir !== '.' && relDir.length > 0) {
          const dirSegments = relDir.split('/');
          let ancRel = '';
          for (const seg of dirSegments) {
            ancRel = ancRel.length === 0 ? seg : `${ancRel}/${seg}`;
            const ancStat = await lstat(path.resolve(repoRoot, ancRel)).catch(() => null);
            if (ancStat === null) {
              break;
            }
            if (!ancStat.isDirectory()) {
              return {
                ok: false,
                restoredFiles: [],
                removedNewFiles: [],
                error: `PATH_TYPE_CONFLICT:${relPath}`,
              };
            }
          }
        }

        const diskCasePath = diskCaseByCanonicalPath?.get(relPath);
        const diskAbsPath =
          diskCasePath !== undefined && diskCasePath !== relPath
            ? path.resolve(repoRoot, diskCasePath)
            : undefined;
        const checkAbsPath = diskAbsPath ?? absPath;
        const existingStat = await lstat(checkAbsPath).catch(() => null);
        if (existingStat !== null && existingStat.isDirectory()) {
          return {
            ok: false,
            restoredFiles: [],
            removedNewFiles: [],
            error: `DIRECTORY_CONFLICT:${relPath}`,
          };
        }

        const sizeRes = await runGitText(
          repoRoot,
          ['cat-file', '-s', entry.objectSha],
          this.timeoutMs,
        );
        if (!sizeRes.ok) {
          return {
            ok: false,
            restoredFiles: [],
            removedNewFiles: [],
            error: `READ_BLOB_FAILED:${relPath}`,
          };
        }
        const blobSize = Number.parseInt(sizeRes.stdout.trim(), 10);
        if (!Number.isFinite(blobSize) || blobSize < 0 || blobSize > MAX_BLOB_BYTES) {
          return {
            ok: false,
            restoredFiles: [],
            removedNewFiles: [],
            error: `READ_BLOB_FAILED:${relPath}`,
          };
        }

        const blobRes = await runGitBuffer(
          repoRoot,
          ['cat-file', 'blob', entry.objectSha],
          this.timeoutMs,
        );
        if (!blobRes.ok) {
          return {
            ok: false,
            restoredFiles: [],
            removedNewFiles: [],
            error: `READ_BLOB_FAILED:${relPath}`,
          };
        }

        if (entry.mode === '120000') {
          ops.push({
            kind: 'restore_symlink',
            relPath,
            absPath,
            ...(diskAbsPath !== undefined ? { diskAbsPath } : {}),
            target: blobRes.buffer.toString('utf8'),
            hasExisting: existingStat !== null,
          });
        } else {
          ops.push({
            kind: 'restore_file',
            relPath,
            absPath,
            ...(diskAbsPath !== undefined ? { diskAbsPath } : {}),
            mode: entry.mode,
            buffer: blobRes.buffer,
            ...(existingStat !== null && existingStat.isFile()
              ? { existingFileMode: existingStat.mode }
              : {}),
            existingIsSymlink: existingStat !== null && existingStat.isSymbolicLink(),
          });
        }
      } else {
        const diskCasePath = diskCaseByCanonicalPath?.get(relPath);
        const removeRel = diskCasePath ?? relPath;
        ops.push({
          kind: 'remove',
          relPath: removeRel,
          absPath: path.resolve(repoRoot, removeRel),
        });
      }
    }

    // Phase 2: 执行磁盘写盘 / 删除
    const restoredFiles: string[] = [];
    const removedNewFiles: string[] = [];

    for (const op of ops) {
      try {
        if (op.kind === 'restore_symlink') {
          await mkdir(path.dirname(op.absPath), { recursive: true });
          if (op.diskAbsPath !== undefined) {
            await rm(op.diskAbsPath, { force: true });
          } else if (op.hasExisting) {
            await rm(op.absPath, { force: true });
          }
          await symlink(op.target, op.absPath);
          restoredFiles.push(op.relPath);
        } else if (op.kind === 'restore_file') {
          await mkdir(path.dirname(op.absPath), { recursive: true });
          const tmpTarget = path.join(
            path.dirname(op.absPath),
            `.vigil-restore-${randomUUID()}`,
          );
          try {
            await writeFile(tmpTarget, op.buffer);
            if (op.mode === '100755') {
              await chmod(tmpTarget, 0o755);
            } else if (op.existingFileMode !== undefined) {
              await chmod(tmpTarget, op.existingFileMode & 0o666);
            }
            if (op.diskAbsPath !== undefined) {
              await rm(op.diskAbsPath, { force: true });
            } else if (op.existingIsSymlink) {
              await rm(op.absPath, { force: true });
            }
            await rename(tmpTarget, op.absPath);
          } catch (writeError) {
            await rm(tmpTarget, { force: true }).catch(() => undefined);
            throw writeError;
          }
          restoredFiles.push(op.relPath);
        } else {
          // 基线树中不存在该文件 -> 属于本波次新建的文件，从工作区移除（内容已保存在 safetyCheckpointId 中）
          // 安全护栏：仅移除非目录节点（普通文件或符号链接），严禁递归删除目录（避免误删子模块或未入树目录）。
          const existingStat = await lstat(op.absPath).catch(() => null);
          if (existingStat !== null && !existingStat.isDirectory()) {
            await rm(op.absPath, { force: true });
            removedNewFiles.push(op.relPath);
          }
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

    // 永远保护最新一枚 wave_start 锚点，其余按时间从新到旧保留至 maxRetainedCheckpoints 上限
    const newestWaveStart = regularRecords.find(
      (item) => (item.anchorKind ?? 'wave_start') === 'wave_start',
    );
    const initialSlice = regularRecords.slice(0, this.maxRetainedCheckpoints);
    let retainedRegular: PersistedCheckpointRecord[];
    if (
      newestWaveStart !== undefined &&
      !initialSlice.some((item) => item.checkpointId === newestWaveStart.checkpointId)
    ) {
      const budgetForOthers = Math.max(0, this.maxRetainedCheckpoints - 1);
      const others = regularRecords
        .filter((item) => item.checkpointId !== newestWaveStart.checkpointId)
        .slice(0, budgetForOthers);
      retainedRegular = [...others, newestWaveStart].sort((a, b) => b.capturedAt - a.capturedAt);
    } else {
      retainedRegular = initialSlice;
    }

    const retainedRegularIds = new Set(retainedRegular.map((item) => item.checkpointId));
    const droppedRegular = regularRecords.filter(
      (item) => !retainedRegularIds.has(item.checkpointId),
    );

    const referencedSafetyIds = new Set<string>();
    for (const item of retainedRegular) {
      if (item.lastRollback?.safetyCheckpointId !== undefined) {
        referencedSafetyIds.add(item.lastRollback.safetyCheckpointId);
      }
      if (item.lastUndoSafetyCheckpointId !== undefined) {
        referencedSafetyIds.add(item.lastUndoSafetyCheckpointId);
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

    const nextRecords = [...retainedRegular, ...retainedSafety];
    const retainedRefs = new Set<string>();
    for (const item of nextRecords) {
      if (item.refName !== undefined && item.refName.length > 0) {
        retainedRefs.add(item.refName);
      } else {
        retainedRefs.add(this.checkpointRefName(repoRoot, item.checkpointId));
        retainedRefs.add(this.legacyCheckpointRefName(item.checkpointId));
      }
    }

    const deletedRefs = new Set<string>();
    for (const dropped of [...droppedRegular, ...droppedSafety]) {
      this.memoryRecords.delete(dropped.checkpointId);
      if (dropped.refName !== undefined && dropped.refName.length > 0) {
        if (!retainedRefs.has(dropped.refName) && !deletedRefs.has(dropped.refName)) {
          deletedRefs.add(dropped.refName);
          await this.deleteCheckpointRefBestEffort(repoRoot, dropped.checkpointId, dropped.refName);
        }
      } else {
        const candidates = [
          this.checkpointRefName(repoRoot, dropped.checkpointId),
          this.legacyCheckpointRefName(dropped.checkpointId),
        ];
        for (const candidate of candidates) {
          if (!retainedRefs.has(candidate) && !deletedRefs.has(candidate)) {
            deletedRefs.add(candidate);
            await this.deleteCheckpointRefBestEffort(repoRoot, dropped.checkpointId, candidate);
          }
        }
      }
    }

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

  private async withMetadataFileLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    await mkdir(this.metadataDir, { recursive: true });
    const lockPath = `${this.metadataFilePath(repoRoot)}.lock`;
    const lockToken = randomUUID();
    const deadline = Date.now() + METADATA_LOCK_WAIT_TIMEOUT_MS;
    let acquired = false;

    while (!acquired) {
      try {
        const handle = await open(lockPath, 'wx');
        try {
          await handle.writeFile(lockToken, 'utf8');
        } catch (writeErr) {
          await handle.close().catch(() => undefined);
          await rm(lockPath, { force: true }).catch(() => undefined);
          throw writeErr;
        }
        await handle.close().catch(() => undefined);
        acquired = true;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== 'EEXIST') {
          throw error;
        }
        const st = await stat(lockPath).catch(() => null);
        if (st !== null && Date.now() - st.mtimeMs > METADATA_LOCK_STALE_MS) {
          await rm(lockPath, { force: true }).catch(() => undefined);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for checkpoint metadata lock: ${lockPath}`);
        }
        await sleep(METADATA_LOCK_POLL_MS);
      }
    }

    try {
      return await fn();
    } finally {
      if (acquired) {
        const currentToken = await readFile(lockPath, 'utf8').catch(() => null);
        if (currentToken === lockToken) {
          await rm(lockPath, { force: true }).catch(() => undefined);
        }
      }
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
