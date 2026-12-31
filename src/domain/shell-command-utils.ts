/**
 * Pure shell command tokenization, comment/heredoc-aware splitting, redirection
 * extraction, wrapper unwrapping, nested command extraction, and git flag
 * parsing helpers for the Vigil domain layer.
 *
 * Strictly pure & 0-I/O: zero Node modules, zero adapters, zero clocks.
 */

export type ShellQuoteStyle = 'none' | 'single' | 'double' | 'mixed';

export interface ShellToken {
  readonly text: string;
  readonly raw: string;
  readonly wasQuoted: boolean;
  readonly quoteStyle?: ShellQuoteStyle;
}

export interface ShellRedirection {
  readonly fd?: number;
  readonly op: string;
  readonly target: string;
  readonly isWrite: boolean;
  readonly isFdDup: boolean;
}

export interface ShellRedirectionExtract {
  readonly cleanTokens: readonly ShellToken[];
  readonly writeTargets: readonly string[];
  readonly stderrOnlyWriteTargets: readonly string[];
  readonly hasNonNullWriteRedir: boolean;
  readonly hasNonNullStdoutWriteRedir: boolean;
  readonly redirections: readonly ShellRedirection[];
}

export interface GitCommandParseResult {
  readonly subcommand: string;
  readonly subIdx: number;
  readonly subArgs: readonly ShellToken[];
  readonly hadHelpOrVersionBeforeSubcmd: boolean;
  readonly gitCwdArg?: string;
  readonly gitDirArg?: string;
  readonly workTreeArg?: string;
  readonly globalFlags: readonly string[];
}

export interface GitPushDetails {
  readonly isDryRun: boolean;
  readonly isForce: boolean;
  readonly isDelete: boolean;
  readonly isMirror: boolean;
  readonly remote?: string;
  readonly refspecs: readonly string[];
  readonly targetsProtectedBranch: boolean;
  readonly isCrossBranchMergeToProtected: boolean;
}

export interface GitMergeDetails {
  readonly isAbortOrContinue: boolean;
  readonly isFfOnly: boolean;
  readonly targets: readonly string[];
  readonly isSafeSyncOnly: boolean;
}

export interface SubcommandParseResult {
  readonly subcommand: string;
  readonly subIdx: number;
  readonly subArgs: readonly ShellToken[];
  readonly positionals: readonly string[];
  readonly hadFlagsBeforeSubcmd: boolean;
  readonly hadHelpOrVersionBeforeSubcmd: boolean;
}

export interface PrivilegeUnwrapResult {
  readonly privileged: boolean;
  readonly innerTokens: readonly ShellToken[];
}

export interface EnvAssignmentEntry {
  readonly name: string;
  readonly value: string;
  readonly raw: string;
}

export interface UnwrappedCommandPrefix {
  readonly privileged: boolean;
  readonly hadTimeoutWrapper: boolean;
  readonly envAssignments: readonly EnvAssignmentEntry[];
  readonly innerTokens: readonly ShellToken[];
  readonly wrapperBins: readonly string[];
}

export const STANDARD_EXTENSIONLESS_FILES: ReadonlySet<string> = new Set([
  'Makefile',
  'GNUmakefile',
  'Dockerfile',
  'Containerfile',
  'Rakefile',
  'Gemfile',
  'Podfile',
  'Brewfile',
  'Vagrantfile',
  'Procfile',
  'Justfile',
  'Taskfile',
  'Jenkinsfile',
  'Tiltfile',
  'Caddyfile',
  'Fastfile',
  'Appfile',
  'Matchfile',
  'Cartfile',
  'WORKSPACE',
  'BUILD',
  'CODEOWNERS',
  'OWNERS',
  'LICENSE',
  'NOTICE',
  'AUTHORS',
  'CHANGELOG',
  'README',
  'INSTALL',
  'TODO',
  'VERSION',
]);

const STANDARD_EXTENSIONLESS_FILES_LOWER: ReadonlySet<string> = new Set(
  [...STANDARD_EXTENSIONLESS_FILES].map((name) => name.toLowerCase()),
);

export function isStandardExtensionlessFile(basename: string): boolean {
  return STANDARD_EXTENSIONLESS_FILES_LOWER.has(basename.toLowerCase());
}

export const EPHEMERAL_TEMP_PREFIXES: readonly string[] = [
  '/dev/null',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
  '/var/folders',
  '/private/var/folders',
  '$TMPDIR',
  '${TMPDIR}',
  '${TMPDIR:-/tmp}',
];

const EPHEMERAL_SUBPATH_REQUIRED_PREFIXES: ReadonlySet<string> = new Set([
  '/var/folders',
  '/private/var/folders',
]);

/**
 * Returns true if `rawPath` points to `/dev/null` or a known ephemeral temp
 * location without escaping that location via `..` path traversal.
 */
export function isEphemeralTempPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return false;
  if (trimmed === '/dev/null') return true;

  for (const prefix of EPHEMERAL_TEMP_PREFIXES) {
    if (prefix === '/dev/null') continue;
    const requireSubpath = EPHEMERAL_SUBPATH_REQUIRED_PREFIXES.has(prefix);
    if (trimmed === prefix) {
      return !requireSubpath;
    }
    if (trimmed.startsWith(`${prefix}/`)) {
      const rest = trimmed.slice(prefix.length + 1);
      let depth = 0;
      for (const seg of rest.split('/')) {
        if (seg.length === 0 || seg === '.') continue;
        if (seg === '..') {
          if (depth === 0) return false;
          depth -= 1;
        } else {
          depth += 1;
        }
      }
      return requireSubpath ? depth > 0 : true;
    }
  }

  return false;
}

export const PRIVILEGE_WRAPPER_BINS: ReadonlySet<string> = new Set([
  'sudo',
  'doas',
  'su',
]);

export const PRIVILEGE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-u',
  '-g',
  '-h',
  '-p',
  '-C',
  '-D',
  '-U',
  '-r',
  '-t',
  '-T',
]);

const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-u',
  '-g',
  '-h',
  '-p',
  '-C',
  '-D',
  '-U',
  '-r',
  '-t',
  '-T',
  '--user',
  '--group',
  '--host',
  '--prompt',
  '--close-from',
  '--chdir',
  '--other-user',
  '--role',
  '--type',
  '--command-timeout',
]);

const DOAS_VALUE_FLAGS: ReadonlySet<string> = new Set(['-u', '-C']);

const SU_VALUE_FLAGS: ReadonlySet<string> = new Set(['-s', '-g', '-G', '-u']);

const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-u',
  '-C',
  '--unset',
  '--chdir',
]);

const TIMEOUT_BINS: ReadonlySet<string> = new Set(['timeout', 'gtimeout']);

const TIMEOUT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-k',
  '-s',
  '--kill-after',
  '--signal',
]);

const TIMEOUT_DURATION_RE = /^\d+(?:\.\d+)?[smhd]?$/u;

const NICE_VALUE_FLAGS: ReadonlySet<string> = new Set(['-n', '--adjustment']);

const IONICE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '-n',
  '-p',
  '-P',
  '-u',
  '--class',
  '--classdata',
  '--pid',
  '--pgid',
  '--uid',
]);

const STDBUF_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-i',
  '-o',
  '-e',
  '--input',
  '--output',
  '--error',
]);

const EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-a']);

const TIME_VALUE_FLAGS: ReadonlySet<string> = new Set(['-f', '-o', '--format', '--output']);

const ENV_ASSIGNMENT_PARSE_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u;
const ENV_ASSIGNMENT_RAW_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

export const SHELL_WRAPPER_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'mksh',
]);

export const EXECUTABLE_HEREDOC_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'mksh',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'php',
  'osascript',
  'sqlite3',
  'psql',
  'mysql',
]);

const SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--rcfile',
  '--init-file',
  '-o',
  '+o',
  '-O',
  '+O',
]);

const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n',
  '-P',
  '-L',
  '-s',
  '-d',
  '-I',
  '-J',
  '-E',
  '-a',
  '-l',
  '-i',
  '--max-args',
  '--max-procs',
  '--max-lines',
  '--max-chars',
  '--delimiter',
  '--replace',
  '--eof',
  '--arg-file',
  '--process-slot-var',
]);

const XARGS_ATTACHED_SHORT_PREFIXES: readonly string[] = [
  '-n',
  '-P',
  '-L',
  '-s',
  '-d',
  '-I',
  '-J',
  '-E',
  '-a',
];

export const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
  '--list-cmds',
]);

export const GIT_GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--bare',
  '--no-pager',
  '-p',
  '--paginate',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
  '--html-path',
  '--man-path',
  '--info-path',
  '-P',
]);

const GIT_PUSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o',
  '--push-option',
  '--repo',
  '--receive-pack',
  '--exec',
]);

const GIT_MERGE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-m',
  '--message',
  '-s',
  '--strategy',
  '-X',
  '--strategy-option',
  '-F',
  '--file',
  '--into-name',
]);

const SAFE_MERGE_SYNC_TARGET_RE =
  /^(?:FETCH_HEAD|@\{u\}|@\{upstream\}|(?:(?:origin|upstream)\/)?(?:master|main))$/u;

const PROTECTED_BRANCH_EXACT_RE = /^(?:refs\/heads\/)?(?:main|master)$/u;

const MAX_SUBSHELL_UNWRAP_DEPTH = 16;
const MAX_PREFIX_UNWRAP_STEPS = 32;

export function shellCommandBasename(cmd: string): string {
  const normalized = cmd.replace(/\\/gu, '/');
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function isCommentStart(input: string, index: number): boolean {
  if (input[index] !== '#') return false;
  if (index === 0) return true;
  const prev = input[index - 1]!;
  return (
    prev === ' ' ||
    prev === '\t' ||
    prev === '\n' ||
    prev === '\r' ||
    prev === ';' ||
    prev === '&' ||
    prev === '|' ||
    prev === '(' ||
    prev === ')'
  );
}

/**
 * Returns the index of the next `\n` / `\r` (or `input.length`) starting from a `#` comment.
 */
function scanCommentEnd(input: string, hashIndex: number): number {
  for (let i = hashIndex + 1; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '\n' || ch === '\r') return i;
  }
  return input.length;
}

function parseEnvAssignmentToken(tok: ShellToken): EnvAssignmentEntry | undefined {
  if (!ENV_ASSIGNMENT_RAW_PREFIX_RE.test(tok.raw)) return undefined;
  const m = ENV_ASSIGNMENT_PARSE_RE.exec(tok.text);
  if (!m) return undefined;
  return { name: m[1]!, value: m[2]!, raw: tok.raw };
}

/**
 * Scans forward from `$(` at `dollarIndex` to find the index of its matching `)`
 * (or `input.length` if unclosed), respecting single/double quotes, escapes,
 * backticks, comments, nested `$(...)`, and subshell parentheses.
 */
export function scanCommandSubstitutionEnd(input: string, dollarIndex: number): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = dollarIndex + 2; i < input.length; i++) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '$' && input[i + 1] === '(') {
        i = scanCommandSubstitutionEnd(input, i);
        continue;
      }
      if (ch === '`') {
        inBacktick = true;
      }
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
    if (ch === '`') {
      inBacktick = true;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      i = scanCommandSubstitutionEnd(input, i);
      continue;
    }
    if (isCommentStart(input, i)) {
      i = scanCommentEnd(input, i) - 1;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }

  return input.length;
}

function scanBacktickEnd(input: string, startTickIndex: number): { end: number; content: string } {
  let content = '';
  for (let i = startTickIndex + 1; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      if (next === '`' || next === '\\' || next === '$') {
        content += next;
      } else {
        content += ch + next;
      }
      i++;
      continue;
    }
    if (ch === '`') {
      return { end: i, content };
    }
    content += ch;
  }
  return { end: input.length, content };
}

/**
 * Extracts shell command strings embedded via `$(...)` or backticks `` `...` ``
 * outside single quotes and comments (including inside double quotes).
 */
export function extractCommandSubstitutions(command: string): string[] {
  const out: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && isCommentStart(command, i)) {
      i = scanCommentEnd(command, i) - 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      const end = scanCommandSubstitutionEnd(command, i);
      const inner = command.slice(i + 2, end);
      // Skip pure arithmetic expansion $(( ... )) as a command, while still
      // extracting any nested $(...) or `...` inside it.
      if (command[i + 2] === '(' && inner.startsWith('(') && inner.endsWith(')')) {
        const arithInner = inner.slice(1, -1);
        out.push(...extractCommandSubstitutions(arithInner));
      } else if (inner.trim().length > 0) {
        out.push(inner);
      }
      i = end;
      continue;
    }
    if (ch === '`') {
      const { end, content } = scanBacktickEnd(command, i);
      if (content.trim().length > 0) {
        out.push(content);
      }
      i = end;
    }
  }

  return out;
}

/**
 * Returns true if the shell string contains command substitutions (`$(...)` or
 * backticks `` `...` ``) outside single quotes, excluding pure arithmetic `$((...))`.
 */
export function hasShellCommandSubstitution(command: string): boolean {
  return extractCommandSubstitutions(command).length > 0;
}

/**
 * Finds the index of the matching `)` for an opening `(` at `openIndex`,
 * respecting quotes, escapes, backticks, comments, and `$(...)`.
 * Returns `-1` if unclosed.
 */
function scanMatchingParenEnd(input: string, openIndex: number): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = openIndex + 1; i < input.length; i++) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '$' && input[i + 1] === '(') {
        i = scanCommandSubstitutionEnd(input, i);
        continue;
      }
      if (ch === '`') inBacktick = true;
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
    if (ch === '`') {
      inBacktick = true;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      i = scanCommandSubstitutionEnd(input, i);
      continue;
    }
    if (isCommentStart(input, i)) {
      i = scanCommentEnd(input, i) - 1;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }

  return -1;
}

function hasTopLevelCompoundSeparator(input: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let parenDepth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === '$' && input[i + 1] === '(') i = scanCommandSubstitutionEnd(input, i);
      else if (ch === '`') inBacktick = true;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inBacktick = true;
    else if (ch === '$' && input[i + 1] === '(') i = scanCommandSubstitutionEnd(input, i);
    else if (isCommentStart(input, i)) i = scanCommentEnd(input, i) - 1;
    else if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (parenDepth === 0) {
      if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') return true;
    }
  }
  return false;
}

function stripOuterSubshellParensOnce(statement: string): string | undefined {
  const trimmed = statement.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('(') || !trimmed.endsWith(')')) {
    return undefined;
  }
  const matchEnd = scanMatchingParenEnd(trimmed, 0);
  if (matchEnd !== trimmed.length - 1) {
    return undefined;
  }
  const inner = trimmed.slice(1, -1).trim();
  // Preserve pure bash arithmetic evaluation `(( x++ ))` when inner is directly doubled `(...)`
  // with no compound separators inside.
  if (
    trimmed.startsWith('((') &&
    trimmed.endsWith('))') &&
    inner.startsWith('(') &&
    inner.endsWith(')') &&
    scanMatchingParenEnd(inner, 0) === inner.length - 1 &&
    !hasTopLevelCompoundSeparator(inner.slice(1, -1))
  ) {
    return undefined;
  }
  return inner;
}

/**
 * Splits a shell command string by a delimiter predicate at depth 0 outside
 * single/double quotes, backticks, comments, `$(...)`, and subshell parentheses.
 * Unquoted `#` comments at word boundaries are skipped while preserving `\n` as a delimiter.
 */
export function splitOutsideQuotes(
  input: string,
  matchDelimiter: (str: string, index: number) => number,
): string[] {
  const parts: string[] = [];
  let buffer = '';
  let chunkStart = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let parenDepth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      if (
        !inBacktick &&
        (input[i + 1] === '\n' || (input[i + 1] === '\r' && input[i + 2] === '\n'))
      ) {
        buffer += input.slice(chunkStart, i);
        const skip = input[i + 1] === '\r' ? 2 : 1;
        i += skip;
        chunkStart = i + 1;
        continue;
      }
      i++;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '$' && input[i + 1] === '(') {
        i = scanCommandSubstitutionEnd(input, i);
        continue;
      }
      if (ch === '`') {
        inBacktick = true;
      }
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
    if (ch === '`') {
      inBacktick = true;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      i = scanCommandSubstitutionEnd(input, i);
      continue;
    }
    if (isCommentStart(input, i)) {
      buffer += input.slice(chunkStart, i);
      const commentEnd = scanCommentEnd(input, i);
      chunkStart = commentEnd;
      i = commentEnd - 1;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (parenDepth === 0) {
      const len = matchDelimiter(input, i);
      if (len > 0) {
        const piece = (buffer + input.slice(chunkStart, i)).trim();
        if (piece.length > 0) parts.push(piece);
        buffer = '';
        i += len - 1;
        chunkStart = i + 1;
      }
    }
  }
  const tail = (buffer + input.slice(chunkStart)).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function splitShellStatementsInternal(command: string, depth: number): string[] {
  const rawParts = splitOutsideQuotes(command, (str, i) => {
    const two = str.slice(i, i + 2);
    if (two === '&&' || two === '||') return 2;
    const ch = str[i];
    if (ch === ';' || ch === '\n' || ch === '\r') return 1;
    // Background separator `&` — must not match redirections (`>&2`, `2>&1`, `&>`, `&>>`, `<&0`) or `|&`.
    if (ch === '&') {
      const prev = str[i - 1];
      const next = str[i + 1];
      if (prev !== '&' && next !== '&' && next !== '>' && prev !== '>' && prev !== '<' && prev !== '|') {
        return 1;
      }
    }
    return 0;
  });

  if (depth >= MAX_SUBSHELL_UNWRAP_DEPTH) {
    return rawParts;
  }

  const out: string[] = [];
  for (const part of rawParts) {
    const unwrapped = stripOuterSubshellParensOnce(part);
    if (unwrapped !== undefined) {
      if (unwrapped.length > 0) {
        out.push(...splitShellStatementsInternal(unwrapped, depth + 1));
      }
    } else {
      out.push(part);
    }
  }
  return out;
}

export function splitShellStatements(command: string): string[] {
  return splitShellStatementsInternal(command, 0);
}

export function splitShellPipeSegments(statement: string): string[] {
  return splitOutsideQuotes(statement, (str, i) => {
    if (str[i] === '|' && str[i + 1] === '&') {
      return 2;
    }
    if (str[i] === '|' && str[i + 1] !== '|' && str[i - 1] !== '|' && str[i - 1] !== '>') {
      return 1;
    }
    return 0;
  });
}

const TOKEN_START_REDIR_RE = /^(?:\d*(?:&>>|&>|>>|>\||>&|<>|<<<|<<-|<<|<&|>|<))/u;

/**
 * Quote-aware shell segment tokenizer that skips unquoted `#` comments at word
 * boundaries, records quote styles, and splits unquoted attached I/O redirections
 * (e.g. `push>/tmp/log`, `"x"2>/dev/null`, `1<>file`, `>&file`) into separate tokens.
 */
export function tokenizeShellSegment(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  const n = segment.length;

  while (i < n) {
    while (i < n && /\s/.test(segment[i]!)) i++;
    if (i >= n) break;

    if (segment[i] === '\\' && i + 1 < n) {
      if (segment[i + 1] === '\n') {
        i += 2;
        continue;
      }
      if (segment[i + 1] === '\r' && segment[i + 2] === '\n') {
        i += 3;
        continue;
      }
    }

    if (segment[i] === '#') {
      i = scanCommentEnd(segment, i);
      continue;
    }

    const startRedir = TOKEN_START_REDIR_RE.exec(segment.slice(i));
    if (startRedir) {
      const op = startRedir[0]!;
      tokens.push({ text: op, raw: op, wasQuoted: false, quoteStyle: 'none' });
      i += op.length;
      continue;
    }

    const tokenStart = i;
    let text = '';
    let wasQuoted = false;
    let sawSingle = false;
    let sawDouble = false;
    let sawUnquoted = false;
    let inSingle = false;
    let inDouble = false;

    while (i < n) {
      const ch = segment[i]!;
      if (inSingle) {
        if (ch === "'") {
          inSingle = false;
        } else {
          text += ch;
        }
        i++;
        continue;
      }
      if (inDouble) {
        if (ch === '\\' && i + 1 < n) {
          const next = segment[i + 1]!;
          if (next === '\n') {
            i += 2;
            continue;
          }
          if (next === '\r' && segment[i + 2] === '\n') {
            i += 3;
            continue;
          }
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            text += next;
            i += 2;
            continue;
          }
        }
        if (ch === '"') {
          inDouble = false;
          i++;
          continue;
        }
        if (ch === '$' && segment[i + 1] === '(') {
          const end = scanCommandSubstitutionEnd(segment, i);
          const sliceEnd = end < n ? end + 1 : n;
          text += segment.slice(i, sliceEnd);
          i = sliceEnd;
          continue;
        }
        if (ch === '`') {
          const { end } = scanBacktickEnd(segment, i);
          const sliceEnd = end < n ? end + 1 : n;
          text += segment.slice(i, sliceEnd);
          i = sliceEnd;
          continue;
        }
        text += ch;
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === '>' || ch === '<' || (ch === '&' && segment[i + 1] === '>')) {
        break;
      }
      if (ch === "'") {
        inSingle = true;
        wasQuoted = true;
        sawSingle = true;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        wasQuoted = true;
        sawDouble = true;
        i++;
        continue;
      }
      if (ch === '$' && segment[i + 1] === '(') {
        const end = scanCommandSubstitutionEnd(segment, i);
        const sliceEnd = end < n ? end + 1 : n;
        text += segment.slice(i, sliceEnd);
        sawUnquoted = true;
        i = sliceEnd;
        continue;
      }
      if (ch === '`') {
        const { end } = scanBacktickEnd(segment, i);
        const sliceEnd = end < n ? end + 1 : n;
        text += segment.slice(i, sliceEnd);
        sawUnquoted = true;
        i = sliceEnd;
        continue;
      }
      if (ch === '\\' && i + 1 < n) {
        const next = segment[i + 1]!;
        if (next === '\n') {
          i += 2;
          continue;
        }
        if (next === '\r' && segment[i + 2] === '\n') {
          i += 3;
          continue;
        }
        text += next;
        sawUnquoted = true;
        i += 2;
        continue;
      }
      text += ch;
      sawUnquoted = true;
      i++;
    }

    let quoteStyle: ShellQuoteStyle;
    if (!wasQuoted) {
      quoteStyle = 'none';
    } else if (sawSingle && !sawDouble && !sawUnquoted) {
      quoteStyle = 'single';
    } else if (sawDouble && !sawSingle && !sawUnquoted) {
      quoteStyle = 'double';
    } else {
      quoteStyle = 'mixed';
    }

    const raw = segment.slice(tokenStart, i);
    tokens.push({ text, raw, wasQuoted, quoteStyle });
  }

  return tokens;
}

const REDIR_TOKEN_PARSE_RE = /^(\d*)(&>>|&>|>>|>\||>&|<>|<<<|<<-|<<|<&|>|<)(.*)$/u;
const FD_TARGET_RE = /^(?:\d+|-)$/u;

/**
 * Strips unquoted I/O redirection operators and their targets from a token list,
 * recording non-`/dev/null`, non-fd-dup write redirection targets and separating
 * stderr-only redirections from stdout-affecting redirections.
 */
export function extractShellRedirections(tokens: readonly ShellToken[]): ShellRedirectionExtract {
  const cleanTokens: ShellToken[] = [];
  const writeTargets: string[] = [];
  const stderrOnlyWriteTargets: string[] = [];
  const redirections: ShellRedirection[] = [];
  let hasNonNullWriteRedir = false;
  let hasNonNullStdoutWriteRedir = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.wasQuoted) {
      cleanTokens.push(tok);
      continue;
    }

    const m = REDIR_TOKEN_PARSE_RE.exec(tok.text);
    if (!m) {
      cleanTokens.push(tok);
      continue;
    }

    const fdStr = m[1]!;
    const op = m[2]!;
    const inlineTarget = m[3]!;
    const fd = fdStr.length > 0 ? Number(fdStr) : undefined;

    let target = inlineTarget;
    let targetWasQuoted = false;
    if (target.length === 0 && i + 1 < tokens.length) {
      const next = tokens[i + 1]!;
      target = next.text;
      targetWasQuoted = next.wasQuoted;
      i += 1;
    }

    const isFdDup =
      op === '<&' ||
      (op === '>&' && FD_TARGET_RE.test(target)) ||
      (op !== '>&' && op !== '<' && op !== '<<' && op !== '<<-' && op !== '<<<' && !targetWasQuoted && target.startsWith('&'));

    const isWriteOp =
      op === '>' ||
      op === '>>' ||
      op === '>|' ||
      op === '&>' ||
      op === '&>>' ||
      op === '<>' ||
      (op === '>&' && !isFdDup);

    const isWrite = isWriteOp && !isFdDup && target.length > 0;

    redirections.push({
      ...(fd !== undefined ? { fd } : {}),
      op,
      target,
      isWrite,
      isFdDup,
    });

    if (isWrite && target !== '/dev/null') {
      hasNonNullWriteRedir = true;
      writeTargets.push(target);
      const isStderrOnly = fd === 2 && op !== '&>' && op !== '&>>';
      const affectsStdout =
        op === '&>' ||
        op === '&>>' ||
        (op === '>&' && fd === undefined) ||
        fd === undefined ||
        fd === 1;
      if (isStderrOnly) {
        stderrOnlyWriteTargets.push(target);
      }
      if (affectsStdout) {
        hasNonNullStdoutWriteRedir = true;
      }
    }
  }

  return {
    cleanTokens,
    writeTargets,
    stderrOnlyWriteTargets,
    hasNonNullWriteRedir,
    hasNonNullStdoutWriteRedir,
    redirections,
  };
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly keepBody: boolean;
}

function readHeredocDelimiter(line: string, startIndex: number): { delimiter: string; nextIndex: number } {
  let i = startIndex;
  const n = line.length;
  while (i < n && (line[i] === ' ' || line[i] === '\t')) i++;

  let delimiter = '';
  let inSingle = false;
  let inDouble = false;

  while (i < n) {
    const ch = line[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else delimiter += ch;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < n) {
        const next = line[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          delimiter += next;
          i += 2;
          continue;
        }
      }
      if (ch === '"') inDouble = false;
      else delimiter += ch;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === ';' || ch === '&' || ch === '|' || ch === '<' || ch === '>' || ch === '(' || ch === ')') {
      break;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      delimiter += line[i + 1]!;
      i += 2;
      continue;
    }
    delimiter += ch;
    i++;
  }

  return { delimiter, nextIndex: i };
}

const SCRIPT_FILE_INTERPRETER_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'mksh',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'php',
]);

const SCRIPT_INTERPRETER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sh: new Set(['-o', '+o']),
  bash: new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']),
  zsh: new Set(['-o', '+o']),
  dash: new Set(['-o', '+o']),
  ksh: new Set(['-o', '+o']),
  ash: new Set(['-o', '+o']),
  mksh: new Set(['-o', '+o']),
  python: new Set(['-W', '-X', '-Q']),
  python3: new Set(['-W', '-X', '-Q']),
  node: new Set(['-r', '--require', '--import', '--loader', '--conditions', '-C']),
  ruby: new Set(['-I', '-r', '-C', '-E', '-F', '-K']),
  perl: new Set(['-I', '-M', '-m', '-x']),
  php: new Set(['-d', '-c', '-z']),
};

function isInterpreterStdinExecutable(bin: string, args: readonly ShellToken[]): boolean {
  if (!SCRIPT_FILE_INTERPRETER_BINS.has(bin)) return true;
  const isShell = SHELL_WRAPPER_BINS.has(bin);
  const valueFlags = SCRIPT_INTERPRETER_VALUE_FLAGS[bin];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!.text;
    if (tok === '--') return true;
    if (tok === '-') return true;
    if (isShell && /^-[A-Za-z]*s[A-Za-z]*$/u.test(tok)) return true;
    if (tok.startsWith('-') || (isShell && tok.startsWith('+'))) {
      if (valueFlags?.has(tok)) {
        i += 1;
      }
      continue;
    }
    // First positional before `-` is an explicit script file path (e.g. `python3 scripts/flow_save.py ... - <<'EOF'`);
    // stdin is data passed to that script rather than inline code executed by the interpreter.
    return false;
  }
  return true;
}

function isHeredocHeaderExecutable(
  line: string,
  operatorIndex: number,
  executableBins: ReadonlySet<string>,
): boolean {
  const statements = splitShellStatements(line);
  // Locate the statement containing the heredoc operator by character fallback search.
  // Checking unwrapped bin of every pipe segment in the matching statement catches
  // both `sudo -u root bash <<EOF` and `cat <<EOF | bash`.
  const beforeOp = line.slice(0, operatorIndex);
  const matchingStmt = findStatementForOffset(line, operatorIndex, statements);
  const pipeSegs = splitShellPipeSegments(matchingStmt);

  // Check if the segment before `<<` or any downstream pipe segment is executable.
  const checkSeg = (seg: string): boolean => {
    const rawTokens = tokenizeShellSegment(seg);
    const { cleanTokens } = extractShellRedirections(rawTokens);
    const unwrapped = unwrapCommandPrefix(cleanTokens);
    const head = unwrapped.innerTokens[0];
    if (!head) return false;
    const bin = shellCommandBasename(head.text);
    if (!executableBins.has(bin)) return false;
    return isInterpreterStdinExecutable(bin, unwrapped.innerTokens.slice(1));
  };

  if (pipeSegs.some(checkSeg)) {
    return true;
  }

  // Fallback check on the immediate prefix before `<<` if statement splitting stripped parens.
  if (beforeOp.trim().length > 0 && pipeSegs.length === 0) {
    return checkSeg(beforeOp);
  }
  return false;
}

function findStatementForOffset(
  line: string,
  operatorIndex: number,
  statements: readonly string[],
): string {
  if (statements.length <= 1) return statements[0] ?? line;
  let searchFrom = 0;
  for (const stmt of statements) {
    const pos = line.indexOf(stmt, searchFrom);
    if (pos === -1) continue;
    const end = pos + stmt.length;
    if (operatorIndex >= pos && operatorIndex < end) {
      return stmt;
    }
    searchFrom = end;
  }
  return statements[statements.length - 1] ?? line;
}

/**
 * Quote-aware heredoc body stripper.
 *
 * Keeps heredoc bodies whose header command (after `unwrapCommandPrefix`) or a
 * downstream pipe segment executes the body via an interpreter in `executableBins`
 * (e.g. `bash`, `sudo -u root bash`, `timeout 10 bash`, `cat <<EOF | bash`).
 * Data-sink heredocs (`cat`, `tee`, `grep`, etc.) have their body lines blanked
 * while preserving line count and delimiter structure.
 */
export function stripSafeShellHeredocs(
  command: string,
  executableBins: ReadonlySet<string> = EXECUTABLE_HEREDOC_BINS,
): string {
  if (!command.includes('<<')) return command;

  const lines = command.split('\n');
  const out: string[] = [];
  const pending: PendingHeredoc[] = [];
  let inSingle = false;
  let inDouble = false;

  for (const rawLine of lines) {
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const cr = rawLine.endsWith('\r') ? '\r' : '';

    if (pending.length > 0) {
      const current = pending[0]!;
      const candidate = current.stripTabs ? lineNoCr.replace(/^\t+/u, '') : lineNoCr;
      if (candidate === current.delimiter) {
        pending.shift();
        out.push(rawLine);
      } else {
        out.push(current.keepBody ? rawLine : cr);
      }
      continue;
    }

    out.push(rawLine);

    let inBacktick = false;
    for (let i = 0; i < lineNoCr.length; i++) {
      const ch = lineNoCr[i]!;
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '\\') {
        i++;
        continue;
      }
      if (inBacktick) {
        if (ch === '`') inBacktick = false;
        continue;
      }
      if (inDouble) {
        if (ch === '"') {
          inDouble = false;
          continue;
        }
        if (ch === '`') inBacktick = true;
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
      if (ch === '`') {
        inBacktick = true;
        continue;
      }
      if (isCommentStart(lineNoCr, i)) {
        break;
      }
      if (ch === '<' && lineNoCr[i + 1] === '<' && lineNoCr[i - 1] !== '<' && lineNoCr[i + 2] !== '<') {
        const stripTabs = lineNoCr[i + 2] === '-';
        const delimStart = stripTabs ? i + 3 : i + 2;
        const { delimiter, nextIndex } = readHeredocDelimiter(lineNoCr, delimStart);
        if (delimiter.length > 0) {
          const keepBody = isHeredocHeaderExecutable(lineNoCr, i, executableBins);
          pending.push({ delimiter, stripTabs, keepBody });
        }
        i = nextIndex - 1;
      }
    }
  }

  return out.join('\n');
}

function isAttachedShortFlag(token: string, flags: ReadonlySet<string>): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length <= 2) return false;
  return flags.has(token.slice(0, 2));
}

function extractSplitStringFlagValue(args: readonly ShellToken[], idx: number): { value: string; consumed: number } | undefined {
  const t = args[idx]!.text;
  if (t === '-S' || t === '--split-string') {
    if (idx + 1 < args.length) {
      return { value: args[idx + 1]!.text, consumed: 2 };
    }
    return undefined;
  }
  if (t.startsWith('--split-string=')) {
    return { value: t.slice('--split-string='.length), consumed: 1 };
  }
  if (t.startsWith('-S') && t.length > 2) {
    return { value: t.slice(2), consumed: 1 };
  }
  return undefined;
}

/**
 * Unwraps leading `ENV=val` assignments and transparent/privilege/timeout
 * wrapper commands (`sudo`, `doas`, `su`, `env` including `-S`, `timeout`,
 * `gtimeout`, `nice`, `chrt`, `ionice`, `stdbuf`, `nohup`, `command`,
 * `builtin`, `exec`, `time`, `rtk`).
 */
export function unwrapCommandPrefix(tokens: readonly ShellToken[]): UnwrappedCommandPrefix {
  let stream: ShellToken[] = [...tokens];
  const envAssignments: EnvAssignmentEntry[] = [];
  const wrapperBins: string[] = [];
  let privileged = false;
  let hadTimeoutWrapper = false;

  for (let steps = 0; steps < MAX_PREFIX_UNWRAP_STEPS && stream.length > 0; steps++) {
    // 1. Leading ENV=val assignments.
    const envAssign = parseEnvAssignmentToken(stream[0]!);
    if (envAssign) {
      envAssignments.push(envAssign);
      stream = stream.slice(1);
      continue;
    }

    const base = shellCommandBasename(stream[0]!.text);

    // 2. Privilege wrappers: sudo, doas, su.
    if (base === 'sudo' || base === 'doas') {
      const valueFlags = base === 'sudo' ? SUDO_VALUE_FLAGS : DOAS_VALUE_FLAGS;
      privileged = true;
      wrapperBins.push(base);
      let idx = 1;
      let endOfFlags = false;
      while (idx < stream.length) {
        const tok = stream[idx]!;
        const t = tok.text;
        if (!endOfFlags && t === '--') {
          endOfFlags = true;
          idx += 1;
          continue;
        }
        if (!endOfFlags && t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) {
            idx += 1;
            continue;
          }
          if (isAttachedShortFlag(t, valueFlags)) {
            idx += 1;
            continue;
          }
          if (valueFlags.has(t) && idx + 1 < stream.length) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        const inlineEnv = parseEnvAssignmentToken(tok);
        if (inlineEnv) {
          envAssignments.push(inlineEnv);
          idx += 1;
          continue;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    if (base === 'su') {
      privileged = true;
      let idx = 1;
      let hasCommandFlag = false;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/u.test(t) || t === '--command' || t.startsWith('--command=')) {
          hasCommandFlag = true;
          break;
        }
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t === '-') {
          idx += 1;
          continue;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (SU_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
          } else {
            idx += 1;
          }
          continue;
        }
        break;
      }
      if (hasCommandFlag) {
        // Keep `su -c ...` intact so nested extractors still see its script payload.
        break;
      }
      wrapperBins.push(base);
      stream = stream.slice(idx);
      continue;
    }

    // 3. `env` (including `-S` / `--split-string`).
    if (base === 'env') {
      wrapperBins.push(base);
      let idx = 1;
      let endOfFlags = false;
      let spliced: ShellToken[] | undefined;
      while (idx < stream.length) {
        const tok = stream[idx]!;
        const t = tok.text;
        if (!endOfFlags && t === '--') {
          idx += 1;
          break;
        }
        if (!endOfFlags) {
          const splitRes = extractSplitStringFlagValue(stream, idx);
          if (splitRes) {
            spliced = tokenizeShellSegment(splitRes.value);
            idx += splitRes.consumed;
            break;
          }
        }
        if (!endOfFlags && t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) {
            idx += 1;
            continue;
          }
          if (isAttachedShortFlag(t, ENV_VALUE_FLAGS)) {
            idx += 1;
            continue;
          }
          if (ENV_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        const inlineEnv = parseEnvAssignmentToken(tok);
        if (inlineEnv) {
          envAssignments.push(inlineEnv);
          idx += 1;
          continue;
        }
        break;
      }
      stream = spliced ? [...spliced, ...stream.slice(idx)] : stream.slice(idx);
      continue;
    }

    // 4. `timeout` / `gtimeout`.
    if (TIMEOUT_BINS.has(base)) {
      hadTimeoutWrapper = true;
      wrapperBins.push(base);
      let idx = 1;
      let sawDuration = false;
      let endOfFlags = false;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (!endOfFlags && t === '--') {
          endOfFlags = true;
          idx += 1;
          continue;
        }
        if (!endOfFlags && t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) {
            idx += 1;
            continue;
          }
          if (isAttachedShortFlag(t, TIMEOUT_VALUE_FLAGS)) {
            idx += 1;
            continue;
          }
          if (TIMEOUT_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        if (!sawDuration && TIMEOUT_DURATION_RE.test(t)) {
          sawDuration = true;
          idx += 1;
          continue;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    // 5. `nice`, `chrt`, `ionice`, `stdbuf`.
    if (base === 'nice') {
      wrapperBins.push(base);
      let idx = 1;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) {
            idx += 1;
            continue;
          }
          if (isAttachedShortFlag(t, NICE_VALUE_FLAGS)) {
            idx += 1;
            continue;
          }
          if (NICE_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    if (base === 'chrt') {
      wrapperBins.push(base);
      let idx = 1;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t.startsWith('-') && t.length > 1) {
          idx += 1;
          continue;
        }
        if (/^\d+$/u.test(t)) {
          idx += 1;
          break;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    if (base === 'ionice') {
      wrapperBins.push(base);
      let idx = 1;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) {
            idx += 1;
            continue;
          }
          if (isAttachedShortFlag(t, IONICE_VALUE_FLAGS)) {
            idx += 1;
            continue;
          }
          if (IONICE_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    if (base === 'stdbuf') {
      wrapperBins.push(base);
      let idx = 1;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) {
            idx += 1;
            continue;
          }
          if (isAttachedShortFlag(t, STDBUF_VALUE_FLAGS)) {
            idx += 1;
            continue;
          }
          if (STDBUF_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
            continue;
          }
          idx += 1;
          continue;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    // 6. Simple prefix wrappers: nohup, command, builtin, exec, time, rtk.
    if (base === 'command') {
      let idx = 1;
      let isLookup = false;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t === '-v' || t === '-V' || /^-[p]*[vV][pvV]*$/u.test(t)) {
          isLookup = true;
          break;
        }
        if (t === '-p') {
          idx += 1;
          continue;
        }
        break;
      }
      if (isLookup) break;
      wrapperBins.push(base);
      stream = stream.slice(idx);
      continue;
    }

    if (base === 'exec') {
      wrapperBins.push(base);
      let idx = 1;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (EXEC_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
          } else {
            idx += 1;
          }
          continue;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    if (base === 'time') {
      wrapperBins.push(base);
      let idx = 1;
      while (idx < stream.length) {
        const t = stream[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) {
            idx += 1;
            continue;
          }
          if (TIME_VALUE_FLAGS.has(t) && idx + 1 < stream.length) {
            idx += 2;
          } else {
            idx += 1;
          }
          continue;
        }
        break;
      }
      stream = stream.slice(idx);
      continue;
    }

    if (base === 'nohup' || base === 'builtin' || base === 'rtk') {
      wrapperBins.push(base);
      let idx = 1;
      if (idx < stream.length && stream[idx]!.text === '--') {
        idx += 1;
      }
      stream = stream.slice(idx);
      continue;
    }

    break;
  }

  return {
    privileged,
    hadTimeoutWrapper,
    envAssignments,
    innerTokens: stream,
    wrapperBins,
  };
}

/**
 * Extracts the inline command string passed to a shell wrapper's `-c` flag
 * (including combined flags like `-lc`, `-ec`, `-xc`, `-euo pipefail -c`,
 * value flags like `--rcfile` / `--init-file` / `-o` / `+o` / `-O` / `+O`,
 * and `-c -- <script>`).
 * Returns `undefined` if no `-c` script string is found.
 */
export function extractShellWrapperCommand(tokens: readonly ShellToken[]): string | undefined {
  if (tokens.length === 0) return undefined;
  const bin = shellCommandBasename(tokens[0]!.text);
  if (!SHELL_WRAPPER_BINS.has(bin)) return undefined;

  const args = tokens.slice(1);
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (t === '--') {
      break;
    }
    if (t.startsWith('--rcfile=') || t.startsWith('--init-file=')) {
      continue;
    }
    if (SHELL_VALUE_FLAGS.has(t) || /^[-+][A-Za-z]*[oO]$/u.test(t)) {
      i++;
      continue;
    }
    if (t === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/u.test(t)) {
      let scriptIdx = i + 1;
      if (scriptIdx < args.length && args[scriptIdx]!.text === '--') {
        scriptIdx += 1;
      }
      return scriptIdx < args.length ? args[scriptIdx]!.text : undefined;
    }
    if (t.startsWith('-') || t.startsWith('+')) {
      continue;
    }
    // First positional non-flag arg is a script file path (e.g. `bash script.sh`)
    break;
  }

  return undefined;
}

/**
 * Extracts nested shell/command payloads from:
 * - shell wrappers (`sh`/`bash`/`zsh`/`dash`/`ksh`/`ash`/`mksh` `-c`, `-lc`, `-ec`, `-c --`)
 * - `eval <args...>`
 * - `env -S "<cmd>"` / `--split-string "<cmd>"`
 * - `xargs [flags] <cmd...>`
 * - `su [flags] -c "<cmd>"`
 */
export function extractNestedShellCommands(tokens: readonly ShellToken[]): readonly string[] {
  const out: string[] = [];
  if (tokens.length === 0) return out;

  // Scan leading wrappers first so `env -S "<cmd>"` is captured before `unwrapCommandPrefix` splices it.
  let scanIdx = 0;
  while (scanIdx < tokens.length) {
    const tok = tokens[scanIdx]!;
    if (parseEnvAssignmentToken(tok)) {
      scanIdx += 1;
      continue;
    }
    const base = shellCommandBasename(tok.text);
    if (base === 'env') {
      let idx = scanIdx + 1;
      let endOfFlags = false;
      while (idx < tokens.length) {
        const cur = tokens[idx]!;
        const t = cur.text;
        if (!endOfFlags && t === '--') {
          idx += 1;
          break;
        }
        if (!endOfFlags) {
          const splitRes = extractSplitStringFlagValue(tokens, idx);
          if (splitRes) {
            if (splitRes.value.trim().length > 0) {
              out.push(splitRes.value);
            }
            return out;
          }
        }
        if (!endOfFlags && t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) idx += 1;
          else if (isAttachedShortFlag(t, ENV_VALUE_FLAGS)) idx += 1;
          else if (ENV_VALUE_FLAGS.has(t) && idx + 1 < tokens.length) idx += 2;
          else idx += 1;
          continue;
        }
        if (parseEnvAssignmentToken(cur)) {
          idx += 1;
          continue;
        }
        break;
      }
      scanIdx = idx;
      continue;
    }
    if (base === 'sudo' || base === 'doas') {
      const vf = base === 'sudo' ? SUDO_VALUE_FLAGS : DOAS_VALUE_FLAGS;
      let idx = scanIdx + 1;
      while (idx < tokens.length) {
        const t = tokens[idx]!.text;
        if (t === '--') {
          idx += 1;
          break;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) idx += 1;
          else if (isAttachedShortFlag(t, vf)) idx += 1;
          else if (vf.has(t) && idx + 1 < tokens.length) idx += 2;
          else idx += 1;
          continue;
        }
        if (parseEnvAssignmentToken(tokens[idx]!)) {
          idx += 1;
          continue;
        }
        break;
      }
      scanIdx = idx;
      continue;
    }
    if (TIMEOUT_BINS.has(base)) {
      let idx = scanIdx + 1;
      let sawDur = false;
      while (idx < tokens.length) {
        const t = tokens[idx]!.text;
        if (t === '--') {
          idx += 1;
          continue;
        }
        if (t.startsWith('-') && t.length > 1) {
          if (t.startsWith('--') && t.includes('=')) idx += 1;
          else if (isAttachedShortFlag(t, TIMEOUT_VALUE_FLAGS)) idx += 1;
          else if (TIMEOUT_VALUE_FLAGS.has(t) && idx + 1 < tokens.length) idx += 2;
          else idx += 1;
          continue;
        }
        if (!sawDur && TIMEOUT_DURATION_RE.test(t)) {
          sawDur = true;
          idx += 1;
          continue;
        }
        break;
      }
      scanIdx = idx;
      continue;
    }
    if (base === 'nohup' || base === 'builtin' || base === 'rtk') {
      scanIdx += 1;
      if (scanIdx < tokens.length && tokens[scanIdx]!.text === '--') scanIdx += 1;
      continue;
    }
    break;
  }

  const { innerTokens } = unwrapCommandPrefix(tokens);
  if (innerTokens.length === 0) return out;

  const bin = shellCommandBasename(innerTokens[0]!.text);

  if (SHELL_WRAPPER_BINS.has(bin)) {
    const script = extractShellWrapperCommand(innerTokens);
    if (script !== undefined && script.trim().length > 0) {
      out.push(script);
    }
    return out;
  }

  if (bin === 'su') {
    for (let i = 1; i < innerTokens.length; i++) {
      const t = innerTokens[i]!.text;
      if (t === '--') break;
      if (t === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/u.test(t) || t === '--command') {
        if (i + 1 < innerTokens.length && innerTokens[i + 1]!.text.trim().length > 0) {
          out.push(innerTokens[i + 1]!.text);
        }
        break;
      }
      if (t.startsWith('--command=')) {
        const val = t.slice('--command='.length);
        if (val.trim().length > 0) out.push(val);
        break;
      }
      if (SU_VALUE_FLAGS.has(t) && i + 1 < innerTokens.length) {
        i++;
      }
    }
    return out;
  }

  if (bin === 'eval') {
    const args = innerTokens.slice(1);
    const startIdx = args[0]?.text === '--' ? 1 : 0;
    const joined = args
      .slice(startIdx)
      .map((tok) => tok.text)
      .join(' ')
      .trim();
    if (joined.length > 0) {
      out.push(joined);
    }
    return out;
  }

  if (bin === 'xargs') {
    const { subIdx } = parseSubcommandSkippingFlags(
      innerTokens.slice(1),
      XARGS_VALUE_FLAGS,
      XARGS_ATTACHED_SHORT_PREFIXES,
    );
    if (subIdx >= 0) {
      const targetTokens = innerTokens.slice(1 + subIdx);
      const cmdStr = targetTokens
        .map((tok) => tok.raw)
        .join(' ')
        .trim();
      if (cmdStr.length > 0) {
        out.push(cmdStr);
      }
    }
    return out;
  }

  return out;
}

/**
 * Parses `git [global flags] <subcommand> [subcommand args...]` skipping all
 * value-taking global flags (`-C`, `-c`, `--git-dir`, `--work-tree`, etc.),
 * recording `gitCwdArg` (last `-C`), `gitDirArg`, `workTreeArg`, and `globalFlags`.
 */
export function parseGitCommandTokens(tokens: readonly ShellToken[]): GitCommandParseResult {
  const globalFlags: string[] = [];
  let gitCwdArg: string | undefined;
  let gitDirArg: string | undefined;
  let workTreeArg: string | undefined;

  let idx = 1;
  while (idx < tokens.length) {
    const t = tokens[idx]!.text;
    if (t === '-h' || t === '--help' || t === '-v' || t === '--version') {
      return {
        subcommand: '',
        subIdx: idx,
        subArgs: [],
        hadHelpOrVersionBeforeSubcmd: true,
        ...(gitCwdArg !== undefined ? { gitCwdArg } : {}),
        ...(gitDirArg !== undefined ? { gitDirArg } : {}),
        ...(workTreeArg !== undefined ? { workTreeArg } : {}),
        globalFlags,
      };
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(t)) {
      globalFlags.push(t);
      if (idx + 1 < tokens.length) {
        const val = tokens[idx + 1]!.text;
        globalFlags.push(val);
        if (t === '-C') gitCwdArg = val;
        else if (t === '--git-dir') gitDirArg = val;
        else if (t === '--work-tree') workTreeArg = val;
        idx += 2;
      } else {
        idx += 1;
      }
      continue;
    }
    if (t.startsWith('-C') && t.length > 2) {
      globalFlags.push(t);
      gitCwdArg = t.slice(2);
      idx += 1;
      continue;
    }
    if (t.startsWith('--git-dir=')) {
      globalFlags.push(t);
      gitDirArg = t.slice('--git-dir='.length);
      idx += 1;
      continue;
    }
    if (t.startsWith('--work-tree=')) {
      globalFlags.push(t);
      workTreeArg = t.slice('--work-tree='.length);
      idx += 1;
      continue;
    }
    if (
      (t.startsWith('-c') && t.length > 2) ||
      t.startsWith('--namespace=') ||
      t.startsWith('--super-prefix=') ||
      t.startsWith('--config-env=') ||
      t.startsWith('--exec-path=') ||
      t.startsWith('--list-cmds=')
    ) {
      globalFlags.push(t);
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_BOOL_FLAGS.has(t)) {
      globalFlags.push(t);
      idx += 1;
      continue;
    }
    if (t === '--') {
      idx += 1;
      break;
    }
    if (t.startsWith('-')) {
      globalFlags.push(t);
      idx += 1;
      continue;
    }
    break;
  }

  const subcommand = tokens[idx]?.text ?? '';
  const subArgs = idx < tokens.length ? tokens.slice(idx + 1) : [];
  return {
    subcommand,
    subIdx: idx,
    subArgs,
    hadHelpOrVersionBeforeSubcmd: false,
    ...(gitCwdArg !== undefined ? { gitCwdArg } : {}),
    ...(gitDirArg !== undefined ? { gitDirArg } : {}),
    ...(workTreeArg !== undefined ? { workTreeArg } : {}),
    globalFlags,
  };
}

function isProtectedBranchName(ref: string): boolean {
  return PROTECTED_BRANCH_EXACT_RE.test(ref);
}

/**
 * Parses `git push` subcommand arguments accurately, distinguishing attached
 * push options (`-o<val>`) from short flag clusters (`-n`, `-f`, `-d`),
 * and inspecting refspecs for forced pushes, deletions, and protected branch targets.
 */
export function parseGitPushDetails(subArgs: readonly ShellToken[]): GitPushDetails {
  let isDryRun = false;
  let isForce = false;
  let isDelete = false;
  let isMirror = false;
  let repoFlag: string | undefined;
  const positionals: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < subArgs.length; i++) {
    const t = subArgs[i]!.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (t === '--dry-run') {
        isDryRun = true;
        continue;
      }
      if (
        t === '--force' ||
        t === '--force-with-lease' ||
        t.startsWith('--force-with-lease=') ||
        t === '--force-if-includes'
      ) {
        isForce = true;
        continue;
      }
      if (t === '--delete') {
        isDelete = true;
        continue;
      }
      if (t === '--mirror') {
        isMirror = true;
        continue;
      }
      if (t === '--repo') {
        if (i + 1 < subArgs.length) {
          repoFlag = subArgs[i + 1]!.text;
          i += 1;
        }
        continue;
      }
      if (t.startsWith('--repo=')) {
        repoFlag = t.slice('--repo='.length);
        continue;
      }
      if (t.startsWith('--') && t.includes('=')) {
        continue;
      }
      if (GIT_PUSH_VALUE_FLAGS.has(t)) {
        if (i + 1 < subArgs.length) i += 1;
        continue;
      }
      if (!t.startsWith('--')) {
        for (let k = 1; k < t.length; k++) {
          const ch = t[k]!;
          if (ch === 'o') {
            // Everything after `-o` is the attached push option value, never flag letters.
            break;
          }
          if (ch === 'n') isDryRun = true;
          else if (ch === 'f') isForce = true;
          else if (ch === 'd') isDelete = true;
        }
        continue;
      }
      continue;
    }
    positionals.push(t);
  }

  const remote = repoFlag !== undefined ? repoFlag : positionals[0];
  const refspecs = repoFlag !== undefined ? positionals : positionals.slice(1);

  let targetsProtectedBranch = false;
  let isCrossBranchMergeToProtected = false;

  for (const rawSpec of refspecs) {
    let spec = rawSpec;
    if (spec.startsWith('+')) {
      isForce = true;
      spec = spec.slice(1);
    }
    const colon = spec.indexOf(':');
    if (colon >= 0) {
      const src = spec.slice(0, colon);
      const dst = spec.slice(colon + 1);
      if (src.length === 0) {
        isDelete = true;
      }
      if (isProtectedBranchName(dst)) {
        targetsProtectedBranch = true;
        if (src.length > 0 && !isProtectedBranchName(src)) {
          isCrossBranchMergeToProtected = true;
        }
      }
    } else if (isProtectedBranchName(spec)) {
      targetsProtectedBranch = true;
    }
  }

  return {
    isDryRun,
    isForce,
    isDelete,
    isMirror,
    ...(remote !== undefined ? { remote } : {}),
    refspecs,
    targetsProtectedBranch,
    isCrossBranchMergeToProtected,
  };
}

/**
 * Parses `git merge` subcommand arguments, handling optional-value `-S`/`--gpg-sign`
 * cleanly so it never consumes the next option or target.
 */
export function parseGitMergeDetails(subArgs: readonly ShellToken[]): GitMergeDetails {
  let isAbortOrContinue = false;
  let isFfOnly = false;
  const targets: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < subArgs.length; i++) {
    const t = subArgs[i]!.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (t === '--abort' || t === '--continue' || t === '--quit') {
        isAbortOrContinue = true;
        continue;
      }
      if (t === '--ff-only') {
        isFfOnly = true;
        continue;
      }
      if (t === '--no-ff' || t === '--ff') {
        isFfOnly = false;
        continue;
      }
      if (t === '-S' || t === '--gpg-sign' || t.startsWith('--gpg-sign=')) {
        // Optional-value flag: never consume the following argument.
        continue;
      }
      if (t.startsWith('--') && t.includes('=')) {
        continue;
      }
      if (GIT_MERGE_VALUE_FLAGS.has(t)) {
        if (i + 1 < subArgs.length) i += 1;
        continue;
      }
      if (!t.startsWith('--')) {
        for (let k = 1; k < t.length; k++) {
          const ch = t[k]!;
          if (ch === 'm' || ch === 's' || ch === 'X' || ch === 'F') {
            if (k === t.length - 1 && i + 1 < subArgs.length) {
              i += 1;
            }
            break;
          }
          // `S` is optional-value and does not consume next arg.
        }
        continue;
      }
      continue;
    }
    targets.push(t);
  }

  const isSafeSyncOnly =
    isAbortOrContinue ||
    isFfOnly ||
    (targets.length > 0 && targets.every((target) => SAFE_MERGE_SYNC_TARGET_RE.test(target)));

  return {
    isAbortOrContinue,
    isFfOnly,
    targets,
    isSafeSyncOnly,
  };
}

/**
 * Unwraps leading privilege escalation wrappers (`sudo`, `doas`, `su`) along
 * with their option flags and inline `KEY=VAL` environment assignments.
 */
export function unwrapPrivilegeTokens(tokens: readonly ShellToken[]): PrivilegeUnwrapResult {
  let idx = 0;
  let privileged = false;

  while (idx < tokens.length) {
    const base = shellCommandBasename(tokens[idx]!.text);
    if (!PRIVILEGE_WRAPPER_BINS.has(base)) {
      break;
    }
    privileged = true;
    idx += 1;

    let endOfFlags = false;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      const t = tok.text;
      if (!endOfFlags && t === '--') {
        endOfFlags = true;
        idx += 1;
        continue;
      }
      if (!endOfFlags && t.startsWith('-') && t.length > 1) {
        if (PRIVILEGE_VALUE_FLAGS.has(t) && idx + 1 < tokens.length) {
          idx += 2;
        } else {
          idx += 1;
        }
        continue;
      }
      if (!tok.wasQuoted && ENV_ASSIGNMENT_PARSE_RE.test(t)) {
        idx += 1;
        continue;
      }
      break;
    }
  }

  return {
    privileged,
    innerTokens: tokens.slice(idx),
  };
}

/**
 * Parses CLI commands with leading or interleaved value flags (e.g. `kubectl -n prod delete`,
 * `gh pr -R owner/repo merge 42`, `docker --context prod push img`) by skipping flags and
 * their values to locate subcommands and positional arguments.
 */
export function parseSubcommandSkippingFlags(
  args: readonly ShellToken[],
  valueFlags: ReadonlySet<string>,
  attachedValuePrefixes: readonly string[] | ReadonlySet<string> = [],
): SubcommandParseResult {
  const positionals: string[] = [];
  let subcommand = '';
  let subIdx = -1;
  let endOfFlags = false;
  let hadFlagsBeforeSubcmd = false;
  let hadHelpOrVersionBeforeSubcmd = false;

  const matchesAttachedPrefix = (flag: string): boolean => {
    for (const prefix of attachedValuePrefixes) {
      if (flag.startsWith(prefix) && flag.length > prefix.length) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (!endOfFlags && t === '--') {
      endOfFlags = true;
      if (subIdx === -1) hadFlagsBeforeSubcmd = true;
      continue;
    }
    if (!endOfFlags && t.startsWith('-') && t.length > 1) {
      if (subIdx === -1) {
        hadFlagsBeforeSubcmd = true;
        if (t === '-h' || t === '--help' || t === '--version') {
          hadHelpOrVersionBeforeSubcmd = true;
        }
      }
      if (t.startsWith('--') && t.includes('=')) {
        continue;
      }
      if (!t.startsWith('--') && matchesAttachedPrefix(t)) {
        continue;
      }
      if (valueFlags.has(t) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }

    if (subIdx === -1) {
      subIdx = i;
      subcommand = t;
    }
    positionals.push(t);
  }

  return {
    subcommand,
    subIdx,
    subArgs: subIdx >= 0 ? args.slice(subIdx + 1) : [],
    positionals,
    hadFlagsBeforeSubcmd,
    hadHelpOrVersionBeforeSubcmd,
  };
}
