// ============================================================================
// Pure 0-Token Policy Evaluators (Command Guards / Code Redlines / Contracts)
// ============================================================================

import { evaluateCommentPolicy } from './comment-policy.js';
import { matchAnyGlob, normalizePolicyPath } from './glob.js';
import {
  detectLanguageFromPath,
  extractImports,
  maskCStyleComments,
  matchesForbiddenImport,
} from './import-extractor.js';
import type {
  AgentPulsePolicy,
  CommandGuardMatch,
  DeliveryContractGap,
  ExecutedVerifyCommand,
  MutatedFileContent,
  PolicyViolation,
} from './types.js';

function compileSafe(pattern: string, flags = 'u'): RegExp | undefined {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return undefined;
  }
}

function basenameOf(filePath: string): string {
  const norm = normalizePolicyPath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*/') ||
    trimmed === '*' ||
    trimmed.startsWith('* ') ||
    trimmed.startsWith('<!--')
  );
}

const IMPORT_STATEMENT_LINE_RE =
  /^\s*(?:import|export)\b|\bfrom\s+['"]|\brequire\s*\(\s*['"]/u;

function maskPythonForForbidPattern(
  source: string,
  ignoreComments: boolean,
  maskStrings: boolean,
): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  const pushMasked = (raw: string, masked: boolean): void => {
    out.push(masked ? raw.replace(/[^\n]/g, ' ') : raw);
  };

  while (i < len) {
    const ch = source[i]!;
    if (ch === '#') {
      const start = i;
      while (i < len && source[i] !== '\n') i += 1;
      pushMasked(source.slice(start, i), ignoreComments);
      continue;
    }
    const isTriple =
      (ch === '"' || ch === "'") && source[i + 1] === ch && source[i + 2] === ch;
    if (isTriple) {
      const start = i;
      i += 3;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === ch && source[i + 1] === ch && source[i + 2] === ch) {
          i += 3;
          break;
        }
        i += 1;
      }
      pushMasked(source.slice(start, i), maskStrings);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === ch || source[i] === '\n') {
          if (source[i] === ch) i += 1;
          break;
        }
        i += 1;
      }
      pushMasked(source.slice(start, i), maskStrings);
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

const MARKER_OR_SECRET_PATTERN_RE =
  /[A-Z][A-Z0-9]*_[A-Z0-9_]+|\b(?:TODO|FIXME|HACK|XXX|SECRET|PASSWORD|APIKEY)\b/u;
const LITERAL_PAREN_RE = /(?<!\\)(?:\\\\)*\\\(/u;
const HASH_SPACE_COMMENT_LINE_RE = /^\s*#(?:\s|$)/u;
const HASH_COMMENT_EXTS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.ksh',
  '.yml',
  '.yaml',
  '.toml',
  '.rb',
  '.pl',
  '.r',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.mk',
  '.cmake',
  '.tf',
  '.hcl',
]);
const HASH_COMMENT_BASENAMES = new Set([
  'dockerfile',
  'makefile',
  'gemfile',
  'podfile',
  'rakefile',
  'vagrantfile',
]);

function isHashCommentFile(filePath: string): boolean {
  const base = basenameOf(filePath).toLowerCase();
  if (HASH_COMMENT_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return false;
  return HASH_COMMENT_EXTS.has(base.slice(dot));
}

function shouldMaskStringLiteralsForPattern(forbidPattern: string): boolean {
  if (/['"]/u.test(forbidPattern)) {
    return false;
  }
  const hasLiteralCallParen = LITERAL_PAREN_RE.test(forbidPattern);
  if (!hasLiteralCallParen && MARKER_OR_SECRET_PATTERN_RE.test(forbidPattern)) {
    return false;
  }
  return true;
}

function computeBacktickTemplateLines(content: string): ReadonlySet<number> {
  const lines = new Set<number>();
  let lineIdx = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  const templateBraceDepths: number[] = [];

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    const next = content[i + 1];
    const inTemplate =
      templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === 0;

    if (ch === '\n') {
      lineIdx += 1;
      inLineComment = false;
      if (inTemplate) {
        lines.add(lineIdx);
      }
      continue;
    }
    if (inLineComment) continue;
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      lines.add(lineIdx);
      if (ch === '\\') { i += 1; continue; }
      if (ch === '`') {
        templateBraceDepths.pop();
        continue;
      }
      if (ch === '$' && next === '{') {
        templateBraceDepths[templateBraceDepths.length - 1] = 1;
        i += 1;
        continue;
      }
      continue;
    }

    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { templateBraceDepths.push(0); lines.add(lineIdx); continue; }
    if (templateBraceDepths.length > 0) {
      const top = templateBraceDepths[templateBraceDepths.length - 1]!;
      if (ch === '{') templateBraceDepths[templateBraceDepths.length - 1] = top + 1;
      else if (ch === '}') templateBraceDepths[templateBraceDepths.length - 1] = Math.max(0, top - 1);
    }
  }
  return lines;
}

function buildForbidScanLines(
  filePath: string,
  content: string,
  ignoreComments: boolean,
  forbidPattern: string,
): { readonly rawLines: readonly string[]; readonly scanLines: readonly string[] } {
  const rawLines = content.split(/\r?\n/u);
  const lang = detectLanguageFromPath(filePath);
  if (lang === undefined) {
    const scanLines =
      ignoreComments && isHashCommentFile(filePath)
        ? rawLines.map((line) => (HASH_SPACE_COMMENT_LINE_RE.test(line) ? '' : line))
        : rawLines;
    return { rawLines, scanLines };
  }
  const maskStrings = shouldMaskStringLiteralsForPattern(forbidPattern);
  const maskedContent =
    lang === 'python'
      ? maskPythonForForbidPattern(content, ignoreComments, maskStrings)
      : maskCStyleComments(content, {
          nestedBlockComments: lang === 'kotlin' || lang === 'swift',
          backtickStrings: lang === 'ts' || lang === 'go',
          nestedTemplateLiterals: lang === 'ts',
          extendedStringDelimiters: lang === 'swift',
          tripleQuotes: lang === 'java' || lang === 'kotlin' || lang === 'swift',
          singleQuoteStrings: lang !== 'swift',
          regexLiterals: lang === 'ts' || lang === 'swift',
          maskStrings,
          keepComments: !ignoreComments,
        });
  const maskedLines = maskedContent.split(/\r?\n/u);
  const commentOnlyMasked =
    maskStrings && lang !== 'python'
      ? maskCStyleComments(content, {
          nestedBlockComments: lang === 'kotlin' || lang === 'swift',
          backtickStrings: lang === 'ts' || lang === 'go',
          nestedTemplateLiterals: lang === 'ts',
          extendedStringDelimiters: lang === 'swift',
          tripleQuotes: lang === 'java' || lang === 'kotlin' || lang === 'swift',
          singleQuoteStrings: lang !== 'swift',
          regexLiterals: lang === 'ts' || lang === 'swift',
          maskStrings: false,
          keepComments: !ignoreComments,
        }).split(/\r?\n/u)
      : undefined;

  const templateLines =
    ignoreComments && (lang === 'ts' || lang === 'go')
      ? computeBacktickTemplateLines(content)
      : undefined;

  const scanLines = rawLines.map((rawLine, idx) => {
    // Allow standalone `# ` comment lines to be skipped outside backtick template literals
    // (preserving `# SECRET_TOKEN` inside JS/TS template strings while honoring generic comment lines).
    if (
      ignoreComments &&
      lang !== 'python' &&
      HASH_SPACE_COMMENT_LINE_RE.test(rawLine) &&
      !(templateLines?.has(idx) ?? false)
    ) {
      return '';
    }
    if (commentOnlyMasked !== undefined && IMPORT_STATEMENT_LINE_RE.test(rawLine)) {
      return commentOnlyMasked[idx] ?? rawLine;
    }
    return maskedLines[idx] ?? rawLine;
  });
  return { rawLines, scanLines };
}

function clip(text: string, max: number): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

const PURE_TEXT_DATA_BINS: ReadonlySet<string> = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'echo',
  'printf',
]);

const ASSIGNMENT_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'export',
  'local',
  'readonly',
  'declare',
  'typeset',
]);

const ALWAYS_EXEC_HEREDOC_BINS: ReadonlySet<string> = new Set([
  'eval',
  'source',
  '.',
  'ssh',
  'osascript',
]);

const SHELL_HEREDOC_INTERPRETERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
]);

const SCRIPT_HEREDOC_INTERPRETERS: ReadonlySet<string> = new Set([
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
]);

const DYNAMIC_EXEC_BINS: ReadonlySet<string> = new Set([
  'eval',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'source',
  '.',
  'exec',
  'ssh',
  'sudo',
  'env',
  'nohup',
  'timeout',
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'osascript',
]);

const ENV_ASSIGNMENT_NAME_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/u;
const PROSE_FLAG_QUOTED_RE =
  /(^|\s)(--?(?:m|message|grep|title|notes|body|prompt|description|summary|content|reason|comment|label))(\s+|=)(?:\$'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|'[^']*')/gu;

function tokenizeShellWords(segment: string, maxTokens = 8): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < segment.length && tokens.length < maxTokens) {
    while (i < segment.length && /\s/u.test(segment[i]!)) {
      i += 1;
    }
    if (i >= segment.length) break;
    const start = i;
    let inSingle = false;
    let inDouble = false;
    while (i < segment.length) {
      const ch = segment[i]!;
      if (inSingle) {
        if (ch === "'") inSingle = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (inDouble) {
        if (ch === '"') inDouble = false;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        i += 1;
        continue;
      }
      if (/\s/u.test(ch)) break;
      i += 1;
    }
    tokens.push(segment.slice(start, i));
  }
  return tokens;
}

function normalizeBinName(rawToken: string): string {
  const unquoted = rawToken.replace(/^['"]|['"]$/gu, '');
  const slash = unquoted.lastIndexOf('/');
  return (slash >= 0 ? unquoted.slice(slash + 1) : unquoted).toLowerCase();
}

function extractLeadingExecutable(segment: string): string {
  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = tokenizeShellWords(cleaned, 12);
  for (const raw of tokens) {
    if (raw.length === 0) continue;
    if (ENV_ASSIGNMENT_NAME_RE.test(raw)) continue;
    return normalizeBinName(raw);
  }
  return '';
}

function extractPureAssignmentVarNames(segment: string): readonly string[] | undefined {
  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = tokenizeShellWords(cleaned, 32);
  if (tokens.length === 0) return undefined;

  let idx = 0;
  const firstLower = normalizeBinName(tokens[0]!);
  if (ASSIGNMENT_PREFIX_KEYWORDS.has(firstLower)) {
    idx += 1;
    while (idx < tokens.length && /^-[A-Za-z]+$/u.test(tokens[idx]!)) {
      idx += 1;
    }
  }
  if (idx >= tokens.length) return undefined;

  const varNames: string[] = [];
  for (; idx < tokens.length; idx += 1) {
    const match = ENV_ASSIGNMENT_NAME_RE.exec(tokens[idx]!);
    if (match === null) {
      return undefined;
    }
    varNames.push(match[1]!);
  }
  return varNames.length > 0 ? varNames : undefined;
}

function segmentReferencesVar(segment: string, varName: string): boolean {
  const pattern = new RegExp(`\\$(?:\\{${varName}(?:[^}]*)\\}|${varName}(?![A-Za-z0-9_]))`, 'u');
  return pattern.test(segment);
}

function splitShellPipelines(source: string): string[][] {
  const pipelines: string[][] = [];
  let currentPipeline: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  const flushStage = (end: number): void => {
    const stage = source.slice(segStart, end).trim();
    if (stage.length > 0) currentPipeline.push(stage);
  };
  const flushPipeline = (end: number): void => {
    flushStage(end);
    if (currentPipeline.length > 0) {
      pipelines.push(currentPipeline);
      currentPipeline = [];
    }
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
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
    const next = source[i + 1];
    if (ch === '\n' || ch === ';') {
      flushPipeline(i);
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flushPipeline(i);
      i += 1;
      segStart = i + 1;
    } else if (ch === '|') {
      flushStage(i);
      segStart = i + 1;
    }
  }
  flushPipeline(source.length);
  return pipelines;
}

function isStageDynamicInterpreter(stage: string): boolean {
  const cleaned = stage.replace(/^[(!\s]+/u, '');
  const tokens = tokenizeShellWords(cleaned, 12);
  let headIdx = 0;
  while (headIdx < tokens.length && ENV_ASSIGNMENT_NAME_RE.test(tokens[headIdx]!)) {
    headIdx += 1;
  }
  const headToken = tokens[headIdx];
  if (headToken === undefined) return false;
  const bin = normalizeBinName(headToken);
  if (DYNAMIC_EXEC_BINS.has(bin)) {
    return true;
  }
  if (bin === 'xargs') {
    let targetIdx = headIdx + 1;
    while (targetIdx < tokens.length && tokens[targetIdx]!.startsWith('-')) {
      targetIdx += 1;
    }
    const targetBin = targetIdx < tokens.length ? normalizeBinName(tokens[targetIdx]!) : '';
    if (!PURE_TEXT_DATA_BINS.has(targetBin)) {
      return true;
    }
  }
  return false;
}

function isVariableDynamicallyExecuted(
  varName: string,
  segments: readonly string[],
  rawCommand?: string,
): boolean {
  for (const segment of segments) {
    if (!segmentReferencesVar(segment, varName)) continue;
    const cleaned = segment.replace(/^[(!\s]+/u, '');
    const tokens = tokenizeShellWords(cleaned, 12);
    let headIdx = 0;
    while (headIdx < tokens.length && ENV_ASSIGNMENT_NAME_RE.test(tokens[headIdx]!)) {
      headIdx += 1;
    }
    const headToken = tokens[headIdx];
    if (headToken === undefined) continue;
    // 1) 变量本身直接作为段首可执行命令：`$CMD` / `"$CMD"` / `${CMD}`
    if (segmentReferencesVar(headToken, varName)) {
      return true;
    }
    if (isStageDynamicInterpreter(segment)) {
      return true;
    }
  }
  // 2) 变量通过管道送入下游解释器：`echo $CMD | sh`, `printf '%s' "$CMD" | bash`, `echo "$CMD" | python3`
  if (rawCommand !== undefined && rawCommand.includes('|')) {
    const pipelines = splitShellPipelines(rawCommand);
    for (const stages of pipelines) {
      if (stages.length < 2) continue;
      for (let i = 0; i < stages.length - 1; i += 1) {
        if (!segmentReferencesVar(stages[i]!, varName)) continue;
        for (let j = i + 1; j < stages.length; j += 1) {
          if (isStageDynamicInterpreter(stages[j]!)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function unquoteShellWord(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function extractLastShellSegment(command: string): string {
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      const end = scanBalancedSubstitutionEnd(command, i + 2);
      if (end < command.length) {
        i = end;
      } else {
        segStart = i + 2;
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2;
          continue;
        }
        if (command[end] === '`') break;
        end += 1;
      }
      if (end < command.length) {
        i = end;
      } else {
        segStart = i + 1;
      }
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
    const next = command[i + 1];
    if (ch === '\n' || ch === ';') {
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      i += 1;
      segStart = i + 1;
    } else if (ch === '|') {
      segStart = i + 1;
    }
  }

  return command.slice(segStart).trim();
}

function unwrapHeredocCommand(tokens: readonly string[]): {
  readonly bin: string;
  readonly args: readonly string[];
} {
  let idx = 0;
  while (idx < tokens.length) {
    while (idx < tokens.length && ENV_ASSIGNMENT_NAME_RE.test(tokens[idx]!)) {
      idx += 1;
    }
    if (idx >= tokens.length) {
      return { bin: '', args: [] };
    }
    const bin = normalizeBinName(tokens[idx]!);
    if (bin === 'nohup' || bin === 'time') {
      idx += 1;
      continue;
    }
    if (bin === 'command') {
      idx += 1;
      while (idx < tokens.length && /^-[pvV]+$/u.test(unquoteShellWord(tokens[idx]!))) {
        idx += 1;
      }
      continue;
    }
    if (bin === 'exec') {
      idx += 1;
      while (idx < tokens.length) {
        const tok = unquoteShellWord(tokens[idx]!);
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (tok === '-a' && idx + 1 < tokens.length) {
          idx += 2;
          continue;
        }
        if (/^-[cl]+$/u.test(tok)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === 'env') {
      idx += 1;
      while (idx < tokens.length) {
        const raw = tokens[idx]!;
        const tok = unquoteShellWord(raw);
        if (ENV_ASSIGNMENT_NAME_RE.test(raw)) {
          idx += 1;
          continue;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (
          (tok === '-u' ||
            tok === '--unset' ||
            tok === '-C' ||
            tok === '--chdir' ||
            tok === '-S' ||
            tok === '--split-string') &&
          idx + 1 < tokens.length
        ) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-') && tok.length > 1) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === 'sudo') {
      idx += 1;
      while (idx < tokens.length) {
        const tok = unquoteShellWord(tokens[idx]!);
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (
          (tok === '-u' ||
            tok === '-g' ||
            tok === '-h' ||
            tok === '-p' ||
            tok === '-C' ||
            tok === '-D' ||
            tok === '-U' ||
            tok === '-r' ||
            tok === '-t') &&
          idx + 1 < tokens.length
        ) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-') && tok.length > 1) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === 'timeout') {
      idx += 1;
      while (idx < tokens.length) {
        const tok = unquoteShellWord(tokens[idx]!);
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (
          (tok === '-s' || tok === '--signal' || tok === '-k' || tok === '--kill-after') &&
          idx + 1 < tokens.length
        ) {
          idx += 2;
          continue;
        }
        if (tok.startsWith('-') && tok.length > 1) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/iu.test(unquoteShellWord(tokens[idx]!))) {
        idx += 1;
      }
      continue;
    }
    return { bin, args: tokens.slice(idx + 1) };
  }
  return { bin: '', args: [] };
}

const SQLITE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-separator',
  '-nullvalue',
  '-newline',
  '-lookaside',
  '-mmap',
  '-pagecache',
  '-pcache',
  '-scratch',
  '-vfs',
  '-a',
]);

function extractHeredocBin(headerBeforeHeredoc: string): string {
  const lastSeg = extractLastShellSegment(headerBeforeHeredoc);
  if (lastSeg.length === 0) return '';
  const cleaned = lastSeg.replace(/^[(!\s]+/u, '');
  const tokens = tokenizeShellWords(cleaned, 64);
  return unwrapHeredocCommand(tokens).bin;
}

function isHeredocExecutedAsCode(headerBeforeHeredoc: string): boolean {
  const lastSeg = extractLastShellSegment(headerBeforeHeredoc);
  if (lastSeg.length === 0) return false;
  const cleaned = lastSeg.replace(/^[(!\s]+/u, '');
  const tokens = tokenizeShellWords(cleaned, 64);
  const { bin, args } = unwrapHeredocCommand(tokens);
  if (bin.length === 0) return false;

  if (ALWAYS_EXEC_HEREDOC_BINS.has(bin)) {
    return true;
  }

  const isShell = SHELL_HEREDOC_INTERPRETERS.has(bin);
  const isScriptInterp = SCRIPT_HEREDOC_INTERPRETERS.has(bin);
  if (!isShell && !isScriptInterp) {
    return false;
  }

  let endOfOptions = false;
  let forcedStdin = false;
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i]!;
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?)$/u.test(raw)) {
      i += 1;
      continue;
    }
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?).+$/u.test(raw)) {
      continue;
    }

    const tok = unquoteShellWord(raw);
    if (!endOfOptions && tok === '--') {
      endOfOptions = true;
      continue;
    }

    if (!endOfOptions && isShell && (tok.startsWith('-') || tok.startsWith('+')) && tok !== '-') {
      if (tok === '-c' || tok === '--command' || tok.startsWith('--command=')) {
        return false;
      }
      if (
        (tok.startsWith('-o') || tok.startsWith('+o') || tok.startsWith('-O') || tok.startsWith('+O')) &&
        tok.length > 2
      ) {
        continue;
      }
      if (tok === '-o' || tok === '+o' || tok === '-O' || tok === '+O') {
        i += 1;
        continue;
      }
      if (bin === 'fish' && (tok === '-C' || tok === '--init-command')) {
        i += 1;
        continue;
      }
      if (/^-[A-Za-z]+$/u.test(tok)) {
        if (tok.includes('c')) return false;
        if (tok.includes('s')) forcedStdin = true;
      }
      continue;
    }

    if (!endOfOptions && isScriptInterp && tok.startsWith('-') && tok !== '-') {
      if (bin === 'python' || bin === 'python3') {
        if (tok === '-c' || tok === '-m' || tok === '--module') {
          return false;
        }
        if (tok === '-W' || tok === '-X' || tok === '-Q' || tok === '--check-hash-based-pycs') {
          i += 1;
          continue;
        }
        if (tok.startsWith('-W') || tok.startsWith('-X') || tok.startsWith('-Q')) {
          continue;
        }
        if (/^-[A-Za-z]*[cm]/u.test(tok)) {
          return false;
        }
        continue;
      }

      if (bin === 'node') {
        if (
          tok === '-e' ||
          tok === '--eval' ||
          tok.startsWith('--eval=') ||
          tok === '-p' ||
          tok === '--print' ||
          tok.startsWith('--print=')
        ) {
          return false;
        }
        if (
          tok === '-r' ||
          tok === '--require' ||
          tok === '--import' ||
          tok === '--loader' ||
          tok === '--conditions' ||
          tok === '-C' ||
          tok === '--env-file' ||
          tok === '--input-type' ||
          tok === '--title' ||
          tok === '--max-old-space-size'
        ) {
          i += 1;
          continue;
        }
        if (/^-[A-Za-z]*[ep]/u.test(tok)) {
          return false;
        }
        continue;
      }

      // ruby / perl
      if (
        tok === '-e' ||
        tok === '-E' ||
        tok === '--eval' ||
        tok.startsWith('--eval=') ||
        tok === '-p' ||
        tok === '-n' ||
        tok === '-m'
      ) {
        return false;
      }
      if (
        tok === '-I' ||
        tok === '-r' ||
        tok === '-C' ||
        tok === '-F' ||
        tok === '-K' ||
        tok === '-T' ||
        tok === '-W' ||
        tok === '-M' ||
        tok === '-i' ||
        tok === '-x'
      ) {
        i += 1;
        continue;
      }
      if (
        (tok.startsWith('-I') ||
          tok.startsWith('-r') ||
          tok.startsWith('-C') ||
          tok.startsWith('-F') ||
          tok.startsWith('-K') ||
          tok.startsWith('-T') ||
          tok.startsWith('-W') ||
          tok.startsWith('-M') ||
          tok.startsWith('-i') ||
          tok.startsWith('-x')) &&
        tok.length > 2
      ) {
        continue;
      }
      if (/^-[A-Za-z]*[eEpnm]/u.test(tok)) {
        return false;
      }
      continue;
    }

    // 第一个位置参数
    if (forcedStdin) return true;
    return tok === '-';
  }

  return true;
}

function stripNonExecutableHeredocBodies(
  command: string,
): { readonly stripped: string; readonly extractedSubs: readonly string[] } {
  if (!command.includes('<<')) {
    return { stripped: command, extractedSubs: [] };
  }
  const lines = command.split('\n');
  const outLines: string[] = [];
  const extractedSubs: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const heredocMatch = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_-]*)\2/u.exec(line);
    if (heredocMatch === null) {
      outLines.push(line);
      i += 1;
      continue;
    }

    const allowTabIndent = heredocMatch[1] === '-';
    const quoteChar = heredocMatch[2] ?? '';
    const delimiter = heredocMatch[3]!;
    const headerBeforeHeredoc = line.slice(0, heredocMatch.index);
    const headerBin = extractHeredocBin(headerBeforeHeredoc);
    const executesAsCode = isHeredocExecutedAsCode(headerBeforeHeredoc);

    // 找到结束分隔行；找不到完整结束符时保守保留原文
    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = allowTabIndent ? lines[j]!.replace(/^\t+/u, '') : lines[j]!;
      if (candidate === delimiter) {
        endIdx = j;
        break;
      }
    }

    const bodyText = endIdx >= 0 ? lines.slice(i + 1, endIdx).join('\n') : '';
    const unsafeSqliteHeredoc =
      endIdx >= 0 &&
      headerBin === 'sqlite3' &&
      (/(?:^|\n)\s*\./u.test(bodyText) || /\bload_extension\s*\(/iu.test(bodyText));

    if (endIdx < 0 || executesAsCode || unsafeSqliteHeredoc) {
      outLines.push(line);
      i += 1;
      continue;
    }

    outLines.push(line);
    if (quoteChar !== "'") {
      // 双引号或无引号 heredoc 中仍会展开 $(...) 与反引号，提取其内命令以防绕过
      const bodyText = lines.slice(i + 1, endIdx).join('\n');
      const { substitutions } = splitShellSegmentsAndSubstitutions(bodyText);
      extractedSubs.push(...substitutions);
    }
    outLines.push(lines[endIdx]!);
    i = endIdx + 1;
  }

  return { stripped: outLines.join('\n'), extractedSubs };
}

function scanBalancedSubstitutionEnd(input: string, startAfterOpen: number): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  for (let i = startAfterOpen; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '$' && input[i + 1] === '(') {
        depth += 1;
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return input.length;
}

function splitShellSegmentsAndSubstitutions(command: string): {
  readonly segments: readonly string[];
  readonly substitutions: readonly string[];
} {
  const segments: string[] = [];
  const substitutions: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      const end = scanBalancedSubstitutionEnd(command, i + 2);
      const inner = command.slice(i + 2, end).trim();
      if (inner.length > 0) {
        substitutions.push(inner);
      }
      i = end;
      continue;
    }
    if (ch === '`') {
      let end = i + 1;
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2;
          continue;
        }
        if (command[end] === '`') break;
        end += 1;
      }
      const inner = command.slice(i + 1, end).trim();
      if (inner.length > 0) {
        substitutions.push(inner);
      }
      i = end;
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
      (i === segStart ||
        /^\s+$/u.test(command.slice(segStart, i)) ||
        (i > 0 && /\s/u.test(command[i - 1]!)))
    ) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) {
        segments.push(seg);
      }
      let endOfComment = i + 1;
      while (endOfComment < command.length && command[endOfComment] !== '\n') {
        endOfComment += 1;
      }
      segStart = endOfComment < command.length ? endOfComment + 1 : command.length;
      i = endOfComment;
      continue;
    }

    const next = command[i + 1];
    if (ch === '\n' || ch === ';') {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    } else if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      i += 1;
      segStart = i + 1;
    } else if (ch === '|') {
      const seg = command.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    }
  }

  const tail = command.slice(segStart).trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return { segments, substitutions };
}

function maskQuotedLiterals(segment: string): string {
  let out = '';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === '\\' && i + 1 < segment.length) {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < segment.length && segment[end] !== "'") {
        end += 1;
      }
      out += "''";
      i = end < segment.length ? end + 1 : segment.length;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      while (end < segment.length) {
        if (segment[end] === '\\') {
          end += 2;
          continue;
        }
        if (segment[end] === '"') break;
        end += 1;
      }
      out += '""';
      i = end < segment.length ? end + 1 : segment.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function maskProseFlagQuotedValues(segment: string): string {
  return segment.replace(
    PROSE_FLAG_QUOTED_RE,
    (_full, prefix: string, flag: string, sep: string) => `${prefix}${flag}${sep}""`,
  );
}

/**
 * 判断一个 sqlite3 命令段是否满足只读/安全 SQL 字面量脱敏前提：
 * 1. 不含 `-init` / `--init`（含 `-init=...` / `--init=...`）；
 * 2. 不含点命令首行 `/(?:^|\n)\s*\./u` 及 SQL 参数中的 `.shell`/`.read` 等点命令；
 * 3. 不含 `load_extension(` 动态加载扩展调用。
 */
export function isSafeSqlite3QuerySegment(segment: string): boolean {
  if (extractLeadingExecutable(segment) !== 'sqlite3') {
    return false;
  }
  if (/(?:^|\n)\s*\./u.test(segment)) {
    return false;
  }
  if (/\bload_extension\s*\(/iu.test(segment)) {
    return false;
  }

  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = tokenizeShellWords(cleaned, 256);
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGNMENT_NAME_RE.test(tokens[idx]!)) {
    idx += 1;
  }
  if (idx >= tokens.length || normalizeBinName(tokens[idx]!) !== 'sqlite3') {
    return false;
  }
  idx += 1;

  let endOfOptions = false;
  let positionalIndex = 0;
  for (; idx < tokens.length; idx += 1) {
    const raw = tokens[idx]!;
    if (raw.startsWith("$'") && /\\n\s*\./u.test(raw)) {
      return false;
    }
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?)$/u.test(raw)) {
      idx += 1;
      continue;
    }
    if (/^(?:\d*(?:>>?|<<?|<>)|&>>?).+$/u.test(raw)) {
      continue;
    }

    const tok = unquoteShellWord(raw);
    if (!endOfOptions && tok === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && tok.startsWith('-') && tok !== '-') {
      if (/^--?init(?:=|$)/iu.test(tok)) {
        return false;
      }
      if (/^--?cmd=/iu.test(tok)) {
        const val = tok.slice(tok.indexOf('=') + 1).trimStart();
        if (val.startsWith('.')) {
          return false;
        }
        continue;
      }
      if (/^--?cmd$/iu.test(tok)) {
        const nextVal = idx + 1 < tokens.length ? unquoteShellWord(tokens[idx + 1]!).trimStart() : '';
        if (nextVal.startsWith('.')) {
          return false;
        }
        idx += 1;
        continue;
      }
      if (SQLITE_VALUE_FLAGS.has(tok.toLowerCase())) {
        idx += 1;
      }
      continue;
    }

    const trimmedVal = tok.trimStart();
    if (positionalIndex === 0) {
      if (/^\.(?:shell|system|output|once|read|load|sh)\b/iu.test(trimmedVal)) {
        return false;
      }
    } else if (trimmedVal.startsWith('.')) {
      return false;
    }
    positionalIndex += 1;
  }

  return true;
}

/**
 * 将 sqlite3 双引号 SQL 参数内部完整的单引号字面量 `'...'`（支持 SQL `''` 转义）掩码为 `''`，
 * 同时保留未加引号的 `DROP TABLE` / `DELETE FROM` / `ATTACH` 等 SQL 关键字与外层已拆分的命令替换。
 */
export function maskSqliteSingleQuotedLiterals(segment: string): string {
  let out = '';
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === '\\' && i + 1 < segment.length) {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      // 保留 shell 单引号外层结构，避免将 `'DROP TABLE ...'` 整段吞掉
      let end = i + 1;
      while (end < segment.length && segment[end] !== "'") {
        end += 1;
      }
      const sliceEnd = end < segment.length ? end + 1 : segment.length;
      out += segment.slice(i, sliceEnd);
      i = sliceEnd;
      continue;
    }
    if (ch === '"') {
      out += '"';
      i += 1;
      while (i < segment.length) {
        const inner = segment[i]!;
        if (
          inner === '\\' &&
          i + 1 < segment.length &&
          (segment[i + 1] === '"' ||
            segment[i + 1] === '\\' ||
            segment[i + 1] === '$' ||
            segment[i + 1] === '`')
        ) {
          out += segment.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (inner === '"') {
          out += '"';
          i += 1;
          break;
        }
        if (inner === "'") {
          let j = i + 1;
          let foundClose = false;
          while (j < segment.length) {
            const sqlCh = segment[j]!;
            if (
              sqlCh === '\\' &&
              j + 1 < segment.length &&
              (segment[j + 1] === '"' ||
                segment[j + 1] === '\\' ||
                segment[j + 1] === '$' ||
                segment[j + 1] === '`')
            ) {
              j += 2;
              continue;
            }
            if (sqlCh === '"') {
              break;
            }
            if (sqlCh === "'") {
              if (segment[j + 1] === "'") {
                j += 2;
                continue;
              }
              foundClose = true;
              break;
            }
            j += 1;
          }
          if (foundClose) {
            out += "''";
            i = j + 1;
          } else {
            out += "'";
            i += 1;
          }
          continue;
        }
        out += inner;
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Builds the executable scan surface for `evaluateCommandGuards`:
 * - Splits shell pipelines/chains (`|`, `&&`, `||`, `;`, `\n`) so flags in one segment
 *   cannot bleed into another.
 * - Extracts command substitutions (`$(...)`, backticks) as executable segments so
 *   `echo "$(git push -f)"` or `MSG="$(git push -f)"` can never bypass command guards.
 * - Masks quoted text arguments of read-only search/print utilities (`grep`, `rg`, `echo`, etc.),
 *   pure prose flags (`-m`, `--message`, `--prompt`, `--body`, etc.), non-interpreter heredoc
 *   data blocks, and pure variable assignments whose variables are never dynamically executed
 *   (`eval`, `sh`/`bash`, `$VAR` as command head, etc.) to prevent false positives on prompt
 *   strings like `MSG='不要执行 git push'; nocode send id "$MSG"`.
 */
function isPureTextGitSegment(segment: string): boolean {
  const cleaned = segment.replace(/^[(!\s]+/u, '');
  const tokens = tokenizeShellWords(cleaned, 12);
  let i = 0;
  while (i < tokens.length && ENV_ASSIGNMENT_NAME_RE.test(tokens[i]!)) {
    i += 1;
  }
  const head = tokens[i];
  if (head === undefined || normalizeBinName(head) !== 'git') {
    return false;
  }
  let subIdx = i + 1;
  while (subIdx < tokens.length && tokens[subIdx]!.startsWith('-')) {
    if (tokens[subIdx] === '-C' || tokens[subIdx] === '-c') {
      subIdx += 2;
    } else {
      subIdx += 1;
    }
  }
  const sub = tokens[subIdx];
  if (sub === undefined) return false;
  const subLower = normalizeBinName(sub);
  return subLower === 'grep' || subLower === 'log';
}

export function buildCommandGuardScanSurface(command: string, depth = 0): string {
  const { stripped, extractedSubs } = stripNonExecutableHeredocBodies(command);
  const { segments, substitutions } = splitShellSegmentsAndSubstitutions(stripped);
  const lines: string[] = [];
  for (const segment of segments) {
    const assignedVars = extractPureAssignmentVarNames(segment);
    if (assignedVars !== undefined) {
      const dynamicallyExecuted = assignedVars.some((varName) =>
        isVariableDynamicallyExecuted(varName, segments, stripped),
      );
      lines.push(dynamicallyExecuted ? segment : maskQuotedLiterals(segment));
      continue;
    }

    const bin = extractLeadingExecutable(segment);
    if (PURE_TEXT_DATA_BINS.has(bin) || isPureTextGitSegment(segment)) {
      lines.push(maskQuotedLiterals(segment));
    } else if (bin === 'sqlite3' && isSafeSqlite3QuerySegment(segment)) {
      lines.push(maskSqliteSingleQuotedLiterals(segment));
    } else {
      lines.push(maskProseFlagQuotedValues(segment));
    }
  }
  if (depth < 4) {
    for (const sub of [...extractedSubs, ...substitutions]) {
      const subSurface = buildCommandGuardScanSurface(sub, depth + 1);
      if (subSurface.length > 0) {
        lines.push(subSurface);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Evaluates declarative command guards against a shell command.
 * Priority: `deny` beats `confirm`.
 */
export function evaluateCommandGuards(
  command: string,
  policy: AgentPulsePolicy | undefined,
): CommandGuardMatch | undefined {
  if (policy === undefined || policy.commandGuards.length === 0) {
    return undefined;
  }
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const scanSurface = buildCommandGuardScanSurface(trimmed);
  if (scanSurface.length === 0) {
    return undefined;
  }

  let confirmMatch: CommandGuardMatch | undefined;
  for (const rule of policy.commandGuards) {
    if (rule.enabled === false) continue;
    const regex = compileSafe(rule.pattern, 'u');
    if (regex === undefined) continue;
    const matched = regex.exec(scanSurface);
    if (matched === null) continue;
    const hit: CommandGuardMatch = { rule, matchedText: matched[0] ?? trimmed };
    if (rule.action === 'deny') {
      return hit;
    }
    if (confirmMatch === undefined) {
      confirmMatch = hit;
    }
  }
  return confirmMatch;
}

const MULTILINE_PATTERN_HINT_RE = /(?:^|[^\\])(?:\\\\)*(?:\\[srnWD]|\[\^|\(\?[a-z]*s)/u;
const MAX_MULTILINE_FORBID_MATCHES = 256;

/**
 * Returns true when a `forbidPattern` RegExp source can match across newline boundaries
 * (e.g. `\s`, `\n`, `\r`, `\W`, `\D`, negated classes `[^...]`, or dotAll `(?s)`).
 */
export function canForbidPatternSpanLines(forbidPattern: string): boolean {
  return MULTILINE_PATTERN_HINT_RE.test(forbidPattern);
}

function computeLineStartOffsets(lines: readonly string[]): number[] {
  const offsets: number[] = new Array(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i += 1) {
    offsets[i] = pos;
    pos += (lines[i]?.length ?? 0) + 1; // +1 for joined '\n'
  }
  return offsets;
}

function offsetToLineNumber(lineOffsets: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((lineOffsets[mid] ?? 0) <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function normalizeMatchTextForCompare(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function collectMultilineMatchCounts(
  regex: RegExp,
  joinedScan: string,
): { readonly counts: Map<string, number>; readonly total: number } {
  const counts = new Map<string, number>();
  let total = 0;
  regex.lastIndex = 0;
  let iterations = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(joinedScan)) !== null && iterations < MAX_MULTILINE_FORBID_MATCHES) {
    iterations += 1;
    const matchText = match[0] ?? '';
    if (matchText.length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    const key = normalizeMatchTextForCompare(matchText);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    total += 1;
  }
  return { counts, total };
}

/**
 * Evaluates declarative code & protected-path redlines on mutated files.
 * Returns violations sorted with `red` before `amber`.
 */
export function evaluateCodeRules(
  mutatedFiles: readonly MutatedFileContent[],
  policy: AgentPulsePolicy | undefined,
): PolicyViolation[] {
  if (policy === undefined || policy.codeRules.length === 0 || mutatedFiles.length === 0) {
    return [];
  }

  const violations: PolicyViolation[] = [];
  for (const rule of policy.codeRules) {
    if (rule.enabled === false) continue;
    const forbidRegex =
      rule.forbidPattern !== undefined ? compileSafe(rule.forbidPattern, 'u') : undefined;
    const multilineForbidRegex =
      rule.forbidPattern !== undefined && canForbidPatternSpanLines(rule.forbidPattern)
        ? compileSafe(rule.forbidPattern, 'gmu')
        : undefined;
    const ignoreComments = rule.ignoreCommentLines !== false;

    for (const file of mutatedFiles) {
      const relPath = normalizePolicyPath(file.path);
      if (relPath.length === 0) continue;
      if (!matchAnyGlob(relPath, rule.files)) continue;
      if (matchAnyGlob(relPath, rule.exclude)) continue;

      const fileName = basenameOf(relPath);
      const reasonText = rule.reason.trim();
      if (rule.protectPath === true) {
        violations.push({
          ruleId: rule.id,
          kind: 'path',
          severity: rule.severity,
          filePath: relPath,
          reason: `${rule.reason}（${fileName}）`,
          fixPrompt:
            rule.fixHint ??
            `文件 ${relPath} 命中受保护路径规则${reasonText.length > 0 ? `（${reasonText}）` : ''}，请确认是否误改，如非必要请还原该文件改动。`,
          ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
        });
        continue;
      }

      if (file.content === undefined || file.content.length === 0) {
        continue;
      }

      const restrictToAdded =
        file.restrictForbidToAddedLines === true && file.addedLineNumbers !== undefined;
      const addedLines = file.addedLineNumbers;

      let reported = false;

      if (forbidRegex !== undefined && rule.forbidPattern !== undefined) {
        const { rawLines, scanLines } = buildForbidScanLines(
          relPath,
          file.content,
          ignoreComments,
          rule.forbidPattern,
        );
        const isKnownSourceLang = detectLanguageFromPath(relPath) !== undefined;
        const effectiveScanLines =
          !isKnownSourceLang && ignoreComments
            ? scanLines.map((scanLine, idx) =>
                isCommentOnlyLine(rawLines[idx] ?? '') ? '' : scanLine,
              )
            : scanLines;

        for (let idx = 0; idx < rawLines.length; idx += 1) {
          const lineNo = idx + 1;
          if (restrictToAdded && addedLines !== undefined && !addedLines.has(lineNo)) {
            continue;
          }
          const rawLine = rawLines[idx] ?? '';
          const scanLine = effectiveScanLines[idx] ?? '';
          if (scanLine.trim().length === 0) {
            continue;
          }
          if (forbidRegex.test(scanLine)) {
            const snippet = clip(rawLine, 64);
            violations.push({
              ruleId: rule.id,
              kind: 'code',
              severity: rule.severity,
              filePath: relPath,
              line: lineNo,
              snippet,
              reason: `${rule.reason}（${fileName}:${lineNo}）`,
              fixPrompt:
                rule.fixHint ??
                `文件 ${relPath}:${lineNo} 触发仓库安全规则${reasonText.length > 0 ? `（${reasonText}）` : ''}，命中代码：\`${snippet}\`。请按规范重构该处并重新校验。`,
              ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
            });
            // Report at most 1 hit per (rule, file) to avoid flooding the card
            reported = true;
            break;
          }
        }

        // Cross-line fallback for patterns containing `\s` / `\n` / `[^...]` etc.
        if (!reported && multilineForbidRegex !== undefined && effectiveScanLines.length > 1) {
          const joinedScan = effectiveScanLines.join('\n');
          const lineOffsets = computeLineStartOffsets(effectiveScanLines);

          let beforeMatchCounts: Map<string, number> | undefined;
          let beforeMatchTotal = 0;
          let afterMatchTotal = 0;
          if (restrictToAdded && addedLines !== undefined && file.beforeContent !== undefined) {
            const beforeScan = buildForbidScanLines(
              relPath,
              file.beforeContent,
              ignoreComments,
              rule.forbidPattern,
            );
            const effectiveBeforeLines =
              !isKnownSourceLang && ignoreComments
                ? beforeScan.scanLines.map((scanLine, idx) =>
                    isCommentOnlyLine(beforeScan.rawLines[idx] ?? '') ? '' : scanLine,
                  )
                : beforeScan.scanLines;
            const beforeStats = collectMultilineMatchCounts(
              multilineForbidRegex,
              effectiveBeforeLines.join('\n'),
            );
            beforeMatchCounts = beforeStats.counts;
            beforeMatchTotal = beforeStats.total;
            afterMatchTotal = collectMultilineMatchCounts(multilineForbidRegex, joinedScan).total;
          }

          multilineForbidRegex.lastIndex = 0;
          let iterations = 0;
          let match: RegExpExecArray | null;
          while (
            (match = multilineForbidRegex.exec(joinedScan)) !== null &&
            iterations < MAX_MULTILINE_FORBID_MATCHES
          ) {
            iterations += 1;
            const matchText = match[0] ?? '';
            if (matchText.length === 0) {
              multilineForbidRegex.lastIndex += 1;
              continue;
            }
            const startOffset = match.index;
            const endOffset = startOffset + matchText.length - 1;
            const startLine = offsetToLineNumber(lineOffsets, startOffset);
            const endLine = offsetToLineNumber(lineOffsets, endOffset);
            let reportLine = startLine;
            if (restrictToAdded && addedLines !== undefined) {
              if (endLine > startLine) {
                if (beforeMatchCounts !== undefined) {
                  const key = normalizeMatchTextForCompare(matchText);
                  const remaining = beforeMatchCounts.get(key) ?? 0;
                  if (remaining > 0) {
                    beforeMatchCounts.set(key, remaining - 1);
                    continue;
                  }
                  if (afterMatchTotal <= beforeMatchTotal && !addedLines.has(endLine)) {
                    continue;
                  }
                }
                if (!addedLines.has(endLine)) {
                  continue;
                }
                reportLine = endLine;
              } else {
                if (!addedLines.has(startLine)) {
                  continue;
                }
                reportLine = startLine;
              }
            }
            const snippetStart =
              endLine - startLine <= 2 ? startLine - 1 : Math.max(startLine - 1, reportLine - 2);
            const snippetEnd = Math.min(endLine, snippetStart + 3);
            const snippet = clip(rawLines.slice(snippetStart, snippetEnd).join(' '), 64);
            violations.push({
              ruleId: rule.id,
              kind: 'code',
              severity: rule.severity,
              filePath: relPath,
              line: reportLine,
              snippet,
              reason: `${rule.reason}（${fileName}:${reportLine}）`,
              fixPrompt:
                rule.fixHint ??
                `文件 ${relPath}:${reportLine} 触发仓库安全规则${reasonText.length > 0 ? `（${reasonText}）` : ''}，命中代码：\`${snippet}\`。请按规范重构该处并重新校验。`,
              ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
            });
            reported = true;
            break;
          }
        }
      }

      if (
        !reported &&
        rule.forbidImportsFrom !== undefined &&
        rule.forbidImportsFrom.length > 0
      ) {
        const imports = extractImports(relPath, file.content);
        for (const imp of imports) {
          if (restrictToAdded && addedLines !== undefined && !addedLines.has(imp.line)) {
            continue;
          }
          const matchedPattern = matchesForbiddenImport(imp, rule.forbidImportsFrom);
          if (matchedPattern !== undefined) {
            const snippet = clip(imp.raw, 64);
            violations.push({
              ruleId: rule.id,
              kind: 'code',
              severity: rule.severity,
              filePath: relPath,
              line: imp.line,
              snippet,
              reason: `${rule.reason}（${fileName}:${imp.line}）`,
              fixPrompt:
                rule.fixHint ??
                `文件 ${relPath}:${imp.line} 命中架构边界规则，禁止引用 \`${matchedPattern}\`（实际引用：\`${imp.target}\`）。请移除跨层依赖并改用允许的抽象层。`,
              ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
            });
            reported = true;
            break;
          }
        }
      }

      if (
        !reported &&
        rule.commentPolicy !== undefined &&
        rule.commentPolicy.mode === 'structured_only'
      ) {
        const commentViolations = evaluateCommentPolicy(
          relPath,
          file.content,
          rule.commentPolicy,
          file.addedLineNumbers,
        );
        const first = commentViolations[0];
        if (first !== undefined) {
          violations.push({
            ruleId: rule.id,
            kind: 'code',
            severity: rule.severity,
            filePath: relPath,
            line: first.line,
            snippet: first.snippet,
            reason: `${rule.reason}（${fileName}:${first.line}）`,
            fixPrompt:
              rule.fixHint ??
              `文件 ${relPath}:${first.line} 的新增注释不满足结构化注释规范（${first.reason}）。请补充允许的结构化引用（如外部链接、工单号或语言文档链接），或移除冗余注释。`,
            ...(rule.assetId === undefined ? {} : { assetId: rule.assetId }),
          });
        }
      }
    }
  }

  return violations.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'red' ? -1 : 1;
    }
    return a.ruleId.localeCompare(b.ruleId);
  });
}

/**
 * Evaluates project delivery contracts: checks whether every active contract's
 * required verification regex patterns were satisfied by passing verify commands.
 */
export function evaluateDeliveryContracts(
  mutatedFilePaths: readonly string[],
  executedVerifies: readonly ExecutedVerifyCommand[],
  policy: AgentPulsePolicy | undefined,
): DeliveryContractGap[] {
  if (
    policy === undefined ||
    policy.deliveryContracts.length === 0 ||
    mutatedFilePaths.length === 0
  ) {
    return [];
  }

  const normalizedFiles = mutatedFilePaths
    .map(normalizePolicyPath)
    .filter((filePath) => filePath.length > 0);
  if (normalizedFiles.length === 0) {
    return [];
  }

  const passingCommands = executedVerifies
    .filter((entry) => entry.passed && entry.command.trim().length > 0)
    .map((entry) => buildCommandGuardScanSurface(entry.command))
    .filter((surface) => surface.trim().length > 0);

  const gaps: DeliveryContractGap[] = [];
  for (const contract of policy.deliveryContracts) {
    if (contract.enabled === false) continue;
    if (contract.mode === 'exempt' || contract.mode === 'syntax_only') continue;
    const matchedFiles = normalizedFiles.filter(
      (filePath) =>
        matchAnyGlob(filePath, contract.whenModified) &&
        !matchAnyGlob(filePath, contract.exclude),
    );
    if (matchedFiles.length === 0) continue;

    const missingPatterns: string[] = [];
    for (const pattern of contract.requireVerify) {
      const regex = compileSafe(pattern, 'iu');
      if (regex === undefined) continue;
      const satisfied = passingCommands.some((cmd) => regex.test(cmd));
      if (!satisfied) {
        missingPatterns.push(pattern);
      }
    }

    if (missingPatterns.length > 0) {
      gaps.push({
        contractId: contract.id,
        label: contract.label,
        missingPatterns,
        matchedFiles,
        verifyHint: contract.verifyHint,
        ...(contract.assetId === undefined ? {} : { assetId: contract.assetId }),
      });
    }
  }

  return gaps;
}

/**
 * Evaluates declarative delivery contract exemptions (`mode: 'exempt' | 'syntax_only'`).
 * Returns deduplicated, normalized relative paths of mutated files matched by at least
 * one enabled exemption contract.
 */
export function evaluateDeliveryContractExemptions(
  mutatedFilePaths: readonly string[],
  policy: AgentPulsePolicy | undefined,
): string[] {
  if (
    policy === undefined ||
    policy.deliveryContracts.length === 0 ||
    mutatedFilePaths.length === 0
  ) {
    return [];
  }

  const normalizedFiles: string[] = [];
  for (const rawPath of mutatedFilePaths) {
    const norm = normalizePolicyPath(rawPath);
    if (norm.length > 0 && !normalizedFiles.includes(norm)) {
      normalizedFiles.push(norm);
    }
  }
  if (normalizedFiles.length === 0) {
    return [];
  }

  const exemptContracts = policy.deliveryContracts.filter(
    (contract) =>
      contract.enabled !== false &&
      (contract.mode === 'exempt' || contract.mode === 'syntax_only'),
  );
  if (exemptContracts.length === 0) {
    return [];
  }

  const exemptFiles: string[] = [];
  for (const filePath of normalizedFiles) {
    const matched = exemptContracts.some(
      (contract) =>
        matchAnyGlob(filePath, contract.whenModified) &&
        !matchAnyGlob(filePath, contract.exclude),
    );
    if (matched) {
      exemptFiles.push(filePath);
    }
  }
  return exemptFiles;
}
