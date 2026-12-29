/**
 * 纯领域并发工作区踩踏 & 敏感未跟踪文件保护护栏（零 Node I/O）。
 *
 * 覆盖两类高发多 Agent 协同事故：
 * 1. `git checkout -- <paths>` / `git restore <paths>`（非 `--staged`）覆盖同伴会话正在修改的文件；
 * 2. 盲目全量 `git add -A / --all / -u / --update / .` 在同伴并发改动时误暂存他人变更，或在工作区存在未跟踪
 *    `.env` / `*.key` / 私钥 / `credentials.json` 时误入暂存区。
 */

import { isEnvFilePath } from './secret-guard.js';
import {
  type GitCommandParseResult,
  type ShellToken,
  STANDARD_EXTENSIONLESS_FILES,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  parseGitCommandTokens,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from './shell-command-utils.js';

const MAX_NESTED_UNWRAP_DEPTH = 4;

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
]);

const GIT_RESTORE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-s',
  '--source',
  '--conflict',
  '--recurse-submodules',
  '--pathspec-from-file',
]);

const GIT_CHECKOUT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-b',
  '-B',
  '--orphan',
  '--conflict',
  '--unified',
  '-U',
  '--inter-hunk-context',
  '--pathspec-from-file',
]);

const GIT_SWITCH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '-C',
  '--create',
  '--force-create',
  '--orphan',
  '--conflict',
]);

const SENSITIVE_EXTS: ReadonlySet<string> = new Set(['.pem', '.key', '.p12', '.pfx']);
const SENSITIVE_EXACT_BASENAMES: ReadonlySet<string> = new Set([
  'id_rsa',
  'id_ed25519',
  'credentials.json',
]);
const EXEMPT_ENV_SUFFIXES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.local.example',
  '.env.dist',
]);

interface ExtractedGitStage {
  readonly stage: string;
  readonly parsed: GitCommandParseResult;
}

export interface BlindGitAddMatch {
  readonly matched: true;
  readonly stage: string;
  readonly gitCwdArg?: string;
}

export interface GitWorktreeRestoreMatch {
  readonly kind: 'checkout' | 'restore';
  readonly paths: readonly string[];
  readonly isWildcard: boolean;
  readonly gitCwdArg?: string;
}

function normalizeRelPath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '');
}

function normalizeAbsPath(filePath: string): string {
  const raw = filePath.trim().replace(/\\/gu, '/');
  const parts = raw.split('/').filter((p) => p.length > 0 && p !== '.');
  const stack: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return `/${stack.join('/')}`;
}

function basenameOf(normPath: string): string {
  const idx = normPath.lastIndexOf('/');
  return idx >= 0 ? normPath.slice(idx + 1) : normPath;
}

function clipTarget(text: string, max = 140): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  return collapsed.length <= max ? collapsed : collapsed.slice(0, max);
}

function stripLeadingControlKeywords(tokens: readonly ShellToken[]): readonly ShellToken[] {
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

function collectExecutableGitStages(
  command: string,
  depth = 0,
): ExtractedGitStage[] {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return [];
  }
  const stripped = stripSafeShellHeredocs(command);
  if (stripped.trim().length === 0) {
    return [];
  }

  const out: ExtractedGitStage[] = [];

  if (depth < MAX_NESTED_UNWRAP_DEPTH) {
    for (const subCmd of extractCommandSubstitutions(stripped)) {
      out.push(...collectExecutableGitStages(subCmd, depth + 1));
    }
  }

  for (const statement of splitShellStatements(stripped)) {
    for (const pipeSeg of splitShellPipeSegments(statement)) {
      const rawTokens = tokenizeShellSegment(pipeSeg);
      const { cleanTokens } = extractShellRedirections(rawTokens);
      const tokens = stripLeadingControlKeywords(cleanTokens);
      if (tokens.length === 0) continue;

      if (depth < MAX_NESTED_UNWRAP_DEPTH) {
        for (const nested of extractNestedShellCommands(tokens)) {
          out.push(...collectExecutableGitStages(nested, depth + 1));
        }
      }

      const { innerTokens } = unwrapCommandPrefix(tokens);
      if (innerTokens.length === 0) continue;
      if (shellCommandBasename(innerTokens[0]!.text).toLowerCase() !== 'git') {
        continue;
      }

      const parsed = parseGitCommandTokens(innerTokens);
      if (parsed.hadHelpOrVersionBeforeSubcmd || parsed.subcommand.length === 0) {
        continue;
      }
      out.push({ stage: pipeSeg.trim(), parsed });
    }
  }

  return out;
}

/**
 * 提取命令中所有阶段的全量盲目暂存命令：
 * `git add -A` / `git add --all` / `git add -u` / `git add --update` / `git add .` / `git add ./` / `git add *`。
 * 排除 `-n` / `--dry-run`，支持 `git -C <dir> add ...`、嵌套壳、命令替换与链式命令。
 */
export function extractAllBlindGitAddCommands(command: string): BlindGitAddMatch[] {
  const results: BlindGitAddMatch[] = [];
  for (const { stage, parsed } of collectExecutableGitStages(command)) {
    if (parsed.subcommand !== 'add') {
      continue;
    }

    let isDryRun = false;
    let hasAllOrUpdateFlag = false;
    let afterDoubleDash = false;
    const pathspecs: string[] = [];

    for (const tok of parsed.subArgs) {
      const arg = tok.text;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
        if (
          arg === '-n' ||
          arg === '--dry-run' ||
          (!arg.startsWith('--') && arg.includes('n'))
        ) {
          isDryRun = true;
        }
        if (
          arg === '-A' ||
          arg === '--all' ||
          arg === '-u' ||
          arg === '--update' ||
          (!arg.startsWith('--') && (arg.includes('A') || arg.includes('u')))
        ) {
          hasAllOrUpdateFlag = true;
        }
        continue;
      }
      pathspecs.push(arg);
    }

    if (isDryRun) {
      continue;
    }

    const hasWildcardPath = pathspecs.some(
      (p) => p === '.' || p === './' || p === '*' || p === './*',
    );
    if (hasWildcardPath || (hasAllOrUpdateFlag && pathspecs.length === 0)) {
      results.push({
        matched: true,
        stage,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      });
    }
  }
  return results;
}

/**
 * 精准识别全量盲目暂存命令：`git add -A` / `git add --all` / `git add -u` / `git add --update` /
 * `git add .` / `git add ./` / `git add *`。
 * 排除 `-n` / `--dry-run`，支持 `git -C <dir> add ...` 及链式命令中的某个阶段。
 */
export function extractBlindGitAddCommand(command: string): BlindGitAddMatch | undefined {
  return extractAllBlindGitAddCommands(command)[0];
}

function isBulkRestorePathTarget(rawPath: string): boolean {
  const path = rawPath.trim().replace(/\\/gu, '/');
  if (path.length === 0) {
    return false;
  }
  if (
    path === '.' ||
    path === './' ||
    path === '..' ||
    path === '/' ||
    path === ':/' ||
    path === ':(top)' ||
    path.startsWith('../') ||
    path.startsWith(':(') ||
    path.endsWith('/.') ||
    path.endsWith('/..')
  ) {
    return true;
  }
  if (/[*?[$`]/u.test(path)) {
    return true;
  }
  if (path.endsWith('/')) {
    return true;
  }
  const slashIdx = path.lastIndexOf('/');
  const base = slashIdx >= 0 ? path.slice(slashIdx + 1) : path;
  if (base.length === 0 || base === '.' || base === '..') {
    return true;
  }
  if (!base.includes('.') && !STANDARD_EXTENSIONLESS_FILES.has(base)) {
    return true;
  }
  return false;
}

function hasFlagBeforeDoubleDash(
  subArgs: readonly ShellToken[],
  valueFlags: ReadonlySet<string>,
  matchLong: (flag: string) => boolean,
  shortChars: string,
): boolean {
  for (let i = 0; i < subArgs.length; i += 1) {
    const t = subArgs[i]!.text;
    if (t === '--') break;
    if (t.startsWith('-') && t.length > 1) {
      if (matchLong(t)) return true;
      if (t.startsWith('--')) {
        if (!t.includes('=') && valueFlags.has(t) && i + 1 < subArgs.length) {
          i += 1;
        }
        continue;
      }
      if (shortChars.length > 0) {
        for (let k = 1; k < t.length; k += 1) {
          const ch = t[k]!;
          if (shortChars.includes(ch)) return true;
          if (valueFlags.has(`-${ch}`) && k === t.length - 1 && i + 1 < subArgs.length) {
            i += 1;
            break;
          }
          if (valueFlags.has(`-${ch}`)) {
            break;
          }
        }
      }
    }
  }
  return false;
}

/**
 * 提取命令中所有阶段的工作区还原操作（`git checkout -- <paths...>` 与非纯 `--staged` 的 `git restore <paths...>`）。
 */
export function extractAllGitWorktreeRestores(command: string): GitWorktreeRestoreMatch[] {
  const results: GitWorktreeRestoreMatch[] = [];
  for (const { parsed } of collectExecutableGitStages(command)) {
    if (parsed.subcommand === 'checkout') {
      const ddIdx = parsed.subArgs.findIndex((tok) => tok.text === '--');
      if (ddIdx < 0) {
        continue;
      }
      const paths = parsed.subArgs
        .slice(ddIdx + 1)
        .map((tok) => tok.text)
        .filter((p) => p.length > 0);
      if (paths.length === 0) {
        continue;
      }
      const isWildcard = paths.some(
        (p) => p === '.' || p === './' || p === '*' || p.includes('*'),
      );
      results.push({
        kind: 'checkout',
        paths,
        isWildcard,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      });
      continue;
    }

    if (parsed.subcommand === 'restore') {
      let hasStaged = false;
      let hasWorktree = false;
      let afterDoubleDash = false;
      const paths: string[] = [];

      for (let i = 0; i < parsed.subArgs.length; i += 1) {
        const arg = parsed.subArgs[i]!.text;
        if (!afterDoubleDash && arg === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
          if (arg === '--staged') {
            hasStaged = true;
            continue;
          }
          if (arg === '--worktree') {
            hasWorktree = true;
            continue;
          }
          if (!arg.startsWith('--')) {
            if (arg.includes('S')) hasStaged = true;
            if (arg.includes('W')) hasWorktree = true;
          }
          if (GIT_RESTORE_VALUE_FLAGS.has(arg)) {
            i += 1;
          }
          continue;
        }
        paths.push(arg);
      }

      if (hasStaged && !hasWorktree) {
        continue;
      }
      if (paths.length === 0) {
        continue;
      }
      const isWildcard = paths.some(
        (p) => p === '.' || p === './' || p === '*' || p.includes('*'),
      );
      results.push({
        kind: 'restore',
        paths,
        isWildcard,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      });
    }
  }

  return results;
}

/**
 * 精准识别破坏性工作区还原路径：`git checkout -- <paths...>` 与 `git restore <paths...>`（排除 `--staged` / `-S`）。
 */
export function extractGitWorktreeRestorePaths(
  command: string,
): GitWorktreeRestoreMatch | undefined {
  return extractAllGitWorktreeRestores(command)[0];
}

/**
 * 判断命令中任意阶段的工作区还原或强制丢弃命令是否具有批量破坏性：
 * - `git checkout -- <bulk>` / 非纯 `--staged` 的 `git restore <bulk>`
 * - `git checkout -f` / `--force`
 * - `git switch -f` / `--force` / `--discard-changes`
 * - `git stash drop` / `git stash clear`
 */
export function isBulkDestructiveGitRestore(command: string): boolean {
  const restores = extractAllGitWorktreeRestores(command);
  for (const stage of restores) {
    if (stage.paths.some((p) => isBulkRestorePathTarget(p))) {
      return true;
    }
  }

  for (const { parsed } of collectExecutableGitStages(command)) {
    if (parsed.subcommand === 'checkout') {
      if (
        hasFlagBeforeDoubleDash(
          parsed.subArgs,
          GIT_CHECKOUT_VALUE_FLAGS,
          (f) => f === '--force',
          'f',
        )
      ) {
        return true;
      }
    } else if (parsed.subcommand === 'switch') {
      if (
        hasFlagBeforeDoubleDash(
          parsed.subArgs,
          GIT_SWITCH_VALUE_FLAGS,
          (f) => f === '--force' || f === '--discard-changes',
          'f',
        )
      ) {
        return true;
      }
    } else if (parsed.subcommand === 'stash') {
      const action = parsed.subArgs.find((tok) => !tok.text.startsWith('-'))?.text;
      if (action === 'drop' || action === 'clear') {
        return true;
      }
    }
  }

  return false;
}

/**
 * 判断未跟踪相对路径是否属于高危敏感文件（`.env` / `.env.*`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa`、`id_ed25519`、`credentials.json`），
 * 排除 `.env.example` / `.env.sample` / `.env.template` / `.env.local.example` / `.env.dist`。
 */
export function isSensitiveUntrackedFilePath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  if (norm.length === 0) {
    return false;
  }
  const base = basenameOf(norm).toLowerCase();
  if (EXEMPT_ENV_SUFFIXES.has(base)) {
    return false;
  }
  if (isEnvFilePath(norm)) {
    return true;
  }
  if (SENSITIVE_EXACT_BASENAMES.has(base)) {
    return true;
  }
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = base.slice(dotIdx);
    if (SENSITIVE_EXTS.has(ext)) {
      return true;
    }
  }
  return false;
}

function resolveRelativeCwdPrefix(
  gitCwdArg: string | undefined,
  repoRoot: string | undefined,
): { readonly kind: 'root' } | { readonly kind: 'subdir'; readonly prefix: string } | { readonly kind: 'outside' } {
  if (gitCwdArg === undefined || gitCwdArg.trim().length === 0) {
    return { kind: 'root' };
  }
  if (gitCwdArg.startsWith('/')) {
    if (repoRoot === undefined || repoRoot.trim().length === 0) {
      return { kind: 'root' };
    }
    const normGitCwd = normalizeAbsPath(gitCwdArg);
    const normRepo = normalizeAbsPath(repoRoot);
    if (normGitCwd === normRepo) {
      return { kind: 'root' };
    }
    if (normGitCwd.startsWith(`${normRepo}/`)) {
      const prefix = normalizeRelPath(normGitCwd.slice(normRepo.length + 1));
      return prefix.length === 0 ? { kind: 'root' } : { kind: 'subdir', prefix };
    }
    return { kind: 'outside' };
  }
  const normCwd = normalizeRelPath(gitCwdArg);
  if (normCwd.length === 0 || normCwd === '.') {
    return { kind: 'root' };
  }
  return { kind: 'subdir', prefix: normCwd };
}

function pathsOverlap(
  restorePath: string,
  peerFile: string,
  gitCwdArg: string | undefined,
  repoRoot?: string,
): boolean {
  const normPeer = normalizeRelPath(peerFile);
  const normRestore = normalizeRelPath(restorePath);
  if (normPeer.length === 0 || normRestore.length === 0) {
    return false;
  }

  const cwdScope = resolveRelativeCwdPrefix(gitCwdArg, repoRoot);
  if (cwdScope.kind === 'outside') {
    return false;
  }

  const candidate =
    cwdScope.kind === 'subdir'
      ? normRestore === '.'
        ? cwdScope.prefix
        : `${cwdScope.prefix}/${normRestore}`
      : normRestore;

  if (candidate === '.' || candidate === '*' || candidate === normPeer) {
    return true;
  }
  if (normPeer.startsWith(`${candidate}/`) || candidate.startsWith(`${normPeer}/`)) {
    return true;
  }
  return false;
}

function resolveWildcardOverlaps(
  restore: GitWorktreeRestoreMatch,
  activePeerMutatedFiles: readonly string[],
  repoRoot: string | undefined,
): readonly string[] {
  const cwdScope = resolveRelativeCwdPrefix(restore.gitCwdArg, repoRoot);
  if (cwdScope.kind === 'outside') {
    return [];
  }
  if (cwdScope.kind === 'root') {
    return activePeerMutatedFiles;
  }
  return activePeerMutatedFiles.filter((peer) => {
    const normPeer = normalizeRelPath(peer);
    return normPeer === cwdScope.prefix || normPeer.startsWith(`${cwdScope.prefix}/`);
  });
}

/**
 * 综合评估终端 Git 命令是否会踩踏并发同伴会话改动，或将未跟踪敏感文件盲目暂存。
 */
export function evaluateWorktreeClobberCommand(input: {
  readonly command: string;
  readonly activePeerMutatedFiles: readonly string[];
  readonly untrackedFiles?: readonly string[];
  readonly repoRoot?: string;
}): {
  readonly decision: 'allow' | 'deny';
  readonly ruleId?: 'worktree_clobber_guard';
  readonly reason?: string;
  readonly targetEncoded?: string;
} {
  const restores = extractAllGitWorktreeRestores(input.command);
  if (restores.length > 0 && input.activePeerMutatedFiles.length > 0) {
    for (const restore of restores) {
      const overlapping = restore.isWildcard
        ? resolveWildcardOverlaps(restore, input.activePeerMutatedFiles, input.repoRoot)
        : input.activePeerMutatedFiles.filter((peer) =>
            restore.paths.some((p) =>
              pathsOverlap(p, peer, restore.gitCwdArg, input.repoRoot),
            ),
          );

      if (overlapping.length > 0) {
        const preview = overlapping.slice(0, 3).join('、');
        const cmdLabel = restore.kind === 'checkout' ? 'git checkout --' : 'git restore';
        return {
          decision: 'deny',
          ruleId: 'worktree_clobber_guard',
          reason: `【并发工作区保护】检测到 ${cmdLabel} 会覆盖当前目录其他活跃会话正在修改的文件（${preview}）。请改用精确文件路径操作自己的改动，避免并发踩踏。`,
          targetEncoded: `worktree_clobber|${restore.kind}|${clipTarget(restore.paths.join(','))}`,
        };
      }
    }
  }

  const blindAdds = extractAllBlindGitAddCommands(input.command);
  if (blindAdds.length > 0) {
    const relevantBlindAdd = blindAdds.find(
      (b) => resolveRelativeCwdPrefix(b.gitCwdArg, input.repoRoot).kind !== 'outside',
    );
    if (relevantBlindAdd !== undefined) {
      if (input.activePeerMutatedFiles.length > 0) {
        const preview = input.activePeerMutatedFiles.slice(0, 3).join('、');
        return {
          decision: 'deny',
          ruleId: 'worktree_clobber_guard',
          reason: `【并发工作区保护】当前目录有其他活跃会话正在修改文件（${preview} 等共 ${input.activePeerMutatedFiles.length} 个），禁止使用全量 git add。请改用显式 git add <file> 精确暂存自己的改动。`,
          targetEncoded: `worktree_clobber|blind_add|peer_${input.activePeerMutatedFiles.length}`,
        };
      }

      const sensitiveUntracked = (input.untrackedFiles ?? []).filter((filePath) =>
        isSensitiveUntrackedFilePath(filePath),
      );
      if (sensitiveUntracked.length > 0) {
        const preview = sensitiveUntracked.slice(0, 3).join('、');
        return {
          decision: 'deny',
          ruleId: 'worktree_clobber_guard',
          reason: `【并发工作区保护】工作区存在未跟踪敏感文件（${preview}），禁止使用全量 git add 以免误提交凭据。请改用显式 git add <file> 或将其加入 .gitignore。`,
          targetEncoded: `worktree_clobber|blind_add_secret|${basenameOf(normalizeRelPath(sensitiveUntracked[0]!))}`,
        };
      }
    }
  }

  return { decision: 'allow' };
}
