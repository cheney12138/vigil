import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  formatHeadlessSteeringMessage,
  isHeadlessOrchestratedWorkdir,
  type HeadlessSteeringMode,
  type PendingHeadlessSteeringSummary,
} from '../../domain/headless-control.js';

const DEFAULT_STEERING_TTL_MS = 15 * 60 * 1000;

interface StoredHeadlessSteering {
  readonly id: string;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly mode: HeadlessSteeringMode;
  readonly message: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

function normalizeCwdKey(cwd: string): string {
  const normalized = cwd.replace(/\\/gu, '/').trim();
  if (normalized.length <= 1) {
    return normalized;
  }
  return normalized.replace(/\/+$/u, '');
}

export function defaultSteeringDir(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'steering');
}

function defaultGuardConfigPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'guard-config.json');
}

export function steeringFilePathForCwd(
  cwd: string,
  steeringDir = defaultSteeringDir(),
): string {
  const normalized = normalizeCwdKey(cwd);
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return join(steeringDir, `${hash}.json`);
}

function isHeadlessSteeringMode(value: unknown): value is HeadlessSteeringMode {
  return value === 'soft_inject' || value === 'hard_brake';
}

function readStoredSteeringSync(filePath: string): StoredHeadlessSteering | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.id !== 'string' ||
      obj.id.length === 0 ||
      typeof obj.cwd !== 'string' ||
      !isHeadlessSteeringMode(obj.mode) ||
      typeof obj.message !== 'string' ||
      obj.message.trim().length === 0 ||
      typeof obj.createdAt !== 'number' ||
      !Number.isFinite(obj.createdAt) ||
      typeof obj.expiresAt !== 'number' ||
      !Number.isFinite(obj.expiresAt)
    ) {
      return undefined;
    }
    const sessionId =
      typeof obj.sessionId === 'string' && obj.sessionId.trim().length > 0
        ? obj.sessionId.trim()
        : undefined;
    return {
      id: obj.id,
      cwd: obj.cwd,
      ...(sessionId === undefined ? {} : { sessionId }),
      mode: obj.mode,
      message: obj.message.trim(),
      createdAt: obj.createdAt,
      expiresAt: obj.expiresAt,
    };
  } catch {
    return undefined;
  }
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `headlessGitGuardEnabled` 开关。
 * 仅作用于无窗托管运行时，因此默认返回 `true`（缺省/损坏时 fail-safe 开启防乱推护栏）。
 */
export function isHeadlessGitGuardEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as { headlessGitGuardEnabled?: unknown }).headlessGitGuardEnabled === 'boolean'
    ) {
      return (parsed as { headlessGitGuardEnabled: boolean }).headlessGitGuardEnabled;
    }
  } catch {
    /* 文件不存在或解析失败：无窗防乱推护栏默认开启 */
  }
  return true;
}

/**
 * 读取 `~/.agentpulse/guard-config.json` 的 `runtimeGuardrailHintsEnabled` 开关。
 * 缺省/缺失/损坏时返回 `false`（保持向后兼容）。
 */
export function isRuntimeGuardrailHintsEnabledSync(
  homeDir?: string,
  configPath?: string,
): boolean {
  // VITEST 隔离：单测未显式指定 homeDir / configPath 时，不读取宿主真实 ~/.agentpulse/guard-config.json。
  if (
    homeDir === undefined &&
    configPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return false;
  }
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as { runtimeGuardrailHintsEnabled?: unknown })
        .runtimeGuardrailHintsEnabled === 'boolean'
    ) {
      return (parsed as { runtimeGuardrailHintsEnabled: boolean }).runtimeGuardrailHintsEnabled;
    }
  } catch {
    /* 文件不存在或解析失败：默认关闭以保持向后兼容 */
  }
  return false;
}

/**
 * 安全合并写入 `~/.agentpulse/guard-config.json`（保留已有字段，原子 tmp + rename）。
 */
export function persistGuardConfigFieldsSync(
  patch: {
    readonly dangerousCommandGuardEnabled?: boolean;
    readonly headlessGitGuardEnabled?: boolean;
    readonly runtimeGuardrailHintsEnabled?: boolean;
  },
  homeDir?: string,
  configPath?: string,
): void {
  const resolvedPath = configPath ?? defaultGuardConfigPath(homeDir);
  const dir = dirname(resolvedPath);
  mkdirSync(dir, { recursive: true });

  let existing: Record<string, unknown> = {};
  try {
    const raw = readFileSync(resolvedPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      existing = { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    /* 缺失或损坏时从空对象重建 */
  }

  const nextPayload: Record<string, unknown> = {
    ...existing,
    ...(patch.dangerousCommandGuardEnabled === undefined
      ? {}
      : { dangerousCommandGuardEnabled: Boolean(patch.dangerousCommandGuardEnabled) }),
    ...(patch.headlessGitGuardEnabled === undefined
      ? {}
      : { headlessGitGuardEnabled: Boolean(patch.headlessGitGuardEnabled) }),
    ...(patch.runtimeGuardrailHintsEnabled === undefined
      ? {}
      : { runtimeGuardrailHintsEnabled: Boolean(patch.runtimeGuardrailHintsEnabled) }),
    updatedAt: Date.now(),
  };

  const serialized = `${JSON.stringify(nextPayload, null, 2)}\n`;
  const tmpPath = join(
    dir,
    `.guard-config.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, resolvedPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}

function steeringSoftFilePath(primaryPath: string): string {
  return primaryPath.endsWith('.json')
    ? `${primaryPath.slice(0, -5)}.soft.json`
    : `${primaryPath}.soft.json`;
}

function steeringLockFilePath(primaryPath: string): string {
  return primaryPath.endsWith('.json')
    ? `${primaryPath.slice(0, -5)}.lock`
    : `${primaryPath}.lock`;
}

function writeSteeringFileAtomicSync(
  steeringDir: string,
  targetPath: string,
  stored: StoredHeadlessSteering,
): void {
  const serialized = `${JSON.stringify(stored, null, 2)}\n`;
  const tmpPath = join(
    steeringDir,
    `.steer.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}

function withSteeringLockSync<T>(lockPath: string, fn: () => T): T {
  const staleMs = 5_000;
  const maxWaitMs = 1_500;
  const start = Date.now();
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, `${process.pid}\n`, 'utf8');
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') {
        break;
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - start >= maxWaitMs) {
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* ignore unlock error */
      }
    }
  }
}

function readValidUnexpiredSteeringSync(
  filePath: string,
  nowMs: number,
): StoredHeadlessSteering | undefined {
  const stored = readStoredSteeringSync(filePath);
  if (stored === undefined) {
    return undefined;
  }
  if (stored.expiresAt <= nowMs) {
    try {
      unlinkSync(filePath);
    } catch {
      /* ignore stale cleanup */
    }
    return undefined;
  }
  return stored;
}

/**
 * 原子写入按 cwd 隔离的无窗实时纠偏指令（默认 TTL 15 分钟）。
 * 并发下保证 `hard_brake` 绝不被 `soft_inject` 覆盖吞掉。
 */
export function enqueueHeadlessSteeringSync(input: {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly mode: HeadlessSteeringMode;
  readonly message: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly steeringDir?: string;
}): PendingHeadlessSteeringSummary {
  const steeringDir = input.steeringDir ?? defaultSteeringDir();
  mkdirSync(steeringDir, { recursive: true });

  const filePath = steeringFilePathForCwd(input.cwd, steeringDir);
  const softPath = steeringSoftFilePath(filePath);
  const lockPath = steeringLockFilePath(filePath);
  const createdAt = input.nowMs ?? Date.now();
  const ttlMs =
    input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
      ? Math.floor(input.ttlMs)
      : DEFAULT_STEERING_TTL_MS;
  const trimmedMessage = input.message.trim();
  const trimmedSessionId = input.sessionId?.trim();
  const stored: StoredHeadlessSteering = {
    id: randomUUID(),
    cwd: normalizeCwdKey(input.cwd),
    ...(trimmedSessionId !== undefined && trimmedSessionId.length > 0
      ? { sessionId: trimmedSessionId }
      : {}),
    mode: input.mode,
    message: trimmedMessage,
    createdAt,
    expiresAt: createdAt + ttlMs,
  };

  withSteeringLockSync(lockPath, () => {
    const existingPrimary = readValidUnexpiredSteeringSync(filePath, createdAt);

    if (stored.mode === 'hard_brake') {
      if (existingPrimary !== undefined && existingPrimary.mode === 'soft_inject') {
        writeSteeringFileAtomicSync(steeringDir, softPath, existingPrimary);
      }
      writeSteeringFileAtomicSync(steeringDir, filePath, stored);
      return;
    }

    if (existingPrimary !== undefined && existingPrimary.mode === 'hard_brake') {
      // Preserve active hard_brake in primary slot; queue soft_inject in secondary slot
      writeSteeringFileAtomicSync(steeringDir, softPath, stored);
      return;
    }

    writeSteeringFileAtomicSync(steeringDir, filePath, stored);
  });

  return {
    id: stored.id,
    mode: stored.mode,
    message: stored.message,
    createdAt: stored.createdAt,
  };
}

/**
 * 只读预览待消费的无窗纠偏指令（自动忽略已过期条目，永不抛异常）。
 */
export function peekHeadlessSteeringSync(
  cwd: string,
  options: { readonly nowMs?: number; readonly steeringDir?: string } = {},
): PendingHeadlessSteeringSummary | undefined {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return undefined;
    }
    const steeringDir = options.steeringDir ?? defaultSteeringDir();
    const filePath = steeringFilePathForCwd(cwd, steeringDir);
    const softPath = steeringSoftFilePath(filePath);
    const nowMs = options.nowMs ?? Date.now();

    for (const candidate of [filePath, softPath]) {
      const stored = readStoredSteeringSync(candidate);
      if (stored !== undefined && stored.expiresAt > nowMs) {
        return {
          id: stored.id,
          mode: stored.mode,
          message: stored.message,
          createdAt: stored.createdAt,
        };
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

type ClaimAttemptResult =
  | { readonly status: 'missing' | 'invalid' | 'expired' | 'mismatch' }
  | { readonly status: 'consumed'; readonly stored: StoredHeadlessSteering };

function restoreClaimedFileSafe(claimPath: string, originalPath: string): void {
  try {
    linkSync(claimPath, originalPath);
  } catch {
    // Either originalPath was already replaced by a newer write, or link failed;
    // either way do not clobber newer data.
  }
  try {
    unlinkSync(claimPath);
  } catch {
    /* ignore cleanup error */
  }
}

function tryAtomicClaimAndConsume(
  candidatePath: string,
  callerSessionId: string | undefined,
  nowMs: number,
): ClaimAttemptResult {
  const claimPath = `${candidatePath}.claiming-${process.pid}-${randomUUID()}`;
  try {
    renameSync(candidatePath, claimPath);
  } catch {
    return { status: 'missing' };
  }

  const stored = readStoredSteeringSync(claimPath);
  if (stored === undefined) {
    try {
      unlinkSync(claimPath);
    } catch {
      /* ignore corrupt cleanup */
    }
    return { status: 'invalid' };
  }

  if (stored.expiresAt <= nowMs) {
    try {
      unlinkSync(claimPath);
    } catch {
      /* ignore stale cleanup */
    }
    return { status: 'expired' };
  }

  if (
    stored.sessionId !== undefined &&
    (callerSessionId === undefined ||
      callerSessionId.length === 0 ||
      callerSessionId === 'unknown' ||
      stored.sessionId !== callerSessionId)
  ) {
    restoreClaimedFileSafe(claimPath, candidatePath);
    return { status: 'mismatch' };
  }

  try {
    unlinkSync(claimPath);
  } catch {
    /* ignore cleanup */
  }
  return { status: 'consumed', stored };
}

/**
 * 原子消费一次无窗实时纠偏指令（通过 rename claim 消除并发竞态，拒绝空/unknown session 冒领，
 * 优先消费 `hard_brake`）。任意异常均静默返回 `undefined`，绝不阻塞 Hook。
 */
export function consumeHeadlessSteeringSync(
  cwd: string,
  options: {
    readonly sessionId?: string;
    readonly nowMs?: number;
    readonly steeringDir?: string;
  } = {},
): (PendingHeadlessSteeringSummary & { readonly formattedHookMessage: string }) | undefined {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return undefined;
    }

    const hasSessionOption = options.sessionId !== undefined;
    const callerSessionId = options.sessionId?.trim();
    if (
      hasSessionOption &&
      (callerSessionId === undefined ||
        callerSessionId.length === 0 ||
        callerSessionId === 'unknown')
    ) {
      return undefined;
    }

    const steeringDir = options.steeringDir ?? defaultSteeringDir();
    const filePath = steeringFilePathForCwd(cwd, steeringDir);
    const softPath = steeringSoftFilePath(filePath);
    if (!existsSync(filePath) && !existsSync(softPath)) {
      return undefined;
    }

    const lockPath = steeringLockFilePath(filePath);
    const nowMs = options.nowMs ?? Date.now();

    return withSteeringLockSync(lockPath, () => {
      const primaryResult = tryAtomicClaimAndConsume(filePath, callerSessionId, nowMs);
      if (primaryResult.status === 'consumed') {
        // Promote queued soft_inject (if any and unexpired) into primary slot
        const queuedSoft = readValidUnexpiredSteeringSync(softPath, nowMs);
        if (queuedSoft !== undefined && !existsSync(filePath)) {
          try {
            renameSync(softPath, filePath);
          } catch {
            /* ignore promotion error */
          }
        }
        const { stored } = primaryResult;
        return {
          id: stored.id,
          mode: stored.mode,
          message: stored.message,
          createdAt: stored.createdAt,
          formattedHookMessage: formatHeadlessSteeringMessage({
            mode: stored.mode,
            message: stored.message,
          }),
        };
      }

      const softResult = tryAtomicClaimAndConsume(softPath, callerSessionId, nowMs);
      if (softResult.status === 'consumed') {
        const { stored } = softResult;
        return {
          id: stored.id,
          mode: stored.mode,
          message: stored.message,
          createdAt: stored.createdAt,
          formattedHookMessage: formatHeadlessSteeringMessage({
            mode: stored.mode,
            message: stored.message,
          }),
        };
      }

      return undefined;
    });
  } catch {
    return undefined;
  }
}

/**
 * 主动清除指定 cwd 下的待消费无窗纠偏指令。
 */
export function clearHeadlessSteeringSync(
  cwd: string,
  options: { readonly steeringDir?: string } = {},
): boolean {
  try {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      return false;
    }
    const steeringDir = options.steeringDir ?? defaultSteeringDir();
    const filePath = steeringFilePathForCwd(cwd, steeringDir);
    const softPath = steeringSoftFilePath(filePath);
    if (!existsSync(filePath) && !existsSync(softPath)) {
      return false;
    }
    const lockPath = steeringLockFilePath(filePath);
    return withSteeringLockSync(lockPath, () => {
      let removed = false;
      for (const candidate of [filePath, softPath]) {
        try {
          unlinkSync(candidate);
          removed = true;
        } catch {
          /* ignore missing */
        }
      }
      return removed;
    });
  } catch {
    return false;
  }
}

/**
 * 严格判定当前 Hook 进程是否运行在无窗托管编排会话中。
 * 普通交互式项目目录 & 非托管环境变量一律返回 `false`，保证 0ms 零干扰。
 */
export function isHeadlessRuntimeProcess(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isHeadlessOrchestratedWorkdir(cwd) ||
    env['VIGIL_HEADLESS_RUNTIME'] === '1' ||
    Boolean(env['MULTICA_ISSUE_ID']?.trim()) ||
    Boolean(env['MULTICA_WORKSPACE_ID']?.trim())
  );
}
