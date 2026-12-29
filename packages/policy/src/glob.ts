// ============================================================================
// Pure zero-dependency glob matcher for project-relative paths.
// Supports `**`, `*`, `?`, and single-level `{a,b}` brace alternation.
// ============================================================================

export function normalizePolicyPath(rawPath: string): string {
  const replaced = rawPath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/');
  if (replaced.length === 0) {
    return '';
  }

  const hasLeadingSlash = replaced.startsWith('/');
  const stack: string[] = [];
  for (const segment of replaced.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!hasLeadingSlash) {
        stack.push('..');
      }
      continue;
    }
    stack.push(segment);
  }

  if (hasLeadingSlash) {
    return stack.length === 0 ? '' : `/${stack.join('/')}`;
  }
  return stack.join('/');
}

export const MAX_GLOB_BRACE_EXPANSIONS = 64;
export const MAX_GLOB_BRACE_DEPTH = 6;
const MAX_GLOB_PATTERN_LENGTH = 512;
const GLOB_CACHE_MAX_ENTRIES = 512;

const compiledGlobCache = new Map<string, readonly RegExp[]>();

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function findMatchingCloseBrace(item: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < item.length; i += 1) {
    const ch = item[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevelBraceOptions(inner: string): string[] {
  const options: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) depth -= 1;
    } else if (ch === ',' && depth === 0) {
      options.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  options.push(inner.slice(start));
  return options;
}

function expandBraces(pattern: string): string[] {
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
    return [];
  }

  let current: string[] = [pattern];
  let depth = 0;

  while (true) {
    let anyBrace = false;
    const next: string[] = [];

    for (const item of current) {
      const open = item.indexOf('{');
      if (open < 0) {
        next.push(item);
        if (next.length > MAX_GLOB_BRACE_EXPANSIONS) {
          return [];
        }
        continue;
      }
      const close = findMatchingCloseBrace(item, open);
      if (close < 0) {
        next.push(item);
        if (next.length > MAX_GLOB_BRACE_EXPANSIONS) {
          return [];
        }
        continue;
      }

      anyBrace = true;
      const prefix = item.slice(0, open);
      const suffix = item.slice(close + 1);
      const options = splitTopLevelBraceOptions(item.slice(open + 1, close));
      if (next.length + options.length > MAX_GLOB_BRACE_EXPANSIONS) {
        return [];
      }
      for (const opt of options) {
        next.push(`${prefix}${opt}${suffix}`);
        if (next.length > MAX_GLOB_BRACE_EXPANSIONS) {
          return [];
        }
      }
    }

    if (!anyBrace) {
      return next;
    }

    depth += 1;
    if (depth > MAX_GLOB_BRACE_DEPTH) {
      return [];
    }
    current = next;
  }
}

function compileSingleGlob(glob: string): RegExp {
  const normalized = normalizePolicyPath(glob);
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        const prevIsBoundary = i === 0 || normalized[i - 1] === '/';
        const nextChar = normalized[i + 2];
        const nextIsBoundary = nextChar === undefined || nextChar === '/';
        if (prevIsBoundary && nextIsBoundary) {
          // `/**/` matches zero or more directories; trailing `/**` matches anything inside
          if (nextChar === '/') {
            regex += '(?:.*/)?';
            i += 3;
            continue;
          }
          regex += '.*';
          i += 2;
          continue;
        }
        // Non-boundary `**` (e.g. `a/**b`) collapses to single-segment wildcard
        while (normalized[i] === '*') {
          i += 1;
        }
        regex += '[^/]*';
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (j < normalized.length && (normalized[j] === '!' || normalized[j] === '^')) {
        j += 1;
      }
      if (j < normalized.length && normalized[j] === ']') {
        j += 1;
      }
      let closed = false;
      while (j < normalized.length) {
        if (normalized[j] === '\\' && j + 1 < normalized.length) {
          j += 2;
          continue;
        }
        if (normalized[j] === ']') {
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        let body = normalized.slice(i + 1, j);
        let negated = false;
        if (body.startsWith('!') || body.startsWith('^')) {
          negated = true;
          body = body.slice(1);
        }
        let classRegex = '[';
        if (negated) {
          classRegex += '^';
        }
        for (let k = 0; k < body.length; k += 1) {
          const bc = body[k]!;
          if (bc === '\\' && k + 1 < body.length) {
            classRegex += `\\${body[k + 1]!}`;
            k += 1;
          } else if (bc === '[') {
            classRegex += '\\[';
          } else {
            classRegex += bc;
          }
        }
        classRegex += ']';
        regex += classRegex;
        i = j + 1;
        continue;
      }
      regex += '\\[';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += escapeRegexChar(ch);
    i += 1;
  }
  regex += '$';
  return new RegExp(regex, 'u');
}

function compileGlobVariants(globPattern: string): readonly RegExp[] {
  if (globPattern.length > MAX_GLOB_PATTERN_LENGTH) {
    return [];
  }
  const cached = compiledGlobCache.get(globPattern);
  if (cached !== undefined) {
    compiledGlobCache.delete(globPattern);
    compiledGlobCache.set(globPattern, cached);
    return cached;
  }

  const expanded = expandBraces(globPattern);
  if (expanded.length === 0) {
    return [];
  }

  const compiled = expanded.map(compileSingleGlob);
  if (compiledGlobCache.size >= GLOB_CACHE_MAX_ENTRIES) {
    const oldestKey = compiledGlobCache.keys().next().value;
    if (oldestKey !== undefined) {
      compiledGlobCache.delete(oldestKey);
    }
  }
  compiledGlobCache.set(globPattern, compiled);
  return compiled;
}

export function matchGlob(filePath: string, globPattern: string): boolean {
  const target = normalizePolicyPath(filePath);
  if (target.length === 0 || globPattern.trim().length === 0) {
    return false;
  }
  for (const regex of compileGlobVariants(globPattern)) {
    if (regex.test(target)) {
      return true;
    }
  }
  return false;
}

export function matchAnyGlob(filePath: string, patterns: readonly string[] | undefined): boolean {
  if (patterns === undefined || patterns.length === 0) {
    return false;
  }
  for (const pattern of patterns) {
    if (matchGlob(filePath, pattern)) {
      return true;
    }
  }
  return false;
}
