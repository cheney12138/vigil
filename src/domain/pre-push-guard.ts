/**
 * Pure domain guard against blind-approval pre-push inline file mutations.
 *
 * Detects compound shell commands that mutate files inline (via heredoc/eval scripts,
 * in-place sed/perl/awk edits, shell write redirections, copy/move/extract/truncate/dd,
 * or patch application) strictly BEFORE a non-dry-run `git push` in the same command.
 * Because PreToolUse hooks run before the script executes, diff review cannot show
 * those uncommitted edits.
 *
 * Strictly pure & zero-I/O: no Node modules, no adapters, no app imports.
 */

import {
  type ShellRedirection,
  type ShellToken,
  SHELL_WRAPPER_BINS,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractShellRedirections,
  isEphemeralTempPath,
  parseGitCommandTokens,
  parseGitPushDetails,
  shellCommandBasename,
  splitShellPipeSegments,
  splitShellStatements,
  stripSafeShellHeredocs,
  tokenizeShellSegment,
  unwrapCommandPrefix,
} from './shell-command-utils.js';

export const PRE_PUSH_INLINE_MUTATION_RULE_ID = 'pre_push_inline_mutation_split';

export type PrePushInlineMutationKind =
  | 'inline_script_write'
  | 'in_place_edit'
  | 'shell_redirect_write'
  | 'patch_apply';

export interface PrePushInlineMutationMatch {
  readonly ruleId: typeof PRE_PUSH_INLINE_MUTATION_RULE_ID;
  readonly matchedKind: PrePushInlineMutationKind;
  readonly summary: string;
  readonly reason: string;
}

const PRE_PUSH_INLINE_MUTATION_REASON =
  '【Vigil 防盲批拆步】禁止在 git push 同一条命令前内嵌未落盘的改文件脚本（审阅时看不到真实 Diff）。请拆成两步：先完成文件修改与验证落盘，再单独发起 git add / git commit / git push 等待人工审阅。';

interface ParsedShellSegment {
  readonly rawTokens: readonly ShellToken[];
  readonly cleanTokens: readonly ShellToken[];
  readonly redirections: readonly ShellRedirection[];
  readonly heredocBodies: readonly string[];
  readonly headerRaw: string;
}

interface PendingHeredoc {
  readonly segIndex: number;
  readonly delimiter: string;
  readonly allowTabIndent: boolean;
  readonly headerBin: string;
}

const MAX_UNWRAP_DEPTH = 4;

const PYTHON_BIN_RE = /^(?:python|python2(?:\.\d+)?|python3(?:\.\d+)?)$/u;

const PYTHON_DIRECT_WRITE_CALLS: readonly string[] = [
  '.write_text',
  '.write_bytes',
  'shutil.copy',
  'shutil.copy2',
  'shutil.copyfile',
  'shutil.move',
  'os.replace',
  'os.rename',
  'os.remove',
  'os.unlink',
];

const NODE_WRITE_CALLS: readonly string[] = [
  'writeFileSync',
  'writeFile',
  'appendFileSync',
  'appendFile',
  'createWriteStream',
  'rmSync',
  'renameSync',
  'copyFileSync',
];

const RUBY_DIRECT_WRITE_CALLS: readonly string[] = [
  'File.write',
  'File.binwrite',
  'IO.write',
  'IO.binwrite',
];

const MKTEMP_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u;

const CP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-S', '--suffix', '-t', '--target-directory']);
const MV_VALUE_FLAGS: ReadonlySet<string> = new Set(['-S', '--suffix', '-t', '--target-directory']);
const INSTALL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-g',
  '--group',
  '-m',
  '--mode',
  '-o',
  '--owner',
  '-S',
  '--suffix',
  '-t',
  '--target-directory',
]);
const RSYNC_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e',
  '--rsh',
  '--exclude',
  '--include',
  '--exclude-from',
  '--include-from',
  '--filter',
  '--chmod',
  '--compare-dest',
  '--copy-dest',
  '--link-dest',
  '--backup-dir',
  '--temp-dir',
  '--partial-dir',
  '--log-file',
  '--out-format',
  '--bwlimit',
  '--timeout',
  '--contimeout',
  '--max-size',
  '--min-size',
  '--suffix',
  '--iconv',
  '--rsync-path',
  '--port',
  '-f',
  '-T',
  '-B',
]);
const TRUNCATE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-s',
  '--size',
  '-r',
  '--reference',
]);

const SCRIPT_HEREDOC_BINS: ReadonlySet<string> = new Set([
  'python',
  'python2',
  'python3',
  'node',
  'ruby',
]);

function isScriptInterpreterBin(bin: string): boolean {
  return PYTHON_BIN_RE.test(bin) || SCRIPT_HEREDOC_BINS.has(bin);
}

function unquoteSimple(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function hasPathTraversal(p: string): boolean {
  return p.split('/').some((seg) => seg === '..');
}

function isEphemeralTarget(rawPath: string, mktempVars: ReadonlySet<string>): boolean {
  const p = unquoteSimple(rawPath).trim();
  if (p.length === 0) return false;
  if (isEphemeralTempPath(p)) return true;

  // Also treat $TMP / ${TMP} / ${TMP:-/tmp} prefixes cleanly.
  for (const prefix of ['$TMP', '${TMP}', '${TMP:-/tmp}', '${TMPDIR:-/tmp}']) {
    if (p === prefix) return true;
    if (p.startsWith(`${prefix}/`) && !hasPathTraversal(p.slice(prefix.length + 1))) {
      return true;
    }
  }

  // Tracked mktemp variables: $T, ${T}, $T/sub, ${T}/sub
  if (mktempVars.size > 0) {
    for (const varName of mktempVars) {
      const bare = `$${varName}`;
      const braced = `\${${varName}}`;
      if (p === bare || p === braced) return true;
      if (p.startsWith(`${bare}/`) && !hasPathTraversal(p.slice(bare.length + 1))) return true;
      if (p.startsWith(`${braced}/`) && !hasPathTraversal(p.slice(braced.length + 1))) return true;
    }
  }

  return false;
}

function isQuotedLiteralArg(argText: string): boolean {
  const trimmed = argText.trim();
  if (trimmed.length < 2) return false;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (first === "'" && last === "'") {
    return !trimmed.slice(1, -1).includes("'");
  }
  if (first === '"' && last === '"') {
    const inner = trimmed.slice(1, -1);
    return !inner.includes('"') && !inner.includes('$(') && !inner.includes('`');
  }
  return false;
}

function isEphemeralLiteralArg(argText: string): boolean {
  const withoutKw = argText.trim().replace(/^(?:file|path)\s*=\s*/u, '');
  return isQuotedLiteralArg(withoutKw) && isEphemeralTempPath(unquoteSimple(withoutKw));
}

function makeMatch(
  matchedKind: PrePushInlineMutationKind,
  summary: string,
): PrePushInlineMutationMatch {
  return {
    ruleId: PRE_PUSH_INLINE_MUTATION_RULE_ID,
    matchedKind,
    summary,
    reason: PRE_PUSH_INLINE_MUTATION_REASON,
  };
}

/**
 * Quote-aware heredoc extractor that attaches body text to the owning line
 * while ignoring `<<` inside quotes or `<<<` here-strings.
 */
function splitLinesWithHeredocs(
  command: string,
): Array<{ readonly headerLine: string; readonly bodies: readonly { readonly bin: string; readonly text: string }[] }> {
  const lines = command.replace(/\r\n?/gu, '\n').split('\n');
  const result: Array<{ headerLine: string; bodies: Array<{ bin: string; text: string }> }> = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const entry = { headerLine: line, bodies: [] as Array<{ bin: string; text: string }> };
    result.push(entry);

    const pending: Array<{ delimiter: string; allowTabIndent: boolean; bin: string }> = [];
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;

    for (let k = 0; k < line.length; k += 1) {
      const ch = line[k]!;
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '\\') {
        k += 1;
        continue;
      }
      if (inBacktick) {
        if (ch === '`') inBacktick = false;
        continue;
      }
      if (inDouble) {
        if (ch === '"') inDouble = false;
        else if (ch === '`') inBacktick = true;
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
      if (ch === '#') {
        const prev = k > 0 ? line[k - 1]! : ' ';
        if (prev === ' ' || prev === '\t' || prev === ';' || prev === '&' || prev === '|' || prev === '(') {
          break;
        }
      }
      if (ch === '<' && line[k + 1] === '<' && line[k - 1] !== '<' && line[k + 2] !== '<') {
        let j = k + 2;
        let allowTabIndent = false;
        if (line[j] === '-') {
          allowTabIndent = true;
          j += 1;
        }
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
        let delimiter = '';
        let dSingle = false;
        let dDouble = false;
        while (j < line.length) {
          const dc = line[j]!;
          if (dSingle) {
            if (dc === "'") dSingle = false;
            else delimiter += dc;
            j += 1;
            continue;
          }
          if (dDouble) {
            if (dc === '\\' && j + 1 < line.length) {
              delimiter += line[j + 1]!;
              j += 2;
              continue;
            }
            if (dc === '"') dDouble = false;
            else delimiter += dc;
            j += 1;
            continue;
          }
          if (dc === ' ' || dc === '\t' || dc === ';' || dc === '&' || dc === '|' || dc === '<' || dc === '>' || dc === '(' || dc === ')') {
            break;
          }
          if (dc === "'") {
            dSingle = true;
            j += 1;
            continue;
          }
          if (dc === '"') {
            dDouble = true;
            j += 1;
            continue;
          }
          if (dc === '\\' && j + 1 < line.length) {
            delimiter += line[j + 1]!;
            j += 2;
            continue;
          }
          delimiter += dc;
          j += 1;
        }
        if (delimiter.length > 0) {
          // Determine the leading command bin of the segment containing this heredoc.
          const stmts = splitShellStatements(line.slice(0, k));
          const lastStmt = stmts[stmts.length - 1] ?? '';
          const pipes = splitShellPipeSegments(lastStmt);
          const lastSeg = pipes[pipes.length - 1] ?? '';
          const rawToks = tokenizeShellSegment(lastSeg);
          const { cleanTokens } = extractShellRedirections(rawToks);
          const { innerTokens } = unwrapCommandPrefix(cleanTokens);
          const bin = innerTokens[0] ? shellCommandBasename(innerTokens[0].text) : '';
          pending.push({ delimiter, allowTabIndent, bin });
        }
        k = j - 1;
      }
    }

    i += 1;
    for (const spec of pending) {
      const bodyLines: string[] = [];
      while (i < lines.length) {
        const bodyLine = lines[i]!;
        i += 1;
        const candidate = spec.allowTabIndent ? bodyLine.replace(/^\t+/u, '') : bodyLine;
        if (candidate === spec.delimiter) {
          break;
        }
        bodyLines.push(bodyLine);
      }
      entry.bodies.push({ bin: spec.bin, text: bodyLines.join('\n') });
    }
  }

  return result;
}

function collectOrderedSegments(
  command: string,
  depth = 0,
): ParsedShellSegment[] {
  if (typeof command !== 'string' || command.trim().length === 0) return [];
  const linesWithBodies = splitLinesWithHeredocs(command);
  const out: ParsedShellSegment[] = [];

  for (const { headerLine, bodies } of linesWithBodies) {
    const trimmedHeader = headerLine.trim();
    if (trimmedHeader.length === 0) continue;

    // Preserve any script-interpreter heredoc bodies to attach to their owning segment.
    const scriptBodies = bodies
      .filter((b) => isScriptInterpreterBin(b.bin))
      .map((b) => b.text);
    const shellBodies = bodies
      .filter((b) => SHELL_WRAPPER_BINS.has(b.bin))
      .map((b) => b.text);

    const stmts = splitShellStatements(trimmedHeader);
    for (const stmt of stmts) {
      const pipeSegs = splitShellPipeSegments(stmt);
      for (let pi = 0; pi < pipeSegs.length; pi += 1) {
        const segRaw = pipeSegs[pi]!.trim();
        if (segRaw.length === 0) continue;

        // First collect command substitutions inside this segment (they execute before the segment).
        if (depth < MAX_UNWRAP_DEPTH) {
          for (const sub of extractCommandSubstitutions(segRaw)) {
            if (!isMktempOnlyCommand(sub)) {
              out.push(...collectOrderedSegments(sub, depth + 1));
            }
          }
        }

        const rawTokens = tokenizeShellSegment(segRaw);
        const { cleanTokens, redirections } = extractShellRedirections(rawTokens);

        // Unwrap nested shell commands (`bash -c`, `sh -c`, `eval`, `env -S`, `xargs`).
        if (depth < MAX_UNWRAP_DEPTH) {
          const nestedList = extractNestedShellCommands(cleanTokens);
          if (nestedList.length > 0) {
            for (const nested of nestedList) {
              out.push(...collectOrderedSegments(nested, depth + 1));
            }
          }
        }

        const isOwnerOfHeredoc = pi === pipeSegs.length - 1;
        out.push({
          rawTokens,
          cleanTokens,
          redirections,
          heredocBodies: isOwnerOfHeredoc ? scriptBodies : [],
          headerRaw: segRaw,
        });
      }
    }

    // Shell interpreter heredoc bodies execute directly after the header line.
    if (depth < MAX_UNWRAP_DEPTH) {
      for (const body of shellBodies) {
        const strippedBody = stripSafeShellHeredocs(body);
        if (strippedBody.trim().length > 0) {
          out.push(...collectOrderedSegments(strippedBody, depth + 1));
        }
      }
    }
  }

  return out;
}

function isMktempOnlyCommand(cmd: string): boolean {
  const rawTokens = tokenizeShellSegment(cmd.trim());
  const { cleanTokens } = extractShellRedirections(rawTokens);
  const { innerTokens } = unwrapCommandPrefix(cleanTokens);
  if (innerTokens.length === 0) return false;
  return shellCommandBasename(innerTokens[0]!.text) === 'mktemp';
}

function recordMktempAssignments(
  seg: ParsedShellSegment,
  mktempVars: Set<string>,
): void {
  const { envAssignments } = unwrapCommandPrefix(seg.cleanTokens);
  for (const entry of envAssignments) {
    if (isMktempSubstitution(entry.value)) {
      mktempVars.add(entry.name);
    }
  }
  // Also handle standalone `T=$(mktemp)` / `export T=$(mktemp -d)` / `local T=$(mktemp)`
  let start = 0;
  if (
    seg.cleanTokens[0] &&
    (seg.cleanTokens[0].text === 'export' ||
      seg.cleanTokens[0].text === 'local' ||
      seg.cleanTokens[0].text === 'readonly')
  ) {
    start = 1;
  }
  for (let i = start; i < seg.cleanTokens.length; i += 1) {
    const tok = seg.cleanTokens[i]!;
    if (tok.wasQuoted) continue;
    const m = MKTEMP_ASSIGN_RE.exec(tok.text);
    if (m && isMktempSubstitution(m[2]!)) {
      mktempVars.add(m[1]!);
    }
  }
}

function isMktempSubstitution(value: string): boolean {
  const trimmed = value.trim();
  const subs = extractCommandSubstitutions(trimmed);
  if (subs.length !== 1) return false;
  const sub = subs[0]!;
  if (!isMktempOnlyCommand(sub)) return false;
  // Ensure the mktemp output isn't escaped with `..`
  const after = trimmed
    .replace(/\$\([^)]*\)/u, '')
    .replace(/`[^`]*`/u, '');
  if (hasPathTraversal(after)) return false;
  return true;
}

function isNonDryRunGitPushSegment(seg: ParsedShellSegment): boolean {
  const { innerTokens } = unwrapCommandPrefix(seg.cleanTokens);
  if (innerTokens.length === 0) return false;
  if (shellCommandBasename(innerTokens[0]!.text) !== 'git') return false;
  const git = parseGitCommandTokens(innerTokens);
  if (git.hadHelpOrVersionBeforeSubcmd || git.subcommand !== 'push') return false;

  // Check `--help` / `-h` before `--` (skipping push value flags and `-o*`).
  for (let i = 0; i < git.subArgs.length; i += 1) {
    const arg = git.subArgs[i]!.text;
    if (arg === '--') break;
    if (arg === '--help' || arg === '-h') return false;
    if (arg === '-o' || arg === '--push-option' || arg === '--repo' || arg === '--receive-pack' || arg === '--exec') {
      i += 1;
      continue;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k]!;
        if (ch === 'o') break;
        if (ch === 'h') return false;
      }
    }
  }

  return !parseGitPushDetails(git.subArgs).isDryRun;
}

function isGitSegment(seg: ParsedShellSegment): boolean {
  const { innerTokens } = unwrapCommandPrefix(seg.cleanTokens);
  return innerTokens.length > 0 && shellCommandBasename(innerTokens[0]!.text) === 'git';
}

function detectSedInPlaceEdit(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  let hasInPlace = false;
  let hasExplicitScript = false;
  const positionals: ShellToken[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const t = tok.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (t === '--in-place' || t.startsWith('--in-place=')) {
        hasInPlace = true;
        continue;
      }
      if (t === '-i') {
        hasInPlace = true;
        const next = args[i + 1];
        if (next !== undefined && (next.text === '' || /^\.[A-Za-z0-9_-]+$/u.test(next.text))) {
          i += 1;
        }
        continue;
      }
      if (t.startsWith('-i')) {
        hasInPlace = true;
        continue;
      }
      if (t === '-e' || t === '--expression' || t === '-f' || t === '--file') {
        hasExplicitScript = true;
        i += 1;
        continue;
      }
      if (
        t.startsWith('-e') ||
        t.startsWith('-f') ||
        t.startsWith('--expression=') ||
        t.startsWith('--file=')
      ) {
        hasExplicitScript = true;
        continue;
      }
      if (/^-[A-Za-z]*i[A-Za-z]*$/u.test(t)) {
        hasInPlace = true;
        continue;
      }
      if (t === '-l' || t === '--line-length') {
        i += 1;
      }
      continue;
    }
    positionals.push(tok);
  }

  if (!hasInPlace) return false;
  const fileArgs = hasExplicitScript ? positionals : positionals.slice(1);
  if (fileArgs.length > 0 && fileArgs.every((f) => isEphemeralTarget(f.text, mktempVars))) {
    return false;
  }
  return true;
}

function detectPerlInPlaceEdit(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  let hasInPlace = false;
  let hasExplicitCode = false;
  const positionals: ShellToken[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const t = tok.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (t === '-i' || t.startsWith('-i')) {
        hasInPlace = true;
        continue;
      }
      if (t === '-e' || t === '-E') {
        hasExplicitCode = true;
        i += 1;
        continue;
      }
      if (t.startsWith('-e') || t.startsWith('-E')) {
        hasExplicitCode = true;
        continue;
      }
      if (t === '-I' || t === '-M' || t === '-m' || t === '-C' || t === '-x') {
        i += 1;
        continue;
      }
      const shortMatch = /^-([A-Za-z]+)$/u.exec(t);
      if (shortMatch !== null) {
        const flags = shortMatch[1]!;
        const eIdx = Math.min(
          flags.indexOf('e') >= 0 ? flags.indexOf('e') : Infinity,
          flags.indexOf('E') >= 0 ? flags.indexOf('E') : Infinity,
        );
        const beforeCode = eIdx === Infinity ? flags : flags.slice(0, eIdx);
        if (beforeCode.includes('i')) {
          hasInPlace = true;
        }
        if (eIdx !== Infinity) {
          hasExplicitCode = true;
          if (eIdx === flags.length - 1) {
            i += 1;
          }
        }
      }
      continue;
    }
    positionals.push(tok);
  }

  if (!hasInPlace) return false;
  const fileArgs = hasExplicitCode ? positionals : positionals.slice(1);
  if (fileArgs.length > 0 && fileArgs.every((f) => isEphemeralTarget(f.text, mktempVars))) {
    return false;
  }
  return true;
}

function detectAwkInPlaceEdit(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  let hasInPlace = false;
  let hasExplicitScript = false;
  const positionals: ShellToken[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (t === '-i' || t === '--include') {
        const mod = args[i + 1]?.text;
        if (mod === 'inplace') {
          hasInPlace = true;
        }
        i += 1;
        continue;
      }
      if (t === '-iinplace' || t === '-i=inplace' || t === '--include=inplace') {
        hasInPlace = true;
        continue;
      }
      if (t === '-f' || t === '--file') {
        hasExplicitScript = true;
        i += 1;
        continue;
      }
      if (t.startsWith('-f') || t.startsWith('--file=')) {
        hasExplicitScript = true;
        continue;
      }
      if (t === '-F' || t === '--field-separator' || t === '-v' || t === '--assign' || t === '-l' || t === '--load') {
        i += 1;
      }
      continue;
    }
    positionals.push(args[i]!);
  }

  if (!hasInPlace) return false;
  const fileArgs = hasExplicitScript ? positionals : positionals.slice(1);
  if (fileArgs.length > 0 && fileArgs.every((f) => isEphemeralTarget(f.text, mktempVars))) {
    return false;
  }
  return true;
}

function detectCopyMoveInstallWrite(
  args: readonly ShellToken[],
  valueFlags: ReadonlySet<string>,
  mktempVars: ReadonlySet<string>,
  allowDirCreate = false,
): boolean {
  let targetDir: string | undefined;
  let hasDirFlag = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (t === '-t' || t === '--target-directory') {
        targetDir = args[i + 1]?.text;
        i += 1;
        continue;
      }
      if (t.startsWith('--target-directory=')) {
        targetDir = t.slice('--target-directory='.length);
        continue;
      }
      if (t.startsWith('-t') && t.length > 2) {
        targetDir = t.slice(2);
        continue;
      }
      if (allowDirCreate && (t === '-d' || t === '--directory')) {
        hasDirFlag = true;
        continue;
      }
      if (t.startsWith('--') && t.includes('=')) {
        continue;
      }
      if (valueFlags.has(t) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    positionals.push(t);
  }

  if (targetDir !== undefined) {
    return !isEphemeralTarget(targetDir, mktempVars);
  }
  if (hasDirFlag) {
    return positionals.some((p) => !isEphemeralTarget(p, mktempVars));
  }
  if (positionals.length < 2) {
    return false;
  }
  const dest = positionals[positionals.length - 1]!;
  return !isEphemeralTarget(dest, mktempVars);
}

function detectRsyncWrite(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  let isDryRun = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (t === '--dry-run') {
        isDryRun = true;
        continue;
      }
      if (t.startsWith('--') && t.includes('=')) {
        continue;
      }
      if (RSYNC_VALUE_FLAGS.has(t) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      if (!t.startsWith('--') && t.includes('n')) {
        isDryRun = true;
      }
      continue;
    }
    positionals.push(t);
  }

  if (isDryRun || positionals.length < 2) return false;
  const dest = positionals[positionals.length - 1]!;
  // Skip remote rsync targets (e.g. user@host:path or host::mod).
  if (/^[^/\s]+::?[^\s]*$/u.test(dest)) return false;
  return !isEphemeralTarget(dest, mktempVars);
}

function detectTarExtractWrite(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  let isExtract = false;
  let targetDir: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') break;
    if (i === 0 && !t.startsWith('-') && /^[A-Za-z]+$/u.test(t)) {
      if (t.includes('x')) isExtract = true;
      continue;
    }
    if (t === '--extract' || t === '--get') {
      isExtract = true;
      continue;
    }
    if (t === '-C' || t === '--directory') {
      targetDir = args[i + 1]?.text;
      i += 1;
      continue;
    }
    if (t.startsWith('--directory=')) {
      targetDir = t.slice('--directory='.length);
      continue;
    }
    if (t === '-f' || t === '--file') {
      i += 1;
      continue;
    }
    if (t.startsWith('-') && !t.startsWith('--')) {
      if (t.includes('x')) isExtract = true;
      if (t.endsWith('f') || t.endsWith('C')) {
        if (t.endsWith('C')) {
          targetDir = args[i + 1]?.text;
        }
        i += 1;
      }
    }
  }

  if (!isExtract) return false;
  if (targetDir !== undefined && isEphemeralTarget(targetDir, mktempVars)) {
    return false;
  }
  return true;
}

function detectUnzipWrite(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  let targetDir: string | undefined;
  let hasArchive = false;

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') break;
    if (t.startsWith('-') && t.length > 1) {
      if (t === '-d' && i + 1 < args.length) {
        targetDir = args[i + 1]!.text;
        i += 1;
        continue;
      }
      if (t.startsWith('-d') && t.length > 2) {
        targetDir = t.slice(2);
        continue;
      }
      if (/^-[ltpvZh]/u.test(t) || t === '--help') {
        return false;
      }
      continue;
    }
    hasArchive = true;
  }

  if (!hasArchive) return false;
  if (targetDir !== undefined && isEphemeralTarget(targetDir, mktempVars)) {
    return false;
  }
  return true;
}

function detectTruncateWrite(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (t.startsWith('--') && t.includes('=')) continue;
      if (TRUNCATE_VALUE_FLAGS.has(t) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    positionals.push(t);
  }
  return positionals.some((p) => !isEphemeralTarget(p, mktempVars));
}

function detectTeeWrite(
  args: readonly ShellToken[],
  mktempVars: ReadonlySet<string>,
): boolean {
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t.length > 1) {
      if (t === '--output-error') {
        i += 1;
      }
      continue;
    }
    if (t === '-' || isEphemeralTarget(t, mktempVars)) continue;
    return true;
  }
  return false;
}

// ============================================================================
// Quote- and comment-aware inline script call scanner (Python / Node / Ruby)
// ============================================================================

type ScriptLang = 'python' | 'js' | 'ruby';

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);
}

/**
 * Scans balanced parentheses starting at `openParenIdx` (where `code[openParenIdx] === '('`),
 * respecting strings, comments, and nested parens. Returns index of matching `)` or `-1`.
 */
function scanBalancedCallEnd(code: string, openParenIdx: number, lang: ScriptLang): number {
  let depth = 1;
  for (let i = openParenIdx + 1; i < code.length; i += 1) {
    const nextIdx = skipStringOrComment(code, i, lang);
    if (nextIdx > i) {
      i = nextIdx - 1;
      continue;
    }
    const ch = code[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipStringOrComment(code: string, idx: number, lang: ScriptLang): number {
  const ch = code[idx]!;
  // Comments
  if ((lang === 'python' || lang === 'ruby') && ch === '#') {
    const nl = code.indexOf('\n', idx);
    return nl >= 0 ? nl + 1 : code.length;
  }
  if (lang === 'js' && ch === '/' && code[idx + 1] === '/') {
    const nl = code.indexOf('\n', idx);
    return nl >= 0 ? nl + 1 : code.length;
  }
  if (lang === 'js' && ch === '/' && code[idx + 1] === '*') {
    const end = code.indexOf('*/', idx + 2);
    return end >= 0 ? end + 2 : code.length;
  }
  // Python triple quotes
  if (lang === 'python' && (ch === '"' || ch === "'") && code[idx + 1] === ch && code[idx + 2] === ch) {
    const q = ch.repeat(3);
    let i = idx + 3;
    while (i < code.length) {
      if (code[i] === '\\') {
        i += 2;
        continue;
      }
      if (code.startsWith(q, i)) return i + 3;
      i += 1;
    }
    return code.length;
  }
  // Regular quoted strings / JS template literals
  if (ch === "'" || ch === '"' || (lang === 'js' && ch === '`')) {
    const q = ch;
    let i = idx + 1;
    while (i < code.length) {
      if (code[i] === '\\') {
        i += 2;
        continue;
      }
      if (code[i] === q) return i + 1;
      i += 1;
    }
    return code.length;
  }
  return idx;
}

function splitTopLevelCallArgs(argsText: string, lang: ScriptLang): string[] {
  const out: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < argsText.length; i += 1) {
    const nextIdx = skipStringOrComment(argsText, i, lang);
    if (nextIdx > i) {
      i = nextIdx - 1;
      continue;
    }
    const ch = argsText[i]!;
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      out.push(argsText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argsText.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

function findCodeCallArgs(
  code: string,
  lang: ScriptLang,
  callees: readonly string[],
): Array<{ readonly callee: string; readonly argsText: string }> {
  const matches: Array<{ callee: string; argsText: string }> = [];

  for (let i = 0; i < code.length; i += 1) {
    const nextIdx = skipStringOrComment(code, i, lang);
    if (nextIdx > i) {
      i = nextIdx - 1;
      continue;
    }

    for (const callee of callees) {
      if (!code.startsWith(callee, i)) continue;
      // Ensure word boundary before callee unless callee starts with `.`
      if (!callee.startsWith('.') && i > 0 && isIdentChar(code[i - 1])) continue;
      let j = i + callee.length;
      while (j < code.length && (code[j] === ' ' || code[j] === '\t')) j += 1;
      if (code[j] !== '(') continue;
      const closeIdx = scanBalancedCallEnd(code, j, lang);
      const argsText = closeIdx >= 0 ? code.slice(j + 1, closeIdx) : code.slice(j + 1);
      matches.push({ callee, argsText });
      i = j;
      break;
    }
  }

  return matches;
}

function isWriteModeLiteral(modeArg: string, charsRe: RegExp): boolean {
  const trimmed = modeArg.trim();
  if (!isQuotedLiteralArg(trimmed)) return false;
  return charsRe.test(unquoteSimple(trimmed));
}

function hasInlinePythonWrite(code: string): boolean {
  const calls = findCodeCallArgs(code, 'python', ['open', ...PYTHON_DIRECT_WRITE_CALLS]);
  for (const { callee, argsText } of calls) {
    if (callee !== 'open') {
      return true;
    }
    const args = splitTopLevelCallArgs(argsText, 'python');
    if (args.length === 0) continue;
    const firstArg = args[0]!;
    let isWrite = false;
    // Check ONLY the 2nd positional arg (when not a keyword arg) or explicit `mode=...`.
    const secondArg = args[1];
    if (secondArg !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/u.test(secondArg)) {
      if (isWriteModeLiteral(secondArg, /[wax+]/u)) {
        isWrite = true;
      }
    }
    for (const arg of args) {
      const m = /^mode\s*=\s*(.+)$/u.exec(arg);
      if (m && isWriteModeLiteral(m[1]!, /[wax+]/u)) {
        isWrite = true;
      }
    }
    if (isWrite && !isEphemeralLiteralArg(firstArg)) {
      return true;
    }
  }
  return false;
}

function hasInlineNodeWrite(code: string): boolean {
  const calls = findCodeCallArgs(code, 'js', NODE_WRITE_CALLS);
  for (const { argsText } of calls) {
    const args = splitTopLevelCallArgs(argsText, 'js');
    const firstArg = args[0] ?? '';
    if (firstArg.trim().length === 0 || !isEphemeralLiteralArg(firstArg)) {
      return true;
    }
  }
  return false;
}

function hasInlineRubyWrite(code: string): boolean {
  const calls = findCodeCallArgs(code, 'ruby', ['File.open', ...RUBY_DIRECT_WRITE_CALLS]);
  for (const { callee, argsText } of calls) {
    const args = splitTopLevelCallArgs(argsText, 'ruby');
    const firstArg = args[0] ?? '';
    if (callee === 'File.open') {
      let isWrite = false;
      const secondArg = args[1];
      if (secondArg !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*\s*[:=]/u.test(secondArg)) {
        if (isWriteModeLiteral(secondArg, /[wa+]/u)) {
          isWrite = true;
        }
      }
      for (const arg of args) {
        const m = /^mode\s*(?:=>|:|=)\s*(.+)$/u.exec(arg);
        if (m && isWriteModeLiteral(m[1]!, /[wa+]/u)) {
          isWrite = true;
        }
      }
      if (isWrite && !isEphemeralLiteralArg(firstArg)) {
        return true;
      }
      continue;
    }
    if (firstArg.trim().length === 0 || !isEphemeralLiteralArg(firstArg)) {
      return true;
    }
  }
  return false;
}

function collectInlineScriptSources(
  bin: string,
  args: readonly ShellToken[],
  heredocBodies: readonly string[],
): string[] {
  const sources: string[] = [...heredocBodies];
  const isPython = PYTHON_BIN_RE.test(bin);
  const isNode = bin === 'node';
  const isRuby = bin === 'ruby';

  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!.text;
    if (t === '--') break;
    if (isPython) {
      if (t === '-c') {
        const code = args[i + 1];
        if (code !== undefined) {
          sources.push(code.text);
          i += 1;
        }
        continue;
      }
      if (t.startsWith('-c') && t.length > 2) {
        sources.push(t.slice(2));
        continue;
      }
    }
    if (isNode || isRuby) {
      if (t === '-e' || t === '--eval') {
        const code = args[i + 1];
        if (code !== undefined) {
          sources.push(code.text);
          i += 1;
        }
        continue;
      }
      if (t.startsWith('--eval=')) {
        sources.push(t.slice('--eval='.length));
        continue;
      }
      if (t.startsWith('-e') && t.length > 2) {
        sources.push(t.slice(2));
        continue;
      }
    }
  }

  return sources;
}

function detectNonEphemeralRedirection(
  redirections: readonly ShellRedirection[],
  mktempVars: ReadonlySet<string>,
): boolean {
  for (const r of redirections) {
    if (!r.isWrite || r.isFdDup) continue;
    // Preserve existing negative contract: stderr-only `2>compile.err` is not a source write.
    const isStderrOnly = r.fd === 2 && r.op !== '&>' && r.op !== '&>>';
    if (isStderrOnly) continue;
    if (!isEphemeralTarget(r.target, mktempVars)) {
      return true;
    }
  }
  return false;
}

function detectSegmentInlineMutation(
  seg: ParsedShellSegment,
  mktempVars: ReadonlySet<string>,
): PrePushInlineMutationMatch | undefined {
  // Ignore git-only commands (handled by normal confirmation flow).
  if (isGitSegment(seg)) return undefined;

  // Check non-ephemeral write redirections on ALL non-git segments (including bare `> src/empty.ts`).
  if (detectNonEphemeralRedirection(seg.redirections, mktempVars)) {
    const { innerTokens } = unwrapCommandPrefix(seg.cleanTokens);
    const label = innerTokens[0] ? shellCommandBasename(innerTokens[0].text) : 'shell';
    return makeMatch('shell_redirect_write', `${label} 重定向写入文件`);
  }

  const { innerTokens } = unwrapCommandPrefix(seg.cleanTokens);
  if (innerTokens.length === 0) return undefined;
  const bin = shellCommandBasename(innerTokens[0]!.text);
  const args = innerTokens.slice(1);

  if (bin === 'sed' && detectSedInPlaceEdit(args, mktempVars)) {
    return makeMatch('in_place_edit', 'sed 原地改写文件');
  }
  if (bin === 'perl' && detectPerlInPlaceEdit(args, mktempVars)) {
    return makeMatch('in_place_edit', 'perl 原地改写文件');
  }
  if ((bin === 'awk' || bin === 'gawk') && detectAwkInPlaceEdit(args, mktempVars)) {
    return makeMatch('in_place_edit', `${bin} 原地改写文件`);
  }
  if (bin === 'patch' || bin === 'apply_patch') {
    const isDryRun = args.some((tok) => tok.text === '--dry-run');
    if (!isDryRun) {
      return makeMatch('patch_apply', `${bin} 应用补丁改写文件`);
    }
  }
  if (bin === 'tee' && detectTeeWrite(args, mktempVars)) {
    return makeMatch('shell_redirect_write', 'tee 写入目标文件');
  }
  if (bin === 'dd') {
    for (const tok of args) {
      if (tok.text.startsWith('of=')) {
        const dest = tok.text.slice('of='.length);
        if (dest.length > 0 && !isEphemeralTarget(dest, mktempVars)) {
          return makeMatch('in_place_edit', 'dd 写入目标文件');
        }
      }
    }
  }
  if (bin === 'cp' && detectCopyMoveInstallWrite(args, CP_VALUE_FLAGS, mktempVars)) {
    return makeMatch('in_place_edit', 'cp 覆盖写入目标文件');
  }
  if (bin === 'mv' && detectCopyMoveInstallWrite(args, MV_VALUE_FLAGS, mktempVars)) {
    return makeMatch('in_place_edit', 'mv 移动写入目标文件');
  }
  if (bin === 'install' && detectCopyMoveInstallWrite(args, INSTALL_VALUE_FLAGS, mktempVars, true)) {
    return makeMatch('in_place_edit', 'install 写入目标文件');
  }
  if (bin === 'rsync' && detectRsyncWrite(args, mktempVars)) {
    return makeMatch('in_place_edit', 'rsync 同步写入目标文件');
  }
  if (bin === 'tar' && detectTarExtractWrite(args, mktempVars)) {
    return makeMatch('patch_apply', 'tar 解压写入文件');
  }
  if (bin === 'unzip' && detectUnzipWrite(args, mktempVars)) {
    return makeMatch('patch_apply', 'unzip 解压写入文件');
  }
  if (bin === 'truncate' && detectTruncateWrite(args, mktempVars)) {
    return makeMatch('in_place_edit', 'truncate 截断修改文件');
  }

  if (PYTHON_BIN_RE.test(bin) || bin === 'node' || bin === 'ruby') {
    const sources = collectInlineScriptSources(bin, args, seg.heredocBodies);
    for (const code of sources) {
      const writesFile = PYTHON_BIN_RE.test(bin)
        ? hasInlinePythonWrite(code)
        : bin === 'node'
          ? hasInlineNodeWrite(code)
          : hasInlineRubyWrite(code);
      if (writesFile) {
        return makeMatch('inline_script_write', `${bin} 内联脚本写文件`);
      }
    }
  }

  return undefined;
}

/**
 * Match a compound shell command that embeds inline file mutations strictly
 * before ANY non-dry-run `git push` segment (checking up to the LAST push).
 */
export function matchPrePushInlineMutationCommand(
  command: string,
): PrePushInlineMutationMatch | undefined {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return undefined;
  }

  const segments = collectOrderedSegments(command);
  if (segments.length < 2) {
    return undefined;
  }

  // Find the LAST non-dry-run `git push` so earlier pushes cannot mask later mutations before a second push.
  let lastPushIdx = -1;
  for (let i = 0; i < segments.length; i += 1) {
    if (isNonDryRunGitPushSegment(segments[i]!)) {
      lastPushIdx = i;
    }
  }
  if (lastPushIdx <= 0) {
    return undefined;
  }

  const mktempVars = new Set<string>();
  for (let i = 0; i < lastPushIdx; i += 1) {
    const seg = segments[i]!;
    recordMktempAssignments(seg, mktempVars);
    const hit = detectSegmentInlineMutation(seg, mktempVars);
    if (hit !== undefined) {
      return hit;
    }
  }

  return undefined;
}
