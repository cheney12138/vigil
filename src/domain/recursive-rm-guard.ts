// ============================================================================
// 递归 rm（rm -r / rm -rf / rm --recursive）精准风险判定（纯领域内核，零 Node I/O）
//
// 职责：
// 1. 解析复杂 shell 命令片段（支持嵌套 $(...) / `...`、引号、heredoc、子 shell、控制流关键字、
//    trap 回调、cd 跟踪与环境变量传播）；
// 2. 静态溯源 `mktemp` / `mktemp -d` 及其 `dirname "$T"` / `${T%/*}` 组合，准确识别隔离临时目录；
// 3. 收紧内置 `rm -rf / rm -r` 告警边界：
//    - 必拦（高危）：根目录 `/`、系统顶级目录、家目录/敏感配置目录、整个 `/tmp` 或 `$TMPDIR`、
//      当前工作区整目录（`.` / `*` / `$PWD` / `cwd` 及其祖先）、`..` 路径穿越、`.git`、
//      工作区外目录、工作区源码/业务目录、未知动态变量/命令替换、间接嵌套执行（bash -c / eval / heredoc）；
//    - 放行（安全窄范围）：
//      (a) 安全临时子目录（`/tmp/...`、`/private/tmp/...`、`/var/tmp/...`、`/var/folders/.../T/...`、
//          `$TMPDIR/...`、`${TMPDIR:-/tmp}/...`、`mktemp -d` 及安全的 `dirname`）；
//      (b) 工作区内可重建的构建/缓存/依赖/临时目录（`dist`/`build`/`target`/`node_modules`/`.next` 等）；
//      (c) 工作区内单个明确后缀的普通非敏感文件（如 `rm -rf lane_resp.json`、`rm -rf src/Foo.java`）。
// ============================================================================

import {
  type GitCommandParseResult,
  type ShellToken as UtilShellToken,
  EXECUTABLE_HEREDOC_BINS,
  SHELL_WRAPPER_BINS,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  parseGitCommandTokens,
  parseGitPushDetails,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from './shell-command-utils.js';
import { isBulkDestructiveGitRestore } from './worktree-clobber-guard.js';

export const SAFE_TMPDIR_SENTINEL = '__VIGIL_SAFE_TMPDIR__';
export const SAFE_MKTEMP_SENTINEL = '__VIGIL_SAFE_MKTEMP__';
export const UNSAFE_VAR_SENTINEL = '__VIGIL_UNSAFE_VAR__';

/** 匹配带递归标志的 `rm`（支持 `rm -rf`、`rm -fr`、`rm --preserve-root=all -rf /`、`rm /etc/foo -rf` 等）。 */
export const RECURSIVE_RM_PATTERN =
  /\brm\s+(?:[^\n;&|]*\s+)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)/;

/** 非 rm 类高危命令模式（保留导出以兼容旧调用方；主判定路径已升级为 token 解析）。 */
export const NON_RM_DANGEROUS_PATTERNS: readonly RegExp[] = [
  /\bsudo\s+/,
  /\bchmod\s+(?:-[A-Za-z-]+\s+)*(?:0?777)\b/,
  /\bchown\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*R\b/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?\b|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*\b)/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+reset\b[^\n]*--hard\b/,
  /\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+clean\b[^\n]*(?:-[a-zA-Z]*f|--force\b)/,
  /\bfind\b[^\n]*\s-delete(?:\s|$)/,
  /\bmkfs(?:\.[A-Za-z0-9]+)?\b/,
  /\bdd\s+[^\n]*\bif=/,
  /\bkill\s+(?:-\S+\s+)*(?:-9|-s\s*(?:9|KILL|SIGKILL)|-(?:SIG)?KILL)\b/,
  /\bpkill\b[^\n]*(?:-9\b|-(?:SIG)?KILL\b|--signal(?:=|\s+)(?:9|(?:SIG)?KILL)\b)/,
  /\bkillall\b/,
];

const FIND_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-regex',
  '-iregex',
  '-wholename',
  '-iwholename',
  '-lname',
  '-ilname',
  '-type',
  '-xtype',
  '-perm',
  '-size',
  '-mtime',
  '-mmin',
  '-ctime',
  '-cmin',
  '-atime',
  '-amin',
  '-user',
  '-group',
  '-uid',
  '-gid',
  '-maxdepth',
  '-mindepth',
  '-printf',
  '-fprintf',
  '-fls',
  '-fprint',
  '-fprint0',
  '-newer',
  '-anewer',
  '-cnewer',
  '-samefile',
  '-inum',
  '-links',
  '-fstype',
  '-regextype',
]);

const FIND_EXEC_FLAGS: ReadonlySet<string> = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
]);

const GIT_RESET_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--pathspec-from-file',
]);

const GIT_CLEAN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e',
  '--exclude',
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

const SOURCE_CONTAINER_DIRS: ReadonlySet<string> = new Set([
  'src',
  'lib',
  'app',
  'source',
  'sources',
  'main',
  'java',
  'kotlin',
  'swift',
  'internal',
  'pkg',
  'cmd',
]);

const MONOREPO_CONTAINER_DIRS: ReadonlySet<string> = new Set([
  'packages',
  'apps',
  'services',
  'modules',
  'crates',
  'libs',
  'plugins',
  'extensions',
]);

const MAX_DANGEROUS_UNWRAP_DEPTH = 4;

/** 判断 `rm` token 列表是否带递归标志（支持标志位于目标参数之后及 `--preserve-root=all` 等 `=` 参数）。 */
function rmTokensAreRecursive(args: readonly UtilShellToken[]): boolean {
  for (const tok of args) {
    const t = tok.text;
    if (t === '--') break;
    if (t === '--recursive') return true;
    if (t.startsWith('-') && !t.startsWith('--') && t.length > 1 && /[rR]/u.test(t.slice(1))) {
      return true;
    }
  }
  return false;
}

/** 判断 `find` 参数是否包含 `-delete` 或在 `-exec/-ok` 中嵌套高危命令。 */
function findTokensAreDangerous(args: readonly UtilShellToken[], depth: number): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const t = tok.text;
    if (!tok.wasQuoted && t === '-delete') {
      return true;
    }
    if (FIND_VALUE_FLAGS.has(t)) {
      i += 1;
      continue;
    }
    if (FIND_EXEC_FLAGS.has(t)) {
      const execTokens: UtilShellToken[] = [];
      let j = i + 1;
      while (j < args.length) {
        const et = args[j]!.text;
        if (et === ';' || et === '+') break;
        execTokens.push(args[j]!);
        j += 1;
      }
      if (execTokens.length > 0 && depth < MAX_DANGEROUS_UNWRAP_DEPTH) {
        const joined = execTokens.map((et) => et.raw).join(' ');
        if (hasRecursiveRmCommand(joined, depth + 1) || hasNonRmDangerousCommand(joined, depth + 1)) {
          return true;
        }
      }
      i = j;
    }
  }
  return false;
}

function hasShortOrLongFlag(
  args: readonly UtilShellToken[],
  valueFlags: ReadonlySet<string>,
  matchLong: (flag: string) => boolean,
  shortChars: string,
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') break;
    if (t.startsWith('-') && t.length > 1) {
      if (matchLong(t)) return true;
      if (t.startsWith('--')) {
        if (!t.includes('=') && valueFlags.has(t) && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      for (let k = 1; k < t.length; k += 1) {
        const ch = t[k]!;
        if (shortChars.includes(ch)) return true;
        if (valueFlags.has(`-${ch}`) && k === t.length - 1 && i + 1 < args.length) {
          i += 1;
          break;
        }
        if (valueFlags.has(`-${ch}`)) break;
      }
    }
  }
  return false;
}

/**
 * 判断解析后的 `git` 命令是否属于破坏性工作区/暂存区变更命令（不含 `push`）。
 */
export function isDestructiveGitCommandTokens(git: GitCommandParseResult): boolean {
  if (git.hadHelpOrVersionBeforeSubcmd) return false;
  if (git.subcommand === 'reset') {
    return hasShortOrLongFlag(git.subArgs, GIT_RESET_VALUE_FLAGS, (f) => f === '--hard', '');
  }
  if (git.subcommand === 'clean') {
    const isDryRun = hasShortOrLongFlag(git.subArgs, GIT_CLEAN_VALUE_FLAGS, (f) => f === '--dry-run', 'n');
    if (isDryRun) return false;
    return hasShortOrLongFlag(git.subArgs, GIT_CLEAN_VALUE_FLAGS, (f) => f === '--force', 'f');
  }
  if (git.subcommand === 'checkout') {
    return hasShortOrLongFlag(git.subArgs, GIT_CHECKOUT_VALUE_FLAGS, (f) => f === '--force', 'f');
  }
  if (git.subcommand === 'switch') {
    return hasShortOrLongFlag(
      git.subArgs,
      GIT_SWITCH_VALUE_FLAGS,
      (f) => f === '--force' || f === '--discard-changes',
      'f',
    );
  }
  if (git.subcommand === 'stash') {
    const action = git.subArgs.find((tok) => !tok.text.startsWith('-'))?.text;
    return action === 'drop' || action === 'clear';
  }
  return false;
}

function isKillForceSignal(sig: string): boolean {
  const upper = sig.toUpperCase();
  return upper === '9' || upper === 'KILL' || upper === 'SIGKILL';
}

function isDangerousNonRmInnerCommand(
  innerTokens: readonly UtilShellToken[],
  privileged: boolean,
  depth: number,
): boolean {
  if (privileged) return true;
  if (innerTokens.length === 0) return false;
  const bin = shellCommandBasename(innerTokens[0]!.text);
  const args = innerTokens.slice(1);

  if (bin === 'find') {
    return findTokensAreDangerous(args, depth);
  }
  if (bin === 'chmod') {
    for (let i = 0; i < args.length; i += 1) {
      const t = args[i]!.text;
      if (t === '--') {
        const next = args[i + 1]?.text;
        return next !== undefined && /^0?777$/u.test(next);
      }
      if (t.startsWith('-') && t.length > 1) {
        if (t === '--reference') i += 1;
        continue;
      }
      return /^0?777$/u.test(t);
    }
    return false;
  }
  if (bin === 'chown') {
    return hasShortOrLongFlag(args, new Set(['--from']), (f) => f === '--recursive', 'R');
  }
  if (bin === 'mkfs' || bin.startsWith('mkfs.')) {
    return true;
  }
  if (bin === 'dd') {
    return args.some((tok) => tok.text.startsWith('if='));
  }
  if (bin === 'killall') {
    return true;
  }
  if (bin === 'kill') {
    for (let i = 0; i < args.length; i += 1) {
      const t = args[i]!.text;
      if (t === '--') break;
      if (t === '-s' && i + 1 < args.length) {
        if (isKillForceSignal(args[i + 1]!.text)) return true;
        i += 1;
        continue;
      }
      if (t.startsWith('-s') && t.length > 2) {
        if (isKillForceSignal(t.slice(2))) return true;
        continue;
      }
      if (t.startsWith('-') && t.length > 1) {
        if (isKillForceSignal(t.slice(1))) return true;
      }
    }
    return false;
  }
  if (bin === 'pkill') {
    for (let i = 0; i < args.length; i += 1) {
      const t = args[i]!.text;
      if (t === '--') break;
      if (t === '--signal' && i + 1 < args.length) {
        if (isKillForceSignal(args[i + 1]!.text)) return true;
        i += 1;
        continue;
      }
      if (t.startsWith('--signal=')) {
        if (isKillForceSignal(t.slice('--signal='.length))) return true;
        continue;
      }
      if (t.startsWith('-') && t.length > 1 && isKillForceSignal(t.slice(1))) {
        return true;
      }
    }
    return false;
  }
  if (bin === 'git') {
    const git = parseGitCommandTokens(innerTokens);
    if (isDestructiveGitCommandTokens(git)) return true;
    if (git.subcommand === 'push' && !git.hadHelpOrVersionBeforeSubcmd) {
      const push = parseGitPushDetails(git.subArgs);
      if (!push.isDryRun && (push.isForce || push.isDelete || push.isMirror)) {
        return true;
      }
    }
  }
  if (bin === 'trap' && depth < MAX_DANGEROUS_UNWRAP_DEPTH) {
    let actionIdx = 1;
    if (innerTokens[actionIdx]?.text === '--') actionIdx += 1;
    const action = innerTokens[actionIdx]?.text;
    if (action !== undefined && action.trim().length > 0 && action !== '-') {
      if (hasNonRmDangerousCommand(action, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function stripLeadingShellControlTokens(tokens: readonly UtilShellToken[]): readonly UtilShellToken[] {
  let idx = 0;
  while (idx < tokens.length && !tokens[idx]!.wasQuoted && CONTROL_WORD_PREFIXES.has(tokens[idx]!.text)) {
    idx += 1;
  }
  return idx > 0 ? tokens.slice(idx) : tokens;
}

const CONTROL_WORD_PREFIXES: ReadonlySet<string> = new Set([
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

/**
 * 基于可执行扫描面（剥离安全 heredoc / 注释 / 非执行引号文本）检测命令是否包含递归 `rm`。
 */
export function hasRecursiveRmCommand(command: string, depth = 0): boolean {
  if (typeof command !== 'string' || command.trim().length === 0) return false;
  const execStripped = stripSafeShellHeredocs(command, EXECUTABLE_HEREDOC_BINS);
  if (execStripped.trim().length === 0) return false;

  if (depth < MAX_DANGEROUS_UNWRAP_DEPTH) {
    for (const sub of extractCommandSubstitutions(execStripped)) {
      if (hasRecursiveRmCommand(sub, depth + 1)) return true;
    }
  }

  for (const stmt of splitShellStatements(execStripped)) {
    for (const seg of splitShellPipeSegments(stmt)) {
      const rawTokens = tokenizeShellSegment(seg);
      const { cleanTokens } = extractShellRedirections(rawTokens);
      const tokens = stripLeadingShellControlTokens(cleanTokens);
      if (tokens.length === 0) continue;

      if (depth < MAX_DANGEROUS_UNWRAP_DEPTH) {
        for (const nested of extractNestedShellCommands(tokens)) {
          if (hasRecursiveRmCommand(nested, depth + 1)) return true;
        }
      }

      const unwrapped = unwrapCommandPrefix(tokens);
      const inner = unwrapped.innerTokens;
      if (inner.length === 0) continue;
      const bin = shellCommandBasename(inner[0]!.text);
      if (bin === 'rm' && rmTokensAreRecursive(inner.slice(1))) {
        return true;
      }
      if (bin === 'trap' && depth < MAX_DANGEROUS_UNWRAP_DEPTH) {
        let actionIdx = 1;
        if (inner[actionIdx]?.text === '--') actionIdx += 1;
        const action = inner[actionIdx]?.text;
        if (action !== undefined && action.trim().length > 0 && action !== '-') {
          if (hasRecursiveRmCommand(action, depth + 1)) return true;
        }
      }
    }
  }

  // 检查非 shell 可执行 heredoc 正文（如 `python3 <<EOF\nos.system("rm -rf /")\nEOF`）
  const shellStripped = stripSafeShellHeredocs(command, SHELL_WRAPPER_BINS);
  if (execStripped !== shellStripped) {
    const execLines = execStripped.split('\n');
    const shellLines = shellStripped.split('\n');
    const extraLines: string[] = [];
    for (let i = 0; i < execLines.length; i += 1) {
      if (execLines[i] !== shellLines[i]) {
        extraLines.push(execLines[i]!);
      }
    }
    if (extraLines.length > 0 && RECURSIVE_RM_PATTERN.test(extraLines.join('\n'))) {
      return true;
    }
  }

  return false;
}

/**
 * 基于可执行扫描面（剥离安全 heredoc / 注释 / 非执行引号文本）检测非 `rm` 类高危命令。
 */
export function hasNonRmDangerousCommand(command: string, depth = 0): boolean {
  if (typeof command !== 'string' || command.trim().length === 0) return false;
  const execStripped = stripSafeShellHeredocs(command, EXECUTABLE_HEREDOC_BINS);
  if (execStripped.trim().length === 0) return false;

  if (depth < MAX_DANGEROUS_UNWRAP_DEPTH) {
    for (const sub of extractCommandSubstitutions(execStripped)) {
      if (hasNonRmDangerousCommand(sub, depth + 1)) return true;
    }
  }

  for (const stmt of splitShellStatements(execStripped)) {
    for (const seg of splitShellPipeSegments(stmt)) {
      const rawTokens = tokenizeShellSegment(seg);
      const { cleanTokens } = extractShellRedirections(rawTokens);
      const tokens = stripLeadingShellControlTokens(cleanTokens);
      if (tokens.length === 0) continue;

      if (depth < MAX_DANGEROUS_UNWRAP_DEPTH) {
        for (const nested of extractNestedShellCommands(tokens)) {
          if (hasNonRmDangerousCommand(nested, depth + 1)) return true;
        }
      }

      const unwrapped = unwrapCommandPrefix(tokens);
      if (isDangerousNonRmInnerCommand(unwrapped.innerTokens, unwrapped.privileged, depth)) {
        return true;
      }
    }
  }

  // 检查非 shell 可执行 heredoc 正文是否包含非 rm 高危命令
  const shellStripped = stripSafeShellHeredocs(command, SHELL_WRAPPER_BINS);
  if (execStripped !== shellStripped) {
    const execLines = execStripped.split('\n');
    const shellLines = shellStripped.split('\n');
    const extraLines: string[] = [];
    for (let i = 0; i < execLines.length; i += 1) {
      if (execLines[i] !== shellLines[i]) {
        extraLines.push(execLines[i]!);
      }
    }
    if (extraLines.length > 0) {
      const extraBody = extraLines.join('\n');
      if (NON_RM_DANGEROUS_PATTERNS.some((pattern) => pattern.test(extraBody))) {
        return true;
      }
    }
  }

  return isBulkDestructiveGitRestore(command);
}

/** 工作区内可随时重建的构建产物、缓存、依赖与临时子目录白名单。 */
export const SAFE_BUILD_CACHE_DIRS: ReadonlySet<string> = new Set([
  'dist',
  'build',
  '.build',
  'target',
  'out',
  'coverage',
  'node_modules',
  '.next',
  '.nuxt',
  '.vite',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.gradle',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '__pycache__',
  'DerivedData',
  'tmp',
  '.tmp',
  'temp',
  '.temp',
]);

/** macOS / Unix 中虽带扩展名但实际为目录（Bundle/包）的后缀，不按单文件放行。 */
const DIRECTORY_BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'app',
  'xcodeproj',
  'xcworkspace',
  'bundle',
  'framework',
  'kext',
  'plugin',
  'pkg',
  'dmg',
  'd',
  'git',
  'appex',
  'xcarchive',
  'xctemplate',
]);

/** 即使看起来像单个普通文件也绝不静默放行的敏感/数据库文件后缀。 */
const SENSITIVE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'pem',
  'key',
  'p12',
  'pfx',
  'jks',
  'keystore',
  'cer',
  'crt',
  'der',
  'db',
  'sqlite',
  'sqlite3',
  'sql',
  'kdbx',
]);

const SENSITIVE_FILE_NAME_RE =
  /(?:^|[._-])(?:secret|credential|password|passwd|private|id_rsa|id_ed25519|id_ecdsa|kubeconfig)(?:$|[._-])/iu;

const SHELL_CONTROL_PREFIXES: ReadonlySet<string> = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'time',
  '!',
  '{',
  '}',
]);

const SYSTEM_TOP_LEVEL_DIRS: ReadonlySet<string> = new Set([
  'etc',
  'usr',
  'var',
  'opt',
  'bin',
  'sbin',
  'lib',
  'lib64',
  'System',
  'Library',
  'Applications',
  'Users',
  'home',
  'root',
  'boot',
  'dev',
  'proc',
  'sys',
  'Volumes',
  'private',
  'cores',
]);

interface TextPiece {
  readonly kind: 'text';
  readonly text: string;
  readonly singleQuoted: boolean;
}

interface CmdSubPiece {
  readonly kind: 'cmdsub';
  readonly inner: string;
}

type TokenPiece = TextPiece | CmdSubPiece;

interface ShellToken {
  readonly pieces: readonly TokenPiece[];
  readonly plainText: string;
  readonly quoted: boolean;
  readonly hasCommandSub: boolean;
  readonly hasUnsafeBraceExpansion: boolean;
}

type SegmentJoinOp = 'none' | 'seq' | 'and' | 'or' | 'pipe';

interface ShellSegment {
  readonly kind: 'command' | 'subshell_push' | 'subshell_pop';
  readonly raw: string;
  readonly tokens: readonly ShellToken[];
  readonly prevJoinOp: SegmentJoinOp;
}

/**
 * 扫描从 `startIdx` 开始的 `$(...)` 命令替换，返回匹配的 `)` 下标；未闭合返回 `-1`。
 * 遵循 POSIX 规则：内部的单引号、双引号（及嵌套 `$(...)`）、反斜杠均在独立上下文内配对。
 */
function scanDollarCommandSub(input: string, startIdx: number): number {
  let i = startIdx + 2; // 跳过 "$("
  let depth = 1;
  let quote: 'none' | 'single' | 'double' = 'none';
  let escaped = false;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (quote === 'single') {
      if (ch === "'") {
        quote = 'none';
      }
      i += 1;
      continue;
    }

    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }

    if (quote === 'double') {
      if (ch === '"') {
        quote = 'none';
        i += 1;
        continue;
      }
      if (ch === '$' && next === '(') {
        const nestedEnd = scanDollarCommandSub(input, i);
        if (nestedEnd < 0) return -1;
        i = nestedEnd + 1;
        continue;
      }
      if (ch === '`') {
        const btEnd = scanBacktickCommandSub(input, i);
        if (btEnd < 0) return -1;
        i = btEnd + 1;
        continue;
      }
      i += 1;
      continue;
    }

    // quote === 'none' inside $(...)
    if (ch === "'") {
      quote = 'single';
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = 'double';
      i += 1;
      continue;
    }
    if (ch === '$' && next === '(') {
      const nestedEnd = scanDollarCommandSub(input, i);
      if (nestedEnd < 0) return -1;
      i = nestedEnd + 1;
      continue;
    }
    if (ch === '`') {
      const btEnd = scanBacktickCommandSub(input, i);
      if (btEnd < 0) return -1;
      i = btEnd + 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return -1;
}

/** 扫描反引号命令替换 `` `...` ``，返回闭合反引号下标；未闭合返回 `-1`。 */
function scanBacktickCommandSub(input: string, startIdx: number): number {
  let i = startIdx + 1;
  let escaped = false;
  while (i < input.length) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === '`') {
      return i;
    }
    i += 1;
  }
  return -1;
}

function splitShellSegments(command: string): ShellSegment[] | undefined {
  const segments: ShellSegment[] = [];
  let tokens: ShellToken[] = [];
  let currentPieces: TokenPiece[] = [];
  let pieceBuf = '';
  let pieceSingleQuoted = false;
  let tokenQuoted = false;
  let tokenHasCommandSub = false;
  let tokenHasUnsafeBrace = false;
  let inToken = false;
  let segStart = 0;
  let subshellDepth = 0;
  let pendingJoinOp: SegmentJoinOp = 'none';

  let quote: 'none' | 'single' | 'double' = 'none';
  let escaped = false;

  const flushPiece = (): void => {
    if (pieceBuf.length > 0) {
      currentPieces.push({ kind: 'text', text: pieceBuf, singleQuoted: pieceSingleQuoted });
      pieceBuf = '';
    }
  };

  const flushToken = (): void => {
    flushPiece();
    if (!inToken) return;
    const plainText = currentPieces
      .map((p) => (p.kind === 'text' ? p.text : `$(${p.inner})`))
      .join('');
    tokens.push({
      pieces: currentPieces,
      plainText,
      quoted: tokenQuoted,
      hasCommandSub: tokenHasCommandSub,
      hasUnsafeBraceExpansion: tokenHasUnsafeBrace,
    });
    currentPieces = [];
    pieceSingleQuoted = false;
    tokenQuoted = false;
    tokenHasCommandSub = false;
    tokenHasUnsafeBrace = false;
    inToken = false;
  };

  const flushSegment = (endIdx: number, nextJoinOp: SegmentJoinOp = 'seq'): void => {
    flushToken();
    const raw = command.slice(segStart, endIdx).trim();
    if (tokens.length > 0 || raw.length > 0) {
      segments.push({ kind: 'command', raw, tokens, prevJoinOp: pendingJoinOp });
    }
    tokens = [];
    pendingJoinOp = nextJoinOp;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === 'single') {
      if (ch === "'") {
        flushPiece();
        quote = 'none';
        pieceSingleQuoted = false;
      } else {
        pieceBuf += ch;
      }
      continue;
    }

    if (escaped) {
      pieceBuf += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      inToken = true;
      escaped = true;
      continue;
    }

    if (quote === 'double') {
      if (ch === '"') {
        flushPiece();
        quote = 'none';
      } else if (ch === '$' && next === '(') {
        const endIdx = scanDollarCommandSub(command, i);
        if (endIdx < 0) return undefined;
        flushPiece();
        tokenHasCommandSub = true;
        currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 2, endIdx) });
        i = endIdx;
      } else if (ch === '`') {
        const endIdx = scanBacktickCommandSub(command, i);
        if (endIdx < 0) return undefined;
        flushPiece();
        tokenHasCommandSub = true;
        currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 1, endIdx) });
        i = endIdx;
      } else {
        pieceBuf += ch;
      }
      continue;
    }

    // quote === 'none'
    if (ch === '#' && !inToken) {
      // 跳过行首或词边界后的行内注释直到换行（修复 `rm -rf /tmp/foo # cleanup`）
      const nlIdx = command.indexOf('\n', i);
      if (nlIdx < 0) {
        flushSegment(i, 'seq');
        segStart = command.length;
        break;
      }
      flushSegment(i, 'seq');
      i = nlIdx;
      segStart = nlIdx + 1;
      continue;
    }

    if (ch === "'") {
      inToken = true;
      tokenQuoted = true;
      flushPiece();
      quote = 'single';
      pieceSingleQuoted = true;
      continue;
    }
    if (ch === '"') {
      inToken = true;
      tokenQuoted = true;
      flushPiece();
      quote = 'double';
      pieceSingleQuoted = false;
      continue;
    }
    if (ch === '$' && next === '(') {
      const endIdx = scanDollarCommandSub(command, i);
      if (endIdx < 0) return undefined;
      inToken = true;
      flushPiece();
      tokenHasCommandSub = true;
      currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 2, endIdx) });
      i = endIdx;
      continue;
    }
    if (ch === '`') {
      const endIdx = scanBacktickCommandSub(command, i);
      if (endIdx < 0) return undefined;
      inToken = true;
      flushPiece();
      tokenHasCommandSub = true;
      currentPieces.push({ kind: 'cmdsub', inner: command.slice(i + 1, endIdx) });
      i = endIdx;
      continue;
    }

    if (ch === '(') {
      flushSegment(i, pendingJoinOp);
      subshellDepth += 1;
      segments.push({ kind: 'subshell_push', raw: '(', tokens: [], prevJoinOp: pendingJoinOp });
      pendingJoinOp = 'none';
      segStart = i + 1;
      continue;
    }
    if (ch === ')') {
      if (subshellDepth <= 0) {
        return undefined;
      }
      flushSegment(i, 'seq');
      subshellDepth -= 1;
      segments.push({ kind: 'subshell_pop', raw: ')', tokens: [], prevJoinOp: 'none' });
      segStart = i + 1;
      continue;
    }

    if (ch === '&' && next === '&') {
      flushSegment(i, 'and');
      i += 1;
      segStart = i + 1;
      continue;
    }
    if (ch === '|' && next === '|') {
      flushSegment(i, 'or');
      i += 1;
      segStart = i + 1;
      continue;
    }
    if (ch === '|' && next !== '|') {
      flushSegment(i, 'pipe');
      segStart = i + 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      flushSegment(i, 'seq');
      segStart = i + 1;
      continue;
    }
    if (ch === '&' && next !== '>' && (i === 0 || command[i - 1] !== '>')) {
      flushSegment(i, 'seq');
      segStart = i + 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    if (ch === '{') {
      // 允许 ${VAR}，拒绝未加引号的 brace expansion（如 /tmp/{a,b}）
      if (i === 0 || command[i - 1] !== '$') {
        const closeBrace = command.indexOf('}', i + 1);
        if (closeBrace > i && command.slice(i + 1, closeBrace).includes(',')) {
          tokenHasUnsafeBrace = true;
        }
      }
    }

    inToken = true;
    pieceSingleQuoted = false;
    pieceBuf += ch;
  }

  if (quote !== 'none' || escaped || subshellDepth !== 0) {
    return undefined;
  }
  flushSegment(command.length);
  return segments;
}

function isStandaloneRedirectionOp(text: string): boolean {
  return /^(?:\d*(?:>>?|<<?)|&>>?)$/u.test(text);
}

function isAttachedRedirection(text: string): boolean {
  return /^(?:\d*(?:>>?|<<?)|&>>?).+$/u.test(text);
}

function stripRedirectionTokens(tokens: readonly ShellToken[]): ShellToken[] {
  const out: ShellToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!token.quoted) {
      if (isStandaloneRedirectionOp(token.plainText)) {
        i += 1;
        continue;
      }
      if (isAttachedRedirection(token.plainText)) {
        continue;
      }
    }
    out.push(token);
  }
  return out;
}

function posixDirname(resolvedPath: string): string | undefined {
  if (resolvedPath.length === 0 || resolvedPath.includes('\0') || resolvedPath.includes('\n')) {
    return undefined;
  }
  // 禁止通过 dirname 携带或消除 `..` 路径穿越段
  if (resolvedPath.split('/').some((seg) => seg === '..')) {
    return undefined;
  }
  const stripped = resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/u, '') : resolvedPath;
  // 禁止 `dirname "$(mktemp -d)"` 逃逸到 $TMPDIR 根目录
  if (stripped === SAFE_MKTEMP_SENTINEL) {
    return SAFE_TMPDIR_SENTINEL;
  }
  if (stripped === SAFE_TMPDIR_SENTINEL) {
    return '/';
  }
  if (stripped === '/') {
    return '/';
  }
  const lastSlash = stripped.lastIndexOf('/');
  if (lastSlash < 0) {
    return '.';
  }
  if (lastSlash === 0) {
    return '/';
  }
  return stripped.slice(0, lastSlash);
}

function isSafeTempRootOrSubdir(resolved: string): boolean {
  if (
    resolved === '/tmp' ||
    resolved === '/tmp/' ||
    resolved === '/private/tmp' ||
    resolved === '/private/tmp/' ||
    resolved === '/var/tmp' ||
    resolved === '/var/tmp/' ||
    resolved === '/private/var/tmp' ||
    resolved === '/private/var/tmp/' ||
    resolved === SAFE_TMPDIR_SENTINEL ||
    resolved === `${SAFE_TMPDIR_SENTINEL}/`
  ) {
    return true;
  }
  return isSafeExpandedTempPath(resolved);
}

/**
 * 静态求值安全的命令替换：仅支持 `mktemp`（且产出必在临时目录）和 `dirname <path>`。
 * 其余一切命令替换返回 `undefined`（fail-closed）。
 */
function evaluateSafeCommandSub(
  inner: string,
  envVars: ReadonlyMap<string, string>,
  depth = 0,
): string | undefined {
  if (depth > 3) return undefined;
  const trimmed = inner.trim();
  if (trimmed.length === 0) return undefined;

  const segments = splitShellSegments(trimmed);
  if (segments === undefined || segments.length !== 1 || segments[0]!.kind !== 'command') {
    return undefined;
  }
  const tokens = stripRedirectionTokens(segments[0]!.tokens);
  if (tokens.length === 0) return undefined;

  const cmdToken = tokens[0]!;
  if (cmdToken.hasCommandSub || cmdToken.hasUnsafeBraceExpansion) return undefined;
  const cmdName = expandPieces(cmdToken.pieces, envVars, depth + 1) ?? cmdToken.plainText;
  const cmdBase = cmdName.split('/').pop() ?? cmdName;

  // 1) `mktemp` / `mktemp -d` / `mktemp -d -t prefix` / `mktemp -d /tmp/foo.XXXXXX`
  if (cmdBase === 'mktemp') {
    let hasTFlag = false;
    let explicitDir: string | undefined;
    const positionals: string[] = [];

    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const val = resolveTokenValue(tok, envVars, depth + 1);
      if (val === undefined) return undefined;

      if (!tok.quoted && val === '--') {
        for (let j = i + 1; j < tokens.length; j += 1) {
          const p = resolveTokenValue(tokens[j]!, envVars, depth + 1);
          if (p === undefined) return undefined;
          positionals.push(p);
        }
        break;
      }

      if (!tok.quoted && val.startsWith('-') && val.length > 1) {
        if (val === '-d' || val === '-q' || val === '-u' || val === '--directory' || val === '--quiet' || val === '--dry-run') {
          continue;
        }
        if (val === '-t') {
          hasTFlag = true;
          // macOS BSD `mktemp -t prefix` 消费下一个参数作为前缀；若后无参数也允许
          if (i + 1 < tokens.length && !tokens[i + 1]!.plainText.startsWith('-')) {
            const prefix = resolveTokenValue(tokens[i + 1]!, envVars, depth + 1);
            if (prefix === undefined || prefix.includes('/') || prefix.includes('..')) {
              return undefined;
            }
            i += 1;
          }
          continue;
        }
        if (val === '-p' || val === '--tmpdir') {
          if (i + 1 >= tokens.length) return undefined;
          const dirVal = resolveTokenValue(tokens[i + 1]!, envVars, depth + 1);
          if (dirVal === undefined) return undefined;
          explicitDir = dirVal;
          i += 1;
          continue;
        }
        if (val.startsWith('--tmpdir=')) {
          explicitDir = val.slice('--tmpdir='.length);
          continue;
        }
        if (val.startsWith('--suffix=')) {
          const suf = val.slice('--suffix='.length);
          if (suf.includes('/') || suf.includes('..')) return undefined;
          continue;
        }
        if (val === '--suffix') {
          if (i + 1 >= tokens.length) return undefined;
          const suf = resolveTokenValue(tokens[i + 1]!, envVars, depth + 1);
          if (suf === undefined || suf.includes('/') || suf.includes('..')) return undefined;
          i += 1;
          continue;
        }
        // 组合短参数，例如 `-dt` / `-dq` / `-dtprefix`
        if (!val.startsWith('--') && /^-[dqu]+t?$/u.test(val)) {
          if (val.endsWith('t')) {
            hasTFlag = true;
            if (i + 1 < tokens.length && !tokens[i + 1]!.plainText.startsWith('-')) {
              const prefix = resolveTokenValue(tokens[i + 1]!, envVars, depth + 1);
              if (prefix === undefined || prefix.includes('/') || prefix.includes('..')) {
                return undefined;
              }
              i += 1;
            }
          }
          continue;
        }
        return undefined;
      }

      positionals.push(val);
    }

    if (explicitDir !== undefined && !isSafeTempRootOrSubdir(explicitDir)) {
      return undefined;
    }
    if (positionals.length > 1) {
      return undefined;
    }
    if (positionals.length === 1) {
      const tpl = positionals[0]!;
      if (tpl.includes('/')) {
        if (!isSafeExpandedTempPath(tpl)) {
          return undefined;
        }
        const tplDir = posixDirname(tpl);
        if (tplDir === undefined) {
          return undefined;
        }
        return `${tplDir}/${SAFE_MKTEMP_SENTINEL}`;
      } else {
        // 无 `/` 的模板名：仅在显式 `-t` 或 `-p <safe-tmp>` 时必定落在临时目录（否则 BSD mktemp 建在 cwd）
        if (!hasTFlag && explicitDir === undefined) {
          return undefined;
        }
        if (tpl === '.' || tpl === '..' || tpl.includes('..')) {
          return undefined;
        }
      }
    }
    if (explicitDir !== undefined) {
      return `${explicitDir.replace(/\/+$/u, '')}/${SAFE_MKTEMP_SENTINEL}`;
    }
    return `${SAFE_TMPDIR_SENTINEL}/${SAFE_MKTEMP_SENTINEL}`;
  }

  // 2) `dirname <single-path>`
  if (cmdBase === 'dirname') {
    let argIdx = 1;
    if (tokens[argIdx] && !tokens[argIdx]!.quoted && tokens[argIdx]!.plainText === '--') {
      argIdx += 1;
    }
    if (tokens.length - argIdx !== 1) {
      return undefined;
    }
    const targetVal = resolveTokenValue(tokens[argIdx]!, envVars, depth + 1);
    if (targetVal === undefined) return undefined;
    return posixDirname(targetVal);
  }

  return undefined;
}

function expandPieces(
  pieces: readonly TokenPiece[],
  envVars: ReadonlyMap<string, string>,
  depth = 0,
): string | undefined {
  let out = '';
  for (const piece of pieces) {
    if (piece.kind === 'cmdsub') {
      const evaluated = evaluateSafeCommandSub(piece.inner, envVars, depth);
      if (evaluated === undefined) {
        return undefined;
      }
      out += evaluated;
      continue;
    }

    if (piece.singleQuoted) {
      out += piece.text;
      continue;
    }

    let failed = false;
    const replaced = piece.text.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(%\/|%\/\*|:-?\/(?:private\/)?tmp\/?)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_match, braced: string | undefined, modifier: string | undefined, bare: string | undefined) => {
        const name = braced ?? bare ?? '';
        let val: string | undefined;
        if (envVars.has(name)) {
          const bound = envVars.get(name)!;
          if (bound === UNSAFE_VAR_SENTINEL) {
            failed = true;
            return '';
          }
          val = bound;
        } else if (name === 'TMPDIR') {
          val = SAFE_TMPDIR_SENTINEL;
        } else {
          failed = true;
          return '';
        }

        if (modifier === '%/') {
          return val.replace(/\/+$/u, '');
        }
        if (modifier === '%/*') {
          const dir = posixDirname(val);
          if (dir === undefined) {
            failed = true;
            return '';
          }
          return dir;
        }
        // `${TMPDIR:-/tmp}` / `${TMPDIR:-/tmp/}` / `${TMPDIR-/tmp}`
        if (modifier !== undefined && /^:-?\/(?:private\/)?tmp\/?$/u.test(modifier)) {
          return val.length > 0 ? val : SAFE_TMPDIR_SENTINEL;
        }
        return val;
      },
    );
    if (failed || replaced.includes('$')) {
      return undefined;
    }
    out += replaced;
  }
  return out;
}

function resolveTokenValue(
  token: ShellToken,
  envVars: ReadonlyMap<string, string>,
  depth = 0,
): string | undefined {
  if (token.hasUnsafeBraceExpansion) {
    return undefined;
  }
  return expandPieces(token.pieces, envVars, depth);
}

/** 判断展开后的路径是否严格位于隔离临时子目录内（`/tmp/x`、`/var/tmp/x`、`/var/folders/a/b/T/x`、`$TMPDIR/x`、`mktemp`）。 */
export function isSafeExpandedTempPath(resolved: string): boolean {
  if (
    resolved.length === 0 ||
    resolved.includes('\0') ||
    resolved.includes('\n') ||
    resolved.startsWith('~') ||
    resolved.includes('$')
  ) {
    return false;
  }

  // `mktemp` / `mktemp -d` 创建的唯一隔离路径本身及其安全子路径
  if (resolved === SAFE_MKTEMP_SENTINEL) {
    return true;
  }
  if (resolved.startsWith(`${SAFE_MKTEMP_SENTINEL}/`)) {
    const sub = resolved.slice(SAFE_MKTEMP_SENTINEL.length + 1).replace(/\/+$/u, '');
    if (sub.length === 0) return true;
    const segs = sub.split('/').filter((s) => s.length > 0);
    if (segs.some((s) => s === '.' || s === '..')) return false;
    return true;
  }

  let subPath: string | undefined;
  if (resolved.startsWith(`${SAFE_TMPDIR_SENTINEL}/`)) {
    subPath = resolved.slice(SAFE_TMPDIR_SENTINEL.length + 1);
  } else if (resolved.startsWith('/tmp/')) {
    subPath = resolved.slice('/tmp/'.length);
  } else if (resolved.startsWith('/private/tmp/')) {
    subPath = resolved.slice('/private/tmp/'.length);
  } else if (resolved.startsWith('/var/tmp/')) {
    subPath = resolved.slice('/var/tmp/'.length);
  } else if (resolved.startsWith('/private/var/tmp/')) {
    subPath = resolved.slice('/private/var/tmp/'.length);
  } else {
    // macOS `$TMPDIR` 实体路径：`/var/folders/<a1>/<a2>/T/<sub...>`
    const varFoldersMatch = /^\/(?:private\/)?var\/folders\/([^/]+)\/([^/]+)\/T\/(.+)$/u.exec(
      resolved,
    );
    if (varFoldersMatch && varFoldersMatch[1] !== '..' && varFoldersMatch[2] !== '..') {
      subPath = varFoldersMatch[3];
    }
  }

  if (subPath === undefined) {
    return false;
  }

  const trimmedSub = subPath.replace(/\/+$/u, '');
  if (trimmedSub.length === 0) {
    return false;
  }

  const segments = trimmedSub.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return false;
  }
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return false;
  }
  // 禁止 `/tmp/*`、`/tmp/?`、`/tmp/[...]` 等首段通配符误删整个临时根目录
  if (/[*?\[]/.test(segments[0]!)) {
    return false;
  }
  return true;
}

function normalizePosixClean(raw: string): string {
  const isAbs = raw.startsWith('/');
  const parts = raw.split('/').filter((p) => p.length > 0 && p !== '.');
  const stack: string[] = [];
  for (const p of parts) {
    if (p === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
    } else {
      stack.push(p);
    }
  }
  const joined = stack.join('/');
  return isAbs ? `/${joined}` : joined;
}

function isDangerousBaseCwd(cwdPath: string): boolean {
  const norm = normalizePosixClean(cwdPath);
  if (!norm.startsWith('/') || norm === '/') return true;
  const segs = norm.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return true;
  // `/etc`, `/usr`, `/Users`, `/tmp`, `/var`, `/System`, `/Library` 等系统顶级目录
  if (segs.length === 1) return true;
  if (
    segs[0] === 'etc' ||
    segs[0] === 'usr' ||
    segs[0] === 'System' ||
    segs[0] === 'Library' ||
    segs[0] === 'Applications' ||
    segs[0] === 'bin' ||
    segs[0] === 'sbin' ||
    segs[0] === 'boot'
  ) {
    return true;
  }
  // `/Users/<name>` 或 `/home/<name>` 家目录根本身
  if ((segs[0] === 'Users' || segs[0] === 'home') && segs.length === 2) {
    return true;
  }
  // `/Users/<name>/work` 等顶层个人目录不是具体项目根
  if (
    (segs[0] === 'Users' || segs[0] === 'home') &&
    segs.length === 3 &&
    /^(?:Desktop|Documents|Downloads|Library|Pictures|Movies|Music|\.ssh|\.gnupg|\.aws|\.kube|\.config|\.claude|\.codex|\.pi|\.gemini|\.agentpulse)$/iu.test(
      segs[2]!,
    )
  ) {
    return true;
  }
  return false;
}

function isLikelySingleRegularFile(relPath: string): boolean {
  if (/[*?\[]/.test(relPath)) return false;
  const segs = relPath.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return false;
  if (segs.some((s) => s === '.git' || s === '.' || s === '..')) return false;

  const base = segs[segs.length - 1]!;
  // 隐藏文件（`.env` / `.gitignore` / `.DS_Store` 等）不按普通单文件豁免
  if (base.startsWith('.')) return false;
  if (SENSITIVE_FILE_NAME_RE.test(base)) return false;

  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1);
  if (!/^[a-zA-Z][a-zA-Z0-9]{0,7}$/u.test(ext)) return false;

  const extLower = ext.toLowerCase();
  if (DIRECTORY_BUNDLE_EXTENSIONS.has(extLower) || SENSITIVE_FILE_EXTENSIONS.has(extLower)) {
    return false;
  }
  return true;
}

function isSafeBuildOrCacheRelPath(relPath: string): boolean {
  if (/[*?\[]/.test(relPath)) return false;
  const segs = relPath.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return false;
  if (segs.some((s) => s === '.git' || s === '.' || s === '..')) return false;
  // 1) 顶层构建/缓存/依赖目录（如 `dist`、`dist/assets`、`node_modules/@types/foo`、`__pycache__`）
  if (SAFE_BUILD_CACHE_DIRS.has(segs[0]!)) {
    return true;
  }
  // 2) 源码容器目录开头（如 `src/build`、`lib/dist`、`app/out`）绝不豁免
  if (SOURCE_CONTAINER_DIRS.has(segs[0]!)) {
    return false;
  }
  // 3) Monorepo 工作区前缀下的构建目录（如 `packages/<pkg>/dist`、`apps/<app>/.next`），
  //    绝不豁免 `apps/out/data` 或 `packages/foo/src/build`
  if (MONOREPO_CONTAINER_DIRS.has(segs[0]!)) {
    return (
      segs.length >= 3 &&
      !SOURCE_CONTAINER_DIRS.has(segs[1]!) &&
      SAFE_BUILD_CACHE_DIRS.has(segs[2]!)
    );
  }
  // 4) 单模块子目录下的构建目录（如 `macos/.build/debug`、`active-biz/target`）
  return segs.length >= 2 && SAFE_BUILD_CACHE_DIRS.has(segs[1]!);
}

/**
 * 判断单个已展开的递归 `rm` 目标是否属于「安全窄范围清理」（不需要弹高危确认）：
 * - 严格位于安全临时目录 / `mktemp` 隔离路径；
 * - 或在允许 workspace 清理模式下，严格位于工作区内的可重建构建/缓存/依赖目录或单个非敏感普通文件。
 *
 * 根目录、系统目录、家目录、整个工作区（`.` / `*` / `$PWD` / `cwd` 及其祖先）、`..` 越界、
 * `.git`、工作区外路径、源码/业务目录、通配符整扫一律返回 `false`（触发高危确认）。
 */
function isSafeRecursiveRmTarget(
  resolved: string,
  currentCwd: string | undefined,
  initialCwd: string | undefined,
  tempOnly: boolean,
  cwdExplicitlyChanged: boolean,
): boolean {
  if (
    resolved.length === 0 ||
    resolved.includes('\0') ||
    resolved.includes('\n') ||
    resolved.startsWith('~') ||
    resolved.includes('$')
  ) {
    return false;
  }

  // 1) 任何位置出现 `..` 段一律拒绝（防路径穿越）
  const rawSegs = resolved.split('/').filter((s) => s.length > 0);
  if (rawSegs.some((s) => s === '..')) {
    return false;
  }

  const cleanInitialCwd =
    initialCwd !== undefined && initialCwd.trim().length > 0
      ? normalizePosixClean(initialCwd.trim())
      : undefined;

  // 2) 安全临时路径直接放行（无需依赖 cwd）；若工作区本身建在 /tmp 或 /var/folders/.../T 下，
  //    严禁把“删工作区根/工作区源码目录的绝对路径”误当普通临时清理放行。
  if (isSafeExpandedTempPath(resolved)) {
    if (
      !tempOnly &&
      resolved.startsWith('/') &&
      cleanInitialCwd !== undefined &&
      !isDangerousBaseCwd(cleanInitialCwd)
    ) {
      const normResolved = normalizePosixClean(resolved);
      if (normResolved === cleanInitialCwd || cleanInitialCwd.startsWith(`${normResolved}/`)) {
        return false;
      }
      if (normResolved.startsWith(`${cleanInitialCwd}/`)) {
        const innerRel = normResolved.slice(cleanInitialCwd.length + 1);
        return isSafeBuildOrCacheRelPath(innerRel) || isLikelySingleRegularFile(innerRel);
      }
    }
    return true;
  }

  // 若处于纯 `/tmp` 模式（供 `isSafeTempCleanupCommand` 保持历史契约），非临时路径一律返回 false
  if (tempOnly) {
    return false;
  }

  // 3) 拒绝根/当前目录/全局通配/隐藏版本库
  const trimmed = resolved.replace(/\/+$/u, '');
  if (
    trimmed.length === 0 ||
    trimmed === '/' ||
    trimmed === '.' ||
    trimmed === './' ||
    trimmed === '*' ||
    trimmed === '.*' ||
    trimmed === './*' ||
    trimmed === './.*'
  ) {
    return false;
  }
  if (rawSegs.some((s) => s === '.git')) {
    return false;
  }

  // 仅当命令显式 `cd` 切入了工作区之外的临时目录（如 `cd /tmp && rm -rf scratch`）时，
  // 才把相对路径拼接后的结果按安全临时目录放行；避免工作区本身位于 `/var/folders/.../T/...` 时漏拦 `rm -rf ./src`。
  if (cwdExplicitlyChanged && !resolved.startsWith('/') && currentCwd !== undefined) {
    const joined = `${currentCwd.replace(/\/+$/u, '')}/${resolved.replace(/^(?:\.\/)+/u, '')}`;
    if (isSafeExpandedTempPath(joined)) {
      const insideInitialWorkspace =
        joined.startsWith('/') &&
        cleanInitialCwd !== undefined &&
        !isDangerousBaseCwd(cleanInitialCwd) &&
        (normalizePosixClean(joined) === cleanInitialCwd ||
          normalizePosixClean(joined).startsWith(`${cleanInitialCwd}/`));
      if (!insideInitialWorkspace) {
        return true;
      }
    }
  }

  const cleanCurrentCwd =
    currentCwd !== undefined && currentCwd.trim().length > 0
      ? normalizePosixClean(currentCwd.trim())
      : undefined;

  // 4) 解析相对工作区路径 `relPath`
  let relPath: string | undefined;

  if (resolved.startsWith('/')) {
    // 绝对路径：必须已知有效工作区根，且严格位于该工作区内（不可等于工作区根或其祖先）
    if (cleanInitialCwd === undefined || isDangerousBaseCwd(cleanInitialCwd)) {
      return false;
    }
    const normTarget = normalizePosixClean(resolved);
    if (!normTarget.startsWith(`${cleanInitialCwd}/`)) {
      return false;
    }
    relPath = normTarget.slice(cleanInitialCwd.length + 1);
  } else {
    // 相对路径：若曾经 `cd` 到危险目录（如 `/`、`/etc`、`~`）或越出了 `initialCwd`，一律拒绝
    if (cleanCurrentCwd !== undefined) {
      if (isDangerousBaseCwd(cleanCurrentCwd)) {
        return false;
      }
      const normJoined = normalizePosixClean(`${cleanCurrentCwd}/${resolved}`);
      if (cleanInitialCwd !== undefined && !isDangerousBaseCwd(cleanInitialCwd)) {
        if (!normJoined.startsWith(`${cleanInitialCwd}/`)) {
          return false;
        }
        relPath = normJoined.slice(cleanInitialCwd.length + 1);
      } else {
        // 无 initialCwd，但 cd 到了具体项目目录（非系统/家目录根）
        if (!normJoined.startsWith(`${cleanCurrentCwd}/`)) {
          return false;
        }
        relPath = normJoined.slice(cleanCurrentCwd.length + 1);
      }
    } else {
      // 无 cd、纯相对路径
      const cleanedRel = resolved.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
      if (cleanedRel.length === 0 || cleanedRel === '.') {
        return false;
      }
      const firstSeg = cleanedRel.split('/')[0] ?? '';
      if (SYSTEM_TOP_LEVEL_DIRS.has(firstSeg) && resolved.startsWith('/')) {
        return false;
      }
      relPath = cleanedRel;
    }
  }

  if (relPath === undefined || relPath.length === 0 || relPath === '.') {
    return false;
  }

  return isSafeBuildOrCacheRelPath(relPath) || isLikelySingleRegularFile(relPath);
}

function parseAssignmentToken(
  token: ShellToken,
  envVars: ReadonlyMap<string, string>,
): { readonly name: string; readonly value: string } | undefined {
  if (token.pieces.length === 0) return undefined;
  const first = token.pieces[0]!;
  if (first.kind !== 'text' || first.singleQuoted) return undefined;
  const eqIdx = first.text.indexOf('=');
  if (eqIdx <= 0) return undefined;
  const name = first.text.slice(0, eqIdx);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return undefined;

  if (token.hasUnsafeBraceExpansion) {
    return { name, value: UNSAFE_VAR_SENTINEL };
  }
  const valuePieces: TokenPiece[] = [
    ...(eqIdx + 1 < first.text.length
      ? [{ kind: 'text' as const, text: first.text.slice(eqIdx + 1), singleQuoted: false }]
      : []),
    ...token.pieces.slice(1),
  ];
  const expanded = expandPieces(valuePieces, envVars);
  return { name, value: expanded ?? UNSAFE_VAR_SENTINEL };
}

/**
 * 使用 quote-aware `stripSafeShellHeredocs` 剥离数据型 / 非 shell heredoc 正文，
 * 避免 `echo "<<EOF"` 误判为未闭合 heredoc、也避免 `python3 - "$T" <<'EOF'` 内引号干扰 shell 分词。
 * 若 shell 解释器或可执行 heredoc 正文内含递归 `rm` / 高危命令，一律 fail-closed 返回 `undefined`。
 */
function stripSafeHeredocBodies(command: string): string | undefined {
  if (!command.includes('<<')) {
    return command;
  }
  const execStripped = stripSafeShellHeredocs(command, EXECUTABLE_HEREDOC_BINS);
  const shellStripped = stripSafeShellHeredocs(command, SHELL_WRAPPER_BINS);
  const dataStripped = stripSafeShellHeredocs(command, new Set());

  if (execStripped !== dataStripped) {
    const execLines = execStripped.split('\n');
    const dataLines = dataStripped.split('\n');
    const extraLines: string[] = [];
    for (let i = 0; i < execLines.length; i += 1) {
      if (execLines[i] !== dataLines[i]) {
        extraLines.push(execLines[i]!);
      }
    }
    if (extraLines.length > 0) {
      const extraBody = extraLines.join('\n');
      if (
        RECURSIVE_RM_PATTERN.test(extraBody) ||
        NON_RM_DANGEROUS_PATTERNS.some((pattern) => pattern.test(extraBody)) ||
        isBulkDestructiveGitRestore(extraBody)
      ) {
        return undefined;
      }
    }
  }
  return shellStripped;
}

interface EvalScope {
  readonly envVars: Map<string, string>;
  readonly conditionalVars: Set<string>;
  readonly maybeUnsetVars: Set<string>;
  conditionalCd: boolean;
  branchDepth: number;
  currentCwd: string | undefined;
  cwdExplicitlyChanged: boolean;
}

const BARE_VAR_OR_DIRNAME_TARGET_RE =
  /^(?:"?(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})"?|"?\$\(\s*dirname\s+(?:--\s+)?"?(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})"?\s*\)"?)$/u;

function targetReferencesMaybeUnsetUnsafeForm(
  target: ShellToken,
  maybeUnsetVars: ReadonlySet<string>,
): boolean {
  if (maybeUnsetVars.size === 0) return false;
  const surface = target.plainText.trim();
  let referenced = false;
  for (const name of maybeUnsetVars) {
    const varRe = new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, 'u');
    if (varRe.test(surface)) {
      referenced = true;
      break;
    }
  }
  if (!referenced) return false;
  // Bare `$V` (`rm -rf ""` -> no-op) and bare `$(dirname "$V")` (`rm -rf "."` -> POSIX rm refuses)
  // are safe even if `&&` short-circuited; any prefix/suffix (e.g. `"$V"/*` -> `/*` or `"$V/sub"` -> `/sub`)
  // could expand into root deletion and must be blocked.
  return !BARE_VAR_OR_DIRNAME_TARGET_RE.test(surface);
}

function taintConditionalState(scope: EvalScope): void {
  for (const varName of scope.conditionalVars) {
    scope.envVars.set(varName, UNSAFE_VAR_SENTINEL);
  }
  scope.conditionalVars.clear();
  if (scope.conditionalCd) {
    scope.currentCwd = '/';
    scope.conditionalCd = false;
  }
}

function evaluateRecursiveRmSegments(
  command: string,
  initialCwd: string | undefined,
  tempOnly: boolean,
  inheritedEnv?: ReadonlyMap<string, string>,
  inheritedCwd?: string,
  depth = 0,
  inheritedCwdChanged = false,
): { readonly ok: boolean; readonly foundRecursiveRm: boolean } {
  if (depth > 2) return { ok: false, foundRecursiveRm: false };
  const trimmed = command.trim();
  if (trimmed.length === 0) return { ok: false, foundRecursiveRm: false };
  if (hasNonRmDangerousCommand(trimmed)) {
    return { ok: false, foundRecursiveRm: false };
  }
  if (!hasRecursiveRmCommand(trimmed)) {
    return { ok: false, foundRecursiveRm: false };
  }

  const sanitized = stripSafeHeredocBodies(trimmed);
  if (sanitized === undefined) {
    return { ok: false, foundRecursiveRm: false };
  }
  const segments = splitShellSegments(sanitized);
  if (segments === undefined || segments.length === 0) {
    return { ok: false, foundRecursiveRm: false };
  }

  const scopeStack: EvalScope[] = [
    {
      envVars: new Map<string, string>(inheritedEnv),
      conditionalVars: new Set<string>(),
      maybeUnsetVars: new Set<string>(),
      conditionalCd: false,
      branchDepth: 0,
      currentCwd: inheritedCwd ?? initialCwd,
      cwdExplicitlyChanged: inheritedCwdChanged,
    },
  ];
  let foundRecursiveRm = false;

  for (const segment of segments) {
    const scope = scopeStack[scopeStack.length - 1]!;

    if (segment.kind === 'subshell_push') {
      if (segment.prevJoinOp === 'seq' || segment.prevJoinOp === 'none' || segment.prevJoinOp === 'or') {
        taintConditionalState(scope);
      }
      scopeStack.push({
        envVars: new Map<string, string>(scope.envVars),
        conditionalVars: new Set<string>(),
        maybeUnsetVars: new Set<string>(scope.maybeUnsetVars),
        conditionalCd: false,
        branchDepth: scope.branchDepth,
        currentCwd: scope.currentCwd,
        cwdExplicitlyChanged: scope.cwdExplicitlyChanged,
      });
      continue;
    }
    if (segment.kind === 'subshell_pop') {
      if (scopeStack.length <= 1) {
        return { ok: false, foundRecursiveRm };
      }
      scopeStack.pop();
      continue;
    }

    // 离开 `&&` 链（遇 `;` / `\n` / `||`）时，把仅在条件分支里赋值的变量与 cd 全部污染为不安全
    if (segment.prevJoinOp === 'seq' || segment.prevJoinOp === 'or') {
      taintConditionalState(scope);
    }

    const tokens = stripRedirectionTokens(segment.tokens);
    if (tokens.length === 0) continue;

    let isConditionalAssignOrCd =
      scope.branchDepth > 0 || segment.prevJoinOp === 'and' || segment.prevJoinOp === 'or';

    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (!tok.quoted) {
        if (
          tok.plainText === 'if' ||
          tok.plainText === 'case' ||
          tok.plainText === 'for' ||
          tok.plainText === 'while' ||
          tok.plainText === 'until'
        ) {
          scope.branchDepth += 1;
          isConditionalAssignOrCd = true;
          idx += 1;
          continue;
        }
        if (tok.plainText === 'fi' || tok.plainText === 'esac' || tok.plainText === 'done') {
          if (scope.branchDepth > 0) scope.branchDepth -= 1;
          idx += 1;
          continue;
        }
        if (tok.plainText === 'then' || tok.plainText === 'elif' || tok.plainText === 'else') {
          isConditionalAssignOrCd = true;
          idx += 1;
          continue;
        }
        if (SHELL_CONTROL_PREFIXES.has(tok.plainText)) {
          idx += 1;
          continue;
        }
      }
      const assignment = parseAssignmentToken(tok, scope.envVars);
      if (assignment === undefined) break;
      if (scope.branchDepth > 0 || segment.prevJoinOp === 'or') {
        scope.envVars.set(assignment.name, UNSAFE_VAR_SENTINEL);
        scope.maybeUnsetVars.delete(assignment.name);
      } else if (segment.prevJoinOp === 'and') {
        const hadPriorValue = scope.envVars.has(assignment.name);
        scope.envVars.set(assignment.name, assignment.value);
        if (hadPriorValue) {
          scope.conditionalVars.add(assignment.name);
          scope.maybeUnsetVars.delete(assignment.name);
        } else {
          scope.maybeUnsetVars.add(assignment.name);
        }
      } else {
        scope.envVars.set(assignment.name, assignment.value);
        scope.conditionalVars.delete(assignment.name);
        scope.maybeUnsetVars.delete(assignment.name);
      }
      idx += 1;
    }

    if (idx >= tokens.length) {
      continue;
    }

    // 处理 `command rm ...` / `builtin ...`
    if (
      !tokens[idx]!.quoted &&
      (tokens[idx]!.plainText === 'command' || tokens[idx]!.plainText === 'builtin')
    ) {
      idx += 1;
      while (idx < tokens.length && !tokens[idx]!.quoted && tokens[idx]!.plainText === '-p') {
        idx += 1;
      }
      if (idx >= tokens.length) continue;
    }

    const cmdToken = tokens[idx]!;
    if (cmdToken.hasCommandSub) return { ok: false, foundRecursiveRm };
    const cmdName = resolveTokenValue(cmdToken, scope.envVars) ?? cmdToken.plainText;
    const cmdBase = cmdName.split('/').pop() ?? cmdName;

    if (cmdBase === 'export' || cmdBase === 'local' || cmdBase === 'readonly') {
      for (let j = idx + 1; j < tokens.length; j += 1) {
        const assignment = parseAssignmentToken(tokens[j]!, scope.envVars);
        if (assignment !== undefined) {
          if (scope.branchDepth > 0 || segment.prevJoinOp === 'or') {
            scope.envVars.set(assignment.name, UNSAFE_VAR_SENTINEL);
            scope.maybeUnsetVars.delete(assignment.name);
          } else if (segment.prevJoinOp === 'and') {
            const hadPriorValue = scope.envVars.has(assignment.name);
            scope.envVars.set(assignment.name, assignment.value);
            if (hadPriorValue) {
              scope.conditionalVars.add(assignment.name);
              scope.maybeUnsetVars.delete(assignment.name);
            } else {
              scope.maybeUnsetVars.add(assignment.name);
            }
          } else {
            scope.envVars.set(assignment.name, assignment.value);
            scope.conditionalVars.delete(assignment.name);
            scope.maybeUnsetVars.delete(assignment.name);
          }
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokens[j]!.plainText)) {
          continue;
        } else if (!tokens[j]!.quoted && tokens[j]!.plainText.startsWith('-')) {
          continue;
        } else {
          return { ok: false, foundRecursiveRm };
        }
      }
      continue;
    }

    if (cmdBase === 'cd') {
      scope.cwdExplicitlyChanged = true;
      if (scope.branchDepth > 0 || segment.prevJoinOp === 'or') {
        scope.currentCwd = '/';
        continue;
      }
      let argIdx = idx + 1;
      while (
        argIdx < tokens.length &&
        !tokens[argIdx]!.quoted &&
        (tokens[argIdx]!.plainText === '-P' ||
          tokens[argIdx]!.plainText === '-L' ||
          tokens[argIdx]!.plainText === '--')
      ) {
        argIdx += 1;
      }
      if (argIdx >= tokens.length) {
        // 无参 `cd` 切回 $HOME（视为危险根）
        scope.currentCwd = '/';
      } else {
        const cdVal = resolveTokenValue(tokens[argIdx]!, scope.envVars);
        if (cdVal === undefined || cdVal === '-' || cdVal.startsWith('~')) {
          scope.currentCwd = '/';
        } else if (cdVal.startsWith('/') || cdVal.startsWith(SAFE_TMPDIR_SENTINEL) || cdVal.startsWith(SAFE_MKTEMP_SENTINEL)) {
          scope.currentCwd = cdVal;
        } else if (scope.currentCwd !== undefined && scope.currentCwd.startsWith('/')) {
          scope.currentCwd = normalizePosixClean(`${scope.currentCwd}/${cdVal}`);
        } else {
          scope.currentCwd = undefined;
        }
      }
      if (isConditionalAssignOrCd && segment.prevJoinOp === 'and') {
        scope.conditionalCd = true;
      } else {
        scope.conditionalCd = false;
      }
      continue;
    }

    // 处理 `trap 'rm -rf "$D"' EXIT` 常见临时清理回调
    if (cmdBase === 'trap' && idx + 1 < tokens.length) {
      let actionIdx = idx + 1;
      if (!tokens[actionIdx]!.quoted && tokens[actionIdx]!.plainText === '--') {
        actionIdx += 1;
      }
      const actionTok = tokens[actionIdx];
      if (actionTok !== undefined && hasRecursiveRmCommand(actionTok.plainText, depth + 1)) {
        const trapBody = actionTok.plainText;
        const trapResult = evaluateRecursiveRmSegments(
          trapBody,
          initialCwd,
          tempOnly,
          scope.envVars,
          scope.currentCwd,
          depth + 1,
          scope.cwdExplicitlyChanged,
        );
        if (!trapResult.ok || !trapResult.foundRecursiveRm) {
          return { ok: false, foundRecursiveRm };
        }
        foundRecursiveRm = true;
        continue;
      }
    }

    if (cmdBase !== 'rm') {
      if (hasRecursiveRmCommand(segment.raw, depth + 1)) {
        return { ok: false, foundRecursiveRm };
      }
      continue;
    }

    let isRecursive = false;
    let afterDoubleDash = false;
    const targets: ShellToken[] = [];

    for (let j = idx + 1; j < tokens.length; j += 1) {
      const arg = tokens[j]!;
      if (!afterDoubleDash && !arg.quoted && arg.plainText === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && !arg.quoted && arg.plainText.startsWith('-') && arg.plainText.length > 1) {
        if (arg.plainText === '--recursive') {
          isRecursive = true;
        } else if (!arg.plainText.startsWith('--') && /[rR]/.test(arg.plainText.slice(1))) {
          isRecursive = true;
        }
        continue;
      }
      targets.push(arg);
    }

    if (!isRecursive) {
      continue;
    }
    if (targets.length === 0) {
      return { ok: false, foundRecursiveRm };
    }

    foundRecursiveRm = true;
    for (const target of targets) {
      if (targetReferencesMaybeUnsetUnsafeForm(target, scope.maybeUnsetVars)) {
        return { ok: false, foundRecursiveRm };
      }
      const resolved = resolveTokenValue(target, scope.envVars);
      if (
        resolved === undefined ||
        !isSafeRecursiveRmTarget(
          resolved,
          scope.currentCwd,
          initialCwd,
          tempOnly,
          scope.cwdExplicitlyChanged,
        )
      ) {
        return { ok: false, foundRecursiveRm };
      }
    }
  }

  return { ok: foundRecursiveRm, foundRecursiveRm };
}

/**
 * 精准判定只含递归 `rm` 的安全临时目录清理命令（`/tmp/...`、`/var/tmp/...`、`/var/folders/.../T/...`、
 * `$TMPDIR/...`、`${TMPDIR:-/tmp}/...`、`mktemp -d` 及其安全 `dirname "$T"`）。
 */
export function isSafeTempCleanupCommand(command: string): boolean {
  if (typeof command !== 'string') return false;
  return evaluateRecursiveRmSegments(command, undefined, true).ok;
}

/**
 * 收紧版递归 `rm` 安全放行判定：
 * 仅当命令不含任何非 `rm` 高危模式、且其中全部递归 `rm` 目标均属于：
 * 1. 安全临时子目录 / `mktemp -d`（含 `dirname "$T"` 与 `trap` 清理）；
 * 2. 工作区内可重建构建/缓存/依赖目录（`dist` / `build` / `target` / `node_modules` / `.next` 等）；
 * 3. 工作区内单个普通非敏感文件（带常规文件扩展名）
 * 时返回 `true`（豁免内置高危命令弹窗）；否则返回 `false`（触发高危确认）。
 */
export function isSafeRecursiveRmCommand(command: string, cwd?: string): boolean {
  if (typeof command !== 'string') return false;
  return evaluateRecursiveRmSegments(command, cwd, false).ok;
}
