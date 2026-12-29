// ============================================================================
// Pure 0-Token Multi-Language Import Extractor & Boundary Matcher (ZERO I/O)
// Supports: Java/Kotlin, TypeScript/JS, Python, Swift, Go.
// ============================================================================

import { matchAnyGlob, normalizePolicyPath } from './glob.js';

export type SupportedLanguage = 'java' | 'kotlin' | 'ts' | 'python' | 'swift' | 'go';

export interface ExtractedImport {
  readonly target: string;
  readonly raw: string;
  readonly line: number;
  readonly language: SupportedLanguage;
  readonly normalizedPath?: string;
  readonly isRelative?: boolean;
  readonly isTypeOnly?: boolean;
}

const TS_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]);

export function detectLanguageFromPath(filePath: string): SupportedLanguage | undefined {
  const norm = normalizePolicyPath(filePath).toLowerCase();
  const dotIdx = norm.lastIndexOf('.');
  if (dotIdx < 0) return undefined;
  const slashIdx = norm.lastIndexOf('/');
  if (dotIdx < slashIdx) return undefined;
  const ext = norm.slice(dotIdx);
  if (ext === '.java') return 'java';
  if (ext === '.kt' || ext === '.kts') return 'kotlin';
  if (TS_EXTS.has(ext)) return 'ts';
  if (ext === '.py') return 'python';
  if (ext === '.swift') return 'swift';
  if (ext === '.go') return 'go';
  return undefined;
}

function dirnamePosix(filePath: string): string {
  const norm = normalizePolicyPath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx < 0 ? '' : norm.slice(0, idx);
}

function replaceNonNewlinesWithSpaces(text: string): string {
  return text.replace(/[^\n]/g, ' ');
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'typeof',
  'case',
  'in',
  'of',
  'throw',
  'yield',
  'await',
  'else',
  'new',
  'void',
  'delete',
]);

function isRegexLikelyAfter(prevNonWs: string, prevWord: string): boolean {
  if (prevNonWs.length === 0) return true;
  if ('=(,[!:{;?+-*%&|^~<>'.includes(prevNonWs)) return true;
  return REGEX_PREFIX_KEYWORDS.has(prevWord);
}

/**
 * Masks comments (preserving exact newlines so line numbers stay accurate).
 * Leaves string literals intact when `maskStrings` is false (needed for TS/Go import specifiers).
 */
export function maskCStyleComments(
  source: string,
  options: {
    readonly nestedBlockComments?: boolean;
    readonly backtickStrings?: boolean;
    readonly nestedTemplateLiterals?: boolean;
    readonly extendedStringDelimiters?: boolean;
    readonly maskStrings?: boolean;
    readonly maskBacktickStrings?: boolean;
    readonly tripleQuotes?: boolean;
    readonly singleQuoteStrings?: boolean;
    readonly regexLiterals?: boolean;
    readonly keepComments?: boolean;
  },
): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let prevNonWs = '';
  let prevWord = '';

  const pushSlice = (raw: string, masked: boolean): void => {
    out.push(masked ? replaceNonNewlinesWithSpaces(raw) : raw);
  };

  const scanTemplateLiteral = (depth: number): void => {
    const maskPart = options.maskStrings === true || options.maskBacktickStrings === true;
    const start0 = i;
    i += 1; // opening '`'
    let segStart = start0;
    while (i < len) {
      const tc = source[i]!;
      if (tc === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (tc === '$' && source[i + 1] === '{' && depth < 16) {
        // Flush text up to and including `${`
        pushSlice(source.slice(segStart, i + 2), maskPart);
        i += 2;
        scanTemplateExpression(depth + 1);
        segStart = i;
        continue;
      }
      if (tc === '`') {
        i += 1;
        pushSlice(source.slice(segStart, i), maskPart);
        prevNonWs = '`';
        prevWord = '';
        return;
      }
      i += 1;
    }
    pushSlice(source.slice(segStart, i), maskPart);
    prevNonWs = '`';
    prevWord = '';
  };

  const scanTemplateExpression = (depth: number): void => {
    let braceDepth = 1;
    let exprPrevNonWs = '';
    let exprPrevWord = '';
    while (i < len && braceDepth > 0) {
      const ec = source[i]!;
      const enext = source[i + 1];
      if (ec === '/' && enext === '/') {
        const start = i;
        i += 2;
        while (i < len && source[i] !== '\n') i += 1;
        pushSlice(source.slice(start, i), options.keepComments !== true);
        continue;
      }
      if (ec === '/' && enext === '*') {
        const start = i;
        i += 2;
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
          i += 1;
        }
        if (i < len) i += 2;
        pushSlice(source.slice(start, i), options.keepComments !== true);
        continue;
      }
      if (ec === '"') {
        const start = i;
        i += 1;
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (source[i] === '"' || source[i] === '\n') {
            if (source[i] === '"') i += 1;
            break;
          }
          i += 1;
        }
        pushSlice(source.slice(start, i), options.maskStrings === true);
        exprPrevNonWs = '"';
        exprPrevWord = '';
        continue;
      }
      if (ec === "'" && options.singleQuoteStrings !== false) {
        const start = i;
        i += 1;
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (source[i] === "'" || source[i] === '\n') {
            if (source[i] === "'") i += 1;
            break;
          }
          i += 1;
        }
        pushSlice(source.slice(start, i), options.maskStrings === true);
        exprPrevNonWs = "'";
        exprPrevWord = '';
        continue;
      }
      if (ec === '`') {
        scanTemplateLiteral(depth);
        exprPrevNonWs = '`';
        exprPrevWord = '';
        continue;
      }
      if (
        options.regexLiterals === true &&
        ec === '/' &&
        enext !== '/' &&
        enext !== '*' &&
        isRegexLikelyAfter(exprPrevNonWs, exprPrevWord)
      ) {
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
          pushSlice(source.slice(i, j), options.maskStrings === true);
          i = j;
          exprPrevNonWs = '/';
          exprPrevWord = '';
          continue;
        }
      }
      if (ec === '{') {
        braceDepth += 1;
        out.push(ec);
        exprPrevNonWs = ec;
        exprPrevWord = '';
        i += 1;
        continue;
      }
      if (ec === '}') {
        braceDepth -= 1;
        if (braceDepth === 0) {
          pushSlice('}', options.maskStrings === true || options.maskBacktickStrings === true);
          i += 1;
          return;
        }
        out.push(ec);
        exprPrevNonWs = ec;
        exprPrevWord = '';
        i += 1;
        continue;
      }
      if (/[A-Za-z_$]/u.test(ec)) {
        const start = i;
        while (i < len && isIdentChar(source[i])) i += 1;
        const word = source.slice(start, i);
        out.push(word);
        exprPrevWord = word;
        exprPrevNonWs = word[word.length - 1] ?? exprPrevNonWs;
        continue;
      }
      if (!/\s/u.test(ec)) {
        exprPrevNonWs = ec;
        exprPrevWord = '';
      }
      out.push(ec);
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      pushSlice(source.slice(start, i), options.keepComments !== true);
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (options.nestedBlockComments && source[i] === '/' && source[i + 1] === '*') {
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
      pushSlice(source.slice(start, i), options.keepComments !== true);
      continue;
    }

    // Regex literal heuristic (prevents `/http:\/\//` from masking trailing imports or code)
    if (
      options.regexLiterals === true &&
      ch === '/' &&
      next !== '/' &&
      next !== '*' &&
      isRegexLikelyAfter(prevNonWs, prevWord)
    ) {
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
        pushSlice(source.slice(i, j), options.maskStrings === true);
        i = j;
        prevNonWs = '/';
        prevWord = '';
        continue;
      }
    }

    // Triple-quoted string (Java/Kotlin/Swift)
    if (options.tripleQuotes && ch === '"' && next === '"' && source[i + 2] === '"') {
      const start = i;
      i += 3;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          i += 3;
          break;
        }
        i += 1;
      }
      pushSlice(source.slice(start, i), options.maskStrings === true);
      prevNonWs = '"';
      prevWord = '';
      continue;
    }

    // Double-quoted string
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === '"' || source[i] === '\n') {
          if (source[i] === '"') i += 1;
          break;
        }
        i += 1;
      }
      pushSlice(source.slice(start, i), options.maskStrings === true);
      prevNonWs = '"';
      prevWord = '';
      continue;
    }

    // Single-quoted string / char literal
    if (ch === "'" && options.singleQuoteStrings !== false) {
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === "'" || source[i] === '\n') {
          if (source[i] === "'") i += 1;
          break;
        }
        i += 1;
      }
      pushSlice(source.slice(start, i), options.maskStrings === true);
      prevNonWs = "'";
      prevWord = '';
      continue;
    }

    // Swift extended string delimiters: #"..."#, ##"..."##, #"""..."""#
    if (options.extendedStringDelimiters && ch === '#') {
      let hashCount = 0;
      let j = i;
      while (j < len && source[j] === '#') {
        hashCount += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const isMultiline = source[j + 1] === '"' && source[j + 2] === '"';
        const quoteLen = isMultiline ? 3 : 1;
        const start = i;
        i = j + quoteLen;
        while (i < len) {
          if (source[i] === '\\') {
            let escHashes = 0;
            while (escHashes < hashCount && source[i + 1 + escHashes] === '#') {
              escHashes += 1;
            }
            if (escHashes === hashCount) {
              i += 1 + hashCount + (i + 1 + hashCount < len ? 1 : 0);
              continue;
            }
          }
          if (!isMultiline && source[i] === '\n') {
            break;
          }
          const matchesQuotes = isMultiline
            ? source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"'
            : source[i] === '"';
          if (matchesQuotes) {
            let closeHashes = 0;
            while (closeHashes < hashCount && source[i + quoteLen + closeHashes] === '#') {
              closeHashes += 1;
            }
            if (closeHashes === hashCount) {
              i += quoteLen + hashCount;
              break;
            }
          }
          i += 1;
        }
        pushSlice(source.slice(start, i), options.maskStrings === true);
        prevNonWs = '"';
        prevWord = '';
        continue;
      }
    }

    // Backtick string (Go raw strings / JS template literals)
    if (options.backtickStrings && ch === '`') {
      if (options.nestedTemplateLiterals) {
        scanTemplateLiteral(0);
        continue;
      }
      const start = i;
      i += 1;
      while (i < len) {
        if (!options.maskStrings && !options.maskBacktickStrings && source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      pushSlice(source.slice(start, i), options.maskStrings === true || options.maskBacktickStrings === true);
      prevNonWs = '`';
      prevWord = '';
      continue;
    }

    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      while (i < len && isIdentChar(source[i])) i += 1;
      const word = source.slice(start, i);
      out.push(word);
      prevWord = word;
      prevNonWs = word[word.length - 1] ?? prevNonWs;
      continue;
    }

    if (!/\s/u.test(ch)) {
      prevNonWs = ch;
      prevWord = '';
    }
    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function buildLineStarts(source: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function findLineNumber(lineStarts: readonly number[], index: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid]!;
    if (start <= index) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, lo);
}

/**
 * Masks string literals AND comments for TS/JS except string literals that appear
 * as module specifiers (handled separately by scanning tokens directly).
 */
function scanTsImports(filePath: string, source: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  const baseDir = dirnamePosix(filePath);
  const lineStarts = buildLineStarts(source);

  const pushSpecifier = (
    specifier: string,
    raw: string,
    offset: number,
    isTypeOnly = false,
  ): void => {
    const trimmed = specifier.trim();
    if (trimmed.length === 0) return;
    const isRelative = trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed === '.' || trimmed === '..';
    let normalizedPath: string | undefined;
    if (isRelative) {
      const joined = baseDir.length > 0 ? `${baseDir}/${trimmed}` : trimmed;
      normalizedPath = normalizePolicyPath(joined);
    }
    results.push({
      target: trimmed,
      raw: raw.replace(/\s+/gu, ' ').trim(),
      line: findLineNumber(lineStarts, offset),
      language: 'ts',
      ...(normalizedPath !== undefined ? { normalizedPath } : {}),
      isRelative,
      ...(isTypeOnly ? { isTypeOnly: true } : {}),
    });
  };

  // Mask comments and regex literals first (keeping line numbers & string literals)
  const clean = maskCStyleComments(source, {
    backtickStrings: true,
    nestedTemplateLiterals: true,
    maskStrings: false,
    singleQuoteStrings: true,
    regexLiterals: true,
  });
  const len = clean.length;

  // Token-aware scan so import/export/require inside string literals are ignored.
  let i = 0;
  let prevChar = '';
  const readStringLiteral = (pos: number): { value: string; end: number } | undefined => {
    const quote = clean[pos];
    if (quote !== "'" && quote !== '"') return undefined;
    let j = pos + 1;
    while (j < len) {
      const c = clean[j]!;
      if (c === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (c === quote) {
        return { value: clean.slice(pos + 1, j), end: j + 1 };
      }
      if (c === '\n') return undefined;
      j += 1;
    }
    return undefined;
  };

  const readStaticTemplateLiteral = (pos: number): { value: string; end: number } | undefined => {
    if (clean[pos] !== '`') return undefined;
    let j = pos + 1;
    while (j < len) {
      const c = clean[j]!;
      if (c === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (c === '$' && clean[j + 1] === '{') {
        return undefined;
      }
      if (c === '`') {
        return { value: clean.slice(pos + 1, j), end: j + 1 };
      }
      j += 1;
    }
    return undefined;
  };

  const skipWhitespace = (pos: number): number => {
    let j = pos;
    while (j < len && /\s/u.test(clean[j]!)) j += 1;
    return j;
  };

  const readIdent = (pos: number): { word: string; end: number } => {
    let j = pos;
    while (j < len && isIdentChar(clean[j])) j += 1;
    return { word: clean.slice(pos, j), end: j };
  };

  // Also track statement start to match `import ... from '...'` / `export ... from '...'`
  let inFromClauseKind: 'import' | 'export' | undefined;
  let inFromClauseTypeOnly = false;
  let clauseStart = 0;
  let braceDepth = 0;
  let parenDepth = 0;

  const isTypeOnlyClause = (afterKeywordPos: number): boolean => {
    const pos = skipWhitespace(afterKeywordPos);
    if (!/[A-Za-z_$]/u.test(clean[pos] ?? '')) return false;
    const { word, end } = readIdent(pos);
    if (word !== 'type') return false;
    const afterType = skipWhitespace(end);
    const chAfter = clean[afterType];
    if (chAfter === '{' || chAfter === '*') return true;
    if (/[A-Za-z_$]/u.test(chAfter ?? '')) {
      const nextIdent = readIdent(afterType);
      return nextIdent.word !== 'from';
    }
    return false;
  };

  while (i < len) {
    const ch = clean[i];
    if (ch === undefined) break;

    // String literals (skip non-specifier strings)
    if (ch === "'" || ch === '"') {
      const lit = readStringLiteral(i);
      if (lit !== undefined) {
        i = lit.end;
        prevChar = '"';
        continue;
      }
      i += 1;
      continue;
    }

    // Template literals (skip content; track nested `${...}` so backticks never desync)
    if (ch === '`') {
      const stack: number[] = [0]; // top: 0 = inside template text, >0 = brace depth inside `${...}`
      i += 1;
      while (i < len && stack.length > 0) {
        const mode = stack[stack.length - 1]!;
        const tc = clean[i]!;
        if (mode === 0) {
          if (tc === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (tc === '$' && clean[i + 1] === '{') {
            stack.push(1);
            i += 2;
            continue;
          }
          if (tc === '`') {
            stack.pop();
            i += 1;
            continue;
          }
          i += 1;
        } else {
          if (tc === "'" || tc === '"') {
            const lit = readStringLiteral(i);
            i = lit !== undefined ? lit.end : i + 1;
            continue;
          }
          if (tc === '`') {
            stack.push(0);
            i += 1;
            continue;
          }
          if (tc === '{') {
            stack[stack.length - 1] = mode + 1;
            i += 1;
            continue;
          }
          if (tc === '}') {
            if (mode === 1) {
              stack.pop();
            } else {
              stack[stack.length - 1] = mode - 1;
            }
            i += 1;
            continue;
          }
          i += 1;
        }
      }
      prevChar = '`';
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      prevChar = ch;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      prevChar = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      prevChar = ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      prevChar = ch;
      i += 1;
      continue;
    }
    if (ch === ';') {
      inFromClauseKind = undefined;
      inFromClauseTypeOnly = false;
      prevChar = ch;
      i += 1;
      continue;
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/u.test(ch)) {
      const isMemberAccess = prevChar === '.';
      const { word, end } = readIdent(i);

      if (!isMemberAccess) {
        if (word === 'import') {
          const afterWs = skipWhitespace(end);
          const nextCh = clean[afterWs];
          // Dynamic import: import('...') or import(`...`)
          if (nextCh === '(') {
            const argStart = skipWhitespace(afterWs + 1);
            const lit = readStringLiteral(argStart) ?? readStaticTemplateLiteral(argStart);
            if (lit !== undefined) {
              const afterLit = skipWhitespace(lit.end);
              if (clean[afterLit] === ')' || clean[afterLit] === ',') {
                const closeParen = clean.indexOf(')', afterLit);
                const endIdx = closeParen >= 0 ? closeParen + 1 : afterLit;
                pushSpecifier(lit.value, clean.slice(i, endIdx), i);
                i = lit.end;
                prevChar = '"';
                continue;
              }
            }
          } else if (nextCh === "'" || nextCh === '"') {
            // Side-effect import: import './foo.js'
            const lit = readStringLiteral(afterWs);
            if (lit !== undefined) {
              pushSpecifier(lit.value, clean.slice(i, lit.end), i);
              i = lit.end;
              prevChar = '"';
              continue;
            }
          } else if (braceDepth === 0 && parenDepth === 0 && nextCh !== '.') {
            inFromClauseKind = 'import';
            inFromClauseTypeOnly = isTypeOnlyClause(end);
            clauseStart = i;
          }
        } else if (word === 'export' && braceDepth === 0 && parenDepth === 0) {
          inFromClauseKind = 'export';
          inFromClauseTypeOnly = isTypeOnlyClause(end);
          clauseStart = i;
        } else if (word === 'from' && inFromClauseKind !== undefined && braceDepth === 0 && parenDepth === 0) {
          const afterWs = skipWhitespace(end);
          const lit = readStringLiteral(afterWs);
          if (lit !== undefined) {
            pushSpecifier(lit.value, clean.slice(clauseStart, lit.end), clauseStart, inFromClauseTypeOnly);
            inFromClauseKind = undefined;
            inFromClauseTypeOnly = false;
            i = lit.end;
            prevChar = '"';
            continue;
          }
        } else if (word === 'require') {
          const afterWs = skipWhitespace(end);
          if (clean[afterWs] === '(') {
            const argStart = skipWhitespace(afterWs + 1);
            const lit = readStringLiteral(argStart) ?? readStaticTemplateLiteral(argStart);
            if (lit !== undefined) {
              const afterLit = skipWhitespace(lit.end);
              if (clean[afterLit] === ')') {
                pushSpecifier(lit.value, clean.slice(i, afterLit + 1), i);
                i = afterLit + 1;
                prevChar = ')';
                continue;
              }
            }
          }
        } else if (
          inFromClauseKind === 'export' &&
          braceDepth === 0 &&
          parenDepth === 0 &&
          (word === 'const' ||
            word === 'let' ||
            word === 'var' ||
            word === 'function' ||
            word === 'class' ||
            word === 'interface' ||
            word === 'enum' ||
            word === 'default' ||
            word === 'abstract' ||
            word === 'async' ||
            word === 'declare' ||
            word === 'namespace')
        ) {
          // Regular export declaration, not a re-export `export ... from '...'`
          inFromClauseKind = undefined;
        }
      }

      prevChar = word[word.length - 1] ?? prevChar;
      i = end;
      continue;
    }

    if (!/\s/u.test(ch)) {
      prevChar = ch;
    }
    i += 1;
  }

  return results;
}

function scanJavaOrKotlinImports(
  source: string,
  language: 'java' | 'kotlin',
): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  const clean = maskCStyleComments(source, {
    nestedBlockComments: language === 'kotlin',
    maskStrings: true,
    tripleQuotes: true,
    singleQuoteStrings: true,
  });
  const lineStarts = buildLineStarts(clean);
  // Matches `import [static] com.example.Foo;` or `import com.example.*` (Kotlin supports backticked segments & `as Alias`)
  const importRe =
    language === 'kotlin'
      ? /^\s*import\s+(static\s+)?((?:`[^`\r\n.]+`|[A-Za-z_][A-Za-z0-9_]*)(?:\.(?:`[^`\r\n.]+`|[A-Za-z_][A-Za-z0-9_]*))*(?:\.\*)?)(?:\s+as\s+(?:`[^`\r\n]+`|[A-Za-z_][A-Za-z0-9_]*))?\s*;?/gmu
      : /^\s*import\s+(static\s+)?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:\.\*)?)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?\s*;?/gmu;
  for (const match of clean.matchAll(importRe)) {
    const rawTarget = match[2];
    if (rawTarget === undefined || match.index === undefined) continue;
    const target = language === 'kotlin' ? rawTarget.replace(/`/gu, '') : rawTarget;
    const raw = match[0].trim();
    results.push({
      target,
      raw,
      line: findLineNumber(lineStarts, match.index),
      language,
    });
  }
  return results;
}

function maskPythonStringsAndComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;

    // Comment
    if (ch === '#') {
      const start = i;
      while (i < len && source[i] !== '\n') i += 1;
      out.push(replaceNonNewlinesWithSpaces(source.slice(start, i)));
      continue;
    }

    // String literal (with optional prefix r/u/b/f)
    if (
      ch === '"' ||
      ch === "'" ||
      (/[rRuUbBfF]/u.test(ch) &&
        (source[i + 1] === '"' ||
          source[i + 1] === "'" ||
          (/[rRuUbBfF]/u.test(source[i + 1] ?? '') &&
            (source[i + 2] === '"' || source[i + 2] === "'"))))
    ) {
      let quotePos = i;
      while (quotePos < len && /[rRuUbBfF]/u.test(source[quotePos]!)) quotePos += 1;
      const quote = source[quotePos]!;
      const isTriple = source[quotePos + 1] === quote && source[quotePos + 2] === quote;
      const start = i;
      i = quotePos + (isTriple ? 3 : 1);
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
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
      out.push(replaceNonNewlinesWithSpaces(source.slice(start, i)));
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function resolvePythonRelative(
  filePath: string,
  dotCount: number,
  moduleSuffix: string,
): { target: string; normalizedPath: string } {
  const dir = dirnamePosix(filePath);
  const parts = dir.length > 0 ? dir.split('/').filter(Boolean) : [];
  const ascend = Math.max(0, dotCount - 1);
  const keptLen = Math.max(0, parts.length - ascend);
  const baseParts = parts.slice(0, keptLen);
  const suffixParts = moduleSuffix.length > 0 ? moduleSuffix.split('.').filter(Boolean) : [];
  const fullParts = [...baseParts, ...suffixParts];
  return {
    target: fullParts.join('.'),
    normalizedPath: fullParts.join('/'),
  };
}

function collapsePythonLineContinuations(clean: string): {
  readonly text: string;
  readonly lineMap: readonly number[];
} {
  let out = '';
  const lineMap: number[] = [];
  let line = 1;
  let i = 0;
  while (i < clean.length) {
    if (clean[i] === '\\') {
      let j = i + 1;
      while (j < clean.length && (clean[j] === ' ' || clean[j] === '\t')) j += 1;
      if (clean[j] === '\r' && clean[j + 1] === '\n') {
        out += ' ';
        lineMap.push(line);
        line += 1;
        i = j + 2;
        continue;
      }
      if (clean[j] === '\n') {
        out += ' ';
        lineMap.push(line);
        line += 1;
        i = j + 1;
        continue;
      }
    }
    const ch = clean[i]!;
    out += ch;
    lineMap.push(line);
    if (ch === '\n') line += 1;
    i += 1;
  }
  return { text: out, lineMap };
}

function scanPythonDynamicImports(source: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;

  const skipWhitespace = (pos: number): number => {
    let j = pos;
    while (j < len && (source[j] === ' ' || source[j] === '\t' || source[j] === '\r' || source[j] === '\n')) {
      j += 1;
    }
    return j;
  };

  const readPythonStringArg = (pos: number): { value: string; end: number } | undefined => {
    let p = pos;
    while (p < len && /[rRuUbBfF]/u.test(source[p]!)) p += 1;
    const quote = source[p];
    if (quote !== '"' && quote !== "'") return undefined;
    if (source[p + 1] === quote && source[p + 2] === quote) return undefined;
    let j = p + 1;
    while (j < len) {
      if (source[j] === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (source[j] === quote) {
        return { value: source.slice(p + 1, j), end: j + 1 };
      }
      if (source[j] === '\n') return undefined;
      j += 1;
    }
    return undefined;
  };

  while (i < len) {
    const ch = source[i]!;
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (
      ch === '"' ||
      ch === "'" ||
      (/[rRuUbBfF]/u.test(ch) &&
        (source[i + 1] === '"' ||
          source[i + 1] === "'" ||
          (/[rRuUbBfF]/u.test(source[i + 1] ?? '') &&
            (source[i + 2] === '"' || source[i + 2] === "'"))))
    ) {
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
      continue;
    }

    if (/[A-Za-z_]/u.test(ch)) {
      const prevChar = i > 0 ? source[i - 1] : '';
      const start = i;
      while (i < len && /[A-Za-z0-9_]/u.test(source[i]!)) i += 1;
      const word = source.slice(start, i);
      if (prevChar !== '.' && (word === '__import__' || word === 'importlib')) {
        let callOpen: number | undefined;
        let callStart = start;
        if (word === '__import__') {
          const afterWs = skipWhitespace(i);
          if (source[afterWs] === '(') callOpen = afterWs;
        } else if (source[i] === '.' && source.slice(i + 1).startsWith('import_module')) {
          const afterMethod = i + 1 + 'import_module'.length;
          if (!/[A-Za-z0-9_]/u.test(source[afterMethod] ?? '')) {
            const afterWs = skipWhitespace(afterMethod);
            if (source[afterWs] === '(') {
              callOpen = afterWs;
              callStart = start;
            }
          }
        }
        if (callOpen !== undefined) {
          const argStart = skipWhitespace(callOpen + 1);
          const lit = readPythonStringArg(argStart);
          if (lit !== undefined) {
            const trimmed = lit.value.trim();
            if (/^[A-Za-z_][A-Za-z0-9_.]*$/u.test(trimmed)) {
              const closeIdx = source.indexOf(')', lit.end);
              const rawEnd = closeIdx >= 0 ? closeIdx + 1 : lit.end;
              results.push({
                target: trimmed,
                raw: source.slice(callStart, rawEnd).replace(/\s+/gu, ' ').trim(),
                line,
                language: 'python',
                normalizedPath: trimmed.replace(/\./gu, '/'),
                isRelative: false,
              });
            }
          }
        }
      }
      continue;
    }

    i += 1;
  }

  return results;
}

function scanPythonImports(filePath: string, source: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  const rawClean = maskPythonStringsAndComments(source);
  const { text: clean, lineMap } = collapsePythonLineContinuations(rawClean);
  const lineOf = (offset: number): number => lineMap[offset] ?? 1;

  // `from <module> import <names>` (including multiline parenthesized & backslash-continued imports)
  const fromRe = /^\s*from\s+(\.*[A-Za-z_][A-Za-z0-9_.]*|\.+)\s+import\s+(\([\s\S]*?\)|[^\n]+)/gmu;
  for (const match of clean.matchAll(fromRe)) {
    const rawMod = match[1];
    const importedBlock = match[2];
    if (rawMod === undefined || importedBlock === undefined || match.index === undefined) continue;
    const line = lineOf(match.index);
    const raw = match[0].replace(/\s+/gu, ' ').trim();

    if (rawMod.startsWith('.')) {
      let dotCount = 0;
      while (dotCount < rawMod.length && rawMod[dotCount] === '.') dotCount += 1;
      const suffix = rawMod.slice(dotCount);
      if (suffix.length > 0) {
        const resolved = resolvePythonRelative(filePath, dotCount, suffix);
        results.push({
          target: resolved.target.length > 0 ? resolved.target : rawMod,
          raw,
          line,
          language: 'python',
          ...(resolved.normalizedPath.length > 0 ? { normalizedPath: resolved.normalizedPath } : {}),
          isRelative: true,
        });
      } else {
        // `from . import foo, bar as b`
        const strippedNames = importedBlock.replace(/^\(|\)$/gu, '');
        for (const item of strippedNames.split(',')) {
          const name = item.trim().split(/\s+as\s+/u)[0]?.trim() ?? '';
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) continue;
          const resolved = resolvePythonRelative(filePath, dotCount, name);
          results.push({
            target: resolved.target.length > 0 ? resolved.target : `${rawMod}${name}`,
            raw,
            line,
            language: 'python',
            ...(resolved.normalizedPath.length > 0
              ? { normalizedPath: resolved.normalizedPath }
              : {}),
            isRelative: true,
          });
        }
      }
    } else {
      results.push({
        target: rawMod,
        raw,
        line,
        language: 'python',
        normalizedPath: rawMod.replace(/\./gu, '/'),
        isRelative: false,
      });
    }
  }

  // `import a.b, c.d as e`
  const importRe = /^\s*import\s+([^\n]+)/gmu;
  for (const match of clean.matchAll(importRe)) {
    const rest = match[1];
    if (rest === undefined || match.index === undefined) continue;
    const line = lineOf(match.index);
    const raw = match[0].trim();
    for (const part of rest.split(',')) {
      const mod = part.trim().split(/\s+as\s+/u)[0]?.trim() ?? '';
      if (!/^[A-Za-z_][A-Za-z0-9_.]*$/u.test(mod)) continue;
      results.push({
        target: mod,
        raw,
        line,
        language: 'python',
        normalizedPath: mod.replace(/\./gu, '/'),
        isRelative: false,
      });
    }
  }

  // Dynamic imports: importlib.import_module('...') and __import__('...')
  results.push(...scanPythonDynamicImports(source));

  return results;
}

function scanSwiftImports(source: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  const clean = maskCStyleComments(source, {
    nestedBlockComments: true,
    extendedStringDelimiters: true,
    maskStrings: true,
    tripleQuotes: true,
    singleQuoteStrings: false,
    regexLiterals: true,
  });
  const lineStarts = buildLineStarts(clean);
  const importRe =
    /^\s*(?:@(?:testable|_exported|_implementationOnly|preconcurrency|retroactive|_spi\([^)]*\))\s+)*(?:(?:public|internal|private|fileprivate|package)\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)/gmu;
  for (const match of clean.matchAll(importRe)) {
    const target = match[1];
    if (target === undefined || match.index === undefined) continue;
    results.push({
      target,
      raw: match[0].trim(),
      line: findLineNumber(lineStarts, match.index),
      language: 'swift',
    });
  }
  return results;
}

function scanGoImports(source: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  const clean = maskCStyleComments(source, {
    backtickStrings: true,
    maskStrings: false,
    maskBacktickStrings: true,
    singleQuoteStrings: true,
  });
  const lineStarts = buildLineStarts(clean);

  // Multi-line `import ( ... )`
  const blockRe = /(?:^|\n)[ \t]*import[ \t]*\(([\s\S]*?)\)/gu;
  const specRe = /(?:^|\n)[ \t]*(?:(?:[A-Za-z_][A-Za-z0-9_]*|\.|_)[ \t]+)?(?:"([^"\n]+)"|`([^`\n]+)`)/gu;
  for (const blockMatch of clean.matchAll(blockRe)) {
    const body = blockMatch[1];
    if (body === undefined || blockMatch.index === undefined) continue;
    const bodyStart = blockMatch.index + blockMatch[0].indexOf('(') + 1;
    for (const specMatch of body.matchAll(specRe)) {
      const target = specMatch[1] ?? specMatch[2];
      if (target === undefined || specMatch.index === undefined) continue;
      const absOffset = bodyStart + specMatch.index + (specMatch[0].startsWith('\n') ? 1 : 0);
      results.push({
        target,
        raw: specMatch[0].trim(),
        line: findLineNumber(lineStarts, absOffset),
        language: 'go',
      });
    }
  }

  // Single-line `import [alias] "pkg"`
  const singleRe = /(?:^|\n)[ \t]*import[ \t]+(?:(?:[A-Za-z_][A-Za-z0-9_]*|\.|_)[ \t]+)?(?:"([^"\n]+)"|`([^`\n]+)`)/gu;
  for (const match of clean.matchAll(singleRe)) {
    const target = match[1] ?? match[2];
    if (target === undefined || match.index === undefined) continue;
    const absOffset = match.index + (match[0].startsWith('\n') ? 1 : 0);
    results.push({
      target,
      raw: match[0].trim(),
      line: findLineNumber(lineStarts, absOffset),
      language: 'go',
    });
  }

  return results;
}

/**
 * Deterministically extracts imports from supported source languages without Node I/O.
 * Returns imports sorted by line number ascending.
 */
export function extractImports(filePath: string, content: string): ExtractedImport[] {
  if (content.length === 0) return [];
  const language = detectLanguageFromPath(filePath);
  if (language === undefined) return [];

  let imports: ExtractedImport[];
  switch (language) {
    case 'java':
    case 'kotlin':
      imports = scanJavaOrKotlinImports(content, language);
      break;
    case 'ts':
      imports = scanTsImports(filePath, content);
      break;
    case 'python':
      imports = scanPythonImports(filePath, content);
      break;
    case 'swift':
      imports = scanSwiftImports(content);
      break;
    case 'go':
      imports = scanGoImports(content);
      break;
  }

  // Sort deterministically by line number while keeping order within a line.
  return imports.sort((a, b) => a.line - b.line);
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function compilePackageWildcard(pattern: string): RegExp | undefined {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i += 2;
        continue;
      }
      out += '.*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^.]';
      i += 1;
      continue;
    }
    out += escapeRegexLiteral(ch);
    i += 1;
  }
  out += '$';
  try {
    return new RegExp(out, 'u');
  } catch {
    return undefined;
  }
}

function matchSingleForbiddenPattern(imp: ExtractedImport, rawPattern: string): boolean {
  const pat = rawPattern.trim().replace(/\\/gu, '/');
  if (pat.length === 0) return false;

  const candidates: string[] = [imp.target];
  if (imp.normalizedPath !== undefined && imp.normalizedPath !== imp.target) {
    candidates.push(imp.normalizedPath);
  }
  // Support NodeNext `.js`/`.mjs`/`.cjs`/`.jsx` <-> `.ts`/`.mts`/`.cts`/`.tsx` equivalence
  if (imp.language === 'ts') {
    const baseCandidates = [...candidates];
    for (const c of baseCandidates) {
      if (c.endsWith('.js')) {
        candidates.push(`${c.slice(0, -3)}.ts`, `${c.slice(0, -3)}.tsx`);
      } else if (c.endsWith('.mjs')) {
        candidates.push(`${c.slice(0, -4)}.mts`);
      } else if (c.endsWith('.cjs')) {
        candidates.push(`${c.slice(0, -4)}.cts`);
      } else if (c.endsWith('.jsx')) {
        candidates.push(`${c.slice(0, -4)}.tsx`);
      }
    }
  }

  // Direct exact match
  if (candidates.includes(pat)) return true;

  // Slash-based path glob or Go/TS subpath match
  const hasSlash = pat.includes('/');
  const hasWildcard = pat.includes('*') || pat.includes('?') || pat.includes('{');

  if (hasSlash) {
    for (const candidate of candidates) {
      if (matchAnyGlob(candidate, [pat])) return true;
      // Treat trailing `/**` as also matching bare directory import (`src/adapters` vs `src/adapters/**`)
      if (pat.endsWith('/**')) {
        const dirPrefix = pat.slice(0, -3);
        if (candidate === dirPrefix || candidate.startsWith(`${dirPrefix}/`)) return true;
      }
      // Bare subpath prefix match when pattern has no wildcards (e.g. `database/sql` matches `database/sql/driver`)
      if (!hasWildcard && (candidate === pat || candidate.startsWith(`${pat}/`))) {
        return true;
      }
    }
    // For Python, also test dot-normalized path against slash pattern
    if (imp.language === 'python' && imp.normalizedPath !== undefined) {
      const asPath = imp.target.replace(/\./gu, '/');
      if (matchAnyGlob(asPath, [pat])) return true;
      if (pat.endsWith('/**')) {
        const dirPrefix = pat.slice(0, -3);
        if (asPath === dirPrefix || asPath.startsWith(`${dirPrefix}/`)) return true;
      }
    }
    return false;
  }

  // Bare module / package name / wildcard without slash
  if (imp.language === 'java' || imp.language === 'kotlin' || imp.language === 'python') {
    const pkgTarget = imp.target;
    if (pat.endsWith('.**') && !pat.slice(0, -3).includes('*') && !pat.slice(0, -3).includes('?')) {
      const prefix = pat.slice(0, -3);
      return pkgTarget === prefix || pkgTarget.startsWith(`${prefix}.`);
    }
    if (pat.endsWith('.*') && !pat.slice(0, -2).includes('*') && !pat.slice(0, -2).includes('?')) {
      const prefix = pat.slice(0, -2);
      return pkgTarget === prefix || pkgTarget.startsWith(`${prefix}.`);
    }
    if (hasWildcard) {
      const re = compilePackageWildcard(pat);
      return re !== undefined && re.test(pkgTarget);
    }
    return pkgTarget === pat || pkgTarget.startsWith(`${pat}.`);
  }

  if (imp.language === 'swift') {
    if (hasWildcard) {
      const re = compilePackageWildcard(pat);
      return re !== undefined && re.test(imp.target);
    }
    return imp.target === pat || imp.target.startsWith(`${pat}.`);
  }

  // TypeScript / JS / Go bare module without slash
  for (const candidate of candidates) {
    if (hasWildcard) {
      if (pat.includes(':')) {
        const re = compilePackageWildcard(pat);
        if (re !== undefined && re.test(candidate)) return true;
      } else if (matchAnyGlob(candidate, [pat])) {
        return true;
      }
    } else if (candidate === pat || candidate.startsWith(`${pat}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns the first matching forbidden pattern if `imp` violates `forbidImportsFrom`,
 * otherwise `undefined`.
 */
export function matchesForbiddenImport(
  imp: ExtractedImport,
  forbidImportsFrom: readonly string[],
): string | undefined {
  for (const pattern of forbidImportsFrom) {
    if (matchSingleForbiddenPattern(imp, pattern)) {
      return pattern;
    }
  }
  return undefined;
}
