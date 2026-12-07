/**
 * Pure shell command tokenization, redirection splitting, subshell/substitution
 * extraction, and git flag parsing helpers for the Vigil domain layer.
 *
 * Strictly pure & 0-I/O: zero Node modules, zero adapters, zero clocks.
 */

export interface ShellToken {
  readonly text: string;
  readonly raw: string;
  readonly wasQuoted: boolean;
}

export interface ShellRedirectionExtract {
  readonly cleanTokens: readonly ShellToken[];
  readonly writeTargets: readonly string[];
  readonly hasNonNullWriteRedir: boolean;
}

export interface GitCommandParseResult {
  readonly subcommand: string;
  readonly subIdx: number;
  readonly subArgs: readonly ShellToken[];
  readonly hadHelpOrVersionBeforeSubcmd: boolean;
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
]);

const ENV_ASSIGNMENT_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/u;

export const SHELL_WRAPPER_BINS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'mksh',
]);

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

export function shellCommandBasename(cmd: string): string {
  const normalized = cmd.replace(/\\/gu, '/');
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

/**
 * Scans forward from `$(` at `dollarIndex` to find the index of its matching `)`
 * (or `input.length` if unclosed), respecting single/double quotes, escapes,
 * backticks, nested `$(...)`, and subshell parentheses.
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
 * outside single quotes (including inside double quotes).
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
 * Splits a shell command string by a delimiter predicate at depth 0 outside
 * single/double quotes, backticks, `$(...)`, and subshell parentheses.
 */
export function splitOutsideQuotes(
  input: string,
  matchDelimiter: (str: string, index: number) => number,
): string[] {
  const parts: string[] = [];
  let start = 0;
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
        const piece = input.slice(start, i).trim();
        if (piece.length > 0) parts.push(piece);
        i += len - 1;
        start = i + 1;
      }
    }
  }
  const tail = input.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

export function splitShellStatements(command: string): string[] {
  return splitOutsideQuotes(command, (str, i) => {
    const two = str.slice(i, i + 2);
    if (two === '&&' || two === '||') return 2;
    const ch = str[i];
    if (ch === ';' || ch === '\n' || ch === '\r') return 1;
    return 0;
  });
}

export function splitShellPipeSegments(statement: string): string[] {
  return splitOutsideQuotes(statement, (str, i) => {
    if (str[i] === '|' && str[i + 1] !== '|' && str[i - 1] !== '|' && str[i - 1] !== '>') {
      return 1;
    }
    return 0;
  });
}

const TOKEN_START_REDIR_RE = /^(?:\d+(?:>>|>\||>|<<<|<<-|<<|<)|&>>|&>|>>|>\||>|<<<|<<-|<<|<)/u;

/**
 * Quote-aware shell segment tokenizer that splits unquoted attached I/O
 * redirections (e.g. `push>/tmp/log`, `"x"2>/dev/null`, `hi>/etc/hosts`)
 * into separate redirection tokens while preserving quoted strings and `$(...)`.
 */
export function tokenizeShellSegment(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  const n = segment.length;

  while (i < n) {
    while (i < n && /\s/.test(segment[i]!)) i++;
    if (i >= n) break;

    const startRedir = TOKEN_START_REDIR_RE.exec(segment.slice(i));
    if (startRedir) {
      const op = startRedir[0]!;
      tokens.push({ text: op, raw: op, wasQuoted: false });
      i += op.length;
      continue;
    }

    const tokenStart = i;
    let text = '';
    let wasQuoted = false;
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
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        wasQuoted = true;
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
      if (ch === '\\' && i + 1 < n) {
        text += segment[i + 1]!;
        i += 2;
        continue;
      }
      text += ch;
      i++;
    }

    const raw = segment.slice(tokenStart, i);
    tokens.push({ text, raw, wasQuoted });
  }

  return tokens;
}

/**
 * Strips unquoted I/O redirection operators and their targets from a token list,
 * recording non-`/dev/null`, non-fd-merge write redirection targets.
 */
export function extractShellRedirections(tokens: readonly ShellToken[]): ShellRedirectionExtract {
  const cleanTokens: ShellToken[] = [];
  const writeTargets: string[] = [];
  let hasNonNullWriteRedir = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.wasQuoted) {
      cleanTokens.push(tok);
      continue;
    }
    const t = tok.text;

    if (/^(?:\d*(?:>>?|>\||&>>?))$/u.test(t)) {
      const next = tokens[i + 1];
      if (next) {
        if (next.text !== '/dev/null' && !next.text.startsWith('&')) {
          hasNonNullWriteRedir = true;
          writeTargets.push(next.text);
        }
        i++;
      }
      continue;
    }
    const inlineRedir = /^(?:\d*(?:>>?|>\||&>>?))(.+)$/u.exec(t);
    if (inlineRedir) {
      const dest = inlineRedir[1]!;
      if (dest !== '/dev/null' && !dest.startsWith('&')) {
        hasNonNullWriteRedir = true;
        writeTargets.push(dest);
      }
      continue;
    }
    if (/^(?:\d*(?:<<?-?|<<<|<))$/u.test(t)) {
      if (tokens[i + 1]) i++;
      continue;
    }
    if (/^\d*<.*$/u.test(t)) {
      continue;
    }

    cleanTokens.push(tok);
  }

  return { cleanTokens, writeTargets, hasNonNullWriteRedir };
}

/**
 * Extracts the inline command string passed to a shell wrapper's `-c` flag
 * (including combined flags like `-lc`, `-ec`, `-xc`, or `-euo pipefail -c`).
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
    if (t === '-o' || t === '+o' || /^[-+][A-Za-z]*o$/u.test(t)) {
      i++;
      continue;
    }
    if (t === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/u.test(t)) {
      return i + 1 < args.length ? args[i + 1]!.text : undefined;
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
 * Parses `git [global flags] <subcommand> [subcommand args...]` skipping all
 * value-taking global flags (`-C`, `-c`, `--git-dir`, `--work-tree`, etc.).
 */
export function parseGitCommandTokens(tokens: readonly ShellToken[]): GitCommandParseResult {
  let idx = 1;
  while (idx < tokens.length) {
    const t = tokens[idx]!.text;
    if (t === '-h' || t === '--help' || t === '-v' || t === '--version') {
      return {
        subcommand: '',
        subIdx: idx,
        subArgs: [],
        hadHelpOrVersionBeforeSubcmd: true,
      };
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(t)) {
      idx += idx + 1 < tokens.length ? 2 : 1;
      continue;
    }
    if (
      t.startsWith('-C') ||
      t.startsWith('-c') ||
      t.startsWith('--git-dir=') ||
      t.startsWith('--work-tree=') ||
      t.startsWith('--namespace=') ||
      t.startsWith('--super-prefix=') ||
      t.startsWith('--config-env=') ||
      t.startsWith('--exec-path=') ||
      t.startsWith('--list-cmds=')
    ) {
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_BOOL_FLAGS.has(t)) {
      idx += 1;
      continue;
    }
    if (t === '--') {
      idx += 1;
      break;
    }
    if (t.startsWith('-')) {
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
      if (!tok.wasQuoted && ENV_ASSIGNMENT_TOKEN_RE.test(t)) {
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
  attachedShortPrefixes: readonly string[] = [],
): SubcommandParseResult {
  const positionals: string[] = [];
  let subcommand = '';
  let subIdx = -1;
  let endOfFlags = false;
  let hadFlagsBeforeSubcmd = false;
  let hadHelpOrVersionBeforeSubcmd = false;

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
      if (
        !t.startsWith('--') &&
        attachedShortPrefixes.some((prefix) => t.startsWith(prefix) && t.length > prefix.length)
      ) {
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
