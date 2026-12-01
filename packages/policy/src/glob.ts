// ============================================================================
// Pure zero-dependency glob matcher for project-relative paths.
// Supports `**`, `*`, `?`, and single-level `{a,b}` brace alternation.
// ============================================================================

export function normalizePolicyPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/+/gu, '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '');
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open < 0) return [pattern];
  const close = pattern.indexOf('}', open + 1);
  if (close < 0) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const options = pattern.slice(open + 1, close).split(',');
  const results: string[] = [];
  for (const opt of options) {
    for (const expanded of expandBraces(`${prefix}${opt}${suffix}`)) {
      results.push(expanded);
    }
  }
  return results;
}

function compileSingleGlob(glob: string): RegExp {
  const normalized = normalizePolicyPath(glob);
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // `/**/` matches zero or more directories; trailing `/**` matches anything inside
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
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

export function matchGlob(filePath: string, globPattern: string): boolean {
  const target = normalizePolicyPath(filePath);
  if (target.length === 0 || globPattern.trim().length === 0) {
    return false;
  }
  for (const variant of expandBraces(globPattern)) {
    if (compileSingleGlob(variant).test(target)) {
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
