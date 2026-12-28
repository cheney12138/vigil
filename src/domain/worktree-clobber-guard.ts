/**
 * 纯领域并发工作区踩踏 & 敏感未跟踪文件保护护栏（零 Node I/O）。
 *
 * 覆盖两类高发多 Agent 协同事故：
 * 1. `git checkout -- <paths>` / `git restore <paths>`（非 `--staged`）覆盖同伴会话正在修改的文件；
 * 2. 盲目全量 `git add -A / --all / .` 在同伴并发改动时误暂存他人变更，或在工作区存在未跟踪
 *    `.env` / `*.key` / 私钥 / `credentials.json` 时误入暂存区。
 */

import { isEnvFilePath } from './secret-guard.js';

const EXECUTABLE_HEREDOC_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'eval',
  'source',
  '.',
  'ssh',
  'osascript',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
]);

const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'env',
  'command',
  'time',
  'nice',
  'nohup',
  'sudo',
  'timeout',
  'gtimeout',
]);

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
  '--config-env',
]);

const GIT_RESTORE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-s',
  '--source',
  '--conflict',
  '--recurse-submodules',
  '--pathspec-from-file',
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
]);

function commandBasename(token: string): string {
  const idx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return (idx >= 0 ? token.slice(idx + 1) : token).toLowerCase();
}

function normalizeRelPath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/')
    .replace(/\/+$/u, '');
}

function basenameOf(normPath: string): string {
  const idx = normPath.lastIndexOf('/');
  return idx >= 0 ? normPath.slice(idx + 1) : normPath;
}

function clipTarget(text: string, max = 140): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  return collapsed.length <= max ? collapsed : collapsed.slice(0, max);
}

function stripNonExecutableHeredocBodies(command: string): string {
  if (!command.includes('<<')) {
    return command;
  }
  const lines = command.split('\n');
  const outLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const heredocMatch = /<<(-?)\s*(?:\\([A-Za-z_][A-Za-z0-9_-]*)|(['"]?)([A-Za-z_][A-Za-z0-9_-]*)\3)/u.exec(line);
    if (heredocMatch === null) {
      outLines.push(line);
      i += 1;
      continue;
    }

    const allowTabIndent = heredocMatch[1] === '-';
    const isBackslashQuoted = heredocMatch[2] !== undefined;
    const quoteChar = isBackslashQuoted ? "'" : (heredocMatch[3] ?? '');
    const delimiter = heredocMatch[2] ?? heredocMatch[4]!;
    const headerBeforeHeredoc = line.slice(0, heredocMatch.index);
    const headerParts = headerBeforeHeredoc.split(/(?:&&|\|\||;|\|)/u);
    const lastPart = (headerParts[headerParts.length - 1] ?? '').trim();
    const headerTokens = stripRedirectionTokens(tokenizeWords(lastPart));
    let hIdx = 0;
    while (hIdx < headerTokens.length) {
      const tok = headerTokens[hIdx]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok)) {
        hIdx += 1;
        continue;
      }
      const base = commandBasename(tok);
      if (WRAPPER_COMMANDS.has(base)) {
        hIdx += 1;
        while (hIdx < headerTokens.length && headerTokens[hIdx]!.startsWith('-')) {
          hIdx += 1;
        }
        continue;
      }
      break;
    }
    const headerBin = hIdx < headerTokens.length ? commandBasename(headerTokens[hIdx]!) : '';
    const executesAsCode = EXECUTABLE_HEREDOC_BINS.has(headerBin);

    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = allowTabIndent ? lines[j]!.replace(/^\t+/u, '') : lines[j]!;
      if (candidate === delimiter) {
        endIdx = j;
        break;
      }
    }

    if (endIdx < 0 || executesAsCode) {
      outLines.push(line);
      i += 1;
      continue;
    }

    outLines.push(line);
    outLines.push(lines[endIdx]!);
    if (quoteChar !== "'") {
      const bodyText = lines.slice(i + 1, endIdx).join('\n');
      const subMatches = bodyText.matchAll(/\$\(([^)\n]+)\)|`([^`\n]+)`/gu);
      for (const m of subMatches) {
        const inner = (m[1] ?? m[2] ?? '').trim();
        if (inner.length > 0) {
          outLines.push(inner);
        }
      }
    }
    i = endIdx + 1;
  }

  return outLines.join('\n');
}

function splitShellStages(command: string): string[] {
  const sanitized = stripNonExecutableHeredocBodies(command);
  const stages: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sanitized.length; i += 1) {
    const ch = sanitized[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (
      ch === '#' &&
      (i === segStart || /^\s+$/u.test(sanitized.slice(segStart, i)) || (i > 0 && /\s/u.test(sanitized[i - 1]!)))
    ) {
      const seg = sanitized.slice(segStart, i).trim();
      if (seg.length > 0) stages.push(seg);
      let eol = i + 1;
      while (eol < sanitized.length && sanitized[eol] !== '\n') eol += 1;
      segStart = eol < sanitized.length ? eol + 1 : sanitized.length;
      i = eol;
      continue;
    }
    const next = sanitized[i + 1];
    if (ch === '\n' || ch === ';' || (ch === '|' && next !== '|')) {
      const seg = sanitized.slice(segStart, i).trim();
      if (seg.length > 0) stages.push(seg);
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      const seg = sanitized.slice(segStart, i).trim();
      if (seg.length > 0) stages.push(seg);
      i += 1;
      segStart = i + 1;
    }
  }
  const tail = sanitized.slice(segStart).trim();
  if (tail.length > 0) stages.push(tail);
  return stages;
}

function tokenizeWords(stage: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]!;
    if (escaped) {
      cur += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(cur);
  }
  return tokens;
}

function stripRedirectionTokens(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (/^(?:\d*(?:>>?|<<<?|<>)|&>>?)$/u.test(tok)) {
      i += 1;
      continue;
    }
    if (/^(?:\d*(?:>>?|<<<?|<>)|&>>?).+$/u.test(tok)) {
      continue;
    }
    out.push(tok);
  }
  return out;
}

function parseGitSubcommand(stage: string): {
  readonly subcommand: string;
  readonly subArgs: readonly string[];
  readonly gitCwdArg?: string;
} | undefined {
  const tokens = stripRedirectionTokens(tokenizeWords(stage));
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok)) {
      idx += 1;
      continue;
    }
    const base = commandBasename(tok);
    if (WRAPPER_COMMANDS.has(base)) {
      idx += 1;
      while (idx < tokens.length && (tokens[idx]!.startsWith('-') || (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tokens[idx]!)))) {
        idx += 1;
      }
      continue;
    }
    if (base !== 'git') {
      return undefined;
    }
    idx += 1;
    break;
  }

  if (idx >= tokens.length) {
    return undefined;
  }

  let gitCwdArg: string | undefined;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === '-C' && idx + 1 < tokens.length) {
      gitCwdArg = tokens[idx + 1];
      idx += 2;
      continue;
    }
    if (tok.startsWith('-C') && tok.length > 2) {
      gitCwdArg = tok.startsWith('-C=') ? tok.slice(3) : tok.slice(2);
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok) && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      idx += 1;
      continue;
    }
    return {
      subcommand: tok,
      subArgs: tokens.slice(idx + 1),
      ...(gitCwdArg !== undefined ? { gitCwdArg } : {}),
    };
  }

  return undefined;
}

/**
 * 精准识别全量盲目暂存命令：`git add -A` / `git add --all` / `git add .` / `git add ./` / `git add *`。
 * 排除 `-n` / `--dry-run`，支持 `git -C <dir> add ...` 及链式命令中的某个阶段。
 */
export function extractBlindGitAddCommand(command: string): {
  readonly matched: true;
  readonly stage: string;
  readonly gitCwdArg?: string;
} | undefined {
  if (command.trim().length === 0) {
    return undefined;
  }
  const stages = splitShellStages(command);
  for (const stage of stages) {
    const parsed = parseGitSubcommand(stage);
    if (parsed === undefined || parsed.subcommand !== 'add') {
      continue;
    }

    let isDryRun = false;
    let hasAllFlag = false;
    let afterDoubleDash = false;
    const pathspecs: string[] = [];

    for (const arg of parsed.subArgs) {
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
          (!arg.startsWith('--') && arg.includes('A'))
        ) {
          hasAllFlag = true;
        }
        continue;
      }
      pathspecs.push(arg);
    }

    if (isDryRun) {
      continue;
    }

    const hasWildcardPath = pathspecs.some((p) => p === '.' || p === './' || p === '*' || p === './*');
    if (hasWildcardPath || (hasAllFlag && pathspecs.length === 0)) {
      return {
        matched: true,
        stage,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      };
    }
  }

  return undefined;
}

/**
 * 精准识别破坏性工作区还原路径：`git checkout -- <paths...>` 与 `git restore <paths...>`（排除 `--staged` / `-S`）。
 */
export function extractGitWorktreeRestorePaths(command: string): {
  readonly kind: 'checkout' | 'restore';
  readonly paths: readonly string[];
  readonly isWildcard: boolean;
  readonly gitCwdArg?: string;
} | undefined {
  if (command.trim().length === 0) {
    return undefined;
  }
  const stages = splitShellStages(command);
  for (const stage of stages) {
    const parsed = parseGitSubcommand(stage);
    if (parsed === undefined) {
      continue;
    }

    if (parsed.subcommand === 'checkout') {
      const ddIdx = parsed.subArgs.indexOf('--');
      if (ddIdx < 0) {
        continue;
      }
      const paths = parsed.subArgs.slice(ddIdx + 1).filter((p) => p.length > 0);
      if (paths.length === 0) {
        continue;
      }
      const isWildcard = paths.some((p) => p === '.' || p === './' || p === '*' || p.includes('*'));
      return {
        kind: 'checkout',
        paths,
        isWildcard,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      };
    }

    if (parsed.subcommand === 'restore') {
      let hasStaged = false;
      let hasWorktree = false;
      let afterDoubleDash = false;
      const paths: string[] = [];

      for (let i = 0; i < parsed.subArgs.length; i += 1) {
        const arg = parsed.subArgs[i]!;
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
      const isWildcard = paths.some((p) => p === '.' || p === './' || p === '*' || p.includes('*'));
      return {
        kind: 'restore',
        paths,
        isWildcard,
        ...(parsed.gitCwdArg !== undefined ? { gitCwdArg: parsed.gitCwdArg } : {}),
      };
    }
  }

  return undefined;
}

/**
 * 判断未跟踪相对路径是否属于高危敏感文件（`.env` / `.env.*`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa`、`id_ed25519`、`credentials.json`），
 * 排除 `.env.example` / `.env.sample` / `.env.template`。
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

function pathsOverlap(
  restorePath: string,
  peerFile: string,
  gitCwdArg: string | undefined,
): boolean {
  const normPeer = normalizeRelPath(peerFile);
  const normRestore = normalizeRelPath(restorePath);
  if (normPeer.length === 0 || normRestore.length === 0) {
    return false;
  }

  let candidates: string[] = [normRestore];
  if (gitCwdArg !== undefined && !gitCwdArg.startsWith('/')) {
    const normCwd = normalizeRelPath(gitCwdArg);
    if (normCwd.length > 0 && normCwd !== '.') {
      candidates = [normRestore === '.' ? normCwd : `${normCwd}/${normRestore}`];
    }
  }

  for (const cand of candidates) {
    if (cand === '.' || cand === '*' || cand === normPeer) {
      return true;
    }
    if (normPeer.startsWith(`${cand}/`) || cand.startsWith(`${normPeer}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 综合评估终端 Git 命令是否会踩踏并发同伴会话改动，或将未跟踪敏感文件盲目暂存。
 */
export function evaluateWorktreeClobberCommand(input: {
  readonly command: string;
  readonly activePeerMutatedFiles: readonly string[];
  readonly untrackedFiles?: readonly string[];
}): {
  readonly decision: 'allow' | 'deny';
  readonly ruleId?: 'worktree_clobber_guard';
  readonly reason?: string;
  readonly targetEncoded?: string;
} {
  const restore = extractGitWorktreeRestorePaths(input.command);
  if (restore !== undefined && input.activePeerMutatedFiles.length > 0) {
    const overlapping = restore.isWildcard
      ? input.activePeerMutatedFiles
      : input.activePeerMutatedFiles.filter((peer) =>
          restore.paths.some((p) => pathsOverlap(p, peer, restore.gitCwdArg)),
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

  const blindAdd = extractBlindGitAddCommand(input.command);
  if (blindAdd !== undefined) {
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

  return { decision: 'allow' };
}
