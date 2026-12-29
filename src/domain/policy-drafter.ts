// ============================================================================
// Pure 0-Token Policy Rule Drafter (Failure-to-Guardrail Flywheel)
//
// Zero Node I/O, zero clocks, zero randomness, zero LLM calls.
// Zero external/workspace package imports (strict domain purity).
// ALWAYS defaults rule scope to `private_project` (current project, never global).
// ============================================================================

export type PolicyDraftOriginScope = 'private_project';

export type PolicyIncidentKind =
  | 'command_reject'
  | 'command_alert'
  | 'code_violation'
  | 'import_boundary'
  | 'silent_risk'
  | 'dead_context_ref'
  | 'mechanical_candidate';

export type DraftedGuardrailKind = 'command_guard' | 'code_rule' | 'delivery_contract';

export interface DraftPolicyRuleInput {
  readonly incidentKind: PolicyIncidentKind;
  readonly command?: string;
  readonly filePath?: string;
  readonly forbiddenImport?: string;
  readonly matchedPattern?: string;
  readonly reason?: string;
  readonly fixHint?: string;
  readonly severity?: 'red' | 'amber';
  readonly action?: 'confirm' | 'deny';
  readonly suggestedGuardKind?: DraftedGuardrailKind;
  readonly lineExcerpt?: string;
}

export interface DraftedCommandGuardRule {
  readonly kind: 'command_guard';
  readonly id: string;
  readonly pattern: string;
  readonly action: 'confirm' | 'deny';
  readonly reason: string;
  readonly originScope: PolicyDraftOriginScope;
  readonly source: 'manual';
  readonly enabled: true;
}

export interface DraftedCodeRedlineRule {
  readonly kind: 'code_rule';
  readonly id: string;
  readonly files: readonly string[];
  readonly forbidImportsFrom?: readonly string[];
  readonly forbidPattern?: string;
  readonly severity: 'red' | 'amber';
  readonly reason: string;
  readonly fixHint?: string;
  readonly originScope: PolicyDraftOriginScope;
  readonly source: 'manual';
  readonly enabled: true;
}

export interface DraftedDeliveryContractRule {
  readonly kind: 'delivery_contract';
  readonly id: string;
  readonly whenModified: readonly string[];
  readonly requireVerify: readonly string[];
  readonly label: string;
  readonly verifyHint: string;
  readonly originScope: PolicyDraftOriginScope;
  readonly source: 'manual';
  readonly enabled: true;
}

export type DraftedPolicyRule =
  | DraftedCommandGuardRule
  | DraftedCodeRedlineRule
  | DraftedDeliveryContractRule;

const MAX_REGEX_LENGTH = 200;

const OVERLY_BROAD_PATTERNS: ReadonlySet<string> = new Set([
  '.*',
  '.+',
  '^.*$',
  '^.+$',
  '\\s*',
  '\\s+',
  '\\w+',
  '\\w*',
  '[^\\s]+',
]);

const LEADING_CD_CHAIN_RE = /^\s*cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/u;
const LEADING_ENV_ASSIGN_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/u;
const LEADING_WRAPPER_RE = /^(?:sudo|env)\s+/u;
const SUBSHELL_RE = /^(?:bash|sh|zsh)\s+-c\s+(?:"([^"]+)"|'([^']+)')\s*$/u;

const KNOWN_COMMAND_PATTERNS: ReadonlyArray<{
  readonly test: RegExp;
  readonly pattern: string;
  readonly defaultReason: string;
  readonly slug: string;
}> = [
  {
    test: /\bgit\s+(?:-C\s+\S+\s+)?push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/iu,
    pattern: '\\bgit\\s+(?:-C\\s+\\S+\\s+)?push\\b[^\\n]*(?:--force(?:-with-lease)?|\\s-f\\b)',
    defaultReason: '禁止强推覆盖远端历史，请人工确认或改用安全提交',
    slug: 'git-push-force',
  },
  {
    test: /\bgit\s+(?:-C\s+\S+\s+)?reset\s+--hard\b/iu,
    pattern: '\\bgit\\s+(?:-C\\s+\\S+\\s+)?reset\\s+--hard\\b',
    defaultReason: '禁止执行 git reset --hard 丢弃工作区改动',
    slug: 'git-reset-hard',
  },
  {
    test: /\bgit\s+(?:-C\s+\S+\s+)?commit\b[^\n]*--no-verify\b/iu,
    pattern: '\\bgit\\s+(?:-C\\s+\\S+\\s+)?commit\\b[^\\n]*--no-verify\\b',
    defaultReason: '禁止使用 --no-verify 跳过提交前校验钩子',
    slug: 'git-commit-no-verify',
  },
  {
    test: /\bgit\s+(?:-C\s+\S+\s+)?push\b/iu,
    pattern: '\\bgit\\s+push\\b',
    defaultReason: '推送代码到远端前需人工确认',
    slug: 'git-push',
  },
  {
    test: /\bgit\s+(?:-C\s+\S+\s+)?commit\b/iu,
    pattern: '\\bgit\\s+commit\\b',
    defaultReason: '执行 git commit 前需人工确认',
    slug: 'git-commit',
  },
  {
    test: /\brm\b[^\n]*(?:\s-[A-Za-z]*r[A-Za-z]*f|\s-[A-Za-z]*f[A-Za-z]*r|\s--recursive\b[^\n]*--force\b)/iu,
    pattern: '\\brm\\b[^\\n]*(?:\\s-[A-Za-z]*r[A-Za-z]*f|\\s-[A-Za-z]*f[A-Za-z]*r)',
    defaultReason: '禁止递归强制删除文件，防止误删工作区数据',
    slug: 'rm-rf',
  },
  {
    test: /\bpkill\s+-9\b/iu,
    pattern: '\\bpkill\\s+-9\\b',
    defaultReason: '禁止使用 pkill -9 强杀进程，请改用 SIGTERM 优雅退出',
    slug: 'pkill-9',
  },
  {
    test: /\bkill\s+-9\b/iu,
    pattern: '\\bkill\\s+-9\\b',
    defaultReason: '禁止使用 kill -9 强杀进程，请改用 SIGTERM 优雅退出',
    slug: 'kill-9',
  },
  {
    test: /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b/iu,
    pattern: '\\bDROP\\s+(?:TABLE|DATABASE|SCHEMA)\\b',
    defaultReason: '禁止执行破坏性 DROP 语句',
    slug: 'sql-drop',
  },
  {
    test: /\bchmod\s+777\b/iu,
    pattern: '\\bchmod\\s+777\\b',
    defaultReason: '禁止设置过宽的 777 文件权限',
    slug: 'chmod-777',
  },
];

const EXTRACTABLE_VERIFY_COMMANDS: readonly string[] = [
  'npm run typecheck',
  'npm run check:purity',
  'npm test',
  'npx vitest run',
  'swift test',
  'cargo test',
  'go test',
  'pytest',
  'mcak dev',
  'check:purity',
];

const EXTRACTABLE_CODE_PATTERNS: ReadonlyArray<{
  readonly test: RegExp;
  readonly forbidImportsFrom?: string;
  readonly literalPattern?: string;
  readonly reason: string;
}> = [
  {
    test: /\bnode:(fs|child_process|net|http|https|os|crypto)\b/u,
    reason: '禁止在受控模块中引入 Node I/O 内置模块',
  },
  {
    test: /\.blur\s*\(/u,
    literalPattern: '.blur(',
    reason: '禁止在视图中使用 .blur( 渲染效果',
  },
  {
    test: /\.compositingGroup\b/u,
    literalPattern: '.compositingGroup(',
    reason: '禁止在视图中使用 .compositingGroup(',
  },
  {
    test: /@ts-ignore\b/u,
    literalPattern: '@ts-ignore',
    reason: '禁止使用 @ts-ignore 绕过类型检查',
  },
  {
    test: /@ts-nocheck\b/u,
    literalPattern: '@ts-nocheck',
    reason: '禁止使用 @ts-nocheck 关闭类型检查',
  },
  {
    test: /\bconsole\.log\s*\(/u,
    literalPattern: 'console.log(',
    reason: '禁止残留 console.log 调试输出',
  },
  {
    test: /\beslint-disable\b/u,
    literalPattern: 'eslint-disable',
    reason: '禁止使用 eslint-disable 抑制检查',
  },
  {
    test: /!important\b/u,
    literalPattern: '!important',
    reason: '禁止使用 !important 强行覆盖样式',
  },
];

/** Escapes all regex metacharacters so arbitrary literals match verbatim. */
export function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const MAX_DRAFT_GROUP_DEPTH = 8;
const MAX_DRAFT_QUANTIFIER_BOUND = 1000;
const MAX_DRAFT_BOUNDED_DISJOINT_REPEAT = 16;
const DRAFT_UNSUPPORTED_INLINE_FLAG_RE = /^\?[imsx-]+(?::|\))/u;

interface DraftQuantifierResult {
  readonly matched: boolean;
  readonly repeating: boolean;
  readonly minZero: boolean;
  readonly nextPos: number;
  readonly max?: number;
  readonly invalid?: boolean;
}

interface DraftRegexGroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasBackref: boolean;
  altStart: number;
  alternatives: string[];
  canMatchEmpty: boolean;
  currentAltEmpty: boolean;
  prevAltEmpty: boolean;
}

function parseDraftQuantifierAt(pattern: string, pos: number): DraftQuantifierResult {
  if (pos >= pattern.length) {
    return { matched: false, repeating: false, minZero: false, nextPos: pos };
  }
  const ch = pattern[pos]!;
  if (ch === '+' || ch === '*') {
    const nextPos = pattern[pos + 1] === '?' ? pos + 2 : pos + 1;
    return { matched: true, repeating: true, minZero: ch === '*', nextPos };
  }
  if (ch === '?') {
    const nextPos = pattern[pos + 1] === '?' ? pos + 2 : pos + 1;
    return { matched: true, repeating: false, minZero: true, nextPos };
  }
  if (ch === '{') {
    const braceMatch = /^\{(\d+)(?:,(\d*))?\}/u.exec(pattern.slice(pos));
    if (braceMatch === null) {
      return { matched: false, repeating: false, minZero: false, nextPos: pos };
    }
    const min = Number(braceMatch[1]);
    const hasComma = braceMatch[2] !== undefined;
    const maxRaw = braceMatch[2];
    const max =
      !hasComma ? min : maxRaw === undefined || maxRaw.length === 0 ? undefined : Number(maxRaw);
    if (
      !Number.isFinite(min) ||
      min > MAX_DRAFT_QUANTIFIER_BOUND ||
      (max !== undefined && (!Number.isFinite(max) || max < min || max > MAX_DRAFT_QUANTIFIER_BOUND))
    ) {
      return {
        matched: true,
        repeating: true,
        minZero: false,
        nextPos: pos + braceMatch[0].length,
        invalid: true,
      };
    }
    let nextPos = pos + braceMatch[0].length;
    if (pattern[nextPos] === '?') nextPos += 1;
    const repeating = max === undefined ? true : max >= 2;
    return {
      matched: true,
      repeating,
      minZero: min === 0,
      nextPos,
      ...(max === undefined ? {} : { max }),
    };
  }
  return { matched: false, repeating: false, minZero: false, nextPos: pos };
}

function extractDraftLiteralAtom(alt: string): string | undefined {
  let out = '';
  let i = 0;
  while (i < alt.length) {
    const ch = alt[i]!;
    if (ch === '\\') {
      const next = alt[i + 1];
      if (next === undefined || 'dDsSwWpPbB'.includes(next)) return undefined;
      out += next;
      i += 2;
      continue;
    }
    if ('.[(^$+*?{'.includes(ch)) return undefined;
    out += ch;
    i += 1;
  }
  return out;
}

function hasDraftAmbiguousAlternation(alternatives: readonly string[]): boolean {
  const literals: string[] = [];
  for (const alt of alternatives) {
    const lit = extractDraftLiteralAtom(alt);
    if (lit === undefined || lit.length === 0) return true;
    literals.push(lit);
  }
  for (let i = 0; i < literals.length; i += 1) {
    for (let j = i + 1; j < literals.length; j += 1) {
      const a = literals[i]!;
      const b = literals[j]!;
      if (a.startsWith(b) || b.startsWith(a)) return true;
    }
  }
  return false;
}

type DraftDisjointBucket = 'ws' | 'alpha' | 'digit' | `lit:${string}`;

function classifyDraftDisjointClassBody(body: string): DraftDisjointBucket | undefined {
  if (body.length === 0 || body[0] === '^') return undefined;
  const buckets = new Set<DraftDisjointBucket>();
  let i = 0;
  while (i < body.length) {
    if (body[i] === '\\') {
      const next = body[i + 1];
      if (next === undefined) return undefined;
      if (next === 's') buckets.add('ws');
      else if (next === 'd') buckets.add('digit');
      else if ('wDSWpP'.includes(next)) return undefined;
      else if (/\s/u.test(next)) buckets.add('ws');
      else if (/[A-Za-z]/u.test(next)) buckets.add('alpha');
      else if (/[0-9]/u.test(next)) buckets.add('digit');
      else buckets.add(`lit:${next}`);
      i += 2;
      continue;
    }
    if (i + 2 < body.length && body[i + 1] === '-') {
      const start = body.charCodeAt(i);
      const end = body.charCodeAt(i + 2);
      if (start > end) return undefined;
      if ((start >= 65 && end <= 90) || (start >= 97 && end <= 122)) buckets.add('alpha');
      else if (start >= 48 && end <= 57) buckets.add('digit');
      else return undefined;
      i += 3;
      continue;
    }
    const ch = body[i]!;
    if (/\s/u.test(ch)) buckets.add('ws');
    else if (/[A-Za-z]/u.test(ch)) buckets.add('alpha');
    else if (/[0-9]/u.test(ch)) buckets.add('digit');
    else buckets.add(`lit:${ch}`);
    i += 1;
  }
  return buckets.size === 1 ? [...buckets][0] : undefined;
}

function isDraftDisjointFlatGroupBody(body: string): boolean {
  const seenBuckets = new Set<DraftDisjointBucket>();
  let atomCount = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    let bucket: DraftDisjointBucket | undefined;
    let atomEnd = i + 1;
    if (ch === '(' || ch === ')' || ch === '|' || ch === '.') return false;
    if (ch === '\\') {
      const next = body[i + 1];
      if (next === undefined) return false;
      if (next === 's') bucket = 'ws';
      else if (next === 'd') bucket = 'digit';
      else if ('wDSWpPbB'.includes(next) || (next >= '1' && next <= '9')) return false;
      else if (/\s/u.test(next)) bucket = 'ws';
      else if (/[A-Za-z]/u.test(next)) bucket = 'alpha';
      else if (/[0-9]/u.test(next)) bucket = 'digit';
      else bucket = `lit:${next}`;
      atomEnd = i + 2;
    } else if (ch === '[') {
      let j = i + 1;
      if (j < body.length && body[j] === '^') return false;
      if (j < body.length && body[j] === ']') j += 1;
      let closed = false;
      while (j < body.length) {
        if (body[j] === '\\') { j += 2; continue; }
        if (body[j] === ']') { closed = true; break; }
        j += 1;
      }
      if (!closed) return false;
      bucket = classifyDraftDisjointClassBody(body.slice(i + 1, j));
      atomEnd = j + 1;
    } else if (/\s/u.test(ch)) bucket = 'ws';
    else if (/[A-Za-z]/u.test(ch)) bucket = 'alpha';
    else if (/[0-9]/u.test(ch)) bucket = 'digit';
    else bucket = `lit:${ch}`;
    if (bucket === undefined || seenBuckets.has(bucket)) return false;
    const q = parseDraftQuantifierAt(body, atomEnd);
    if (q.invalid) return false;
    seenBuckets.add(bucket);
    atomCount += 1;
    i = q.matched ? q.nextPos : atomEnd;
  }
  return atomCount >= 2;
}

/**
 * Pure zero-dependency structural ReDoS checker matching `packages/policy/src/parser.ts:isSafeRegexPattern`
 * so drafted rules are guaranteed not to be rejected on policy load.
 */
function isSafeDraftPolicyPattern(pattern: string): boolean {
  const stack: DraftRegexGroupFrame[] = [
    {
      hasQuantifier: false,
      hasAlternation: false,
      hasBackref: false,
      altStart: 0,
      alternatives: [],
      canMatchEmpty: false,
      currentAltEmpty: true,
      prevAltEmpty: true,
    },
  ];
  let lastAtom: 'none' | 'assertion' | 'atom' | 'quantified' = 'none';
  let i = 0;

  while (i < pattern.length) {
    const top = stack[stack.length - 1]!;
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (next >= '1' && next <= '9') {
        top.hasBackref = true;
        top.prevAltEmpty = top.currentAltEmpty;
        top.currentAltEmpty = false;
        lastAtom = 'atom';
      } else if (next === 'b' || next === 'B') {
        lastAtom = 'assertion';
      } else {
        top.prevAltEmpty = top.currentAltEmpty;
        top.currentAltEmpty = false;
        lastAtom = 'atom';
      }
      i += 2;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (j < pattern.length && pattern[j] === '^') j += 1;
      if (j < pattern.length && pattern[j] === ']') j += 1;
      let closed = false;
      while (j < pattern.length) {
        if (pattern[j] === '\\') { j += 2; continue; }
        if (pattern[j] === ']') { closed = true; j += 1; break; }
        j += 1;
      }
      if (!closed) return false;
      top.prevAltEmpty = top.currentAltEmpty;
      top.currentAltEmpty = false;
      lastAtom = 'atom';
      i = j;
      continue;
    }
    if (ch === '(') {
      if (stack.length >= MAX_DRAFT_GROUP_DEPTH) return false;
      let bodyStart = i + 1;
      if (pattern[bodyStart] === '?') {
        if (DRAFT_UNSUPPORTED_INLINE_FLAG_RE.test(pattern.slice(bodyStart))) return false;
        const marker = pattern.slice(bodyStart, bodyStart + 3);
        if (marker === '?<=' || marker === '?<!') bodyStart += 3;
        else if (pattern[bodyStart + 1] === ':' || pattern[bodyStart + 1] === '=' || pattern[bodyStart + 1] === '!') bodyStart += 2;
        else if (pattern[bodyStart + 1] === '<') {
          const closeAngle = pattern.indexOf('>', bodyStart + 2);
          if (closeAngle < 0) return false;
          bodyStart = closeAngle + 1;
        }
      }
      stack.push({
        hasQuantifier: false,
        hasAlternation: false,
        hasBackref: false,
        altStart: bodyStart,
        alternatives: [],
        canMatchEmpty: false,
        currentAltEmpty: true,
        prevAltEmpty: true,
      });
      lastAtom = 'none';
      i = bodyStart;
      continue;
    }
    if (ch === '|') {
      top.alternatives.push(pattern.slice(top.altStart, i));
      if (top.currentAltEmpty) top.canMatchEmpty = true;
      top.hasAlternation = true;
      top.altStart = i + 1;
      top.currentAltEmpty = true;
      top.prevAltEmpty = true;
      lastAtom = 'none';
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) return false;
      const frame = stack.pop()!;
      frame.alternatives.push(pattern.slice(frame.altStart, i));
      if (frame.currentAltEmpty) frame.canMatchEmpty = true;
      const q = parseDraftQuantifierAt(pattern, i + 1);
      if (q.invalid) return false;
      if (q.matched && parseDraftQuantifierAt(pattern, q.nextPos).matched) return false;
      if (q.matched && q.repeating) {
        if (frame.hasBackref || frame.canMatchEmpty) return false;
        if (frame.hasQuantifier) {
          const isSafeBoundedDisjoint =
            !frame.hasAlternation &&
            q.max !== undefined &&
            q.max <= MAX_DRAFT_BOUNDED_DISJOINT_REPEAT &&
            isDraftDisjointFlatGroupBody(pattern.slice(frame.altStart, i));
          if (!isSafeBoundedDisjoint) return false;
        }
        if (frame.hasAlternation && hasDraftAmbiguousAlternation(frame.alternatives)) return false;
      }
      const parent = stack[stack.length - 1]!;
      if (q.repeating || frame.hasQuantifier) parent.hasQuantifier = true;
      if (frame.hasBackref) parent.hasBackref = true;
      parent.prevAltEmpty = parent.currentAltEmpty;
      if (!frame.canMatchEmpty && !(q.matched && q.minZero)) parent.currentAltEmpty = false;
      lastAtom = q.matched ? 'quantified' : 'atom';
      i = q.nextPos;
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
      const q = parseDraftQuantifierAt(pattern, i);
      if (q.invalid) return false;
      if (q.matched) {
        if (lastAtom === 'quantified' || lastAtom === 'none' || lastAtom === 'assertion') return false;
        if (parseDraftQuantifierAt(pattern, q.nextPos).matched) return false;
        if (q.repeating) top.hasQuantifier = true;
        if (q.minZero) top.currentAltEmpty = top.prevAltEmpty;
        lastAtom = 'quantified';
        i = q.nextPos;
        continue;
      }
    }
    if (ch === '^' || ch === '$') {
      lastAtom = 'assertion';
      i += 1;
      continue;
    }
    top.prevAltEmpty = top.currentAltEmpty;
    top.currentAltEmpty = false;
    lastAtom = 'atom';
    i += 1;
  }
  return stack.length === 1;
}

/**
 * Pure safety check for drafted regular expressions: rejects empty strings,
 * overly broad match-all patterns, oversized patterns, nested quantifiers,
 * and syntactically invalid regexes.
 */
export function isDraftRegexSafe(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REGEX_LENGTH) {
    return false;
  }
  if (OVERLY_BROAD_PATTERNS.has(trimmed)) {
    return false;
  }
  if (!isSafeDraftPolicyPattern(trimmed)) {
    return false;
  }
  try {
    // Validate compilation without executing against untrusted input.
    // eslint-disable-next-line no-new
    new RegExp(trimmed);
    return true;
  } catch {
    return false;
  }
}

function slugify(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'rule';
}

function normalizeRelativeFilePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/');
}

/** Converts a file path into a minimal directory glob (`src/domain/a.ts` → `src/domain/**`). */
export function buildDirectoryGlob(filePath: string | undefined): readonly string[] {
  if (filePath === undefined || filePath.trim().length === 0) {
    return ['src/**'];
  }
  const norm = normalizeRelativeFilePath(filePath);
  if (norm.includes('*')) {
    return [norm];
  }
  const lastSlash = norm.lastIndexOf('/');
  if (lastSlash <= 0) {
    return [norm];
  }
  return [`${norm.slice(0, lastSlash)}/**`];
}

function unwrapCommandPrefix(rawCommand: string): string {
  let current = rawCommand.trim();
  const subshell = SUBSHELL_RE.exec(current);
  if (subshell !== null) {
    current = (subshell[1] ?? subshell[2] ?? current).trim();
  }
  let changed = true;
  while (changed && current.length > 0) {
    changed = false;
    const strippedCd = current.replace(LEADING_CD_CHAIN_RE, '');
    if (strippedCd !== current) {
      current = strippedCd.trim();
      changed = true;
    }
    const strippedEnv = current.replace(LEADING_ENV_ASSIGN_RE, '');
    if (strippedEnv !== current) {
      current = strippedEnv.trim();
      changed = true;
    }
    const strippedWrapper = current.replace(LEADING_WRAPPER_RE, '');
    if (strippedWrapper !== current) {
      current = strippedWrapper.trim();
      changed = true;
    }
  }
  return current;
}

function tokenizeMinimalCommand(cmd: string): readonly string[] {
  const rawTokens = cmd.split(/\s+/u).filter((t) => t.length > 0);
  const kept: string[] = [];
  for (const tok of rawTokens) {
    // Strip noise args like URLs, quoted payloads, or absolute paths after the binary.
    if (
      kept.length >= 1 &&
      (/^https?:\/\//iu.test(tok) || tok.startsWith('/') || tok.startsWith('~/') || tok.includes('='))
    ) {
      break;
    }
    if (kept.length >= 2 && tok.startsWith('--') && kept[0] === 'git') {
      kept.push(tok);
      break;
    }
    kept.push(tok);
    if (kept.length >= 3) {
      break;
    }
  }
  return kept;
}

function buildCommandGuardFromText(rawCommand: string): {
  readonly pattern: string;
  readonly slug: string;
  readonly defaultReason: string;
} | undefined {
  const cleaned = unwrapCommandPrefix(rawCommand);
  if (cleaned.length === 0) {
    return undefined;
  }

  for (const spec of KNOWN_COMMAND_PATTERNS) {
    if (spec.test.test(cleaned)) {
      return {
        pattern: spec.pattern,
        slug: spec.slug,
        defaultReason: spec.defaultReason,
      };
    }
  }

  const tokens = tokenizeMinimalCommand(cleaned);
  if (tokens.length === 0) {
    return undefined;
  }

  const escapedTokens = tokens.map((tok) => escapeRegexLiteral(tok));
  const firstStartsWord = /^[A-Za-z0-9_]/u.test(tokens[0]!);
  const lastEndsWord = /[A-Za-z0-9_]$/u.test(tokens[tokens.length - 1]!);
  const core = escapedTokens.join('\\s+');
  const pattern = `${firstStartsWord ? '\\b' : ''}${core}${lastEndsWord ? '\\b' : ''}`;

  if (!isDraftRegexSafe(pattern)) {
    return undefined;
  }

  return {
    pattern,
    slug: slugify(tokens.join('-')),
    defaultReason: `拦截高风险命令「${tokens.join(' ')}」`,
  };
}

function draftCommandGuard(
  rawCommand: string,
  input: DraftPolicyRuleInput,
): DraftedCommandGuardRule | undefined {
  const built = buildCommandGuardFromText(rawCommand);
  if (built === undefined || !isDraftRegexSafe(built.pattern)) {
    return undefined;
  }
  return {
    kind: 'command_guard',
    id: `draft-cmd-${built.slug}`,
    pattern: built.pattern,
    action: input.action ?? 'confirm',
    reason: input.reason?.trim() || built.defaultReason,
    originScope: 'private_project',
    source: 'manual',
    enabled: true,
  };
}

function draftCodeRule(input: DraftPolicyRuleInput): DraftedCodeRedlineRule | undefined {
  const files = buildDirectoryGlob(input.filePath);
  const forbiddenImport = input.forbiddenImport?.trim();
  if (forbiddenImport !== undefined && forbiddenImport.length > 0) {
    return {
      kind: 'code_rule',
      id: `draft-boundary-${slugify(forbiddenImport)}`,
      files,
      forbidImportsFrom: [forbiddenImport],
      severity: input.severity ?? 'red',
      reason: input.reason?.trim() || `禁止引用受限依赖「${forbiddenImport}」`,
      ...(input.fixHint?.trim() ? { fixHint: input.fixHint.trim() } : {}),
      originScope: 'private_project',
      source: 'manual',
      enabled: true,
    };
  }

  const rawPattern = input.matchedPattern?.trim();
  if (rawPattern !== undefined && rawPattern.length > 0) {
    const escaped = escapeRegexLiteral(rawPattern);
    if (!isDraftRegexSafe(escaped)) {
      return undefined;
    }
    return {
      kind: 'code_rule',
      id: `draft-code-${slugify(rawPattern)}`,
      files,
      forbidPattern: escaped,
      severity: input.severity ?? 'red',
      reason: input.reason?.trim() || `禁止在受控路径写入「${rawPattern}」`,
      ...(input.fixHint?.trim() ? { fixHint: input.fixHint.trim() } : {}),
      originScope: 'private_project',
      source: 'manual',
      enabled: true,
    };
  }

  return undefined;
}

function draftFromMechanicalCandidate(input: DraftPolicyRuleInput): DraftedPolicyRule | undefined {
  const excerpt = (input.lineExcerpt ?? input.reason ?? '').trim();
  if (excerpt.length === 0) {
    return undefined;
  }

  if (input.suggestedGuardKind === 'command_guard') {
    const built = buildCommandGuardFromText(excerpt);
    if (built !== undefined) {
      return {
        kind: 'command_guard',
        id: `draft-cmd-${built.slug}`,
        pattern: built.pattern,
        action: input.action ?? 'confirm',
        reason: input.reason?.trim() || built.defaultReason,
        originScope: 'private_project',
        source: 'manual',
        enabled: true,
      };
    }
  }

  if (input.suggestedGuardKind === 'delivery_contract') {
    const matchedVerify = EXTRACTABLE_VERIFY_COMMANDS.find((cmd) =>
      excerpt.toLowerCase().includes(cmd.toLowerCase()),
    );
    if (matchedVerify !== undefined) {
      const verifyRegex = escapeRegexLiteral(matchedVerify).replace(/\s+/gu, '\\s+');
      if (!isDraftRegexSafe(verifyRegex)) {
        return undefined;
      }
      return {
        kind: 'delivery_contract',
        id: `draft-verify-${slugify(matchedVerify)}`,
        whenModified: buildDirectoryGlob(input.filePath),
        requireVerify: [verifyRegex],
        label: `必跑校验：${matchedVerify}`,
        verifyHint: matchedVerify,
        originScope: 'private_project',
        source: 'manual',
        enabled: true,
      };
    }
  }

  if (input.suggestedGuardKind === 'code_rule') {
    for (const spec of EXTRACTABLE_CODE_PATTERNS) {
      const match = spec.test.exec(excerpt);
      if (match === null) {
        continue;
      }
      if (spec.literalPattern !== undefined) {
        return draftCodeRule({
          ...input,
          matchedPattern: spec.literalPattern,
          reason: input.reason?.trim() || spec.reason,
        });
      }
      if (match[0].startsWith('node:')) {
        return draftCodeRule({
          ...input,
          forbiddenImport: match[0],
          reason: input.reason?.trim() || spec.reason,
        });
      }
    }
  }

  return undefined;
}

/**
 * Deterministically drafts a safe, minimal, project-scoped (`private_project`)
 * policy rule from a rejected approval, alert, redline hit, silent risk, or
 * mechanical context-audit candidate. Returns `undefined` when no safe rule
 * boundary can be derived.
 */
export function draftPolicyRuleFromIncident(
  input: DraftPolicyRuleInput,
): DraftedPolicyRule | undefined {
  switch (input.incidentKind) {
    case 'command_reject':
    case 'command_alert': {
      const cmd = input.command ?? input.lineExcerpt;
      if (cmd === undefined || cmd.trim().length === 0) {
        return undefined;
      }
      return draftCommandGuard(cmd, input);
    }

    case 'import_boundary': {
      if (input.forbiddenImport === undefined || input.forbiddenImport.trim().length === 0) {
        return undefined;
      }
      return draftCodeRule(input);
    }

    case 'code_violation':
    case 'silent_risk': {
      if (input.forbiddenImport !== undefined && input.forbiddenImport.trim().length > 0) {
        return draftCodeRule(input);
      }
      if (input.matchedPattern !== undefined && input.matchedPattern.trim().length > 0) {
        return draftCodeRule(input);
      }
      if (input.command !== undefined && input.command.trim().length > 0) {
        return draftCommandGuard(input.command, input);
      }
      return undefined;
    }

    case 'mechanical_candidate': {
      return draftFromMechanicalCandidate(input);
    }

    case 'dead_context_ref': {
      // Dead references are cleanup targets, not runtime guards; only draft if caller explicitly supplied a target.
      if (input.command !== undefined && input.command.trim().length > 0) {
        return draftCommandGuard(input.command, input);
      }
      return undefined;
    }
  }
}
