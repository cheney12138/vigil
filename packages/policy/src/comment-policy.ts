// ============================================================================
// Pure 0-Token Multi-Language Comment Policy Scanner (ZERO Node I/O)
//
// Evaluates contiguous comment blocks using ONLY deterministic lexical rules:
//   - URLs (`http://`, `https://`)
//   - Issue/ticket references (default `PROJ-123` / `#123` or custom regex)
//   - Language-native doc links (Java/TS `{@link}`/`@see`, Python Sphinx, Swift DocC, GoDoc)
//   - Language-native API docstrings (Python triple-quote, Javadoc/JSDoc, Swift doc, Go exported doc)
//   - Language mandatory headers/directives (shebang, encoding, `//go:`, `// MARK:`, copyright header)
// Default scope is `added_lines_only` so unchanged legacy comments are NEVER flagged.
// ============================================================================

import { detectLanguageFromPath, type SupportedLanguage } from './import-extractor.js';
import type { CommentPolicyConfig } from './types.js';

export type CommentBlockKind = 'line' | 'block' | 'doc' | 'docstring';

export interface CommentBlock {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  readonly bodyText: string;
  readonly kind: CommentBlockKind;
  readonly language: SupportedLanguage;
  readonly lineNumbers: readonly number[];
  readonly isStandaloneLine: boolean;
}

export interface CommentViolation {
  readonly block: CommentBlock;
  readonly line: number;
  readonly snippet: string;
  readonly reason: string;
}

const URL_RE = /https?:\/\/\S+/iu;
const DEFAULT_ISSUE_REF_RE = /(?:\b[A-Z]{2,10}-\d+\b|(?:^|[\s([,])#\d+\b)/u;
const COPYRIGHT_HEADER_RE = /\b(?:copyright|license|spdx-license-identifier)\b/iu;

const JAVA_DOC_LINK_RE = /\{@link(?:plain)?\b|\{@inheritDoc\b|@see\b/u;
const JAVA_DOCSTRING_TAGS_RE = /@(?:param|returns?|throws|exception|deprecated)\b/u;

const TS_DOC_LINK_RE = /\{@link(?:plain)?\b|\{@inheritDoc\b|@see\b|@inheritdoc\b/iu;
const TS_DOCSTRING_TAGS_RE = /@(?:param|returns?|throws|deprecated)\b/u;
const TS_REFERENCE_DIRECTIVE_RE = /^\s*\/\/\/\s*<reference\b/iu;
const TS_DIRECTIVE_RE =
  /^\s*(?:\/\/\/?\s*(?:@ts-(?:expect-error|ignore|nocheck|check)\b|eslint-(?:disable|enable)(?:-next-line|-line)?\b|biome-ignore\b|prettier-ignore\b|(?:v8|c8|istanbul)\s+ignore\b|@vite-ignore\b)|\/\*\s*(?:eslint-(?:disable|enable)\b|biome-ignore\b|prettier-ignore\b|(?:v8|c8|istanbul)\s+ignore\b|@vite-ignore\b|[#@]__PURE__\b|@__NO_SIDE_EFFECTS__\b))/iu;

const JAVA_DIRECTIVE_RE =
  /^\s*\/\/\s*(?:NOPMD\b|CHECKSTYLE:(?:OFF|ON)\b|spotless:(?:off|on)\b|noinspection\b)/u;

const PYTHON_DOC_LINK_RE = /:(?:class|func|meth|ref|mod|attr|data|exc|obj):`/u;
const PYTHON_ENCODING_RE = /coding[:=]\s*[-\w.]+/iu;
const PYTHON_DIRECTIVE_RE =
  /^\s*#\s*(?:type:\s*ignore\b|noqa\b|pylint:\s*(?:disable|enable)\b|pragma:\s*no\s+cover\b|fmt:\s*(?:off|on|skip)\b|nosec\b|mypy:\s*[-\w=]+|ruff:\s*noqa\b)/iu;

const SWIFT_DOC_LINK_RE = /``[^`\n]+``|-\s*SeeAlso:/u;
const SWIFT_DOCSTRING_TAGS_RE =
  /-\s*(?:Parameter\s+[A-Za-z_][A-Za-z0-9_]*|Parameters|Returns?|Throws):/u;
const SWIFT_DIRECTIVE_RE =
  /^\s*\/\/\s*(?:MARK:|swift-tools-version:|swiftlint:(?:disable|enable)\b|swift-format-ignore\b)/iu;

const GO_DOC_LINK_GLOBAL_RE = /\[([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\]/gu;
const NON_SYMBOL_COMMENT_TAGS: ReadonlySet<string> = new Set([
  'TODO',
  'FIXME',
  'NOTE',
  'WARN',
  'HACK',
  'XXX',
  'BUG',
]);
const JAVA_DECL_RE =
  /^(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed|default|synchronized|native|open|internal|override|data|inline|suspend|value|companion|const|lateinit)\s+)*(?:class|interface|enum|record|object|fun|val|var|typealias)\b|^(?:(?:public|private|protected|static|final|abstract|default|synchronized|native|open|internal|override|inline|suspend)\s+)+[A-Za-z_$][\w<>,?[\]\s]*\([^;]*$/u;
const TS_DECL_RE =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|namespace|get|set)\b|^(?:public|private|protected|static|readonly|override|abstract|async)\s+/u;
const SWIFT_DECL_RE =
  /^(?:(?:public|internal|private|fileprivate|open|final|indirect|nonisolated|static|class|override|mutating|nonmutating|convenience|required|dynamic)\s+)*(?:class|struct|enum|protocol|actor|func|var|let|typealias|init|subscript|extension|associatedtype)\b/u;
const GO_DIRECTIVE_RE =
  /^\s*\/\/(?:go:(?:build|generate|embed|noinline|nosplit|linkname|wasmimport|norace|uintptrescapes)\b|\s*\+build\b|\s*nolint(?::[^\s]+)?\b|\s*lint:ignore\b)/u;
const GO_PACKAGE_DOC_RE = /^Package\s+([A-Za-z_][A-Za-z0-9_]*)\b/u;
const GO_PACKAGE_DECL_RE = /^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)\b/u;
const GO_GROUPED_DECL_RE = /^\s*(?:const|var|type)\s*\(/u;
const GO_EXPORTED_DECL_RE =
  /^\s*(?:func\s+(?:\([^)]*\)\s+)?([A-Z][A-Za-z0-9_]*)\b|type\s+([A-Z][A-Za-z0-9_]*)\b|const\s+([A-Z][A-Za-z0-9_]*)\b|var\s+([A-Z][A-Za-z0-9_]*)\b)/u;

function clipSnippet(text: string, max = 64): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function stripCommentDelimiters(raw: string, language: SupportedLanguage): string {
  const lines = raw.split(/\r?\n/u);
  const cleaned = lines.map((line) => {
    const trimmed = line.trim();
    if (language === 'python') {
      if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
        return trimmed.replace(/^("""|''')|("""|''')$/gu, '');
      }
      return trimmed.replace(/^#+\s?/u, '');
    }
    if (trimmed.startsWith('///')) return trimmed.slice(3);
    if (trimmed.startsWith('//')) return trimmed.slice(2);
    if (trimmed.startsWith('/**')) return trimmed.slice(3).replace(/\*\/$/u, '');
    if (trimmed.startsWith('/*')) return trimmed.slice(2).replace(/\*\/$/u, '');
    if (trimmed.endsWith('*/')) return trimmed.replace(/^\*\s?/u, '').replace(/\*\/$/u, '');
    if (trimmed.startsWith('*')) return trimmed.slice(1);
    return trimmed;
  });
  return cleaned.join('\n').trim();
}

function rangeLines(start: number, end: number): number[] {
  const lines: number[] = [];
  for (let l = start; l <= end; l += 1) {
    lines.push(l);
  }
  return lines;
}

function isStandaloneBefore(source: string, index: number): boolean {
  let j = index - 1;
  while (j >= 0 && source[j] !== '\n') {
    if (source[j] !== ' ' && source[j] !== '\t' && source[j] !== '\r') {
      return false;
    }
    j -= 1;
  }
  return true;
}

interface RawCommentToken {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  readonly kind: CommentBlockKind;
  readonly isStandaloneLine: boolean;
  readonly isTripleSlash?: boolean;
}

function countLinesIn(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') n += 1;
  }
  return n;
}

function isRegexLikelyAfter(prevNonWs: string, prevWord: string): boolean {
  if (prevNonWs.length === 0) return true;
  if ('=(,[!:{;?+-*%&|^~<>'.includes(prevNonWs)) return true;
  if (
    prevWord === 'return' ||
    prevWord === 'typeof' ||
    prevWord === 'case' ||
    prevWord === 'in' ||
    prevWord === 'of' ||
    prevWord === 'throw' ||
    prevWord === 'yield' ||
    prevWord === 'await' ||
    prevWord === 'else' ||
    prevWord === 'new' ||
    prevWord === 'void' ||
    prevWord === 'delete'
  ) {
    return true;
  }
  return false;
}

function scanCStyleComments(
  source: string,
  language: Exclude<SupportedLanguage, 'python'>,
): RawCommentToken[] {
  const tokens: RawCommentToken[] = [];
  const len = source.length;
  const allowNested = language === 'kotlin' || language === 'swift';
  const allowTripleQuotes = language === 'java' || language === 'kotlin' || language === 'swift';
  const allowBackticks = language === 'ts' || language === 'go';
  const allowRegex = language === 'ts' || language === 'swift';

  let i = 0;
  let line = 1;
  let prevNonWs = '';
  let prevWord = '';

  const skipQuoted = (quote: string): void => {
    i += 1;
    while (i < len) {
      const c = source[i]!;
      if (c === '\\' && i + 1 < len) {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (c === '\n') {
        line += 1;
        i += 1;
        break;
      }
      if (c === quote) {
        i += 1;
        break;
      }
      i += 1;
    }
    prevNonWs = quote;
    prevWord = '';
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }

    // Line comment `//` or `///`
    if (ch === '/' && next === '/') {
      const standalone = isStandaloneBefore(source, i);
      const start = i;
      const startLine = line;
      const isTripleSlash = source[i + 2] === '/' && source[i + 3] !== '/';
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      const text = source.slice(start, i);
      tokens.push({
        startLine,
        endLine: startLine,
        text,
        kind: isTripleSlash && language === 'swift' ? 'doc' : 'line',
        isStandaloneLine: standalone,
        isTripleSlash,
      });
      continue;
    }

    // Block comment `/* ... */` or `/** ... */`
    if (ch === '/' && next === '*') {
      const standalone = isStandaloneBefore(source, i);
      const start = i;
      const startLine = line;
      const isDoc = source[i + 2] === '*' && source[i + 3] !== '/' && source[i + 3] !== '*';
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '\n') line += 1;
        if (allowNested && source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      const text = source.slice(start, i);
      tokens.push({
        startLine,
        endLine: line,
        text,
        kind: isDoc ? 'doc' : 'block',
        isStandaloneLine: standalone,
      });
      continue;
    }

    // TS regex literal heuristic (prevents `/https?:\/\//` from starting a fake `//` comment)
    if (allowRegex && ch === '/' && next !== '/' && next !== '*' && isRegexLikelyAfter(prevNonWs, prevWord)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len && source[j] !== '\n') {
        const rc = source[j]!;
        if (rc === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (rc === '[') {
          inClass = true;
          j += 1;
          continue;
        }
        if (rc === ']') {
          inClass = false;
          j += 1;
          continue;
        }
        if (rc === '/' && !inClass) {
          closed = true;
          j += 1;
          while (j < len && /[a-z]/iu.test(source[j]!)) j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        i = j;
        prevNonWs = '/';
        prevWord = '';
        continue;
      }
    }

    // Triple-quoted strings (Java/Kotlin/Swift)
    if (allowTripleQuotes && ch === '"' && next === '"' && source[i + 2] === '"') {
      i += 3;
      while (i < len) {
        if (source[i] === '\n') line += 1;
        if (source[i] === '\\' && i + 1 < len) {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          i += 3;
          break;
        }
        i += 1;
      }
      prevNonWs = '"';
      prevWord = '';
      continue;
    }

    // Double-quoted strings
    if (ch === '"') {
      skipQuoted('"');
      continue;
    }

    // Single-quoted strings / char literals (skip for Swift where `'` is not a string delimiter)
    if (ch === "'" && language !== 'swift') {
      skipQuoted("'");
      continue;
    }

    // Backtick raw/template strings (TS/Go)
    if (allowBackticks && ch === '`') {
      i += 1;
      while (i < len) {
        const c = source[i]!;
        if (c === '\n') line += 1;
        if (language === 'ts' && c === '\\' && i + 1 < len) {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (c === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      prevNonWs = '`';
      prevWord = '';
      continue;
    }

    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/u.test(source[i]!)) i += 1;
      prevWord = source.slice(start, i);
      prevNonWs = prevWord[prevWord.length - 1] ?? prevNonWs;
      continue;
    }

    if (!/\s/u.test(ch)) {
      prevNonWs = ch;
      prevWord = '';
    }
    i += 1;
  }

  return tokens;
}

function stripPythonTrailingComment(lineText: string): string {
  let inQuote: string | undefined;
  for (let idx = 0; idx < lineText.length; idx += 1) {
    const c = lineText[idx]!;
    if (inQuote !== undefined) {
      if (c === '\\' && idx + 1 < lineText.length) {
        idx += 1;
        continue;
      }
      if (c === inQuote) {
        inQuote = undefined;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      inQuote = c;
      continue;
    }
    if (c === '#') {
      return lineText.slice(0, idx).trim();
    }
  }
  return lineText.trim();
}

function scanPythonComments(source: string): RawCommentToken[] {
  const tokens: RawCommentToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let sawModuleStatement = false;
  let lastNonCommentLineText = '';
  let currentLineStart = 0;

  while (i < len) {
    const ch = source[i]!;

    if (ch === '\n') {
      const lineText = stripPythonTrailingComment(source.slice(currentLineStart, i));
      if (lineText.length > 0) {
        lastNonCommentLineText = lineText;
        sawModuleStatement = true;
      }
      line += 1;
      i += 1;
      currentLineStart = i;
      continue;
    }

    // `#` line comment
    if (ch === '#') {
      const standalone = isStandaloneBefore(source, i);
      const start = i;
      const startLine = line;
      while (i < len && source[i] !== '\n') i += 1;
      tokens.push({
        startLine,
        endLine: startLine,
        text: source.slice(start, i),
        kind: 'line',
        isStandaloneLine: standalone,
      });
      continue;
    }

    // Strings (including triple-quoted docstrings)
    const isPrefixedQuote =
      /[rRuUbBfF]/u.test(ch) &&
      (source[i + 1] === '"' ||
        source[i + 1] === "'" ||
        (/[rRuUbBfF]/u.test(source[i + 1] ?? '') &&
          (source[i + 2] === '"' || source[i + 2] === "'")));
    if (ch === '"' || ch === "'" || isPrefixedQuote) {
      const standalone = isStandaloneBefore(source, i);
      const start = i;
      const startLine = line;
      let quotePos = i;
      while (quotePos < len && /[rRuUbBfF]/u.test(source[quotePos]!)) quotePos += 1;
      const quote = source[quotePos]!;
      const isTriple = source[quotePos + 1] === quote && source[quotePos + 2] === quote;
      i = quotePos + (isTriple ? 3 : 1);
      while (i < len) {
        if (source[i] === '\n') line += 1;
        if (source[i] === '\\' && i + 1 < len) {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (isTriple) {
          if (source[i] === quote && source[i + 1] === quote && source[i + 2] === quote) {
            i += 3;
            break;
          }
        } else if (source[i] === quote || source[i] === '\n') {
          if (source[i] === quote) i += 1;
          break;
        }
        i += 1;
      }

      if (isTriple && standalone) {
        const afterEnd = source.slice(i);
        const nlIdx = afterEnd.indexOf('\n');
        const restOfLine = (nlIdx >= 0 ? afterEnd.slice(0, nlIdx) : afterEnd).trim();
        const isOnlyStmtOnLine = restOfLine.length === 0 || restOfLine.startsWith('#');
        const isModuleDoc = !sawModuleStatement;
        const isBlockDoc = lastNonCommentLineText.endsWith(':');
        if (isOnlyStmtOnLine && (isModuleDoc || isBlockDoc)) {
          const text = source.slice(start, i);
          tokens.push({
            startLine,
            endLine: startLine + countLinesIn(text),
            text,
            kind: 'docstring',
            isStandaloneLine: true,
          });
          sawModuleStatement = true;
          lastNonCommentLineText = '';
          continue;
        }
      }
      continue;
    }

    i += 1;
  }

  return tokens;
}

function isSingleLineDirective(language: SupportedLanguage, text: string): boolean {
  switch (language) {
    case 'ts':
      return TS_REFERENCE_DIRECTIVE_RE.test(text) || TS_DIRECTIVE_RE.test(text);
    case 'swift':
      return SWIFT_DIRECTIVE_RE.test(text);
    case 'go':
      return GO_DIRECTIVE_RE.test(text);
    case 'python':
      return PYTHON_DIRECTIVE_RE.test(text);
    case 'java':
    case 'kotlin':
      return JAVA_DIRECTIVE_RE.test(text);
  }
}

function groupIntoCommentBlocks(
  rawTokens: readonly RawCommentToken[],
  language: SupportedLanguage,
): CommentBlock[] {
  const blocks: CommentBlock[] = [];

  for (let idx = 0; idx < rawTokens.length; idx += 1) {
    const tok = rawTokens[idx]!;
    if (tok.kind === 'line' || (language === 'swift' && tok.isTripleSlash)) {
      if (tok.isStandaloneLine) {
        const tokIsDirective = tok.kind === 'line' && isSingleLineDirective(language, tok.text);
        if (tokIsDirective) {
          blocks.push({
            startLine: tok.startLine,
            endLine: tok.endLine,
            text: tok.text,
            bodyText: stripCommentDelimiters(tok.text, language),
            kind: tok.kind,
            language,
            lineNumbers: rangeLines(tok.startLine, tok.endLine),
            isStandaloneLine: true,
          });
          continue;
        }
        // Group consecutive standalone line comments of the same style (never merging directives)
        let endLine = tok.endLine;
        const texts: string[] = [tok.text];
        while (idx + 1 < rawTokens.length) {
          const next = rawTokens[idx + 1]!;
          const nextIsDirective =
            next.kind === 'line' && isSingleLineDirective(language, next.text);
          const sameStyle =
            next.isStandaloneLine &&
            next.startLine === endLine + 1 &&
            next.kind === tok.kind &&
            Boolean(next.isTripleSlash) === Boolean(tok.isTripleSlash) &&
            !nextIsDirective;
          if (!sameStyle) break;
          texts.push(next.text);
          endLine = next.endLine;
          idx += 1;
        }
        const combined = texts.join('\n');
        blocks.push({
          startLine: tok.startLine,
          endLine,
          text: combined,
          bodyText: stripCommentDelimiters(combined, language),
          kind: tok.kind,
          language,
          lineNumbers: rangeLines(tok.startLine, endLine),
          isStandaloneLine: true,
        });
        continue;
      }
    }

    blocks.push({
      startLine: tok.startLine,
      endLine: tok.endLine,
      text: tok.text,
      bodyText: stripCommentDelimiters(tok.text, language),
      kind: tok.kind,
      language,
      lineNumbers: rangeLines(tok.startLine, tok.endLine),
      isStandaloneLine: tok.isStandaloneLine,
    });
  }

  return blocks;
}

/**
 * Lexically extracts contiguous comment blocks from source code while skipping
 * string literals and language-appropriate non-comment syntax.
 */
export function extractCommentBlocks(filePath: string, content: string): CommentBlock[] {
  if (content.length === 0) return [];
  const language = detectLanguageFromPath(filePath);
  if (language === undefined) return [];

  const rawTokens =
    language === 'python'
      ? scanPythonComments(content)
      : scanCStyleComments(content, language);
  return groupIntoCommentBlocks(rawTokens, language);
}

function isMandatoryDirectiveOrHeader(block: CommentBlock): boolean {
  const { language, startLine, text } = block;
  const firstLine = text.split(/\r?\n/u)[0] ?? '';

  // Shebang on line 1 (TS/JS/Python)
  if (startLine === 1 && firstLine.startsWith('#!')) return true;

  // Copyright / license header near top of file
  if (startLine <= 5 && COPYRIGHT_HEADER_RE.test(text)) return true;

  switch (language) {
    case 'python':
      if (startLine <= 2 && PYTHON_ENCODING_RE.test(firstLine)) return true;
      return text.split(/\r?\n/u).every((l) => PYTHON_DIRECTIVE_RE.test(l));
    case 'ts':
      return text
        .split(/\r?\n/u)
        .every((l) => TS_REFERENCE_DIRECTIVE_RE.test(l) || TS_DIRECTIVE_RE.test(l));
    case 'swift':
      return text.split(/\r?\n/u).every((l) => SWIFT_DIRECTIVE_RE.test(l));
    case 'go':
      return text.split(/\r?\n/u).every((l) => GO_DIRECTIVE_RE.test(l));
    case 'java':
    case 'kotlin':
      return text.split(/\r?\n/u).every((l) => JAVA_DIRECTIVE_RE.test(l));
  }
}

function hasGoDocLink(text: string): boolean {
  for (const match of text.matchAll(GO_DOC_LINK_GLOBAL_RE)) {
    const sym = match[1];
    if (sym === undefined) continue;
    if (!sym.includes('.') && NON_SYMBOL_COMMENT_TAGS.has(sym.toUpperCase())) {
      continue;
    }
    return true;
  }
  return false;
}

function findNextDeclarationLine(
  sourceLines: readonly string[],
  afterLine1Indexed: number,
): string | undefined {
  for (let idx = afterLine1Indexed; idx < Math.min(sourceLines.length, afterLine1Indexed + 8); idx += 1) {
    const trimmed = (sourceLines[idx] ?? '').trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('@')) continue;
    return trimmed;
  }
  return undefined;
}

function isFollowedByDeclaration(
  block: CommentBlock,
  sourceLines: readonly string[],
): boolean {
  const nextLine = findNextDeclarationLine(sourceLines, block.endLine);
  if (nextLine === undefined) return false;
  switch (block.language) {
    case 'java':
    case 'kotlin':
      return JAVA_DECL_RE.test(nextLine);
    case 'ts':
      return TS_DECL_RE.test(nextLine);
    case 'swift':
      return SWIFT_DECL_RE.test(nextLine);
    default:
      return false;
  }
}

function hasLanguageDocLink(block: CommentBlock): boolean {
  switch (block.language) {
    case 'java':
    case 'kotlin':
      return JAVA_DOC_LINK_RE.test(block.text);
    case 'ts':
      return TS_DOC_LINK_RE.test(block.text);
    case 'python':
      return PYTHON_DOC_LINK_RE.test(block.text);
    case 'swift':
      return SWIFT_DOC_LINK_RE.test(block.text);
    case 'go':
      return hasGoDocLink(block.text);
  }
}

function isLanguageDocstring(block: CommentBlock, sourceLines: readonly string[]): boolean {
  switch (block.language) {
    case 'python':
      return block.kind === 'docstring';
    case 'java':
    case 'kotlin':
      return (
        block.kind === 'doc' &&
        (JAVA_DOCSTRING_TAGS_RE.test(block.text) || isFollowedByDeclaration(block, sourceLines))
      );
    case 'ts':
      return (
        block.kind === 'doc' &&
        (TS_DOCSTRING_TAGS_RE.test(block.text) || isFollowedByDeclaration(block, sourceLines))
      );
    case 'swift':
      return (
        block.kind === 'doc' &&
        (SWIFT_DOCSTRING_TAGS_RE.test(block.text) || isFollowedByDeclaration(block, sourceLines))
      );
    case 'go': {
      if (block.kind !== 'line' || !block.isStandaloneLine) return false;
      const nextLine = sourceLines[block.endLine] ?? '';
      const pkgDocMatch = GO_PACKAGE_DOC_RE.exec(block.bodyText);
      if (pkgDocMatch !== null) {
        const pkgDeclMatch = GO_PACKAGE_DECL_RE.exec(nextLine);
        if (pkgDeclMatch !== null && pkgDeclMatch[1] === pkgDocMatch[1]) {
          return true;
        }
      }
      if (GO_GROUPED_DECL_RE.test(nextLine) && block.bodyText.trim().length > 0) {
        return true;
      }
      const declMatch = GO_EXPORTED_DECL_RE.exec(nextLine);
      if (declMatch === null) return false;
      const sym = declMatch[1] ?? declMatch[2] ?? declMatch[3] ?? declMatch[4];
      if (sym === undefined) return false;
      const firstBodyWord = block.bodyText.split(/\s+/u)[0] ?? '';
      return firstBodyWord === sym;
    }
  }
}

function compileIssueRefRegex(pattern: string | undefined): RegExp {
  if (pattern !== undefined && pattern.trim().length > 0) {
    try {
      return new RegExp(pattern, 'u');
    } catch {
      /* fallback to default */
    }
  }
  return DEFAULT_ISSUE_REF_RE;
}

function blockOverlapsLines(
  block: CommentBlock,
  addedLineNumbers: ReadonlySet<number>,
): boolean {
  for (const lineNo of block.lineNumbers) {
    if (addedLineNumbers.has(lineNo)) return true;
  }
  return false;
}

/**
 * Evaluates a file's comments against a `CommentPolicyConfig`.
 * Returns `[]` when `mode !== 'structured_only'`, or when `scope === 'added_lines_only'`
 * and `addedLineNumbers` is absent/empty (fail-safe: never flags legacy comments).
 */
export function evaluateCommentPolicy(
  filePath: string,
  content: string,
  policy: CommentPolicyConfig | undefined,
  addedLineNumbers?: ReadonlySet<number>,
): CommentViolation[] {
  if (policy === undefined || policy.mode !== 'structured_only' || content.length === 0) {
    return [];
  }

  const scope = policy.scope ?? 'added_lines_only';
  if (scope === 'added_lines_only') {
    if (addedLineNumbers === undefined || addedLineNumbers.size === 0) {
      return [];
    }
  }

  const blocks = extractCommentBlocks(filePath, content);
  if (blocks.length === 0) return [];

  const allowUrls = policy.allowUrls !== false;
  const allowIssueRefs = policy.allowIssueRefs !== false;
  const allowLanguageDocLinks = policy.allowLanguageDocLinks !== false;
  const allowDocstrings = policy.allowDocstrings !== false;
  const issueRefRegex = compileIssueRefRegex(policy.issueRefPattern);
  const sourceLines = content.split(/\r?\n/u);

  const violations: CommentViolation[] = [];
  for (const block of blocks) {
    if (scope === 'added_lines_only' && addedLineNumbers !== undefined) {
      if (!blockOverlapsLines(block, addedLineNumbers)) continue;
    }

    // Ignore empty decorative separators? Actually if user enabled structured_only,
    // still skip mandatory compiler directives/headers (shebang, //go:, // MARK:, copyright).
    if (isMandatoryDirectiveOrHeader(block)) continue;

    if (allowUrls && URL_RE.test(block.text)) continue;
    if (allowIssueRefs && issueRefRegex.test(block.bodyText)) continue;
    if (allowLanguageDocLinks && hasLanguageDocLink(block)) continue;
    if (allowDocstrings && isLanguageDocstring(block, sourceLines)) continue;

    const allowedHints: string[] = [];
    if (allowUrls) allowedHints.push('URL');
    if (allowIssueRefs) allowedHints.push('工单号');
    if (allowLanguageDocLinks) allowedHints.push('语言文档链接');
    if (allowDocstrings) allowedHints.push('API 文档块');
    const hintText =
      allowedHints.length > 0
        ? `未包含允许的结构化引用（${allowedHints.join(' / ')}）`
        : '当前规则禁止非指令注释';

    const reportedLine =
      scope === 'added_lines_only' && addedLineNumbers !== undefined
        ? (block.lineNumbers.find((l) => addedLineNumbers.has(l)) ?? block.startLine)
        : block.startLine;

    violations.push({
      block,
      line: reportedLine,
      snippet: clipSnippet(block.text, 64),
      reason: hintText,
    });
  }

  return violations;
}
