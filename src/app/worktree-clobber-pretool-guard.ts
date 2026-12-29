// ============================================================================
// Worktree Clobber & Untracked Secret PreToolUse Guard (<3ms, Synchronous, Fail-Open)
//
// 职责：
// 1. `writeActivePeerMutationsCacheSync` / `readActivePeerMutatedFilesForCwdSync`：
//    Daemon 定期/事件触发原子写入 `~/.agentpulse/guard-state/active-peers.json`（5 分钟 TTL），
//    Hook 在 PreToolUse 期间 <1ms 同步读取同目录活跃同伴修改文件列表（自动排除当前 sessionId）；
// 2. `evaluateWorktreeClobberPreToolGuard`：
//    - 先 0ms 零 I/O 预检 `extractBlindGitAddCommand` / `extractGitWorktreeRestorePaths`，
//      99.9% 常规命令直接放行；
//    - 命中盲 `git add` 或 `git checkout --` / `git restore` 时读取活跃同伴缓存；
//    - 仅当命中盲 `git add` 且无活跃同伴修改时，用 150ms 超时 `git ls-files --others --exclude-standard`
//      检查未跟踪敏感文件（`.env` / `*.pem` / `*.key` / `id_rsa` / `credentials.json` 等）；
//    - 命中即记录 `policy_hits`（`ruleKind: 'efficiency_guard'`, `ruleId: 'worktree_clobber_guard'`）并阻断。
// ============================================================================

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  evaluateWorktreeClobberCommand,
  extractAllBlindGitAddCommands,
  extractAllGitWorktreeRestores,
} from '../domain/worktree-clobber-guard.js';
import {
  isRuntimeGuardrailHintsEnabledSync,
  normalizeSessionId,
} from '../adapters/headless-steering/fs-steering-store.js';
import { resolveCanonicalProjectRootSync } from '../adapters/managed-artifacts/paths.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';
import { EFFICIENCY_SHELL_TOOL_NAMES } from './efficiency-pretool-guard.js';

export interface ActivePeerMutationCacheEntry {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mutatedFiles: readonly string[];
  readonly updatedAt: number;
}

export interface ActivePeerCacheOptions {
  readonly homeDir?: string;
  readonly guardStateDir?: string;
  readonly activePeersPath?: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

export interface WorktreeClobberPreToolGuardInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly commandOverride?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly activePeersPath?: string;
  readonly policyDbPath?: string;
  readonly runtimeGuardrailHintsEnabled?: boolean;
}

export interface WorktreeClobberPreToolGuardResult {
  readonly decision: 'allow' | 'deny';
  readonly ruleId?: 'worktree_clobber_guard';
  readonly reason?: string;
  readonly targetEncoded?: string;
}

const ALLOW_RESULT: WorktreeClobberPreToolGuardResult = Object.freeze({
  decision: 'allow',
});

export const ACTIVE_PEERS_TTL_MS = 5 * 60 * 1000;
const GIT_LS_FILES_TIMEOUT_MS = 150;

const COMMAND_KEYS: readonly string[] = [
  'command',
  'cmd',
  'CommandLine',
  'commandLine',
  'command_line',
  'script',
  'shell_command',
];

function isVitestWithoutIsolatedCache(options?: ActivePeerCacheOptions): boolean {
  return (
    options?.activePeersPath === undefined &&
    options?.guardStateDir === undefined &&
    options?.homeDir === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  );
}

export function resolveActivePeersCachePath(options?: ActivePeerCacheOptions): string {
  if (
    typeof options?.activePeersPath === 'string' &&
    options.activePeersPath.trim().length > 0
  ) {
    return options.activePeersPath.trim();
  }
  const baseDir =
    typeof options?.guardStateDir === 'string' && options.guardStateDir.trim().length > 0
      ? options.guardStateDir.trim()
      : join(options?.homeDir ?? homedir(), '.agentpulse', 'guard-state');
  return join(baseDir, 'active-peers.json');
}

function normalizeCwdKey(cwd: string): string {
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length <= 1) {
    return normalized;
  }
  return normalized.replace(/\/+$/u, '');
}

function isSameOrNestedCwd(a: string, b: string): boolean {
  const normA = normalizeCwdKey(a);
  const normB = normalizeCwdKey(b);
  if (normA.length === 0 || normB.length === 0) {
    return false;
  }
  if (normA === normB) {
    return true;
  }
  return (
    (normA.length > 1 && normB.startsWith(`${normA}/`)) ||
    (normB.length > 1 && normA.startsWith(`${normB}/`))
  );
}

function sanitizePeerEntries(
  rawEntries: unknown,
  nowMs: number,
  ttlMs: number,
): ActivePeerMutationCacheEntry[] {
  if (!Array.isArray(rawEntries)) {
    return [];
  }
  const out: ActivePeerMutationCacheEntry[] = [];
  for (const item of rawEntries) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const sessionId = typeof rec['sessionId'] === 'string' ? rec['sessionId'].trim() : '';
    const cwd = typeof rec['cwd'] === 'string' ? rec['cwd'].trim() : '';
    const updatedAt = rec['updatedAt'];
    if (
      sessionId.length === 0 ||
      cwd.length === 0 ||
      typeof updatedAt !== 'number' ||
      !Number.isFinite(updatedAt) ||
      nowMs - updatedAt > ttlMs
    ) {
      continue;
    }
    if (!Array.isArray(rec['mutatedFiles'])) {
      continue;
    }
    const mutatedFiles = rec['mutatedFiles']
      .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      .map((f) => f.trim());
    if (mutatedFiles.length === 0) {
      continue;
    }
    out.push({
      sessionId,
      cwd,
      mutatedFiles,
      updatedAt,
    });
  }
  return out;
}

/**
 * 原子写入同目录活跃同伴文件改动缓存（`active-peers.json`），供 PreToolUse <1ms 同步读取。
 * 严格 fail-open；Vitest 未提供隔离路径时不写宿主目录。
 */
export function writeActivePeerMutationsCacheSync(
  entries: readonly ActivePeerMutationCacheEntry[],
  options?: ActivePeerCacheOptions,
): void {
  if (isVitestWithoutIsolatedCache(options)) {
    return;
  }
  const filePath = resolveActivePeersCachePath(options);
  const dir = dirname(filePath);
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const ttlMs =
    typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs)
      ? options.ttlMs
      : ACTIVE_PEERS_TTL_MS;
  const freshEntries = sanitizePeerEntries(entries, nowMs, ttlMs);
  let tmpPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    tmpPath = join(dir, `.active-peers.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(
      tmpPath,
      JSON.stringify({ updatedAt: nowMs, entries: freshEntries }),
      'utf8',
    );
    renameSync(tmpPath, filePath);
  } catch {
    if (tmpPath !== undefined) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore cleanup error */
      }
    }
  }
}

function toCallerRelativePath(
  filePath: string,
  entryCwd: string,
  callerCwd: string,
): string {
  const cleanFile = filePath.trim().replace(/\\/gu, '/');
  if (cleanFile.length === 0) {
    return '';
  }
  const absFile = isAbsolute(cleanFile)
    ? resolve(cleanFile)
    : resolve(entryCwd, cleanFile);
  const rel = relative(resolve(callerCwd), absFile).replace(/\\/gu, '/');
  if (rel.length === 0 || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    return cleanFile.replace(/^\.\//u, '');
  }
  return rel;
}

/**
 * 同步读取同目录其他活跃同伴正在修改的相对文件路径列表（5 分钟 TTL，自动排除当前 sessionId）。
 */
export function readActivePeerMutatedFilesForCwdSync(
  cwd: string | undefined,
  excludeSessionId: string | undefined,
  options?: ActivePeerCacheOptions,
): readonly string[] {
  try {
    if (isVitestWithoutIsolatedCache(options)) {
      return [];
    }
    const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
    if (cleanCwd.length === 0) {
      return [];
    }
    const filePath = resolveActivePeersCachePath(options);
    if (!existsSync(filePath)) {
      return [];
    }
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return [];
    }
    const obj = parsed as Record<string, unknown>;
    const nowMs =
      typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
        ? options.nowMs
        : Date.now();
    const ttlMs =
      typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs)
        ? options.ttlMs
        : ACTIVE_PEERS_TTL_MS;

    const entries = sanitizePeerEntries(obj['entries'], nowMs, ttlMs);
    const normExclude = normalizeSessionId(excludeSessionId);
    const deduped = new Set<string>();

    for (const entry of entries) {
      const entrySid = normalizeSessionId(entry.sessionId);
      if (normExclude !== undefined && entrySid === normExclude) {
        continue;
      }
      if (!isSameOrNestedCwd(cleanCwd, entry.cwd)) {
        continue;
      }
      for (const file of entry.mutatedFiles) {
        const rel = toCallerRelativePath(file, entry.cwd, cleanCwd);
        if (rel.length > 0) {
          deduped.add(rel);
        }
      }
    }

    return Array.from(deduped);
  } catch {
    return [];
  }
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function pickNonEmptyString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractShellCommand(toolInput: unknown, commandOverride?: string): string | undefined {
  if (typeof commandOverride === 'string' && commandOverride.trim().length > 0) {
    return commandOverride.trim();
  }
  const obj = asPlainObject(toolInput);
  return pickNonEmptyString(obj, COMMAND_KEYS);
}

function resolveProjectKey(cwd: string | undefined): string | undefined {
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length === 0) return undefined;
  try {
    const root = resolveCanonicalProjectRootSync(cleanCwd);
    const base = basename(root || cleanCwd);
    return base.length > 0 ? base : undefined;
  } catch {
    const base = basename(cleanCwd);
    return base.length > 0 ? base : undefined;
  }
}

function resolveGitTargetDir(cwd: string | undefined, gitCwdArg?: string): string | undefined {
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  const cleanGitCwd = typeof gitCwdArg === 'string' ? gitCwdArg.trim() : '';
  if (cleanGitCwd.length > 0) {
    if (isAbsolute(cleanGitCwd)) {
      return resolve(cleanGitCwd);
    }
    if (cleanCwd.length > 0) {
      return resolve(cleanCwd, cleanGitCwd);
    }
    return undefined;
  }
  return cleanCwd.length > 0 ? resolve(cleanCwd) : undefined;
}

function listUntrackedFilesFailOpen(targetDir: string | undefined): readonly string[] {
  if (targetDir === undefined || targetDir.length === 0) {
    return [];
  }
  try {
    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      return [];
    }
    const output = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: GIT_LS_FILES_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/**
 * 同步评估并发工作区踩踏与未跟踪敏感文件盲扫暂存保护（<3ms，严格 fail-open）。
 */
export function evaluateWorktreeClobberPreToolGuard(
  input: WorktreeClobberPreToolGuardInput,
): WorktreeClobberPreToolGuardResult {
  try {
    const enabled =
      input.runtimeGuardrailHintsEnabled ??
      isRuntimeGuardrailHintsEnabledSync(input.homeDir, input.guardConfigPath);
    if (!enabled) {
      return ALLOW_RESULT;
    }

    const lowerTool = input.toolName.trim().toLowerCase();
    if (!EFFICIENCY_SHELL_TOOL_NAMES.has(lowerTool) && input.commandOverride === undefined) {
      return ALLOW_RESULT;
    }

    const command = extractShellCommand(input.toolInput, input.commandOverride);
    if (command === undefined || command.length === 0) {
      return ALLOW_RESULT;
    }

    // 0ms 零 I/O 预检：99.9% 常规命令直接放行
    const allBlindAdds = extractAllBlindGitAddCommands(command);
    const allRestores = extractAllGitWorktreeRestores(command);
    if (allBlindAdds.length === 0 && allRestores.length === 0) {
      return ALLOW_RESULT;
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
        ? input.nowMs
        : Date.now();

    const cacheOpts: ActivePeerCacheOptions = {
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.guardStateDir === undefined ? {} : { guardStateDir: input.guardStateDir }),
      ...(input.activePeersPath === undefined ? {} : { activePeersPath: input.activePeersPath }),
      nowMs,
    };

    const peerCache = new Map<string, readonly string[]>();
    const getPeersForCwd = (lookupCwd: string | undefined): readonly string[] => {
      const key = lookupCwd ?? '';
      const cached = peerCache.get(key);
      if (cached !== undefined) return cached;
      const peers = readActivePeerMutatedFilesForCwdSync(lookupCwd, input.sessionId, cacheOpts);
      peerCache.set(key, peers);
      return peers;
    };

    const recordAndDeny = (
      evaluation: {
        readonly reason?: string;
        readonly targetEncoded?: string;
      },
      projectCwd: string | undefined,
    ): WorktreeClobberPreToolGuardResult => {
      const projectKey = resolveProjectKey(projectCwd ?? input.cwd);
      recordPolicyHitBestEffort(
        {
          agent: input.agent,
          ...(projectKey === undefined ? {} : { projectKey }),
          ruleId: 'worktree_clobber_guard',
          ruleKind: 'efficiency_guard',
          decision: 'deny',
          toolName: input.toolName,
          ...(evaluation.targetEncoded === undefined ? {} : { target: evaluation.targetEncoded }),
          timestamp: nowMs,
        },
        input.policyDbPath,
      );
      return {
        decision: 'deny',
        ruleId: 'worktree_clobber_guard',
        ...(evaluation.reason === undefined ? {} : { reason: evaluation.reason }),
        ...(evaluation.targetEncoded === undefined
          ? {}
          : { targetEncoded: evaluation.targetEncoded }),
      };
    };

    // 逐段校验所有 restore/checkout 阶段，各自绑定自己的 gitCwdArg 与仓库目录
    for (const restore of allRestores) {
      const targetDir = resolveGitTargetDir(input.cwd, restore.gitCwdArg);
      const peerLookupCwd =
        restore.gitCwdArg !== undefined &&
        !isAbsolute(restore.gitCwdArg) &&
        input.cwd !== undefined &&
        input.cwd.trim().length > 0
          ? resolve(input.cwd.trim())
          : (targetDir ?? input.cwd);
      const activePeerMutatedFiles = getPeersForCwd(peerLookupCwd);
      if (activePeerMutatedFiles.length === 0) continue;

      const stageCmd =
        restore.kind === 'checkout'
          ? `${restore.gitCwdArg !== undefined ? `git -C ${JSON.stringify(restore.gitCwdArg)} ` : 'git '}checkout -- ${restore.paths.map((p) => JSON.stringify(p)).join(' ')}`
          : `${restore.gitCwdArg !== undefined ? `git -C ${JSON.stringify(restore.gitCwdArg)} ` : 'git '}restore --worktree -- ${restore.paths.map((p) => JSON.stringify(p)).join(' ')}`;

      const evaluation = evaluateWorktreeClobberCommand({
        command: stageCmd,
        activePeerMutatedFiles,
        ...(peerLookupCwd === undefined ? {} : { repoRoot: peerLookupCwd }),
      });
      if (evaluation.decision === 'deny') {
        return recordAndDeny(evaluation, peerLookupCwd);
      }
    }

    // 逐段校验所有 blind git add 阶段，各自绑定自己的 gitCwdArg 与未跟踪敏感文件扫描
    for (const blindAdd of allBlindAdds) {
      const targetDir = resolveGitTargetDir(input.cwd, blindAdd.gitCwdArg);
      const peerLookupCwd =
        blindAdd.gitCwdArg !== undefined &&
        !isAbsolute(blindAdd.gitCwdArg) &&
        input.cwd !== undefined &&
        input.cwd.trim().length > 0
          ? resolve(input.cwd.trim())
          : (targetDir ?? input.cwd);
      const activePeerMutatedFiles = getPeersForCwd(peerLookupCwd);
      const untrackedFiles =
        activePeerMutatedFiles.length === 0 ? listUntrackedFilesFailOpen(targetDir) : [];

      const evaluation = evaluateWorktreeClobberCommand({
        command: blindAdd.stage,
        activePeerMutatedFiles,
        untrackedFiles,
        ...(peerLookupCwd === undefined ? {} : { repoRoot: peerLookupCwd }),
      });
      if (evaluation.decision === 'deny') {
        return recordAndDeny(evaluation, peerLookupCwd);
      }
    }

    return ALLOW_RESULT;
  } catch {
    return ALLOW_RESULT;
  }
}
