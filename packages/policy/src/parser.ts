// ============================================================================
// Tolerant Policy Parser & Global + Repo Merger (Pure, Fail-Safe, Zero I/O)
// ============================================================================

import {
  POLICY_SCHEMA_VERSION,
  type AgentPulsePolicy,
  type CodeRedlineRule,
  type CommandGuardRule,
  type CommentPolicyConfig,
  type CommentPolicyMode,
  type CommentPolicyScope,
  type DeliveryContractMode,
  type DeliveryContractRule,
  type PolicyRuleSource,
  type PolicySeverity,
} from './types.js';

export const EMPTY_POLICY: AgentPulsePolicy = Object.freeze({
  version: POLICY_SCHEMA_VERSION,
  commandGuards: [],
  codeRules: [],
  deliveryContracts: [],
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const str = nonEmptyString(item);
    if (str !== undefined && !out.includes(str)) {
      out.push(str);
    }
  }
  return out;
}

function excludeProjectList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const str = nonEmptyString(item);
    if (str === undefined) continue;
    const stripped = str.replace(/[\\/]+$/u, '');
    const normalized = stripped.length > 0 ? stripped : '/';
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

export const MAX_POLICY_REGEX_LENGTH = 512;
const REGEX_CACHE_MAX_ENTRIES = 512;
const MAX_REGEX_GROUP_DEPTH = 8;
const MAX_REGEX_QUANTIFIER_BOUND = 1000;

const compiledRegexCache = new Map<string, RegExp>();

interface QuantifierParseResult {
  readonly matched: boolean;
  readonly repeating: boolean;
  readonly minZero: boolean;
  readonly nextPos: number;
  readonly invalid?: boolean;
}

interface RegexGroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasBackref: boolean;
  altStart: number;
  alternatives: string[];
  canMatchEmpty: boolean;
  currentAltEmpty: boolean;
  prevAltEmpty: boolean;
}

function parseQuantifierAt(pattern: string, pos: number): QuantifierParseResult {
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
      min > MAX_REGEX_QUANTIFIER_BOUND ||
      (max !== undefined && (!Number.isFinite(max) || max < min || max > MAX_REGEX_QUANTIFIER_BOUND))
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
    if (pattern[nextPos] === '?') {
      nextPos += 1;
    }
    const repeating = max === undefined ? true : max >= 2;
    return { matched: true, repeating, minZero: min === 0, nextPos };
  }
  return { matched: false, repeating: false, minZero: false, nextPos: pos };
}

function hasWildcardOrEscapeClass(alt: string): boolean {
  let i = 0;
  while (i < alt.length) {
    const ch = alt[i]!;
    if (ch === '\\') {
      const next = alt[i + 1];
      if (next === undefined) return true;
      if ('dDsSwWpP'.includes(next)) {
        return true;
      }
      i += 2;
      continue;
    }
    if (ch === '.' || ch === '[' || ch === '(') {
      return true;
    }
    i += 1;
  }
  return false;
}

function extractLiteralAtom(alt: string): string | undefined {
  if (hasWildcardOrEscapeClass(alt)) {
    return undefined;
  }
  let out = '';
  let i = 0;
  while (i < alt.length) {
    const ch = alt[i]!;
    if (ch === '\\') {
      const next = alt[i + 1];
      if (next === undefined || 'bB'.includes(next)) {
        return undefined;
      }
      out += next;
      i += 2;
      continue;
    }
    if ('^$+*?{'.includes(ch)) {
      return undefined;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function hasAmbiguousAlternation(alternatives: readonly string[]): boolean {
  const literals: string[] = [];
  for (const alt of alternatives) {
    if (alt.length === 0) {
      return true;
    }
    const lit = extractLiteralAtom(alt);
    if (lit === undefined || lit.length === 0) {
      return true;
    }
    literals.push(lit);
  }
  for (let i = 0; i < literals.length; i += 1) {
    for (let j = i + 1; j < literals.length; j += 1) {
      const a = literals[i]!;
      const b = literals[j]!;
      if (a.startsWith(b) || b.startsWith(a)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Deterministic structural pre-check rejecting excessively long patterns and
 * catastrophic ReDoS constructs (nested quantifiers, empty-matching loops,
 * overlapping quantified alternations) without invoking `new RegExp`.
 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (typeof pattern !== 'string') return false;
  if (pattern.trim().length === 0 || pattern.length > MAX_POLICY_REGEX_LENGTH) {
    return false;
  }

  const stack: RegexGroupFrame[] = [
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
      if (next === undefined) {
        return false;
      }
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
      if (j < pattern.length && pattern[j] === '^') {
        j += 1;
      }
      if (j < pattern.length && pattern[j] === ']') {
        j += 1;
      }
      let closed = false;
      while (j < pattern.length) {
        if (pattern[j] === '\\') {
          j += 2;
          continue;
        }
        if (pattern[j] === ']') {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        return false;
      }
      top.prevAltEmpty = top.currentAltEmpty;
      top.currentAltEmpty = false;
      lastAtom = 'atom';
      i = j;
      continue;
    }

    if (ch === '(') {
      if (stack.length >= MAX_REGEX_GROUP_DEPTH) {
        return false;
      }
      let bodyStart = i + 1;
      if (pattern[bodyStart] === '?') {
        const marker = pattern.slice(bodyStart, bodyStart + 3);
        if (marker === '?<=' || marker === '?<!') {
          bodyStart += 3;
        } else if (
          pattern[bodyStart + 1] === ':' ||
          pattern[bodyStart + 1] === '=' ||
          pattern[bodyStart + 1] === '!'
        ) {
          bodyStart += 2;
        } else if (pattern[bodyStart + 1] === '<') {
          const closeAngle = pattern.indexOf('>', bodyStart + 2);
          if (closeAngle < 0) {
            return false;
          }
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
      if (top.currentAltEmpty) {
        top.canMatchEmpty = true;
      }
      top.hasAlternation = true;
      top.altStart = i + 1;
      top.currentAltEmpty = true;
      top.prevAltEmpty = true;
      lastAtom = 'none';
      i += 1;
      continue;
    }

    if (ch === ')') {
      if (stack.length <= 1) {
        return false;
      }
      const frame = stack.pop()!;
      frame.alternatives.push(pattern.slice(frame.altStart, i));
      if (frame.currentAltEmpty) {
        frame.canMatchEmpty = true;
      }

      const q = parseQuantifierAt(pattern, i + 1);
      if (q.invalid) {
        return false;
      }
      if (q.matched) {
        const chained = parseQuantifierAt(pattern, q.nextPos);
        if (chained.matched) {
          return false;
        }
      }

      if (q.matched && q.repeating) {
        if (frame.hasQuantifier || frame.hasBackref || frame.canMatchEmpty) {
          return false;
        }
        if (frame.hasAlternation && hasAmbiguousAlternation(frame.alternatives)) {
          return false;
        }
      }

      const parent = stack[stack.length - 1]!;
      if (q.repeating || frame.hasQuantifier) {
        parent.hasQuantifier = true;
      }
      if (frame.hasBackref) {
        parent.hasBackref = true;
      }
      parent.prevAltEmpty = parent.currentAltEmpty;
      if (!frame.canMatchEmpty && !(q.matched && q.minZero)) {
        parent.currentAltEmpty = false;
      }
      lastAtom = q.matched ? 'quantified' : 'atom';
      i = q.nextPos;
      continue;
    }

    if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
      const q = parseQuantifierAt(pattern, i);
      if (q.invalid) {
        return false;
      }
      if (q.matched) {
        if (lastAtom === 'quantified' || lastAtom === 'none' || lastAtom === 'assertion') {
          return false;
        }
        const chained = parseQuantifierAt(pattern, q.nextPos);
        if (chained.matched) {
          return false;
        }
        if (q.repeating) {
          top.hasQuantifier = true;
        }
        if (q.minZero) {
          top.currentAltEmpty = top.prevAltEmpty;
        }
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
 * Validates, guards against ReDoS, and compiles a policy regex using a
 * bounded LRU cache (max 512 entries).
 */
export function compilePolicyRegex(pattern: string, flags = 'u'): RegExp | undefined {
  if (!isSafeRegexPattern(pattern)) {
    return undefined;
  }
  const cacheKey = `${flags}\u0000${pattern}`;
  const cached = compiledRegexCache.get(cacheKey);
  if (cached !== undefined) {
    compiledRegexCache.delete(cacheKey);
    compiledRegexCache.set(cacheKey, cached);
    return cached;
  }
  try {
    const compiled = new RegExp(pattern, flags);
    if (compiledRegexCache.size >= REGEX_CACHE_MAX_ENTRIES) {
      const oldestKey = compiledRegexCache.keys().next().value;
      if (oldestKey !== undefined) {
        compiledRegexCache.delete(oldestKey);
      }
    }
    compiledRegexCache.set(cacheKey, compiled);
    return compiled;
  } catch {
    return undefined;
  }
}

function isValidRegex(pattern: string): boolean {
  return compilePolicyRegex(pattern, 'u') !== undefined;
}

function parseSource(value: unknown): PolicyRuleSource | undefined {
  return value === 'manual' || value === 'smartflow' ? value : undefined;
}

function parseSeverity(value: unknown): PolicySeverity {
  return value === 'amber' ? 'amber' : 'red';
}

function parseCommandGuards(raw: unknown): CommandGuardRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: CommandGuardRule[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === undefined) continue;
    const id = nonEmptyString(obj['id']);
    const pattern = nonEmptyString(obj['pattern']);
    const reason = nonEmptyString(obj['reason']);
    const action = obj['action'] === 'deny' || obj['action'] === 'confirm' ? obj['action'] : undefined;
    if (id === undefined || pattern === undefined || reason === undefined || action === undefined) {
      continue;
    }
    if (!isValidRegex(pattern)) continue;
    const excludeProjects = excludeProjectList(obj['excludeProjects']);
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined;
    const assetId = nonEmptyString(obj['assetId']);
    const source = parseSource(obj['source']);
    rules.push({
      id,
      pattern,
      action,
      reason,
      ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
      ...(enabled === undefined ? {} : { enabled }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return rules;
}

function parseCommentPolicy(value: unknown): CommentPolicyConfig | undefined {
  const obj = asRecord(value);
  if (obj === undefined) return undefined;
  const rawMode = obj['mode'];
  const mode: CommentPolicyMode | undefined =
    rawMode === 'off' || rawMode === 'structured_only' ? rawMode : undefined;
  if (mode === undefined) return undefined;
  const rawScope = obj['scope'];
  const scope: CommentPolicyScope | undefined =
    rawScope === 'added_lines_only' || rawScope === 'whole_file' ? rawScope : undefined;
  const rawIssueRefPattern = nonEmptyString(obj['issueRefPattern']);
  const issueRefPattern =
    rawIssueRefPattern !== undefined && isValidRegex(rawIssueRefPattern)
      ? rawIssueRefPattern
      : undefined;
  const allowUrls = typeof obj['allowUrls'] === 'boolean' ? obj['allowUrls'] : undefined;
  const allowIssueRefs =
    typeof obj['allowIssueRefs'] === 'boolean' ? obj['allowIssueRefs'] : undefined;
  const allowLanguageDocLinks =
    typeof obj['allowLanguageDocLinks'] === 'boolean' ? obj['allowLanguageDocLinks'] : undefined;
  const allowDocstrings =
    typeof obj['allowDocstrings'] === 'boolean' ? obj['allowDocstrings'] : undefined;
  return {
    mode,
    ...(allowUrls === undefined ? {} : { allowUrls }),
    ...(allowIssueRefs === undefined ? {} : { allowIssueRefs }),
    ...(issueRefPattern === undefined ? {} : { issueRefPattern }),
    ...(allowLanguageDocLinks === undefined ? {} : { allowLanguageDocLinks }),
    ...(allowDocstrings === undefined ? {} : { allowDocstrings }),
    ...(scope === undefined ? {} : { scope }),
  };
}

function parseCodeRules(raw: unknown): CodeRedlineRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: CodeRedlineRule[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === undefined) continue;
    const id = nonEmptyString(obj['id']);
    const files = stringList(obj['files']);
    const reason = nonEmptyString(obj['reason']);
    const protectPath = obj['protectPath'] === true;
    const forbidPattern = nonEmptyString(obj['forbidPattern']);
    const forbidImportsFrom = stringList(obj['forbidImportsFrom']);
    const commentPolicy = parseCommentPolicy(obj['commentPolicy']);
    if (id === undefined || files.length === 0 || reason === undefined) continue;
    if (forbidPattern !== undefined && !isValidRegex(forbidPattern)) continue;
    if (
      !protectPath &&
      forbidPattern === undefined &&
      forbidImportsFrom.length === 0 &&
      commentPolicy === undefined
    ) {
      continue;
    }
    const exclude = stringList(obj['exclude']);
    const excludeProjects = excludeProjectList(obj['excludeProjects']);
    const ignoreCommentLines =
      typeof obj['ignoreCommentLines'] === 'boolean' ? obj['ignoreCommentLines'] : undefined;
    const fixHint = nonEmptyString(obj['fixHint']);
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined;
    const assetId = nonEmptyString(obj['assetId']);
    const source = parseSource(obj['source']);
    rules.push({
      id,
      files,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
      ...(forbidPattern === undefined ? {} : { forbidPattern }),
      ...(forbidImportsFrom.length > 0 ? { forbidImportsFrom } : {}),
      ...(commentPolicy === undefined ? {} : { commentPolicy }),
      ...(protectPath ? { protectPath: true } : {}),
      ...(ignoreCommentLines === undefined ? {} : { ignoreCommentLines }),
      severity: parseSeverity(obj['severity']),
      reason,
      ...(fixHint === undefined ? {} : { fixHint }),
      ...(enabled === undefined ? {} : { enabled }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return rules;
}

function parseDeliveryContractMode(value: unknown): DeliveryContractMode | undefined {
  return value === 'require_verify' || value === 'syntax_only' || value === 'exempt'
    ? value
    : undefined;
}

function parseDeliveryContracts(raw: unknown): DeliveryContractRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: DeliveryContractRule[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === undefined) continue;
    const id = nonEmptyString(obj['id']);
    const whenModified = stringList(obj['whenModified']);
    const mode = parseDeliveryContractMode(obj['mode']);
    const isExemptMode = mode === 'exempt' || mode === 'syntax_only';
    const requireVerify = stringList(obj['requireVerify']).filter(isValidRegex);
    const label = nonEmptyString(obj['label']) ?? (isExemptMode ? '项目契约豁免' : undefined);
    const verifyHint = isExemptMode
      ? typeof obj['verifyHint'] === 'string'
        ? obj['verifyHint'].trim()
        : ''
      : nonEmptyString(obj['verifyHint']);
    if (
      id === undefined ||
      whenModified.length === 0 ||
      (!isExemptMode && requireVerify.length === 0) ||
      label === undefined ||
      verifyHint === undefined
    ) {
      continue;
    }
    const exclude = stringList(obj['exclude']);
    const excludeProjects = excludeProjectList(obj['excludeProjects']);
    const enabled = typeof obj['enabled'] === 'boolean' ? obj['enabled'] : undefined;
    const assetId = nonEmptyString(obj['assetId']);
    const source = parseSource(obj['source']);
    rules.push({
      id,
      whenModified,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(excludeProjects.length > 0 ? { excludeProjects } : {}),
      ...(mode === undefined ? {} : { mode }),
      requireVerify,
      label,
      verifyHint,
      ...(enabled === undefined ? {} : { enabled }),
      ...(assetId === undefined ? {} : { assetId }),
      ...(source === undefined ? {} : { source }),
    });
  }
  return rules;
}

/**
 * Tolerantly parses raw JSON text into an `AgentPulsePolicy`.
 * Invalid JSON or malformed individual rules are silently skipped (fail-safe).
 */
export function parsePolicyJson(rawText: string): AgentPulsePolicy {
  try {
    const parsed: unknown = JSON.parse(rawText);
    const root = asRecord(parsed);
    if (root === undefined) {
      return EMPTY_POLICY;
    }
    return {
      version: POLICY_SCHEMA_VERSION,
      commandGuards: parseCommandGuards(root['commandGuards']),
      codeRules: parseCodeRules(root['codeRules']),
      deliveryContracts: parseDeliveryContracts(root['deliveryContracts']),
    };
  } catch {
    return EMPTY_POLICY;
  }
}

export interface MergePoliciesOptions {
  readonly allowDowngrade?: boolean;
}

function mergeRulesById<T extends { readonly id: string; readonly enabled?: boolean }>(
  base: readonly T[],
  override: readonly T[],
  isProtected: (existing: T) => boolean,
): T[] {
  const byId = new Map<string, T>();
  for (const item of base) {
    byId.set(item.id, item);
  }
  for (const item of override) {
    const existing = byId.get(item.id);
    if (existing !== undefined && isProtected(existing)) {
      continue;
    }
    byId.set(item.id, item);
  }
  return [...byId.values()].filter((item) => item.enabled !== false);
}

/**
 * Merges a base policy with an override policy by rule `id`.
 * When `allowDowngrade` is false (the default for untrusted repo rules), active `deny`
 * command guards, `red` code rules, and active delivery contracts cannot be disabled
 * or weakened by same-id overrides.
 */
export function mergePolicies(
  globalPolicy: AgentPulsePolicy | undefined,
  repoPolicy: AgentPulsePolicy | undefined,
  options?: MergePoliciesOptions,
): AgentPulsePolicy {
  const g = globalPolicy ?? EMPTY_POLICY;
  const r = repoPolicy ?? EMPTY_POLICY;
  const allowDowngrade = options?.allowDowngrade ?? false;
  return {
    version: POLICY_SCHEMA_VERSION,
    commandGuards: mergeRulesById(
      g.commandGuards,
      r.commandGuards,
      (existing) => !allowDowngrade && existing.enabled !== false && existing.action === 'deny',
    ),
    codeRules: mergeRulesById(
      g.codeRules,
      r.codeRules,
      (existing) => !allowDowngrade && existing.enabled !== false && existing.severity === 'red',
    ),
    deliveryContracts: mergeRulesById(
      g.deliveryContracts,
      r.deliveryContracts,
      (existing) => !allowDowngrade && existing.enabled !== false,
    ),
  };
}
