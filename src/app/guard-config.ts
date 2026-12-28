// ============================================================================
// 高危终端命令拦截开关配置 & 安全递归 rm 路径判定（零外部依赖）
//
// 职责：
// 1. 默认关闭 Vigil 内置高危命令拦截，由 ~/.agentpulse/guard-config.json 或
//    环境变量 VIGIL_DANGEROUS_COMMAND_GUARD 显式控制；
// 2. 原子写入 guard-config.json（tmp + rename），损坏或缺失时 fail-safe 返回 false；
// 3. 复用纯领域内核 `src/domain/recursive-rm-guard.ts` 收紧内置 `rm -rf / rm -r` 确认边界：
//    自动放行安全临时子目录（含 `mktemp -d` / `dirname "$T"`）、工作区内可重建构建缓存与单文件，
//    严防根目录、系统目录、家目录、工作区整目录、路径穿越、`.git`、源码目录与未知动态路径。
// ============================================================================

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildCommandGuardScanSurface } from '@agentpulse/policy';
import { extractGitWorktreeRestorePaths } from '../domain/worktree-clobber-guard.js';
import {
  isSafeRecursiveRmCommand,
  isSafeTempCleanupCommand,
  NON_RM_DANGEROUS_PATTERNS,
  RECURSIVE_RM_PATTERN,
} from '../domain/recursive-rm-guard.js';

export { isSafeRecursiveRmCommand, isSafeTempCleanupCommand };

export interface GuardConfig {
  readonly dangerousCommandGuardEnabled: boolean;
  readonly updatedAt?: number;
}

export interface GuardConfigOptions {
  readonly homeDir?: string;
  readonly configPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export const DANGEROUS_COMMAND_GUARD_ENV = 'VIGIL_DANGEROUS_COMMAND_GUARD';
export const DANGEROUS_COMMAND_RULE_LABEL = '内置高危命令门禁';
export const DANGEROUS_COMMAND_REASON = '高危命令安全确认';
export const GIT_PUSH_RELEASE_RULE_LABEL = '内置推送与发版门禁';

export interface GitPushOrReleaseMatch {
  readonly kind: 'merge_master' | 'git_push' | 'release_deploy';
  readonly reason: string;
}

const MERGE_MASTER_PATTERNS: readonly RegExp[] = [
  /\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*\s+(?!\+?(?:refs\/heads\/)?(?:master|main):)\+?[^\s:]+:(?:refs\/heads\/|origin\/)?(?:master|main)(?:\s|[;&|]|$)/,
  /\bgit(?:\s+-C\s+\S+)?\s+merge\s+(?:-[msSX]\s+(?:"[^"]*"|'[^']*'|[^"'\s]\S*)\s+|-(?:(?![msSX]\s)[a-zA-Z]|-[a-zA-Z0-9-]+)(?:=[^\s]+)?\s+)*(?!--(?:abort|continue|quit)\b)(?!(?:(?:origin|upstream)\/)?(?:master|main)(?:\s|[;&|]|$))(?!-)(?:[^\s;&|]+)/,
  /\b(?:gh\s+pr|glab\s+mr)\s+merge\b/,
];

const GIT_PUSH_PATTERN = /\bgit(?:\s+-C\s+\S+)?\s+push\b/;

const RELEASE_DEPLOY_PATTERN =
  /\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|mcak\s+release|vercel\s+--prod|kubectl\s+(?:apply|delete)\b|terraform\s+(?:apply|destroy)\b)/;

function isDryRunPushOrReleaseSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (trimmed.length === 0) return false;
  if (/\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b/u.test(trimmed)) {
    const tokens = trimmed.split(/\s+/u);
    const pushIdx = tokens.indexOf('push');
    if (pushIdx >= 0) {
      let afterDoubleDash = false;
      for (let i = pushIdx + 1; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (!afterDoubleDash && tok === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (afterDoubleDash) continue;
        if (tok === '-o' || tok === '--push-option' || tok === '--repo' || tok === '--receive-pack' || tok === '--exec') {
          i += 1;
          continue;
        }
        if (tok === '--dry-run' || (/^-[a-zA-Z]*n[a-zA-Z]*$/u.test(tok) && !tok.startsWith('--'))) {
          return true;
        }
      }
    }
  }
  if (/\b(?:npm|pnpm|yarn)\s+publish\b/u.test(trimmed)) {
    if (/(?:^|\s)--dry-run(?:\s|$)/u.test(trimmed)) {
      return true;
    }
  }
  if (/\bkubectl\s+(?:[^\n]*\s+)?apply\b/u.test(trimmed)) {
    if (/(?:^|\s)--dry-run(?:=(?:client|server|true))?(?:\s|$)/u.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断一条终端命令是否属于内置推送与发版门禁范围（非主干合入 master / PR 合并、远端 git push、发版或线上变更）。
 * 纯函数、零 I/O：供 AGY / Claude / WorkBuddy / DSH / Codex 等 Hook 共用。
 */
export function matchGitPushOrReleaseCommand(
  command: string,
): GitPushOrReleaseMatch | undefined {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (trimmed.length === 0) return undefined;
  const scanSurface = buildCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return undefined;
  const lines = scanSurface
    .split('\n')
    .filter((line) => !isDryRunPushOrReleaseSegment(line));
  if (lines.length === 0) return undefined;
  const effectiveSurface = lines.join('\n');
  if (MERGE_MASTER_PATTERNS.some((pattern) => pattern.test(effectiveSurface))) {
    const isDirectMasterOrPrMerge =
      MERGE_MASTER_PATTERNS[0]!.test(effectiveSurface) ||
      MERGE_MASTER_PATTERNS[2]!.test(effectiveSurface);
    return {
      kind: 'merge_master',
      reason: isDirectMasterOrPrMerge
        ? '非主干合入 master / PR 合并前需人工确认'
        : '执行分支合并前需人工确认',
    };
  }
  if (GIT_PUSH_PATTERN.test(effectiveSurface)) {
    return {
      kind: 'git_push',
      reason: '推送代码到远程仓库前需人工确认',
    };
  }
  if (RELEASE_DEPLOY_PATTERN.test(effectiveSurface)) {
    return {
      kind: 'release_deploy',
      reason: '触发发版、发布或线上变更前需人工确认',
    };
  }
  return undefined;
}

export function formatCommandGuardReason(
  rule: {
    readonly id?: string;
    readonly reason: string;
    readonly originScope?: 'global' | 'private_project' | 'repo';
  },
  kind: 'confirm' | 'deny',
): string {
  const scopeLabel =
    rule.originScope === 'global'
      ? '全局'
      : rule.originScope === 'private_project'
        ? '项目'
        : '仓库';
  const actionLabel = kind === 'deny' ? '安全拦截' : '安全确认';
  return `【${scopeLabel}${actionLabel}】${rule.reason}`;
}

function hasDestructiveGitRestore(scanSurface: string): boolean {
  const hit = extractGitWorktreeRestorePaths(scanSurface);
  return hit !== undefined && hit.kind === 'restore';
}

const DESTRUCTIVE_GIT_WORKTREE_PATTERNS: readonly RegExp[] = [
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+reset\b[^\n]*--hard\b/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+checkout\b[^\n]*\s--\s+\S/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+clean\b[^\n]*(?:-[a-zA-Z]*f|--force\b)/,
];

/**
 * 高危命令模式（与 Pi 心跳扩展保持同一套语义）。
 * 刻意避开 `npm test` / `git status` / `hc run` 这类日常命令。
 */
export const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  RECURSIVE_RM_PATTERN,
  ...NON_RM_DANGEROUS_PATTERNS,
];

/**
 * 判断一条终端命令是否属于需要 Vigil 高危拦截确认的高危操作。
 * 纯函数、无 I/O：供 AGY / Claude / WorkBuddy / DSH / Codex 等 Hook 共用。
 */
export function isDangerousCommand(command: string): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const scanSurface = buildCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return false;
  return (
    DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(scanSurface)) ||
    hasDestructiveGitRestore(scanSurface)
  );
}

/**
 * 判断命令是否属于破坏性 Git 工作区还原操作（`git reset --hard` / `git checkout -- <path>` /
 * 非 `--staged` 的 `git restore` 或 `git restore --staged --worktree` / `git clean -f`），
 * 供上层触发 `requiresSafetyCheckpoint` 自动快照。
 */
export function isDestructiveGitWorktreeCommand(command: string): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const scanSurface = buildCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return false;
  return (
    DESTRUCTIVE_GIT_WORKTREE_PATTERNS.some((pattern) => pattern.test(scanSurface)) ||
    hasDestructiveGitRestore(scanSurface)
  );
}

/**
 * 判断一条终端命令在开启内置高危拦截时是否应触发灵动岛确认
 * （命中高危命令模式且不属于安全临时目录 / 本地构建缓存 / 工作区单文件清理）。
 */
export function shouldPromptDangerousCommand(command: string, cwd?: string): boolean {
  return isDangerousCommand(command) && !isSafeRecursiveRmCommand(command, cwd);
}

export function defaultGuardConfigPath(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.agentpulse', 'guard-config.json');
}

function parseEnvToggle(raw: string | undefined): boolean | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  return undefined;
}

export function isDangerousCommandGuardEnabledSync(options: GuardConfigOptions = {}): boolean {
  const env = options.env ?? process.env;
  const fromEnv = parseEnvToggle(env[DANGEROUS_COMMAND_GUARD_ENV]);
  if (fromEnv !== undefined) {
    return fromEnv;
  }

  // VITEST 隔离：单测未显式指定 homeDir / configPath 时，不读取宿主真实 ~/.agentpulse/guard-config.json。
  if (
    options.homeDir === undefined &&
    options.configPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return false;
  }

  const configPath = options.configPath ?? defaultGuardConfigPath(options.homeDir);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as { dangerousCommandGuardEnabled?: unknown }).dangerousCommandGuardEnabled ===
        'boolean'
    ) {
      return (parsed as { dangerousCommandGuardEnabled: boolean }).dangerousCommandGuardEnabled;
    }
  } catch {
    /* 文件不存在或解析失败：默认关闭 */
  }
  return false;
}

export function isGitPushAndReleaseGuardEnabledSync(options: GuardConfigOptions = {}): boolean {
  // VITEST 隔离：单测未显式指定 homeDir / configPath 时，不读取宿主真实 ~/.agentpulse/guard-config.json。
  if (
    options.homeDir === undefined &&
    options.configPath === undefined &&
    (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test')
  ) {
    return false;
  }

  const configPath = options.configPath ?? defaultGuardConfigPath(options.homeDir);
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as { gitPushAndReleaseGuardEnabled?: unknown })
        .gitPushAndReleaseGuardEnabled === 'boolean'
    ) {
      return (parsed as { gitPushAndReleaseGuardEnabled: boolean })
        .gitPushAndReleaseGuardEnabled;
    }
  } catch {
    /* 文件不存在或解析失败：默认关闭 */
  }
  return false;
}

export function setDangerousCommandGuardEnabledSync(
  enabled: boolean,
  options: { readonly homeDir?: string; readonly configPath?: string } = {},
): void {
  const configPath = options.configPath ?? defaultGuardConfigPath(options.homeDir);
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      existing = { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    /* 文件不存在或解析失败：从空对象开始合并 */
  }
  const payload: Record<string, unknown> = {
    ...existing,
    dangerousCommandGuardEnabled: Boolean(enabled),
    updatedAt: Date.now(),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = join(
    dir,
    `.guard-config.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, configPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}
