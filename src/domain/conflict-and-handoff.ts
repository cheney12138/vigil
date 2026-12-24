import { getExternalTaskProviderAgentLabel } from './external-task.js';
import { classifyFilePath } from './file-classifier.js';
import { isExemptDocOrConfigPath } from './quality-guard.js';
import type {
  FileChangeSummary,
  FileConflictDetail,
  GuardrailAlert,
  SiblingWorktreeOverlap,
  WorkWave,
} from './types.js';

// ============================================================================
// Pure 0-Token Cross-Agent File Conflict Radar & Wave Handoff Builder
//
// Zero Node I/O, zero clocks, zero LLM calls, 100% deterministic.
// ============================================================================

const MAX_CONFLICT_FILES = 8;
const MAX_SIBLING_WORKTREE_OVERLAPS = 6;
const MAX_HANDOFF_TITLE_CHARS = 60;
const MAX_HANDOFF_FILES = 10;
const MAX_HANDOFF_SYMBOLS_PER_FILE = 4;
const PLACEHOLDER_SESSION_ID_RE = /^unknown-[a-z0-9_-]+-session$/iu;
export const DEFAULT_FILE_CONFLICT_OVERLAP_MS = 5 * 60 * 1000;
const MAX_ANCESTOR_DEPTH = 16;

export interface WaveHandoffOptions {
  readonly workspaceCwd?: string;
}

export interface DetectFileConflictsOptions {
  readonly overlapWindowMs?: number;
}

export interface ConflictParticipant {
  readonly sessionId: string;
  readonly label: string;
  readonly isRunning: boolean;
  readonly mutatedFiles: readonly string[];
  readonly parentSessionId?: string;
  readonly startedAt?: number;
  readonly cwd?: string;
  readonly fileLastMutatedAt?: Readonly<Record<string, number>>;
}

interface NormalizedParticipant {
  readonly sessionId: string;
  label: string;
  isRunning: boolean;
  parentSessionId?: string;
  startedAt?: number;
  readonly mutatedFiles: Map<string, NormalizedFileRef>;
  readonly fileLastMutatedAt: Map<string, number>;
}

interface NormalizedFileRef {
  readonly filePath: string;
  readonly fileName: string;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clipText(text: string, maxChars: number): string {
  const cleaned = collapseWhitespace(text);
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function basenameOf(filePath: string): string {
  const norm = filePath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function normalizeParticipantFile(
  rawPath: string,
  workspaceCwd: string | undefined,
): NormalizedFileRef | undefined {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let norm = trimmed
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '')
    .replace(/^(?:\.\/)+/u, '');
  if (norm.length === 0 || norm === '.') {
    return undefined;
  }
  if (!classifyFilePath(norm).participatesInConflict) {
    return undefined;
  }

  if (workspaceCwd !== undefined) {
    const normCwd = workspaceCwd
      .trim()
      .replace(/\\/gu, '/')
      .replace(/\/+/gu, '/')
      .replace(/\/+$/u, '');
    if (normCwd.length > 0) {
      if (norm === normCwd) {
        return undefined;
      }
      const prefix = normCwd === '/' ? '/' : `${normCwd}/`;
      if (norm.startsWith(prefix)) {
        norm = norm.slice(prefix.length).replace(/^(?:\.\/)+/u, '');
      }
    }
  }

  if (norm.length === 0 || norm === '.') {
    return undefined;
  }
  if (!classifyFilePath(norm).participatesInConflict) {
    return undefined;
  }

  const fileName = basenameOf(norm);
  if (fileName.length === 0) {
    return undefined;
  }
  return { filePath: norm, fileName };
}

function lexicalNormalizePosixPath(rawPath: string): string {
  const slashNormalized = rawPath.trim().replace(/\\/gu, '/');
  if (slashNormalized.length === 0) {
    return '';
  }
  const isAbs = slashNormalized.startsWith('/');
  const segments = slashNormalized.split('/');
  const stack: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
      continue;
    }
    stack.push(segment);
  }
  if (isAbs) {
    return `/${stack.join('/')}`;
  }
  return stack.length > 0 ? stack.join('/') : '.';
}

function resolveParticipantFile(
  rawPath: string,
  participantCwd: string | undefined,
  workspaceCwd: string | undefined,
): NormalizedFileRef | undefined {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const slashPath = trimmed.replace(/\\/gu, '/');
  const isRelative =
    !slashPath.startsWith('/') &&
    !/^[A-Za-z]:\//u.test(slashPath);
  const cleanCwd = participantCwd?.trim();
  const joined =
    isRelative && cleanCwd !== undefined && cleanCwd.length > 0
      ? lexicalNormalizePosixPath(`${cleanCwd.replace(/\\/gu, '/').replace(/\/+$/u, '')}/${slashPath}`)
      : lexicalNormalizePosixPath(slashPath);
  return normalizeParticipantFile(joined, workspaceCwd);
}

/**
 * Detects concurrent source file mutation conflicts across participants.
 *
 * A file triggers a conflict iff:
 *  - >= 2 currently running sessions mutated the same normalized non-exempt file,
 *  - at least one pair is NOT a sequential ancestor -> descendant handoff (`tAncestor < descendant.startedAt`), AND
 *  - when both mutation timestamps are known, they occurred within `overlapWindowMs` (default 5 min).
 */
export function detectFileConflicts(
  participants: readonly ConflictParticipant[],
  workspaceCwd?: string,
  options?: DetectFileConflictsOptions,
): FileConflictDetail[] {
  if (participants.length < 2) {
    return [];
  }

  const overlapWindowMs = Math.max(0, options?.overlapWindowMs ?? DEFAULT_FILE_CONFLICT_OVERLAP_MS);
  const bySession = new Map<string, NormalizedParticipant>();
  for (const participant of participants) {
    const sessionId = participant.sessionId.trim();
    if (sessionId.length === 0) {
      continue;
    }
    const label = collapseWhitespace(participant.label);
    const parentSessionId = participant.parentSessionId?.trim();
    const cleanParentId =
      parentSessionId !== undefined && parentSessionId.length > 0 && parentSessionId !== sessionId
        ? parentSessionId
        : undefined;
    const startedAt =
      participant.startedAt !== undefined && Number.isFinite(participant.startedAt)
        ? participant.startedAt
        : undefined;

    let existing = bySession.get(sessionId);
    if (existing === undefined) {
      existing = {
        sessionId,
        label,
        isRunning: participant.isRunning,
        ...(cleanParentId === undefined ? {} : { parentSessionId: cleanParentId }),
        ...(startedAt === undefined ? {} : { startedAt }),
        mutatedFiles: new Map<string, NormalizedFileRef>(),
        fileLastMutatedAt: new Map<string, number>(),
      };
      bySession.set(sessionId, existing);
    } else {
      existing.isRunning = existing.isRunning || participant.isRunning;
      if (existing.label.length === 0 && label.length > 0) {
        existing.label = label;
      }
      if (existing.parentSessionId === undefined && cleanParentId !== undefined) {
        existing.parentSessionId = cleanParentId;
      }
      if (startedAt !== undefined) {
        existing.startedAt =
          existing.startedAt === undefined ? startedAt : Math.min(existing.startedAt, startedAt);
      }
    }

    for (const rawFile of participant.mutatedFiles) {
      const normalized = resolveParticipantFile(rawFile, participant.cwd, workspaceCwd);
      if (normalized !== undefined && !existing.mutatedFiles.has(normalized.filePath)) {
        existing.mutatedFiles.set(normalized.filePath, normalized);
      }
    }

    if (participant.fileLastMutatedAt !== undefined) {
      for (const [rawFile, ts] of Object.entries(participant.fileLastMutatedAt)) {
        if (!Number.isFinite(ts)) {
          continue;
        }
        const normalized = resolveParticipantFile(rawFile, participant.cwd, workspaceCwd);
        if (normalized === undefined) {
          continue;
        }
        const prev = existing.fileLastMutatedAt.get(normalized.filePath);
        existing.fileLastMutatedAt.set(
          normalized.filePath,
          prev === undefined ? ts : Math.max(prev, ts),
        );
      }
    }
  }

  if (bySession.size < 2) {
    return [];
  }

  const parentBySessionId = new Map<string, string>();
  for (const participant of bySession.values()) {
    if (participant.parentSessionId !== undefined) {
      parentBySessionId.set(participant.sessionId, participant.parentSessionId);
    }
  }

  const isAncestorOf = (ancestorId: string, descendantId: string): boolean => {
    if (ancestorId === descendantId) {
      return false;
    }
    let current: string | undefined = descendantId;
    const visited = new Set<string>([descendantId]);
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && current !== undefined; depth += 1) {
      const parentId = parentBySessionId.get(current);
      if (parentId === undefined) {
        return false;
      }
      if (parentId === ancestorId) {
        return true;
      }
      if (visited.has(parentId)) {
        return false;
      }
      visited.add(parentId);
      current = parentId;
    }
    return false;
  };

  const byFile = new Map<
    string,
    {
      readonly filePath: string;
      readonly fileName: string;
      readonly entries: NormalizedParticipant[];
    }
  >();

  for (const participant of bySession.values()) {
    for (const normalized of participant.mutatedFiles.values()) {
      let bucket = byFile.get(normalized.filePath);
      if (bucket === undefined) {
        bucket = {
          filePath: normalized.filePath,
          fileName: normalized.fileName,
          entries: [],
        };
        byFile.set(normalized.filePath, bucket);
      }
      bucket.entries.push(participant);
    }
  }

  const pairsCollide = (
    filePath: string,
    u: NormalizedParticipant,
    v: NormalizedParticipant,
  ): boolean => {
    const tU = u.fileLastMutatedAt.get(filePath);
    const tV = v.fileLastMutatedAt.get(filePath);

    // Ancestor -> descendant sequential delegation exemption:
    // if ancestor's last mutation happened strictly before descendant started, it is a valid handoff.
    if (
      isAncestorOf(u.sessionId, v.sessionId) &&
      tU !== undefined &&
      v.startedAt !== undefined &&
      tU < v.startedAt
    ) {
      return false;
    }
    if (
      isAncestorOf(v.sessionId, u.sessionId) &&
      tV !== undefined &&
      u.startedAt !== undefined &&
      tV < u.startedAt
    ) {
      return false;
    }

    if (tU !== undefined && tV !== undefined && Math.abs(tU - tV) > overlapWindowMs) {
      return false;
    }
    return true;
  };

  const conflicts: FileConflictDetail[] = [];
  for (const bucket of byFile.values()) {
    // 真正的「并发文件撞车」必须至少有 2 个会话同时处于运行中；
    // 已结束的会话绝不混入并发撞车归因。
    const runningEntries = bucket.entries.filter((entry) => entry.isRunning);
    if (runningEntries.length < 2) {
      continue;
    }

    const collidingSet = new Set<NormalizedParticipant>();
    for (let i = 0; i < runningEntries.length; i += 1) {
      for (let j = i + 1; j < runningEntries.length; j += 1) {
        const u = runningEntries[i]!;
        const v = runningEntries[j]!;
        if (pairsCollide(bucket.filePath, u, v)) {
          collidingSet.add(u);
          collidingSet.add(v);
        }
      }
    }
    if (collidingSet.size < 2) {
      continue;
    }

    const collidingEntries = runningEntries.filter((entry) => collidingSet.has(entry));
    const sessionIds = collidingEntries.map((entry) => entry.sessionId);
    const agentLabels = collidingEntries.map((entry) =>
      entry.label.length > 0 ? entry.label : entry.sessionId,
    );

    conflicts.push({
      filePath: bucket.filePath,
      fileName: bucket.fileName,
      sessionIds,
      agentLabels,
    });
  }

  conflicts.sort((left, right) => {
    if (right.sessionIds.length !== left.sessionIds.length) {
      return right.sessionIds.length - left.sessionIds.length;
    }
    const nameCmp = left.fileName.localeCompare(right.fileName);
    if (nameCmp !== 0) {
      return nameCmp;
    }
    return left.filePath.localeCompare(right.filePath);
  });

  return conflicts.slice(0, MAX_CONFLICT_FILES);
}

export interface WorktreeOverlapWorkspaceInput {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly cwd: string;
  readonly mainRepoRoot: string;
  readonly branch?: string;
  readonly mutatedFiles: readonly string[];
}

function normalizeDirPath(raw: string): string {
  return raw.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/\/+$/u, '');
}

function normalizeWorktreeOverlapFile(
  rawPath: string,
  workspaceCwd: string,
): NormalizedFileRef | undefined {
  const direct = normalizeParticipantFile(rawPath, workspaceCwd);
  if (direct !== undefined && !direct.filePath.startsWith('/')) {
    return direct;
  }
  const normCwd = normalizeDirPath(workspaceCwd);
  const aliasCwd = normCwd.startsWith('/private/var/')
    ? normCwd.slice('/private'.length)
    : normCwd.startsWith('/var/')
      ? `/private${normCwd}`
      : undefined;
  if (aliasCwd !== undefined) {
    return normalizeParticipantFile(rawPath, aliasCwd);
  }
  return direct;
}

/**
 * Detects soft cross-worktree file edit overlaps among sibling workspaces sharing
 * the same `mainRepoRoot` across distinct physical working trees (`cwd`).
 *
 * Returns gentle awareness hints only; never triggers red `fileConflicts`.
 */
export function detectSiblingWorktreeOverlaps(
  workspaces: readonly WorktreeOverlapWorkspaceInput[],
): Map<string, readonly SiblingWorktreeOverlap[]> {
  const result = new Map<string, readonly SiblingWorktreeOverlap[]>();
  if (workspaces.length < 2) {
    return result;
  }

  interface PreparedWorkspace {
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly normCwd: string;
    readonly branch?: string;
    readonly filesByPath: Map<string, NormalizedFileRef>;
  }

  const byRepoRoot = new Map<string, PreparedWorkspace[]>();
  const seenWorkspaceIds = new Set<string>();

  for (const workspace of workspaces) {
    const workspaceId = workspace.workspaceId.trim();
    const normCwd = normalizeDirPath(workspace.cwd);
    const normRepoRoot = normalizeDirPath(workspace.mainRepoRoot);
    if (
      workspaceId.length === 0 ||
      normCwd.length === 0 ||
      normRepoRoot.length === 0 ||
      seenWorkspaceIds.has(workspaceId)
    ) {
      continue;
    }
    seenWorkspaceIds.add(workspaceId);

    const filesByPath = new Map<string, NormalizedFileRef>();
    for (const rawFile of workspace.mutatedFiles) {
      const normalized = normalizeWorktreeOverlapFile(rawFile, workspace.cwd);
      if (normalized !== undefined && !filesByPath.has(normalized.filePath)) {
        filesByPath.set(normalized.filePath, normalized);
      }
    }

    const branch = workspace.branch?.trim();
    const prepared: PreparedWorkspace = {
      workspaceId,
      workspaceName: collapseWhitespace(workspace.workspaceName) || workspaceId,
      normCwd,
      ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
      filesByPath,
    };

    const group = byRepoRoot.get(normRepoRoot);
    if (group === undefined) {
      byRepoRoot.set(normRepoRoot, [prepared]);
    } else {
      group.push(prepared);
    }
  }

  for (const group of byRepoRoot.values()) {
    const distinctCwds = new Set(group.map((entry) => entry.normCwd));
    if (distinctCwds.size < 2) {
      continue;
    }

    for (const current of group) {
      if (current.filesByPath.size === 0) {
        continue;
      }
      const overlaps: SiblingWorktreeOverlap[] = [];
      const seenKeys = new Set<string>();

      for (const sibling of group) {
        if (sibling.workspaceId === current.workspaceId || sibling.normCwd === current.normCwd) {
          continue;
        }
        for (const [filePath, ref] of current.filesByPath) {
          if (!sibling.filesByPath.has(filePath)) {
            continue;
          }
          const dedupeKey = `${filePath}\0${sibling.workspaceId}`;
          if (seenKeys.has(dedupeKey)) {
            continue;
          }
          seenKeys.add(dedupeKey);
          overlaps.push({
            filePath: ref.filePath,
            fileName: ref.fileName,
            siblingWorkspaceId: sibling.workspaceId,
            siblingWorkspaceName: sibling.workspaceName,
            ...(sibling.branch === undefined ? {} : { siblingBranch: sibling.branch }),
          });
        }
      }

      if (overlaps.length > 0) {
        overlaps.sort((left, right) => {
          const nameCmp = left.fileName.localeCompare(right.fileName);
          if (nameCmp !== 0) {
            return nameCmp;
          }
          const pathCmp = left.filePath.localeCompare(right.filePath);
          if (pathCmp !== 0) {
            return pathCmp;
          }
          return left.siblingWorkspaceId.localeCompare(right.siblingWorkspaceId);
        });
        result.set(current.workspaceId, overlaps.slice(0, MAX_SIBLING_WORKTREE_OVERLAPS));
      }
    }
  }

  return result;
}

/**
 * Builds a high-priority red guardrail alert & surgical 0-token coordination prompt
 * for active cross-agent file conflicts.
 */
export function buildFileConflictGuardrail(
  conflicts: readonly FileConflictDetail[],
): GuardrailAlert | undefined {
  if (conflicts.length === 0) {
    return undefined;
  }

  const first = conflicts[0]!;
  const reason =
    conflicts.length === 1
      ? `文件撞车：${first.fileName} 被 ${first.sessionIds.length} 个并发任务同时修改`
      : `文件撞车：${first.fileName} 等 ${conflicts.length} 个文件被并发同时修改`;

  const uniqueFileNames: string[] = [];
  const uniqueLabels: string[] = [];
  for (const conflict of conflicts) {
    if (!uniqueFileNames.includes(conflict.fileName)) {
      uniqueFileNames.push(conflict.fileName);
    }
    for (const label of conflict.agentLabels) {
      if (label.length > 0 && !uniqueLabels.includes(label)) {
        uniqueLabels.push(label);
      }
    }
  }

  const topFiles =
    uniqueFileNames.length <= 3
      ? uniqueFileNames.join('、')
      : `${uniqueFileNames.slice(0, 3).join('、')} 等 ${conflicts.length} 个文件`;
  const labels = uniqueLabels.length > 0 ? uniqueLabels.join('、') : '并发任务';

  return {
    code: 'file_conflict',
    severity: 'red',
    proactiveBanner: true,
    reason,
    steeringPrompt: `检测到并发文件冲突：${topFiles} 被多个运行中的任务（${labels}）同时修改。请先暂停继续写入这些文件，核对 git diff 并合并冲突后再继续执行。`,
  };
}

function formatWaveDuration(ms: number): string {
  if (ms < 1000) {
    return '<1s';
  }
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (mins < 60) {
    return remSec === 0 ? `${mins}m` : `${mins}m ${remSec}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin === 0 ? `${hours}h` : `${hours}h ${remMin}m`;
}

function formatDeltaSuffix(added: number, removed: number): string {
  if (added > 0 && removed > 0) {
    return ` (+${added}/-${removed})`;
  }
  if (added > 0) {
    return ` (+${added})`;
  }
  if (removed > 0) {
    return ` (-${removed})`;
  }
  return '';
}

function formatTotalDeltaClause(added: number, removed: number): string {
  if (added > 0 && removed > 0) {
    return `，+${added}/-${removed}`;
  }
  if (added > 0) {
    return `，+${added}`;
  }
  if (removed > 0) {
    return `，-${removed}`;
  }
  return '';
}

function resolveHandoffStatusLabel(wave: WorkWave): string {
  const verdict = wave.deliveryReceipt?.verdict;
  if (verdict === 'verified_pass') {
    return '✅ 已实测通过';
  }
  if (verdict === 'failing_exit') {
    return '❌ 结束（测试未通过）';
  }
  if (verdict === 'unverified_mutation') {
    return '⚠️ 改动后未跑测试';
  }
  if (verdict === 'read_only') {
    const hasNonCodeChanges =
      (wave.deliveryReceipt?.mutatedNonCodeFiles ?? 0) > 0 ||
      (wave.codeChanges?.length ?? 0) > 0;
    return hasNonCodeChanges
      ? '📄 仅数据/文档改动（无需编译验证）'
      : '✅ 只读调研完成';
  }
  if (wave.health === 'alert' || wave.evidenceLevel === 'failing_loop') {
    return '❌ 结束（测试未通过）';
  }
  if (wave.evidenceLevel === 'verified_pass' || wave.verifyPassCount > 0) {
    return '✅ 已实测通过';
  }
  return '⚠️ 改动后未跑测试';
}

function resolveWorkerHandoffLabel(worker: WorkWave['workers'][number]): string {
  const stage = collapseWhitespace(worker.stageTitle ?? '');
  if (stage.length > 0) {
    return stage;
  }
  const role = collapseWhitespace(worker.roleTitle);
  if (role.length > 0) {
    return role;
  }
  return worker.agentType;
}

function countWorkerMutatedFiles(worker: WorkWave['workers'][number]): number {
  const nonExempt = worker.touchedFiles.filter((file) => !isExemptDocOrConfigPath(file));
  if (nonExempt.length > 0) {
    return nonExempt.length;
  }
  return worker.touchedFiles.length;
}

function formatHandoffAgentLabel(agentType: string): string {
  const trimmed = agentType.trim();
  if (trimmed.length === 0) {
    return '';
  }
  switch (trimmed.toLowerCase()) {
    case 'antigravity':
    case 'agy':
    case 'gemini':
      return 'Antigravity';
    case 'claude-code':
    case 'claude':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'pi':
      return 'Pi';
    case 'workbuddy':
    case 'codebuddy':
      return 'WorkBuddy';
    case 'copilot':
    case 'github-copilot':
    case 'gh-copilot':
      return 'GitHub Copilot';
    case 'dsh':
    case 'deepseek-harness':
      return 'DeepSeek Harness';
    default:
      return getExternalTaskProviderAgentLabel(trimmed) ?? trimmed;
  }
}

function resolveHandoffSessionId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0 || PLACEHOLDER_SESSION_ID_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function resolveHandoffSourcePath(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0 || trimmed === '<memory>') {
    return undefined;
  }
  return trimmed;
}

/**
 * Generates a deterministic, ready-to-paste 0-Token Markdown delivery/PR handoff summary
 * for finished waves that have source code changes.
 */
export function buildWaveHandoffSummary(
  wave: WorkWave,
  options?: WaveHandoffOptions,
): string | undefined {
  if (wave.isRunning) {
    return undefined;
  }
  const codeChanges: readonly FileChangeSummary[] = wave.codeChanges ?? [];
  const mutatedSourceFiles = wave.deliveryReceipt?.mutatedSourceFiles ?? 0;
  if (codeChanges.length === 0 && mutatedSourceFiles <= 0) {
    return undefined;
  }

  const rawHeading =
    collapseWhitespace(wave.title).length > 0
      ? wave.title
      : collapseWhitespace(wave.userPrompt).length > 0
        ? wave.userPrompt
        : '任务交付';
  const heading = clipText(rawHeading, MAX_HANDOFF_TITLE_CHARS);

  const statusLabel = resolveHandoffStatusLabel(wave);
  const receiptSummary = collapseWhitespace(wave.deliveryReceipt?.summary ?? '');
  const receiptPart = receiptSummary.length > 0 ? `（${receiptSummary}）` : '';
  const durationPart =
    wave.endedAt !== undefined && wave.endedAt > wave.startedAt
      ? ` · 耗时 ${formatWaveDuration(wave.endedAt - wave.startedAt)}`
      : '';

  const lines: string[] = [
    `### 交付摘要：${heading}`,
    `- **验收状态**：${statusLabel}${receiptPart}${durationPart}`,
  ];

  const sessionId = resolveHandoffSessionId(wave.primarySessionId);
  const matchingWorker = wave.workers.find((worker) => worker.sessionId === wave.primarySessionId);
  const rawAgentType =
    [
      wave.orchestratorAgentType,
      matchingWorker?.agentType,
      wave.agentTypes[0],
      wave.workers[0]?.agentType,
    ]
      .map((item) => item?.trim())
      .find((item) => item !== undefined && item.length > 0) ?? '';
  const agentLabel = formatHandoffAgentLabel(rawAgentType);
  const sourcePath =
    resolveHandoffSourcePath(wave.primarySourcePath) ??
    resolveHandoffSourcePath(matchingWorker?.sourcePath);
  const workspaceCwd = options?.workspaceCwd?.trim();

  if (sessionId !== undefined) {
    lines.push(
      `- **来源会话**：${agentLabel.length > 0 ? `${agentLabel} · ` : ''}Session ID \`${sessionId}\``,
    );
  } else if (sourcePath !== undefined && agentLabel.length > 0) {
    lines.push(`- **来源会话**：${agentLabel}`);
  }
  if (sourcePath !== undefined) {
    lines.push(`- **会话路径**：\`${sourcePath}\``);
  }
  if (workspaceCwd !== undefined && workspaceCwd.length > 0) {
    lines.push(`- **原项目目录**：\`${workspaceCwd}\``);
  }

  const fileEntries: readonly FileChangeSummary[] =
    codeChanges.length > 0
      ? codeChanges
      : wave.touchedFiles
          .filter((file) => !isExemptDocOrConfigPath(file))
          .map((path) => ({
            path,
            addedLines: 0,
            removedLines: 0,
            symbols: [],
            editCount: 1,
          }));

  const fileCount = Math.max(fileEntries.length, mutatedSourceFiles);
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const entry of fileEntries) {
    totalAdded += Math.max(0, entry.addedLines);
    totalRemoved += Math.max(0, entry.removedLines);
  }
  const totalDeltaClause = formatTotalDeltaClause(totalAdded, totalRemoved);

  if (fileEntries.length > 0) {
    lines.push(`- **改动文件（${fileCount} 个${totalDeltaClause}）**：`);
    const visibleFiles = fileEntries.slice(0, MAX_HANDOFF_FILES);
    for (const file of visibleFiles) {
      const name = basenameOf(file.path);
      const delta = formatDeltaSuffix(Math.max(0, file.addedLines), Math.max(0, file.removedLines));
      const symbols: string[] = [];
      for (const rawSym of file.symbols) {
        const sym = collapseWhitespace(rawSym);
        if (sym.length > 0 && !symbols.includes(sym)) {
          symbols.push(sym);
          if (symbols.length >= MAX_HANDOFF_SYMBOLS_PER_FILE) {
            break;
          }
        }
      }
      const symbolSuffix =
        symbols.length > 0 ? ` · ${symbols.map((sym) => `\`${sym}\``).join(', ')}` : '';
      lines.push(`  - \`${name}\`${delta}${symbolSuffix}`);
    }
    if (fileEntries.length > MAX_HANDOFF_FILES) {
      lines.push(`  - …其余 ${fileEntries.length - MAX_HANDOFF_FILES} 个文件`);
    }
  } else {
    lines.push(`- **改动文件（${fileCount} 个${totalDeltaClause}）**`);
  }

  if (wave.mode === 'parallel_wave') {
    const childWorkers = wave.workers.filter((worker) => worker.role !== 'orchestrator');
    if (childWorkers.length >= 2) {
      lines.push(`- **并行子任务（${childWorkers.length} 个）**：`);
      for (const worker of childWorkers) {
        const label = resolveWorkerHandoffLabel(worker);
        const touchedCount = countWorkerMutatedFiles(worker);
        const detail =
          touchedCount > 0
            ? `改 ${touchedCount} 个文件`
            : worker.mutationCount > 0
              ? `改 ${worker.mutationCount} 处`
              : '未改文件';
        lines.push(`  - ${label}（${detail}）`);
      }
    }
  }

  return lines.join('\n');
}
