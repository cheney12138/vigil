// ============================================================================
// 高危终端命令拦截开关配置 & 安全递归 rm 路径判定（零外部依赖）
//
// 职责：
// 1. 默认关闭 Vigil 内置高危命令拦截，由 ~/.agentpulse/guard-config.json 或
//    环境变量 VIGIL_DANGEROUS_COMMAND_GUARD 显式控制；
// 2. 原子写入 guard-config.json（tmp + rename），损坏或缺失时 fail-safe 返回 false；
// 3. 复用纯领域内核 `src/domain/recursive-rm-guard.ts` 与 `src/domain/shell-command-utils.ts`
//    收紧内置高危命令、`git push`、`git merge` 与发版门禁边界：
//    - 全面 token 化解析，消除 `git merge -q --ff-only FETCH_HEAD` 误报、`-opushoption` 绕过、
//      带全局标志 `git -C "my repo" reset --hard` / `kubectl -n prod apply` 等漏报。
// ============================================================================

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isBulkDestructiveGitRestore } from '../domain/worktree-clobber-guard.js';
import {
  hasNonRmDangerousCommand,
  hasRecursiveRmCommand,
  isDestructiveGitCommandTokens,
  isSafeRecursiveRmCommand,
  isSafeTempCleanupCommand,
  NON_RM_DANGEROUS_PATTERNS,
  RECURSIVE_RM_PATTERN,
} from '../domain/recursive-rm-guard.js';
import {
  type ShellToken,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  parseGitCommandTokens,
  parseGitMergeDetails,
  parseGitPushDetails,
  parseSubcommandSkippingFlags,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from '../domain/shell-command-utils.js';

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

const MAX_SCAN_DEPTH = 4;

const SHELL_CONTROL_PREFIXES: ReadonlySet<string> = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  '!',
  '{',
  '}',
  'while',
  'until',
]);

const GH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-R',
  '--repo',
  '--hostname',
]);
const GH_ATTACHED_PREFIXES: readonly string[] = ['-R'];

const GLAB_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-R',
  '--repo',
]);
const GLAB_ATTACHED_PREFIXES: readonly string[] = ['-R'];

const NPM_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-w',
  '--workspace',
  '-C',
  '--prefix',
  '--userconfig',
  '--registry',
  '--tag',
  '--access',
  '--otp',
  '--loglevel',
  '--cache',
]);
const NPM_ATTACHED_PREFIXES: readonly string[] = ['-w', '-C'];

const PNPM_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-F',
  '--filter',
  '-C',
  '--dir',
  '--registry',
  '--tag',
  '--access',
  '--otp',
  '--loglevel',
  '--reporter',
  '--config',
]);
const PNPM_ATTACHED_PREFIXES: readonly string[] = ['-F', '-C'];

const YARN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cwd',
  '--registry',
  '--tag',
  '--access',
  '--otp',
  '--modules-folder',
  '--cache-folder',
]);

const MCAK_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '--dir',
  '--config',
  '--env',
]);
const MCAK_ATTACHED_PREFIXES: readonly string[] = ['-C'];

const KUBECTL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n',
  '--namespace',
  '--context',
  '--cluster',
  '--user',
  '--kubeconfig',
  '-f',
  '--filename',
  '-k',
  '--kustomize',
  '-l',
  '--selector',
  '--field-selector',
  '-o',
  '--output',
  '-s',
  '--server',
  '--as',
  '--as-group',
  '--as-uid',
  '--cache-dir',
  '--certificate-authority',
  '--client-certificate',
  '--client-key',
  '--request-timeout',
  '--token',
  '--dry-run',
  '--grace-period',
  '--timeout',
  '--sort-by',
  '--template',
]);
const KUBECTL_ATTACHED_PREFIXES: readonly string[] = ['-n', '-f', '-k', '-l', '-o', '-s'];

const TERRAFORM_VALUE_FLAGS: ReadonlySet<string> = new Set(['-chdir']);

const VERCEL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cwd',
  '-S',
  '--scope',
  '-t',
  '--token',
  '-A',
  '--local-config',
  '-Q',
  '--global-config',
  '--target',
  '-e',
  '--env',
  '-b',
  '--build-env',
  '-m',
  '--meta',
  '--name',
  '--regions',
]);
const VERCEL_ATTACHED_PREFIXES: readonly string[] = ['-S', '-t', '-A', '-Q', '-e', '-b', '-m'];

const VERCEL_NON_DEPLOY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'env',
  'ls',
  'list',
  'logs',
  'rm',
  'remove',
  'inspect',
  'login',
  'logout',
  'whoami',
  'link',
  'unlink',
  'pull',
  'dev',
  'build',
  'domains',
  'dns',
  'certs',
  'alias',
  'projects',
  'teams',
  'bisect',
]);

function stripLeadingControlTokens(tokens: readonly ShellToken[]): readonly ShellToken[] {
  let idx = 0;
  while (
    idx < tokens.length &&
    !tokens[idx]!.wasQuoted &&
    SHELL_CONTROL_PREFIXES.has(tokens[idx]!.text)
  ) {
    idx += 1;
  }
  return idx > 0 ? tokens.slice(idx) : tokens;
}

function forEachExecutableSegment(
  command: string,
  visitor: (innerTokens: readonly ShellToken[]) => void,
  depth = 0,
): void {
  if (typeof command !== 'string' || command.trim().length === 0) return;
  const stripped = stripSafeShellHeredocs(command);
  if (stripped.trim().length === 0) return;

  if (depth < MAX_SCAN_DEPTH) {
    for (const sub of extractCommandSubstitutions(stripped)) {
      forEachExecutableSegment(sub, visitor, depth + 1);
    }
  }

  for (const stmt of splitShellStatements(stripped)) {
    for (const seg of splitShellPipeSegments(stmt)) {
      const rawTokens = tokenizeShellSegment(seg);
      const { cleanTokens } = extractShellRedirections(rawTokens);
      const tokens = stripLeadingControlTokens(cleanTokens);
      if (tokens.length === 0) continue;

      if (depth < MAX_SCAN_DEPTH) {
        for (const nested of extractNestedShellCommands(tokens)) {
          forEachExecutableSegment(nested, visitor, depth + 1);
        }
      }

      const unwrapped = unwrapCommandPrefix(tokens);
      if (unwrapped.innerTokens.length === 0) continue;
      visitor(unwrapped.innerTokens);
    }
  }
}

function hasKubectlDryRun(args: readonly ShellToken[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') break;
    if (t === '--dry-run') {
      const next = args[i + 1]?.text;
      if (next === 'none' || next === 'false') {
        return false;
      }
      return true;
    }
    if (t.startsWith('--dry-run=')) {
      const val = t.slice('--dry-run='.length);
      return val === 'client' || val === 'server' || val === 'true';
    }
  }
  return false;
}

function hasFlagToken(args: readonly ShellToken[], flag: string): boolean {
  for (const tok of args) {
    if (tok.text === '--') break;
    if (tok.text === flag) return true;
  }
  return false;
}

function hasVercelProdFlag(args: readonly ShellToken[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') break;
    if (t === '--prod') return true;
    if (t === '--target=production') return true;
    if (t === '--target' && args[i + 1]?.text === 'production') return true;
  }
  return false;
}

function classifyPushOrReleaseSegment(
  innerTokens: readonly ShellToken[],
): GitPushOrReleaseMatch | undefined {
  const bin = shellCommandBasename(innerTokens[0]!.text);
  const args = innerTokens.slice(1);

  if (bin === 'git') {
    const git = parseGitCommandTokens(innerTokens);
    if (git.hadHelpOrVersionBeforeSubcmd) return undefined;

    if (git.subcommand === 'push') {
      const details = parseGitPushDetails(git.subArgs);
      if (details.isDryRun) return undefined;
      if (details.isCrossBranchMergeToProtected) {
        return {
          kind: 'merge_master',
          reason: '非主干合入 master / PR 合并前需人工确认',
        };
      }
      return {
        kind: 'git_push',
        reason: '推送代码到远程仓库前需人工确认',
      };
    }

    if (git.subcommand === 'merge') {
      const details = parseGitMergeDetails(git.subArgs);
      if (details.isSafeSyncOnly || details.targets.length === 0) {
        return undefined;
      }
      return {
        kind: 'merge_master',
        reason: '执行分支合并前需人工确认',
      };
    }

    return undefined;
  }

  if (bin === 'gh') {
    const sub = parseSubcommandSkippingFlags(args, GH_VALUE_FLAGS, GH_ATTACHED_PREFIXES);
    if (!sub.hadHelpOrVersionBeforeSubcmd && sub.positionals[0] === 'pr' && sub.positionals[1] === 'merge') {
      return {
        kind: 'merge_master',
        reason: '非主干合入 master / PR 合并前需人工确认',
      };
    }
    return undefined;
  }

  if (bin === 'glab') {
    const sub = parseSubcommandSkippingFlags(args, GLAB_VALUE_FLAGS, GLAB_ATTACHED_PREFIXES);
    if (!sub.hadHelpOrVersionBeforeSubcmd && sub.positionals[0] === 'mr' && sub.positionals[1] === 'merge') {
      return {
        kind: 'merge_master',
        reason: '非主干合入 master / PR 合并前需人工确认',
      };
    }
    return undefined;
  }

  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
    const valueFlags =
      bin === 'npm' ? NPM_VALUE_FLAGS : bin === 'pnpm' ? PNPM_VALUE_FLAGS : YARN_VALUE_FLAGS;
    const attached =
      bin === 'npm' ? NPM_ATTACHED_PREFIXES : bin === 'pnpm' ? PNPM_ATTACHED_PREFIXES : [];
    const sub = parseSubcommandSkippingFlags(args, valueFlags, attached);
    if (!sub.hadHelpOrVersionBeforeSubcmd && sub.subcommand === 'publish') {
      if (hasFlagToken(sub.subArgs, '--dry-run')) {
        return undefined;
      }
      return {
        kind: 'release_deploy',
        reason: '触发发版、发布或线上变更前需人工确认',
      };
    }
    return undefined;
  }

  if (bin === 'mcak') {
    const sub = parseSubcommandSkippingFlags(args, MCAK_VALUE_FLAGS, MCAK_ATTACHED_PREFIXES);
    if (!sub.hadHelpOrVersionBeforeSubcmd && sub.subcommand === 'release') {
      return {
        kind: 'release_deploy',
        reason: '触发发版、发布或线上变更前需人工确认',
      };
    }
    return undefined;
  }

  if (bin === 'vercel') {
    const sub = parseSubcommandSkippingFlags(args, VERCEL_VALUE_FLAGS, VERCEL_ATTACHED_PREFIXES);
    if (sub.hadHelpOrVersionBeforeSubcmd) return undefined;
    if (sub.subcommand.length > 0 && VERCEL_NON_DEPLOY_SUBCOMMANDS.has(sub.subcommand)) {
      return undefined;
    }
    if (hasVercelProdFlag(args)) {
      return {
        kind: 'release_deploy',
        reason: '触发发版、发布或线上变更前需人工确认',
      };
    }
    return undefined;
  }

  if (bin === 'kubectl') {
    const sub = parseSubcommandSkippingFlags(args, KUBECTL_VALUE_FLAGS, KUBECTL_ATTACHED_PREFIXES);
    if (sub.hadHelpOrVersionBeforeSubcmd) return undefined;
    if (sub.subcommand === 'apply' || sub.subcommand === 'delete') {
      if (hasKubectlDryRun(args)) {
        return undefined;
      }
      return {
        kind: 'release_deploy',
        reason: '触发发版、发布或线上变更前需人工确认',
      };
    }
    return undefined;
  }

  if (bin === 'terraform' || bin === 'tofu') {
    const sub = parseSubcommandSkippingFlags(args, TERRAFORM_VALUE_FLAGS);
    if (!sub.hadHelpOrVersionBeforeSubcmd && (sub.subcommand === 'apply' || sub.subcommand === 'destroy')) {
      return {
        kind: 'release_deploy',
        reason: '触发发版、发布或线上变更前需人工确认',
      };
    }
    return undefined;
  }

  return undefined;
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

  let best: GitPushOrReleaseMatch | undefined;
  const priority: Record<GitPushOrReleaseMatch['kind'], number> = {
    merge_master: 3,
    git_push: 2,
    release_deploy: 1,
  };

  forEachExecutableSegment(trimmed, (innerTokens) => {
    const hit = classifyPushOrReleaseSegment(innerTokens);
    if (hit === undefined) return;
    if (best === undefined || priority[hit.kind] > priority[best.kind]) {
      best = hit;
    }
  });

  return best;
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

/**
 * 高危命令模式（与 Pi 心跳扩展保持同一套语义；主判定路径已升级为纯 token 解析）。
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
  return (
    hasRecursiveRmCommand(trimmed) ||
    hasNonRmDangerousCommand(trimmed) ||
    isBulkDestructiveGitRestore(trimmed)
  );
}

/**
 * 判断命令是否属于破坏性 Git 工作区还原操作（`git reset --hard` / 批量或目录级
 * `git checkout --` 与非纯 `--staged` 的 `git restore` / `git checkout -f` /
 * `git switch --discard-changes` / `git stash drop|clear` / `git clean -f`），
 * 供上层触发 `requiresSafetyCheckpoint` 自动快照。
 */
export function isDestructiveGitWorktreeCommand(command: string): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;

  if (isBulkDestructiveGitRestore(trimmed)) {
    return true;
  }

  let matched = false;
  forEachExecutableSegment(trimmed, (innerTokens) => {
    if (matched) return;
    if (shellCommandBasename(innerTokens[0]!.text) !== 'git') return;
    const git = parseGitCommandTokens(innerTokens);
    if (isDestructiveGitCommandTokens(git)) {
      matched = true;
    }
  });
  return matched;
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
