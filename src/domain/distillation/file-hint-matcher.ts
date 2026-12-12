/**
 * Vigil 文件触达实时递纸条（File-Scoped JIT Rule Nudge）纯领域匹配内核。
 *
 * 严格纯领域内核：零 Node I/O、零 adapters/app 引用、零系统时钟。
 */

export type FileHintCategory =
  | 'troubleshooting_playbook'
  | 'engineering_redline'
  | 'handbook_rule';

export interface ProjectFileHintRule {
  readonly id: string;
  readonly assetId: string;
  readonly title: string;
  readonly category: FileHintCategory;
  readonly files: readonly string[];
  readonly reminder: string;
  readonly antiPattern?: string;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ProjectFileHintStoreDocument {
  readonly version: 1;
  readonly rules: readonly ProjectFileHintRule[];
}

export interface MatchedFileHint {
  readonly rule: ProjectFileHintRule;
  readonly matchedFile: string;
  readonly matchedPattern: string;
  readonly specificity: number;
}

const GENERIC_SINGLE_FILENAMES: ReadonlySet<string> = new Set([
  'index.ts',
  'index.tsx',
  'index.js',
  'index.jsx',
  'index.mjs',
  'index.cjs',
  'readme.md',
  'readme.txt',
  'readme',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'cargo.toml',
  'pyproject.toml',
  'build.gradle',
  'pom.xml',
  'makefile',
  'cmakelists.txt',
  'main.ts',
  'main.js',
  'main.py',
  'main.go',
  'main.rs',
  'main.swift',
  'app.ts',
  'app.tsx',
  'app.js',
  'app.py',
  'app.swift',
  'types.ts',
  'constants.ts',
  'utils.ts',
  'helpers.ts',
  'config.ts',
  'config.json',
  'config.yaml',
  'config.yml',
  'mod.rs',
  'lib.rs',
  'init.py',
  '__init__.py',
  '.gitignore',
  '.env',
  '.env.example',
  'dockerfile',
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/**
 * 规范化项目相对路径或模式：
 * - 反斜杠转为 `/`、去除首尾空白、去掉前导 `./` 和多余连续 `/`、去掉末尾 `/`；
 * - 若包含 `..` 路径逃逸段或为空则返回 `''`。
 */
export function normalizeHintRelativePath(raw: string): string {
  const replaced = raw.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/');
  if (replaced.length === 0) {
    return '';
  }

  const startsWithSlash = replaced.startsWith('/');
  const segments: string[] = [];

  for (const seg of replaced.split('/')) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      return '';
    }
    segments.push(seg);
  }

  if (segments.length === 0) {
    return '';
  }

  return `${startsWithSlash ? '/' : ''}${segments.join('/')}`;
}

function compileHintGlobRegExp(normPattern: string): RegExp {
  let regex = '^';
  let i = 0;
  while (i < normPattern.length) {
    const ch = normPattern[i]!;
    if (ch === '*') {
      if (normPattern[i + 1] === '*') {
        if (normPattern[i + 2] === '/') {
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
    regex += escapeRegExp(ch);
    i += 1;
  }
  regex += '$';
  return new RegExp(regex, 'u');
}

function isSuffixMatchAllowed(normPattern: string): boolean {
  if (normPattern.includes('/')) {
    return true;
  }
  return !GENERIC_SINGLE_FILENAMES.has(normPattern.toLowerCase());
}

/**
 * 判断规范化目标路径是否命中文件模式，返回匹配特异度：
 * - `3`: 精确路径匹配
 * - `2`: 路径段后缀匹配（非泛化单文件名或含目录段）
 * - `1`: Glob 模式匹配
 * - `0`: 未命中
 */
export function matchesFileHintPattern(
  targetRelPath: string,
  pattern: string,
): 0 | 1 | 2 | 3 {
  const normTarget = normalizeHintRelativePath(targetRelPath);
  const normPattern = normalizeHintRelativePath(pattern);
  if (normTarget.length === 0 || normPattern.length === 0) {
    return 0;
  }

  if (normTarget === normPattern) {
    return 3;
  }

  if (normPattern.includes('*') || normPattern.includes('?')) {
    const re = compileHintGlobRegExp(normPattern);
    return re.test(normTarget) ? 1 : 0;
  }

  if (!normPattern.startsWith('/') && isSuffixMatchAllowed(normPattern)) {
    if (normTarget.endsWith(`/${normPattern}`)) {
      return 2;
    }
  }

  return 0;
}

/**
 * 将一组待访问/待修改文件路径与项目规则表匹配，返回去重且按特异度排序的命中结果。
 */
export function matchProjectFileHints(input: {
  readonly targetPaths: readonly string[];
  readonly rules: readonly ProjectFileHintRule[];
  readonly deliveredRuleIds?: ReadonlySet<string>;
  readonly maxMatches?: number;
}): readonly MatchedFileHint[] {
  const maxMatches =
    typeof input.maxMatches === 'number' && Number.isFinite(input.maxMatches)
      ? Math.max(0, Math.floor(input.maxMatches))
      : 2;

  if (maxMatches === 0 || input.targetPaths.length === 0 || input.rules.length === 0) {
    return [];
  }

  const normalizedTargets: string[] = [];
  const seenTargets = new Set<string>();
  for (const rawPath of input.targetPaths) {
    const norm = normalizeHintRelativePath(rawPath);
    if (norm.length > 0 && !seenTargets.has(norm)) {
      seenTargets.add(norm);
      normalizedTargets.push(norm);
    }
  }

  if (normalizedTargets.length === 0) {
    return [];
  }

  const matches: MatchedFileHint[] = [];
  for (const rule of input.rules) {
    if (rule.enabled !== true) {
      continue;
    }
    if (input.deliveredRuleIds?.has(rule.id)) {
      continue;
    }
    if (rule.files.length === 0) {
      continue;
    }

    let best: MatchedFileHint | undefined;
    for (const target of normalizedTargets) {
      for (const pattern of rule.files) {
        const specificity = matchesFileHintPattern(target, pattern);
        if (specificity > 0 && (!best || specificity > best.specificity)) {
          best = {
            rule,
            matchedFile: target,
            matchedPattern: pattern,
            specificity,
          };
        }
      }
    }

    if (best) {
      matches.push(best);
    }
  }

  matches.sort((a, b) => {
    if (b.specificity !== a.specificity) {
      return b.specificity - a.specificity;
    }
    if (b.rule.updatedAt !== a.rule.updatedAt) {
      return b.rule.updatedAt - a.rule.updatedAt;
    }
    if (a.rule.id < b.rule.id) return -1;
    if (a.rule.id > b.rule.id) return 1;
    return 0;
  });

  return matches.slice(0, maxMatches);
}

function splitFirstSentences(text: string, maxSentences: number): readonly string[] {
  const sentences: string[] = [];
  let start = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const isCjkEnd = ch === '。' || ch === '！' || ch === '？';
    const nextChar = text[i + 1];
    const prevChar = i > 0 ? text[i - 1] : undefined;
    const isAsciiEnd =
      (ch === '.' || ch === '!' || ch === '?') &&
      (nextChar === undefined || /\s/u.test(nextChar)) &&
      !(ch === '.' && prevChar !== undefined && /\d/u.test(prevChar));

    if (isCjkEnd || isAsciiEnd) {
      const sentence = text.slice(start, i + 1).trim();
      if (sentence.length > 0) {
        sentences.push(sentence);
        if (sentences.length >= maxSentences) {
          return sentences;
        }
      }
      start = i + 1;
    }
  }

  const tail = text.slice(start).trim();
  if (tail.length > 0 && sentences.length < maxSentences) {
    sentences.push(tail);
  }

  return sentences;
}

function truncateSafelyWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars === 1) {
    return '…';
  }

  const budget = maxChars - 1;
  const slice = text.slice(0, budget);
  const minBoundary = Math.floor(budget * 0.5);

  let cutAt = -1;
  for (let i = slice.length - 1; i >= minBoundary; i -= 1) {
    const ch = slice[i]!;
    if (
      ch === ' ' ||
      ch === '，' ||
      ch === '；' ||
      ch === '、' ||
      ch === ',' ||
      ch === ';'
    ) {
      cutAt = i;
      break;
    }
  }

  const head = (cutAt > 0 ? slice.slice(0, cutAt) : slice).trimEnd();
  return `${head}…`;
}

/**
 * 把复盘方案正文提炼为 1~2 句直接可执行的提醒文本，严格控制长度不超过 `maxChars`。
 */
export function buildConciseFileHintReminder(
  solutionBody: string,
  maxChars = 220,
): string {
  const limit =
    typeof maxChars === 'number' && Number.isFinite(maxChars)
      ? Math.floor(maxChars)
      : 220;
  if (limit <= 0) {
    return '';
  }

  const rawLines = solutionBody
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const contentLines = rawLines
    .filter((line) => !/^#{1,6}\s+/u.test(line))
    .map((line) => line.replace(/^(?:[-*•>]\s+)+/u, '').trim())
    .filter((line) => line.length > 0);
  const effectiveLines =
    contentLines.length > 0
      ? contentLines
      : rawLines.map((line) => line.replace(/^#{1,6}\s+/u, '').trim());
  const collapsed = collapseWhitespace(effectiveLines.join(' '));
  if (collapsed.length === 0) {
    return '';
  }

  const sentences = splitFirstSentences(collapsed, 2);
  if (sentences.length === 0) {
    return truncateSafelyWithEllipsis(collapsed, limit);
  }

  const first = sentences[0]!;
  if (sentences.length === 1) {
    return truncateSafelyWithEllipsis(first, limit);
  }

  const combined = `${first} ${sentences[1]!}`.trim();
  if (combined.length <= limit) {
    return combined;
  }

  if (first.length <= limit && first.length >= Math.min(20, Math.floor(limit * 0.35))) {
    return first;
  }

  return truncateSafelyWithEllipsis(combined, limit);
}

function getBasename(relPath: string): string {
  const slashIdx = relPath.lastIndexOf('/');
  return slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
}

function renderMatchBlock(
  match: MatchedFileHint,
  options: { readonly includeAntiPattern: boolean; readonly reminderMaxChars?: number },
): string {
  const title = collapseWhitespace(match.rule.title);
  const rawReminder = collapseWhitespace(match.rule.reminder);
  const reminder =
    options.reminderMaxChars !== undefined
      ? buildConciseFileHintReminder(rawReminder, options.reminderMaxChars)
      : rawReminder;
  const antiPattern = options.includeAntiPattern
    ? collapseWhitespace(match.rule.antiPattern ?? '')
    : '';

  const lines = [`• ${title}`];
  if (reminder.length > 0) {
    lines.push(`  → ${reminder}`);
  }
  if (antiPattern.length > 0) {
    lines.push(`  ✕ 避免：${antiPattern}`);
  }
  return lines.join('\n');
}

/**
 * 将匹配结果格式化为简短、高信噪比的中文实时提醒纸条，严格限制总长度 `<= maxTotalChars`。
 */
export function formatFileHintPaperNote(
  matches: readonly MatchedFileHint[],
  maxTotalChars = 560,
): string | undefined {
  if (matches.length === 0) {
    return undefined;
  }

  const limit =
    typeof maxTotalChars === 'number' && Number.isFinite(maxTotalChars)
      ? Math.floor(maxTotalChars)
      : 560;
  if (limit <= 0) {
    return undefined;
  }

  const basenames: string[] = [];
  const seenBasenames = new Set<string>();
  for (const m of matches) {
    const base = getBasename(m.matchedFile);
    if (base.length > 0 && !seenBasenames.has(base)) {
      seenBasenames.add(base);
      basenames.push(base);
    }
  }

  const header = `【Vigil 项目避坑提醒 · ${basenames.join('、')}】`;
  const fullBlocks = matches.map((m) =>
    renderMatchBlock(m, { includeAntiPattern: true }),
  );
  const fullNote = `${header}\n${fullBlocks.join('\n')}`;
  if (fullNote.length <= limit) {
    return fullNote;
  }

  // 优先保留正文提醒并先裁掉反例行
  const noAntiBlocks = matches.map((m) =>
    renderMatchBlock(m, { includeAntiPattern: false }),
  );
  const noAntiNote = `${header}\n${noAntiBlocks.join('\n')}`;
  if (noAntiNote.length <= limit) {
    return noAntiNote;
  }

  // 预算仍紧张时，按命中数均分 reminder 字符额度
  const remainingAfterHeaders = limit - header.length - matches.length * 4;
  if (remainingAfterHeaders > 24) {
    const perRuleReminderCap = Math.max(
      16,
      Math.floor((remainingAfterHeaders - matches.reduce((sum, m) => sum + m.rule.title.length, 0)) / matches.length),
    );
    const trimmedBlocks = matches.map((m) =>
      renderMatchBlock(m, {
        includeAntiPattern: false,
        reminderMaxChars: perRuleReminderCap,
      }),
    );
    const trimmedNote = `${header}\n${trimmedBlocks.join('\n')}`;
    if (trimmedNote.length <= limit) {
      return trimmedNote;
    }
  }

  // 若仍超限且命中多条，优先保住最高优先级的第 1 条
  if (matches.length > 1) {
    const firstHeader = `【Vigil 项目避坑提醒 · ${getBasename(matches[0]!.matchedFile)}】`;
    const firstOnly = `${firstHeader}\n${renderMatchBlock(matches[0]!, { includeAntiPattern: true })}`;
    if (firstOnly.length <= limit) {
      return firstOnly;
    }
    const firstNoAnti = `${firstHeader}\n${renderMatchBlock(matches[0]!, { includeAntiPattern: false })}`;
    if (firstNoAnti.length <= limit) {
      return firstNoAnti;
    }
    return truncateSafelyWithEllipsis(firstNoAnti, limit);
  }

  return truncateSafelyWithEllipsis(noAntiNote, limit);
}
