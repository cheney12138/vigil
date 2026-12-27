// ============================================================================
// 高危终端命令拦截开关配置 & /tmp 安全清理路径判定（零外部依赖）
//
// 职责：
// 1. 默认关闭 Vigil 内置高危命令拦截，由 ~/.agentpulse/guard-config.json 或
//    环境变量 VIGIL_DANGEROUS_COMMAND_GUARD 显式控制；
// 2. 原子写入 guard-config.json（tmp + rename），损坏或缺失时 fail-safe 返回 false；
// 3. 精准判定只含 rm -rf / rm -r 的 /tmp/... 或 $TMPDIR/... 安全子目录清理命令，
//    严防 /tmp 根目录、.. 路径穿越、~、$HOME、命令替换及其他高危命令绕过。
// ============================================================================

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildCommandGuardScanSurface } from '@agentpulse/policy';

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
  if (MERGE_MASTER_PATTERNS.some((pattern) => pattern.test(scanSurface))) {
    return {
      kind: 'merge_master',
      reason: '非主干合入 master / PR 合并前需人工确认',
    };
  }
  if (GIT_PUSH_PATTERN.test(scanSurface)) {
    return {
      kind: 'git_push',
      reason: '推送代码到远程仓库前需人工确认',
    };
  }
  if (RELEASE_DEPLOY_PATTERN.test(scanSurface)) {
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

const SAFE_TMPDIR_SENTINEL = '__VIGIL_SAFE_TMPDIR__';
const UNSAFE_VAR_SENTINEL = '__VIGIL_UNSAFE_VAR__';

/** 非 rm 类高危命令模式：只要命中其中任何一条，绝不作为安全临时清理豁免。 */
const NON_RM_DANGEROUS_PATTERNS: readonly RegExp[] = [
  /\bsudo\s+/,
  /\bchmod\s+(?:-[A-Za-z-]+\s+)*(?:0?777)\b/,
  /\bchown\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*R\b/,
  /\bgit\s+push\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?\b|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*\b)/,
  /\bgit(?:\s+-C\s+\S+)?\s+reset\b[^\n]*--hard\b/,
  /\bgit(?:\s+-C\s+\S+)?\s+checkout\b[^\n]*\s--\s+\S/,
  /\bgit(?:\s+-C\s+\S+)?\s+restore\b(?![^\n]*(?:--staged\b|-S\b))/,
  /\bgit(?:\s+-C\s+\S+)?\s+clean\b[^\n]*(?:-[a-zA-Z]*f|--force\b)/,
  /\bmkfs(?:\.[A-Za-z0-9]+)?\b/,
  /\bdd\s+[^\n]*\bif=/,
  /\bkill\s+(?:-\S+\s+)*(?:-9|-s\s*(?:9|KILL|SIGKILL)|-(?:SIG)?KILL)\b/,
  /\bpkill\b[^\n]*(?:-9\b|-(?:SIG)?KILL\b|--signal(?:=|\s+)(?:9|(?:SIG)?KILL)\b)/,
  /\bkillall\b/,
];

const DESTRUCTIVE_GIT_WORKTREE_PATTERNS: readonly RegExp[] = [
  /\bgit(?:\s+-C\s+\S+)?\s+reset\b[^\n]*--hard\b/,
  /\bgit(?:\s+-C\s+\S+)?\s+checkout\b[^\n]*\s--\s+\S/,
  /\bgit(?:\s+-C\s+\S+)?\s+restore\b(?![^\n]*(?:--staged\b|-S\b))/,
  /\bgit(?:\s+-C\s+\S+)?\s+clean\b[^\n]*(?:-[a-zA-Z]*f|--force\b)/,
];

const RECURSIVE_RM_PATTERN = /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/;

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
  return DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(scanSurface));
}

/**
 * 判断命令是否属于破坏性 Git 工作区还原操作（`git reset --hard` / `git checkout -- <path>` /
 * 非 `--staged` 的 `git restore` / `git clean -f`），供上层触发 `requiresSafetyCheckpoint` 自动快照。
 */
export function isDestructiveGitWorktreeCommand(command: string): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const scanSurface = buildCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) return false;
  return DESTRUCTIVE_GIT_WORKTREE_PATTERNS.some((pattern) => pattern.test(scanSurface));
}

/**
 * 判断一条终端命令在开启内置高危拦截时是否应触发灵动岛确认
 * （命中高危命令模式且不属于安全 /tmp / $TMPDIR 子目录清理）。
 */
export function shouldPromptDangerousCommand(command: string): boolean {
  return isDangerousCommand(command) && !isSafeTempCleanupCommand(command);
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
  const payload: GuardConfig = {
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

interface TokenPiece {
  readonly text: string;
  readonly singleQuoted: boolean;
}

interface ShellToken {
  readonly pieces: readonly TokenPiece[];
  readonly plainText: string;
  readonly quoted: boolean;
  readonly hasCommandSub: boolean;
  readonly hasUnsafeBraceExpansion: boolean;
}

interface ShellSegment {
  readonly raw: string;
  readonly tokens: readonly ShellToken[];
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

  let quote: 'none' | 'single' | 'double' = 'none';
  let escaped = false;

  const flushPiece = (): void => {
    if (pieceBuf.length > 0) {
      currentPieces.push({ text: pieceBuf, singleQuoted: pieceSingleQuoted });
      pieceBuf = '';
    }
  };

  const flushToken = (): void => {
    flushPiece();
    if (!inToken) return;
    const plainText = currentPieces.map((p) => p.text).join('');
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

  const flushSegment = (endIdx: number): void => {
    flushToken();
    const raw = command.slice(segStart, endIdx).trim();
    if (tokens.length > 0 || raw.length > 0) {
      segments.push({ raw, tokens });
    }
    tokens = [];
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
      } else if (ch === '`') {
        tokenHasCommandSub = true;
        pieceBuf += ch;
      } else if (ch === '$' && next === '(') {
        tokenHasCommandSub = true;
        pieceBuf += ch;
      } else {
        pieceBuf += ch;
      }
      continue;
    }

    // quote === 'none'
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
    if (ch === '(' || ch === ')') {
      return undefined;
    }
    if (ch === '`') {
      inToken = true;
      tokenHasCommandSub = true;
      pieceBuf += ch;
      continue;
    }
    if (ch === '$' && next === '(') {
      inToken = true;
      tokenHasCommandSub = true;
      pieceBuf += ch;
      continue;
    }

    if (
      (ch === '&' && next === '&') ||
      (ch === '|' && next === '|')
    ) {
      flushSegment(i);
      i += 1;
      segStart = i + 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      flushSegment(i);
      segStart = i + 1;
      continue;
    }
    if (ch === '&' && next !== '>' && (i === 0 || command[i - 1] !== '>')) {
      flushSegment(i);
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

  if (quote !== 'none' || escaped) {
    return undefined;
  }
  flushSegment(command.length);
  return segments;
}

function expandPieces(
  pieces: readonly TokenPiece[],
  envVars: ReadonlyMap<string, string>,
): string | undefined {
  let out = '';
  for (const piece of pieces) {
    if (piece.singleQuoted) {
      out += piece.text;
      continue;
    }
    let failed = false;
    const replaced = piece.text.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:%\/)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_match, braced: string | undefined, bare: string | undefined) => {
        const name = braced ?? bare ?? '';
        if (envVars.has(name)) {
          const val = envVars.get(name)!;
          if (val === UNSAFE_VAR_SENTINEL) {
            failed = true;
            return '';
          }
          return val;
        }
        if (name === 'TMPDIR') {
          return SAFE_TMPDIR_SENTINEL;
        }
        failed = true;
        return '';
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
): string | undefined {
  if (token.hasCommandSub || token.hasUnsafeBraceExpansion) {
    return undefined;
  }
  return expandPieces(token.pieces, envVars);
}

function isSafeExpandedTempPath(resolved: string): boolean {
  if (
    resolved.length === 0 ||
    resolved.includes('\0') ||
    resolved.includes('\n') ||
    resolved.startsWith('~') ||
    resolved.includes('$')
  ) {
    return false;
  }

  let subPath: string | undefined;
  if (resolved.startsWith(`${SAFE_TMPDIR_SENTINEL}/`)) {
    subPath = resolved.slice(SAFE_TMPDIR_SENTINEL.length + 1);
  } else if (resolved.startsWith('/tmp/')) {
    subPath = resolved.slice('/tmp/'.length);
  } else if (resolved.startsWith('/private/tmp/')) {
    subPath = resolved.slice('/private/tmp/'.length);
  } else {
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
  // 禁止 /tmp/*、/tmp/?、/tmp/[...] 等首段通配符误删整个 /tmp
  if (/[*?\[]/.test(segments[0]!)) {
    return false;
  }
  return true;
}

function parseAssignmentToken(
  token: ShellToken,
  envVars: ReadonlyMap<string, string>,
): { readonly name: string; readonly value: string } | undefined {
  if (token.pieces.length === 0) return undefined;
  const first = token.pieces[0]!;
  if (first.singleQuoted) return undefined;
  const eqIdx = first.text.indexOf('=');
  if (eqIdx <= 0) return undefined;
  const name = first.text.slice(0, eqIdx);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return undefined;

  if (token.hasCommandSub || token.hasUnsafeBraceExpansion) {
    return { name, value: UNSAFE_VAR_SENTINEL };
  }
  const valuePieces: TokenPiece[] = [
    { text: first.text.slice(eqIdx + 1), singleQuoted: false },
    ...token.pieces.slice(1),
  ];
  const expanded = expandPieces(valuePieces, envVars);
  return { name, value: expanded ?? UNSAFE_VAR_SENTINEL };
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

const QUOTED_HEREDOC_OP_PATTERN =
  /<<(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\([A-Za-z_][A-Za-z0-9_-]*))/gu;

/**
 * 跳过严格带引号的字面量 heredoc（`<<'EOF'` / `<<"EOF"` / `<<\EOF`）正文，
 * 避免 `python3 - <<'EOF'\nfoo()\n# don't\nEOF\nrm -rf /tmp/r1` 因正文里的括号或撇号误判为不可解析。
 * Fail-closed：未闭合、或正文内含 `rm -rf` / 其他高危模式时一律返回 `undefined`。
 */
function stripSafeQuotedHeredocBodies(command: string): string | undefined {
  if (!command.includes('<<')) {
    return command;
  }
  const lines = command.split('\n');
  const kept: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const pending: Array<{ readonly stripTabs: boolean; readonly delim: string }> = [];
    QUOTED_HEREDOC_OP_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = QUOTED_HEREDOC_OP_PATTERN.exec(line)) !== null) {
      const delim = match[2] ?? match[3] ?? match[4];
      if (delim) {
        pending.push({ stripTabs: match[1] === '-', delim });
      }
    }
    if (pending.length === 0) {
      kept.push(line);
      i += 1;
      continue;
    }
    kept.push(line.replace(QUOTED_HEREDOC_OP_PATTERN, ' '));
    i += 1;
    for (const spec of pending) {
      let closed = false;
      const bodyLines: string[] = [];
      while (i < lines.length) {
        const candidate = lines[i]!;
        const normalized = spec.stripTabs ? candidate.replace(/^\t+/u, '') : candidate;
        i += 1;
        if (normalized === spec.delim) {
          closed = true;
          break;
        }
        bodyLines.push(candidate);
      }
      if (!closed) {
        return undefined;
      }
      const body = bodyLines.join('\n');
      if (
        RECURSIVE_RM_PATTERN.test(body) ||
        NON_RM_DANGEROUS_PATTERNS.some((pattern) => pattern.test(body))
      ) {
        return undefined;
      }
    }
  }
  return kept.join('\n');
}

export function isSafeTempCleanupCommand(command: string): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  if (NON_RM_DANGEROUS_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return false;
  }
  if (!RECURSIVE_RM_PATTERN.test(trimmed)) {
    return false;
  }

  const sanitized = stripSafeQuotedHeredocBodies(trimmed);
  if (sanitized === undefined) {
    return false;
  }
  const segments = splitShellSegments(sanitized);
  if (segments === undefined || segments.length === 0) {
    return false;
  }

  const envVars = new Map<string, string>();
  let foundRecursiveRm = false;

  for (const segment of segments) {
    const tokens = stripRedirectionTokens(segment.tokens);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const assignment = parseAssignmentToken(tokens[idx]!, envVars);
      if (assignment === undefined) break;
      envVars.set(assignment.name, assignment.value);
      idx += 1;
    }

    if (idx >= tokens.length) {
      continue;
    }

    const cmdToken = tokens[idx]!;
    if (cmdToken.hasCommandSub) return false;
    const cmdName = resolveTokenValue(cmdToken, envVars) ?? cmdToken.plainText;
    const cmdBase = cmdName.split('/').pop() ?? cmdName;

    if (cmdBase === 'export') {
      for (let j = idx + 1; j < tokens.length; j += 1) {
        const assignment = parseAssignmentToken(tokens[j]!, envVars);
        if (assignment !== undefined) {
          envVars.set(assignment.name, assignment.value);
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(tokens[j]!.plainText)) {
          continue;
        } else {
          return false;
        }
      }
      continue;
    }

    if (cmdBase !== 'rm') {
      if (RECURSIVE_RM_PATTERN.test(segment.raw)) {
        return false;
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
      return false;
    }

    foundRecursiveRm = true;
    for (const target of targets) {
      const resolved = resolveTokenValue(target, envVars);
      if (resolved === undefined || !isSafeExpandedTempPath(resolved)) {
        return false;
      }
    }
  }

  return foundRecursiveRm;
}
