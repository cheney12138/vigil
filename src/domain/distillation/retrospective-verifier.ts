/**
 * Vigil 单项目深度复盘（Project Deep Retrospective）纯领域防幻觉校验与 Markdown 渲染器。
 *
 * 严格纯领域内核：零 Node I/O、零 adapters/app 引用、零 LLM SDK、零系统时钟。
 */

import type { AssetExportKind } from '../types.js';
import { isForbiddenBroadRegex } from './compilers.js';
import type {
  DossierCommandRecipe,
  DossierCorrectionEpisode,
  DossierDebugEpisode,
  DossierExistingGuard,
  ProjectCausalDossier,
  ProjectRetrospectiveReport,
  RetrospectiveDeliverableItem,
  RetrospectiveEvidenceRef,
  RetrospectiveItemCategory,
  ViolatedExistingRuleNote,
} from './retrospective-types.js';
import { normalizeStepCommandForMatch } from './skill-runtime-matcher.js';

export interface RawLlmRetrospectiveEvidenceRef {
  readonly episodeId?: unknown;
  readonly date?: unknown;
  readonly summary?: unknown;
}

export interface RawLlmRetrospectiveItem {
  readonly category?: unknown;
  readonly exportKind?: unknown;
  readonly title?: unknown;
  readonly problemStatement?: unknown;
  readonly rootCause?: unknown;
  readonly solutionBody?: unknown;
  readonly antiPattern?: unknown;
  readonly affectedFiles?: unknown;
  readonly impactSummary?: unknown;
  readonly confidence?: unknown;
  readonly evidenceRefs?: unknown;
  readonly skillSteps?: unknown;
  readonly skillTriggerHint?: unknown;
  readonly guardKind?: unknown;
  readonly guardAction?: unknown;
  readonly guardPattern?: unknown;
  readonly guardFiles?: unknown;
  readonly blockedExample?: unknown;
  readonly allowedExample?: unknown;
}

export interface RawLlmViolatedRuleNote {
  readonly ruleExcerpt?: unknown;
  readonly sourceFile?: unknown;
  readonly violationSummary?: unknown;
  readonly suggestion?: unknown;
}

export interface RawLlmRetrospectiveOutput {
  readonly executiveSummary?: unknown;
  readonly recurringThemes?: unknown;
  readonly items?: unknown;
  readonly violatedExistingRules?: unknown;
}

const MAX_ITEMS_PER_REPORT = 8;
const MAX_THEMES_PER_REPORT = 8;
const MAX_SKILL_STEPS = 6;
const MIN_SOLUTION_BODY_LENGTH = 20;

const VALID_CATEGORIES: ReadonlySet<RetrospectiveItemCategory> = new Set([
  'troubleshooting_playbook',
  'engineering_redline',
  'executable_skill',
  'hard_guard',
]);

const CATEGORY_TO_EXPORT_KIND: Readonly<Record<RetrospectiveItemCategory, AssetExportKind>> = {
  troubleshooting_playbook: 'l1_rule',
  engineering_redline: 'l1_rule',
  executable_skill: 'l2_skill',
  hard_guard: 'l3_hook',
};

const PERSONAL_HOME_PATH_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+(?=\/|$|[\s"'`),;:])/gu;

const HOLLOW_SLOGAN_RE =
  /(?:注意代码质量|仔细测试|认真检查|加强测试|提高代码质量|保持代码整洁|多加小心|严格把关|注意规范|遵循最佳实践|注意安全|pay\s+attention\s+to\s+code\s+quality|test\s+carefully|check\s+thoroughly|follow\s+best\s+practices|write\s+clean\s+code)/iu;

const CONCRETE_TECH_ANCHOR_RE =
  /(?:`[^`]+`|\b[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|swift|go|rs|sh|json|yml|yaml|md|sql|css)\b|(?:^|\s)\.?\/?[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+|--[a-z0-9-]+|\b(?:npm|pnpm|yarn|bun|npx|vitest|jest|pytest|tsc|swift|cargo|go|mcak|xcodebuild|node|python3?|git|bash|sh)\b|[A-Z][A-Z0-9_]{2,}=)/u;

const UNRESOLVED_PLACEHOLDER_RE =
  /<(?:STR|VER|PATH|NUM|SHA|ID|URL|ARG|FILE|DIR|BRANCH|COMMIT|HASH|ENV|TOKEN|PORT|HOST)(?::[^>]+)?>/iu;

const DANGEROUS_RM_RF_RE =
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\b/iu;

const SAFE_TMP_RM_RF_RE =
  /^rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)(?:\s+\/tmp\/[^\s;&|]+)+\s*$/iu;

const DANGEROUS_SKILL_PATTERNS: readonly RegExp[] = [
  /(?:^|\s|\/)git(?:\s+(?:-C\s+\S+|--[a-z-]+(?:=\S+)?))*\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f)\b/iu,
  /(?:^|\s|\/)git(?:\s+(?:-C\s+\S+|--[a-z-]+(?:=\S+)?))*\s+reset\b[^\n]*--hard\b/iu,
  /(?:^|\s|\/)git(?:\s+(?:-C\s+\S+|--[a-z-]+(?:=\S+)?))*\s+clean\b[^\n]*-[a-zA-Z]*f/iu,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash)\b/iu,
  /\bsudo\b/iu,
  /\bmkfs(?:\.[a-z0-9]+)?\b/iu,
  /\bdd\s+if=/iu,
  /\bchmod\s+-R\s+777\s+\/(?:\s|$)/iu,
];

const LEADING_ENV_ASSIGN_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+)+/u;

const TRIVIAL_GENERIC_STEP_EXACT_SET: ReadonlySet<string> = new Set([
  'npm test',
  'npm run test',
  'npm run build',
  'npm run lint',
  'npm run dev',
  'npm run start',
  'npm run check',
  'npm run typecheck',
  'pnpm test',
  'pnpm run test',
  'pnpm build',
  'pnpm run build',
  'pnpm lint',
  'pnpm run lint',
  'pnpm typecheck',
  'pnpm run typecheck',
  'yarn test',
  'yarn build',
  'yarn lint',
  'yarn typecheck',
  'bun test',
  'bun run test',
  'bun run build',
  'vitest',
  'vitest run',
  'npx vitest',
  'npx vitest run',
  'jest',
  'npx jest',
  'pytest',
  'go test',
  'go test ./...',
  'go build',
  'go build ./...',
  'cargo test',
  'cargo build',
  'swift test',
  'swift build',
  'tsc',
  'tsc --noemit',
  'npx tsc',
  'npx tsc --noemit',
]);

const PACKAGE_MANAGER_BINS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUNNER_BINS = new Set(['npx', 'pnpx', 'bunx']);
const INTERPRETER_OR_SHELL_BINS = new Set([
  'bash',
  'sh',
  'zsh',
  'node',
  'python',
  'python3',
  'tsx',
  'ts-node',
]);
const SUBCOMMAND_TOOL_BINS = new Set([
  'git',
  'swift',
  'cargo',
  'go',
  'mcak',
  'docker',
  'kubectl',
  'mvn',
  'mvnw',
  'gradle',
  'gradlew',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 将文本中残留的 `/Users/<username>/` 或 `/home/<username>/` 脱敏替换为 `~/`。
 */
export function redactPersonalHomePaths(text: string): string {
  return text.replace(PERSONAL_HOME_PATH_RE, '~');
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return redactPersonalHomePaths(value).trim();
}

function cleanOptionalText(value: unknown): string | undefined {
  const cleaned = cleanText(value);
  return cleaned.length > 0 ? cleaned : undefined;
}

function cleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const cleaned = cleanText(entry);
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function formatUtcDateFallback(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return 'unknown';
  }
  const iso = new Date(timestampMs).toISOString();
  return iso.slice(0, 10);
}

function fnv1aHashHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function fnv1aHashHex10(input: string): string {
  const part1 = fnv1aHashHex(input);
  const part2 = fnv1aHashHex(`\u0000${input}\u0001${input.length}`);
  return `${part1}${part2}`.slice(0, 10);
}

/**
 * 剔除卷宗生成期间临时分配的片段编号（如 `DBG-12` / `COR-03` / `CMD-01`），避免重跑编号漂移影响稳定指纹。
 */
export function stripVolatileEpisodeTokens(text: string): string {
  return text
    .replace(/\b(?:dbg|cor|cmd)-\d+\b/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}



const CATEGORY_EXECUTION_PRIORITY: Readonly<Record<RetrospectiveItemCategory, number>> = {
  hard_guard: 4,
  executable_skill: 3,
  engineering_redline: 2,
  troubleshooting_playbook: 1,
};

const MAX_MERGED_SOLUTION_BODY_LENGTH = 1200;

const UNIVERSAL_FILE_GLOBS: ReadonlySet<string> = new Set(['*', '**', '**/*', '**/*.*']);

const L1_PROJECT_FILE_OR_SYMBOL_ANCHOR_RE =
  /(?:\b[a-zA-Z0-9_.-]+\.(?:java|kt|kts|ts|tsx|js|jsx|mjs|cjs|py|swift|go|rs|sh|zsh|bash|json|yml|yaml|xml|gradle|md|sql|css|scss|html|properties|toml|lock)\b|\b(?:Dockerfile|Makefile|Jenkinsfile|Podfile|Gemfile|AGENTS\.md|CLAUDE\.md)\b|(?:^|[\s`'"])(?:\.?\/|src\/|packages\/|tests\/|apps\/|docs\/|macos\/|scripts\/)[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*|\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\b)/u;

const TECH_ANCHOR_STOPWORDS: ReadonlySet<string> = new Set([
  'java',
  'swift',
  'code',
  'rule',
  'rules',
  'guard',
  'guards',
  'error',
  'errors',
  'check',
  'checks',
  'file',
  'files',
  'test',
  'tests',
  'build',
  'command',
  'commands',
  'confirm',
  'deny',
  'allow',
  'allowed',
  'block',
  'blocked',
  'match',
  'true',
  'false',
  'null',
  'void',
  'string',
  'number',
  'exception',
  'public',
  'private',
  'protected',
  'static',
  'final',
  'class',
  'interface',
  'return',
  'import',
  'export',
  'const',
  'async',
  'await',
  'function',
  'object',
  'array',
  'value',
  'result',
  'item',
  'items',
  'with',
  'from',
  'that',
  'this',
  'into',
  'over',
  'only',
  'must',
  'when',
  'then',
  'else',
  'have',
  'been',
  'will',
  'should',
  'could',
  'would',
  'using',
  'used',
  'line',
  'lines',
  'type',
  'name',
  'data',
  'list',
  'text',
  'path',
  'step',
  'steps',
  'case',
  'mode',
]);

const MULTI_WORD_COMMAND_PHRASE_RE =
  /\b(?:git\s+(?:push|reset|rebase|merge|commit|checkout|clean|cherry-pick|pull|fetch|status|diff|branch|tag|stash)|defaults\s+(?:read|write|delete)|npm\s+run|pnpm\s+run|yarn\s+run|mvn\s+(?:test|compile|package|install|verify|clean)|docker\s+(?:build|run|compose|push)|kubectl\s+(?:apply|delete|get|exec)|cargo\s+(?:build|test|check)|swift\s+(?:build|test)|xcodebuild\s+[a-z0-9_-]+)\b/giu;

const DOTTED_SLASH_COLON_SYMBOL_RE = /\b[a-zA-Z_][a-zA-Z0-9_-]*(?:[.:/][a-zA-Z0-9_-]+)+\b/gu;
const BACKTICK_SPAN_RE = /`([^`\n]+)`/gu;
const TECH_IDENTIFIER_RE = /\b[a-zA-Z][a-zA-Z0-9_-]{3,}\b/gu;
const EPISODE_ID_TOKEN_RE = /^(?:dbg|cor|cmd)-\d+$/iu;

export function normalizeTitleForDedup(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function getGuardActionRank(action: 'deny' | 'confirm'): number {
  return action === 'deny' ? 2 : 1;
}

function compileGuardRegex(pattern: string): RegExp | undefined {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return new RegExp(trimmed);
  } catch {
    return undefined;
  }
}

function extractFileScopeExtension(globOrPath: string): string | undefined {
  const match = /(\.[a-z0-9]{1,12})$/iu.exec(globOrPath);
  return match?.[1]?.toLowerCase();
}

function extractGlobBasePrefix(globOrPath: string): string {
  return globOrPath
    .replace(/(?:\/\*\*|\*\*|\/\*|\*)+$/gu, '')
    .replace(/^\.\//u, '')
    .trim();
}

function areCodeRuleFileScopesCompatible(
  existingFiles: readonly string[] | undefined,
  candidateFiles: readonly string[] | undefined,
): boolean {
  const normExisting = (existingFiles ?? [])
    .map((f) => f.trim().toLowerCase())
    .filter((f) => f.length > 0);
  if (normExisting.length === 0) {
    return true;
  }
  if (normExisting.some((f) => UNIVERSAL_FILE_GLOBS.has(f))) {
    return true;
  }

  const normCandidate = (candidateFiles ?? [])
    .map((f) => f.trim().toLowerCase())
    .filter((f) => f.length > 0);
  if (normCandidate.length === 0) {
    return false;
  }

  for (const ef of normExisting) {
    const eExt = extractFileScopeExtension(ef);
    const ePrefix = extractGlobBasePrefix(ef);
    for (const cf of normCandidate) {
      if (ef === cf) {
        return true;
      }
      const cExt = extractFileScopeExtension(cf);
      if (eExt !== undefined && cExt !== undefined && eExt === cExt) {
        return true;
      }
      const cPrefix = extractGlobBasePrefix(cf);
      if (
        ePrefix.length > 0 &&
        cPrefix.length > 0 &&
        (ePrefix === cPrefix ||
          ePrefix.startsWith(`${cPrefix}/`) ||
          cPrefix.startsWith(`${ePrefix}/`)) &&
        (eExt === undefined || cExt === undefined || eExt === cExt)
      ) {
        return true;
      }
    }
  }

  return false;
}

function isHardGuardCoveredByExisting(
  candidate: {
    readonly guardKind: 'commandGuard' | 'codeRule';
    readonly guardAction: 'deny' | 'confirm';
    readonly guardPattern: string;
    readonly guardFiles?: readonly string[];
    readonly blockedExample?: string;
    readonly allowedExample?: string;
  },
  existingGuards: readonly DossierExistingGuard[],
): boolean {
  const candidateRank = getGuardActionRank(candidate.guardAction);
  const normCandidatePattern = candidate.guardPattern.trim();

  for (const existing of existingGuards) {
    if (existing.kind !== candidate.guardKind) {
      continue;
    }
    if (getGuardActionRank(existing.action) < candidateRank) {
      continue;
    }
    if (
      candidate.guardKind === 'codeRule' &&
      !areCodeRuleFileScopesCompatible(existing.files, candidate.guardFiles)
    ) {
      continue;
    }

    if (existing.pattern.trim() === normCandidatePattern) {
      return true;
    }

    if (candidate.blockedExample !== undefined) {
      const existingRe = compileGuardRegex(existing.pattern);
      if (existingRe !== undefined) {
        const hitsBlocked = existingRe.test(candidate.blockedExample);
        const allowsAllowed =
          candidate.allowedExample === undefined ||
          !existingRe.test(candidate.allowedExample);
        if (hitsBlocked && allowsAllowed) {
          return true;
        }
      }
    }
  }

  return false;
}

function isBareL1RuleDuplicatingGlobalCommandGuard(
  candidate: {
    readonly title: string;
    readonly problemStatement: string;
    readonly affectedFiles: readonly string[];
    readonly antiPattern?: string;
  },
  existingGuards: readonly DossierExistingGuard[],
): boolean {
  if (candidate.affectedFiles.length > 0 || candidate.antiPattern === undefined) {
    return false;
  }

  const titleAndProblem = `${candidate.title}\n${candidate.problemStatement}`;
  if (L1_PROJECT_FILE_OR_SYMBOL_ANCHOR_RE.test(titleAndProblem)) {
    return false;
  }

  for (const existing of existingGuards) {
    if (existing.scope !== 'global' || existing.kind !== 'commandGuard') {
      continue;
    }
    const existingRe = compileGuardRegex(existing.pattern);
    if (existingRe !== undefined && existingRe.test(candidate.antiPattern)) {
      return true;
    }
  }

  return false;
}

function cleanPatternForTechAnchors(pattern: string): string {
  return pattern
    .replace(/\\([./:_-])/gu, '$1')
    .replace(/\\[bBsSdDwWnrtWv]/gu, ' ')
    .replace(/[[\](){}^$*+?|]/gu, ' ');
}

function extractTechAnchors(draft: {
  readonly title: string;
  readonly antiPattern?: string;
  readonly guardPattern?: string;
}): ReadonlySet<string> {
  const anchors = new Set<string>();
  const cleanedGuard = draft.guardPattern
    ? cleanPatternForTechAnchors(draft.guardPattern)
    : '';
  const combined = `${draft.title} ${draft.antiPattern ?? ''} ${cleanedGuard}`;

  for (const match of combined.matchAll(BACKTICK_SPAN_RE)) {
    const inner = match[1]?.trim().replace(/\(\)$/u, '').replace(/\s+/gu, ' ').toLowerCase();
    if (!inner || inner.length < 3 || inner.length > 64) continue;
    if (EPISODE_ID_TOKEN_RE.test(inner) || TECH_ANCHOR_STOPWORDS.has(inner)) continue;
    const parts = inner.split(/\s+/u);
    if (parts.length <= 2) {
      anchors.add(inner);
    }
  }

  let scanText = combined.replace(/`/gu, ' ');

  scanText = scanText.replace(DOTTED_SLASH_COLON_SYMBOL_RE, (token) => {
    const lower = token.toLowerCase();
    if (!TECH_ANCHOR_STOPWORDS.has(lower)) {
      anchors.add(lower);
    }
    return ' ';
  });

  scanText = scanText.replace(MULTI_WORD_COMMAND_PHRASE_RE, (phrase) => {
    const normalized = phrase.replace(/\s+/gu, ' ').toLowerCase();
    anchors.add(normalized);
    return ' ';
  });

  for (const match of scanText.matchAll(TECH_IDENTIFIER_RE)) {
    const token = match[0].toLowerCase();
    if (EPISODE_ID_TOKEN_RE.test(token) || TECH_ANCHOR_STOPWORDS.has(token)) {
      continue;
    }
    anchors.add(token);
  }

  return anchors;
}

function extractTitleTokens(title: string): ReadonlySet<string> {
  const tokens = new Set<string>();
  const lower = title.toLowerCase();

  for (const match of lower.matchAll(/[a-z0-9._-]{2,}/gu)) {
    const tok = match[0];
    if (!TECH_ANCHOR_STOPWORDS.has(tok)) {
      tokens.add(tok);
    }
  }

  for (const match of lower.matchAll(/[\u4e00-\u9fff]+/gu)) {
    const run = match[0];
    if (run.length < 2) continue;
    for (let i = 0; i <= run.length - 2; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }

  return tokens;
}

export function computeTitleOverlapRatio(titleA: string, titleB: string): number {
  const tokensA = extractTitleTokens(titleA);
  const tokensB = extractTitleTokens(titleB);
  if (tokensA.size === 0 || tokensB.size === 0) {
    return 0;
  }

  let shared = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) {
      shared += 1;
    }
  }
  const union = tokensA.size + tokensB.size - shared;
  return union > 0 ? shared / union : 0;
}

function countSharedSetEntries(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const entry of a) {
    if (b.has(entry)) {
      shared += 1;
    }
  }
  return shared;
}

function areSameRootCauseDrafts(
  a: VerifiedDraftCandidate,
  b: VerifiedDraftCandidate,
): boolean {
  const titleA = normalizeTitleForDedup(a.title);
  const titleB = normalizeTitleForDedup(b.title);
  if (titleA.length > 0 && titleA === titleB) {
    return true;
  }

  if (
    a.category === 'hard_guard' &&
    b.category === 'hard_guard' &&
    a.guardKind === b.guardKind &&
    a.guardPattern !== undefined &&
    b.guardPattern !== undefined &&
    a.guardPattern.trim() === b.guardPattern.trim()
  ) {
    return true;
  }

  const evidenceA = new Set(a.evidenceRefs.map((r) => r.episodeId.toLowerCase()));
  const evidenceB = new Set(b.evidenceRefs.map((r) => r.episodeId.toLowerCase()));
  const sharedEvidenceCount = countSharedSetEntries(evidenceA, evidenceB);
  if (sharedEvidenceCount < 1) {
    return false;
  }

  const anchorsA = extractTechAnchors(a);
  const anchorsB = extractTechAnchors(b);
  const sharedTechAnchors = countSharedSetEntries(anchorsA, anchorsB);
  if (sharedTechAnchors >= 2) {
    return true;
  }

  const unionEvidenceCount = evidenceA.size + evidenceB.size - sharedEvidenceCount;
  const evidenceJaccard =
    unionEvidenceCount > 0 ? sharedEvidenceCount / unionEvidenceCount : 0;
  const isEvidenceSubset =
    sharedEvidenceCount === Math.min(evidenceA.size, evidenceB.size);

  if (evidenceJaccard >= 0.67 || (isEvidenceSubset && sharedEvidenceCount >= 2)) {
    const titleOverlapRatio = computeTitleOverlapRatio(a.title, b.title);
    if (sharedTechAnchors >= 1 || titleOverlapRatio >= 0.35) {
      return true;
    }
  }

  return false;
}

function mergeEvidenceRefs(
  primary: readonly RetrospectiveEvidenceRef[],
  secondary: readonly RetrospectiveEvidenceRef[],
): readonly RetrospectiveEvidenceRef[] {
  const out: RetrospectiveEvidenceRef[] = [...primary];
  const seen = new Set(primary.map((r) => r.episodeId.toLowerCase()));
  for (const ref of secondary) {
    const key = ref.episodeId.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

function mergeUniqueStrings(
  primary: readonly string[],
  secondary: readonly string[],
): readonly string[] {
  const out: string[] = [...primary];
  const seen = new Set(primary);
  for (const entry of secondary) {
    if (!seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

function normalizeForContainment(text: string): string {
  return text.replace(/\s+/gu, '').toLowerCase();
}

function mergeSolutionBodyForHardGuard(
  winnerBody: string,
  absorbedBody: string,
): string {
  const base = winnerBody.trim();
  const extra = absorbedBody.trim();
  if (extra.length === 0) {
    return base.slice(0, MAX_MERGED_SOLUTION_BODY_LENGTH);
  }

  const baseNorm = normalizeForContainment(base);
  if (baseNorm.includes(normalizeForContainment(extra))) {
    return base.slice(0, MAX_MERGED_SOLUTION_BODY_LENGTH);
  }

  const missingClauses = extra
    .split(/[。；;\n]+/u)
    .map((clause) => clause.trim())
    .filter(
      (clause) =>
        clause.length > 0 && !baseNorm.includes(normalizeForContainment(clause)),
    );

  if (missingClauses.length === 0) {
    return base.slice(0, MAX_MERGED_SOLUTION_BODY_LENGTH);
  }

  const supplement = missingClauses.join('；');
  const separator = base.includes('\n配套规范：') ? '；' : '\n配套规范：';
  const merged = `${base}${separator}${supplement}`;
  if (merged.length <= MAX_MERGED_SOLUTION_BODY_LENGTH) {
    return merged;
  }
  return `${merged.slice(0, MAX_MERGED_SOLUTION_BODY_LENGTH - 1)}…`;
}

function mergeDraftCluster(
  winner: VerifiedDraftCandidate,
  absorbed: VerifiedDraftCandidate,
): VerifiedDraftCandidate {
  const evidenceRefs = mergeEvidenceRefs(winner.evidenceRefs, absorbed.evidenceRefs);
  const affectedFiles = mergeUniqueStrings(winner.affectedFiles, absorbed.affectedFiles);
  const antiPattern = winner.antiPattern ?? absorbed.antiPattern;
  const solutionBody =
    winner.category === 'hard_guard' &&
    (absorbed.category === 'engineering_redline' ||
      absorbed.category === 'troubleshooting_playbook')
      ? mergeSolutionBodyForHardGuard(winner.solutionBody, absorbed.solutionBody)
      : winner.solutionBody;

  return {
    ...winner,
    solutionBody,
    ...(antiPattern !== undefined ? { antiPattern } : {}),
    affectedFiles,
    evidenceRefs,
  };
}

function splitShellCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let start = 0;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (quote === null) {
        quote = ch;
      } else if (quote === ch) {
        quote = null;
      }
      continue;
    }
    if (quote !== null) {
      continue;
    }

    let matchedLen = 0;
    if (command.startsWith('&&', i) || command.startsWith('||', i)) {
      matchedLen = 2;
    } else if (ch === ';') {
      matchedLen = 1;
    }
    if (matchedLen > 0) {
      const seg = command.slice(start, i).trim();
      if (seg.length > 0) {
        segments.push(seg);
      }
      i += matchedLen - 1;
      start = i + 1;
    }
  }

  const tail = command.slice(start).trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return segments;
}

function normalizeCommandForCorpus(rawCommand: string): string {
  return normalizeStepCommandForMatch(rawCommand)
    .replace(/(^|\s)\.\//gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

function stripLeadingEnvAssignments(cmd: string): string {
  return cmd.replace(LEADING_ENV_ASSIGN_RE, '').trim();
}

function extractCommandIdentity(normLowerCmd: string): {
  readonly key: string;
  readonly isProjectSpecific: boolean;
} | undefined {
  const withoutEnv = stripLeadingEnvAssignments(normLowerCmd);
  if (withoutEnv.length === 0) return undefined;

  const tokens = withoutEnv.split(/\s+/u).filter((t) => t.length > 0);
  const binRaw = tokens[0];
  if (!binRaw) return undefined;
  const slashIdx = binRaw.lastIndexOf('/');
  const bin = slashIdx >= 0 ? binRaw.slice(slashIdx + 1) : binRaw;

  if (PACKAGE_MANAGER_BINS.has(bin)) {
    const sub = tokens[1];
    if (!sub) return undefined;
    if (sub === 'run' || sub === 'run-script' || sub === 'exec' || sub === 'dlx') {
      const script = tokens[2];
      if (!script || script.startsWith('-')) return undefined;
      const isGenericScript =
        script === 'test' ||
        script === 'build' ||
        script === 'lint' ||
        script === 'dev' ||
        script === 'start' ||
        script === 'check' ||
        script === 'typecheck';
      return {
        key: `pm:${bin}:${script}`,
        isProjectSpecific: !isGenericScript,
      };
    }
    if (sub.startsWith('-')) return undefined;
    return {
      key: `pm:${bin}:${sub}`,
      isProjectSpecific: sub !== 'test' && sub !== 'build' && sub !== 'lint' && sub !== 'dev' && sub !== 'start',
    };
  }

  if (RUNNER_BINS.has(bin)) {
    const tool = tokens.slice(1).find((t) => !t.startsWith('-'));
    if (!tool) return undefined;
    return {
      key: `runner:${bin}:${tool}`,
      isProjectSpecific: tool !== 'vitest' && tool !== 'jest' && tool !== 'tsc',
    };
  }

  if (INTERPRETER_OR_SHELL_BINS.has(bin)) {
    const arg = tokens[1];
    if (!arg || arg.startsWith('-')) {
      return undefined;
    }
    const cleanScript = arg.replace(/^\.\//u, '');
    return {
      key: `script:${bin}:${cleanScript}`,
      isProjectSpecific: true,
    };
  }

  if (SUBCOMMAND_TOOL_BINS.has(bin)) {
    let idx = 1;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === '-c' && bin === 'git') {
        idx += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        idx += 1;
        continue;
      }
      return {
        key: `tool:${bin}:${tok}`,
        isProjectSpecific: bin === 'mcak',
      };
    }
    return undefined;
  }

  const isLocalScript = binRaw.includes('/');
  return {
    key: `bin:${binRaw}`,
    isProjectSpecific: isLocalScript,
  };
}

function isDangerousSkillCommand(command: string): boolean {
  if (UNRESOLVED_PLACEHOLDER_RE.test(command)) {
    return true;
  }
  if (
    DANGEROUS_RM_RF_RE.test(command) &&
    (!SAFE_TMP_RM_RF_RE.test(command) || command.includes('..'))
  ) {
    return true;
  }
  return DANGEROUS_SKILL_PATTERNS.some((re) => re.test(command));
}

interface CorpusEntry {
  readonly normFull: string;
  readonly normNoEnv: string;
  readonly identityFull?: ReturnType<typeof extractCommandIdentity>;
  readonly identityNoEnv?: ReturnType<typeof extractCommandIdentity>;
}

function buildObservedCorpusEntries(dossier: ProjectCausalDossier): readonly CorpusEntry[] {
  const rawCommands: string[] = [
    ...dossier.observedCommandCorpus,
    ...dossier.commandRecipes.map((r) => r.command),
  ];
  for (const ep of dossier.debugEpisodes) {
    if (ep.workaroundOrVerifyCommand) {
      rawCommands.push(ep.workaroundOrVerifyCommand);
    }
  }

  const entries: CorpusEntry[] = [];
  const seen = new Set<string>();

  const pushCommand = (cmd: string) => {
    const normFull = normalizeCommandForCorpus(cmd);
    if (normFull.length === 0 || seen.has(normFull)) return;
    seen.add(normFull);
    const normNoEnv = stripLeadingEnvAssignments(normFull);
    entries.push({
      normFull,
      normNoEnv,
      identityFull: extractCommandIdentity(normFull),
      identityNoEnv: extractCommandIdentity(normNoEnv),
    });
  };

  for (const raw of rawCommands) {
    const redacted = redactPersonalHomePaths(raw);
    pushCommand(redacted);
    for (const seg of splitShellCommandSegments(redacted)) {
      if (!/^cd\s+/iu.test(seg.trim())) {
        pushCommand(seg);
      }
    }
  }

  return entries;
}

function isSegmentGroundedInCorpus(
  segment: string,
  corpus: readonly CorpusEntry[],
): boolean {
  const stepNorm = normalizeCommandForCorpus(segment);
  if (stepNorm.length === 0) return false;
  if (/^cd\s+/iu.test(stepNorm)) return false;

  const stepHasEnv = LEADING_ENV_ASSIGN_RE.test(stepNorm);
  const stepIdentity = extractCommandIdentity(stepNorm);

  for (const entry of corpus) {
    // 若步骤显式带环境变量前缀，必须与带环境变量的观测命令匹配，防止编造假 ENV
    const obsNorm = stepHasEnv ? entry.normFull : entry.normNoEnv;
    const obsIdentity = stepHasEnv ? entry.identityFull : entry.identityNoEnv;

    if (stepNorm === obsNorm) {
      return true;
    }

    if (stepIdentity !== undefined && obsIdentity !== undefined && stepIdentity.key === obsIdentity.key) {
      if (obsNorm.startsWith(`${stepNorm} `) || stepNorm.startsWith(`${obsNorm} `)) {
        return true;
      }
      if (stepIdentity.isProjectSpecific) {
        return true;
      }
    }
  }

  return false;
}

const BARE_PIPE_GREP_BIN_RE = /^(?:(?:command|env)\s+)*(?:\/\S+\/)?(?:grep|egrep|rg)(?:\s|$)/u;
const CONTROL_CONDITION_PREFIX_RE = /^(?:if|elif|while|until)\b|^(?:!)\s+/u;
const SAFE_OR_FALLBACK_RE = /^\|\|\s*(?:true|:|exit\s+0|return\s+0|echo\b|printf\b)/u;

function splitTrailingCommentOutsideQuotes(line: string): {
  readonly code: string;
  readonly comment: string;
} {
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (quote === null) {
        quote = ch;
      } else if (quote === ch) {
        quote = null;
      }
      continue;
    }
    if (quote === null && ch === '#') {
      const prev = i === 0 ? ' ' : line[i - 1]!;
      if (/\s|[;|&()]/u.test(prev)) {
        return {
          code: line.slice(0, i),
          comment: line.slice(i),
        };
      }
    }
  }

  return { code: line, comment: '' };
}

function findBareGrepPipePositionsOutsideQuotes(text: string): {
  readonly hasBareGrepPipe: boolean;
  readonly hasTrailingOrFallback: boolean;
  readonly lastListBoundaryEnd: number;
} {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let parenDepth = 0;
  let hasBareGrepPipe = false;
  let hasTrailingOrFallback = false;
  let lastListBoundaryEnd = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (quote === null) {
        quote = ch;
      } else if (quote === ch) {
        quote = null;
      }
      continue;
    }
    if (quote !== null) {
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }

    if (parenDepth > 0) {
      continue;
    }

    if (text.startsWith('&&', i)) {
      hasBareGrepPipe = false;
      hasTrailingOrFallback = false;
      lastListBoundaryEnd = i + 2;
      i += 1;
      continue;
    }

    if (ch === ';') {
      hasBareGrepPipe = false;
      hasTrailingOrFallback = false;
      lastListBoundaryEnd = i + 1;
      continue;
    }

    if (text.startsWith('||', i)) {
      if (hasBareGrepPipe) {
        hasTrailingOrFallback = SAFE_OR_FALLBACK_RE.test(text.slice(i).trim());
      }
      i += 1;
      continue;
    }

    if (ch === '|') {
      const afterPipeOffset = text[i + 1] === '&' ? i + 2 : i + 1;
      const afterPipe = text.slice(afterPipeOffset).trimStart();
      if (BARE_PIPE_GREP_BIN_RE.test(afterPipe)) {
        hasBareGrepPipe = true;
        hasTrailingOrFallback = false;
      }
      if (text[i + 1] === '&') {
        i += 1;
      }
    }
  }

  return {
    hasBareGrepPipe,
    hasTrailingOrFallback,
    lastListBoundaryEnd,
  };
}

function rewriteCommandSubstitutionsForPipefailGrep(code: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let i = 0;

  while (i < code.length) {
    const ch = code[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      out += ch;
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === "'" && quote !== '"') {
      quote = quote === "'" ? null : "'";
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && quote !== "'") {
      quote = quote === '"' ? null : '"';
      out += ch;
      i += 1;
      continue;
    }

    if (quote !== "'" && ch === '$' && code[i + 1] === '(' && code[i + 2] !== '(') {
      let depth = 1;
      let innerQuote: '"' | "'" | null = null;
      let innerEscaped = false;
      let j = i + 2;
      while (j < code.length && depth > 0) {
        const innerCh = code[j]!;
        if (innerEscaped) {
          innerEscaped = false;
          j += 1;
          continue;
        }
        if (innerCh === '\\' && innerQuote !== "'") {
          innerEscaped = true;
          j += 1;
          continue;
        }
        if (innerCh === "'" && innerQuote !== '"') {
          innerQuote = innerQuote === "'" ? null : "'";
          j += 1;
          continue;
        }
        if (innerCh === '"' && innerQuote !== "'") {
          innerQuote = innerQuote === '"' ? null : '"';
          j += 1;
          continue;
        }
        if (innerQuote === null) {
          if (innerCh === '(') depth += 1;
          else if (innerCh === ')') depth -= 1;
        }
        j += 1;
      }

      if (depth === 0) {
        const innerRaw = code.slice(i + 2, j - 1);
        const rewrittenInner = sanitizeSingleLineCommandForPipefailGrep(innerRaw);
        out += `$(${rewrittenInner})`;
        i = j;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function sanitizeSingleLineCommandForPipefailGrep(rawCode: string): string {
  const codeWithSubs = rewriteCommandSubstitutionsForPipefailGrep(rawCode);
  const trimmed = codeWithSubs.trim();
  if (trimmed.length === 0) {
    return codeWithSubs;
  }

  if (
    CONTROL_CONDITION_PREFIX_RE.test(trimmed) ||
    /;\s*(?:then|do)\s*$/u.test(trimmed) ||
    /^(?:\[\[?|case|for|select|function)\b/u.test(trimmed)
  ) {
    return codeWithSubs;
  }

  const scan = findBareGrepPipePositionsOutsideQuotes(codeWithSubs);
  if (!scan.hasBareGrepPipe || scan.hasTrailingOrFallback) {
    return codeWithSubs;
  }

  const trailingWsMatch = /(\s*)$/u.exec(codeWithSubs);
  const trailingWs = trailingWsMatch?.[1] ?? '';
  const bodyWithoutTrailingWs = codeWithSubs.slice(
    0,
    codeWithSubs.length - trailingWs.length,
  );

  if (scan.lastListBoundaryEnd > 0) {
    const prefix = bodyWithoutTrailingWs.slice(0, scan.lastListBoundaryEnd);
    const pipelinePart = bodyWithoutTrailingWs.slice(scan.lastListBoundaryEnd);
    const leadingWsMatch = /^(\s*)/u.exec(pipelinePart);
    const leadingWs = leadingWsMatch?.[1] ?? '';
    const corePipeline = pipelinePart.slice(leadingWs.length);
    if (corePipeline.startsWith('{') && corePipeline.endsWith('}')) {
      return codeWithSubs;
    }
    return `${prefix}${leadingWs}{ ${corePipeline} || true; }${trailingWs}`;
  }

  return `${bodyWithoutTrailingWs} || true${trailingWs}`;
}

/**
 * 为处于 `set -euo pipefail` 上下文中的单条命令/步骤补齐裸 `| grep` / `| egrep` / `| rg` 安全退出码处理，
 * 避免 0 匹配返回 exit code 1 导致整条脚本误判失败；不破坏条件判断、引号内文本及已带 `|| true`/`|| :` 的命令。
 */
export function sanitizePipefailGrepInCommand(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return command;
  }
  const { code, comment } = splitTrailingCommentOutsideQuotes(command);
  const rewritten = sanitizeSingleLineCommandForPipefailGrep(code);
  if (comment.length === 0) {
    return rewritten;
  }
  const spacer = rewritten.length > 0 && !/\s$/u.test(rewritten) ? ' ' : '';
  return `${rewritten}${spacer}${comment}`;
}

function isPipefailSetDirective(trimmedCode: string): 'on' | 'off' | undefined {
  if (!/^set\b/u.test(trimmedCode)) return undefined;
  if (/\+o\s+pipefail\b/u.test(trimmedCode)) return 'off';
  if (/\bpipefail\b/u.test(trimmedCode)) return 'on';
  return undefined;
}

/**
 * 扫描多行 Bash 脚本：当启用 `set -euo pipefail` / `pipefail` 时，
 * 自动改写裸露的 `| grep` / `| egrep` / `| rg` 管线为安全退出形式（保留 `if` 条件、heredoc 与合法脚本）。
 */
export function sanitizePipefailGrepInScript(scriptContent: string): string {
  if (!/\bpipefail\b/u.test(scriptContent)) {
    return scriptContent;
  }

  const lines = scriptContent.split(/\r?\n/u);
  const out: string[] = [];
  let pipefailActive = false;
  let heredocDelimiter: string | undefined;
  let inLineContinuation = false;
  let continuationHasBareGrep = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;

    if (heredocDelimiter !== undefined) {
      out.push(line);
      if (line.trim() === heredocDelimiter) {
        heredocDelimiter = undefined;
      }
      continue;
    }

    const { code, comment } = splitTrailingCommentOutsideQuotes(line);
    const trimmedCode = code.trim();
    if (!inLineContinuation) {
      const directive = isPipefailSetDirective(trimmedCode);
      if (directive === 'on') {
        pipefailActive = true;
      } else if (directive === 'off') {
        pipefailActive = false;
      }
    }

    const endsWithContinuation = /(?:^|[^\\])(?:\\\\)*\\$/u.test(trimmedCode);
    const scanLine = findBareGrepPipePositionsOutsideQuotes(code);
    if (inLineContinuation && scanLine.hasBareGrepPipe && !scanLine.hasTrailingOrFallback) {
      continuationHasBareGrep = true;
    } else if (inLineContinuation && scanLine.hasTrailingOrFallback) {
      continuationHasBareGrep = false;
    }

    if (pipefailActive && !endsWithContinuation) {
      let rewrittenCode = sanitizeSingleLineCommandForPipefailGrep(code);
      if (
        continuationHasBareGrep &&
        rewrittenCode === code &&
        trimmedCode.length > 0 &&
        !SAFE_OR_FALLBACK_RE.test(trimmedCode)
      ) {
        const trailingWsMatch = /(\s*)$/u.exec(code);
        const trailingWs = trailingWsMatch?.[1] ?? '';
        const body = code.slice(0, code.length - trailingWs.length);
        rewrittenCode = `${body} || true${trailingWs}`;
      }
      if (comment.length > 0) {
        const spacer =
          rewrittenCode.length > 0 && !/\s$/u.test(rewrittenCode) ? ' ' : '';
        out.push(`${rewrittenCode}${spacer}${comment}`);
      } else {
        out.push(rewrittenCode);
      }
      continuationHasBareGrep = false;
    } else {
      if (pipefailActive && endsWithContinuation && scanLine.hasBareGrepPipe && !scanLine.hasTrailingOrFallback) {
        continuationHasBareGrep = true;
      }
      out.push(line);
    }

    inLineContinuation = endsWithContinuation;
    if (!inLineContinuation && comment.length === 0) {
      const heredocMatch = /<<-?\s*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|([A-Za-z0-9_]+))/u.exec(
        trimmedCode,
      );
      if (heredocMatch !== null) {
        heredocDelimiter = heredocMatch[1] ?? heredocMatch[2] ?? heredocMatch[3];
      }
    }
  }

  return out.join('\n');
}

function isSkillStepGroundedInCorpus(
  step: string,
  corpus: readonly CorpusEntry[],
): boolean {
  const segments = splitShellCommandSegments(step).filter(
    (s) => {
      const trimmed = s.trim();
      return (
        trimmed.length > 0 &&
        !/^cd\s+/iu.test(trimmed) &&
        !/^(?:true|:)$/u.test(trimmed)
      );
    },
  );
  if (segments.length === 0) {
    return false;
  }
  return segments.every((seg) => isSegmentGroundedInCorpus(seg, corpus));
}

function stepHasNonTrivialFlagsOrEnvOrScript(
  step: string,
  recipes: readonly DossierCommandRecipe[],
): boolean {
  const norm = normalizeCommandForCorpus(step);
  if (norm.length === 0) return false;

  if (LEADING_ENV_ASSIGN_RE.test(norm)) {
    return true;
  }

  // 检查是否命中 dossier.commandRecipes 中已标记为非平凡参数/env 的配方
  for (const recipe of recipes) {
    if (!recipe.hasNonTrivialFlagsOrEnv) continue;
    const recipeNorm = normalizeCommandForCorpus(recipe.command);
    if (
      recipeNorm === norm ||
      recipeNorm.startsWith(`${norm} `) ||
      norm.startsWith(`${recipeNorm} `)
    ) {
      return true;
    }
  }

  if (TRIVIAL_GENERIC_STEP_EXACT_SET.has(norm)) {
    return false;
  }

  const identity = extractCommandIdentity(norm);
  if (identity?.isProjectSpecific) {
    return true;
  }

  // 检查是否含有非平凡 CLI 参数或自定义路径/过滤参数
  const tokens = norm.split(/\s+/u);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--noemit' || (tok === 'run' && i <= 2)) {
      continue;
    }
    if (tok.startsWith('-')) {
      return true;
    }
    // 含有明确路径参数（如 scripts/foo.sh、tests/domain/a.test.ts）
    if (tok.includes('/') && tok !== './...') {
      return true;
    }
  }

  return false;
}

interface EvidenceRegistryEntry {
  readonly episodeId: string;
  readonly date: string;
  readonly defaultSummary: string;
  readonly kind: 'debug' | 'correction' | 'recipe';
  readonly debugEpisode?: DossierDebugEpisode;
  readonly correctionEpisode?: DossierCorrectionEpisode;
  readonly recipe?: DossierCommandRecipe;
}

function buildEvidenceRegistry(
  dossier: ProjectCausalDossier,
): ReadonlyMap<string, EvidenceRegistryEntry> {
  const map = new Map<string, EvidenceRegistryEntry>();
  const fallbackDate = formatUtcDateFallback(dossier.generatedAt);

  for (const ep of dossier.debugEpisodes) {
    const id = ep.episodeId.trim();
    if (!id) continue;
    map.set(id.toLowerCase(), {
      episodeId: id,
      date: ep.date.trim() || fallbackDate,
      defaultSummary: redactPersonalHomePaths(
        (ep.resolutionSummary || ep.symptom || ep.failingCommand || id).trim(),
      ),
      kind: 'debug',
      debugEpisode: ep,
    });
  }

  for (const ep of dossier.correctionEpisodes) {
    const id = ep.episodeId.trim();
    if (!id) continue;
    map.set(id.toLowerCase(), {
      episodeId: id,
      date: ep.date.trim() || fallbackDate,
      defaultSummary: redactPersonalHomePaths(
        (ep.userCorrection || ep.followupActionSummary || id).trim(),
      ),
      kind: 'correction',
      correctionEpisode: ep,
    });
  }

  for (const recipe of dossier.commandRecipes) {
    const id = recipe.recipeId.trim();
    if (!id) continue;
    map.set(id.toLowerCase(), {
      episodeId: id,
      date: fallbackDate,
      defaultSummary: redactPersonalHomePaths(recipe.command.trim()),
      kind: 'recipe',
      recipe,
    });
  }

  return map;
}

function resolveEvidenceRefs(
  rawRefs: unknown,
  registry: ReadonlyMap<string, EvidenceRegistryEntry>,
): {
  readonly refs: readonly RetrospectiveEvidenceRef[];
  readonly matchedEntries: readonly EvidenceRegistryEntry[];
} {
  if (!Array.isArray(rawRefs)) {
    return { refs: [], matchedEntries: [] };
  }

  const refs: RetrospectiveEvidenceRef[] = [];
  const matchedEntries: EvidenceRegistryEntry[] = [];
  const seenIds = new Set<string>();

  for (const rawRef of rawRefs) {
    if (!isRecord(rawRef)) continue;
    const rawEpisodeId = cleanText(rawRef.episodeId);
    if (!rawEpisodeId) continue;

    const entry = registry.get(rawEpisodeId.toLowerCase());
    if (!entry) continue;
    if (seenIds.has(entry.episodeId)) continue;
    seenIds.add(entry.episodeId);

    const summary = cleanText(rawRef.summary) || entry.defaultSummary;
    refs.push({
      episodeId: entry.episodeId,
      date: entry.date,
      summary,
    });
    matchedEntries.push(entry);
  }

  return { refs, matchedEntries };
}

function isHollowItem(params: {
  readonly title: string;
  readonly problemStatement: string;
  readonly rootCause: string;
  readonly solutionBody: string;
  readonly affectedFiles: readonly string[];
  readonly skillSteps?: readonly string[];
  readonly guardPattern?: string;
}): boolean {
  if (
    params.title.length === 0 ||
    params.problemStatement.length === 0 ||
    params.solutionBody.length < MIN_SOLUTION_BODY_LENGTH
  ) {
    return true;
  }

  const combined = `${params.title}\n${params.problemStatement}\n${params.rootCause}\n${params.solutionBody}`;
  const hasConcreteAnchor =
    params.affectedFiles.length > 0 ||
    (params.skillSteps !== undefined && params.skillSteps.length > 0) ||
    (params.guardPattern !== undefined && params.guardPattern.length > 0) ||
    CONCRETE_TECH_ANCHOR_RE.test(combined);

  if (HOLLOW_SLOGAN_RE.test(combined) && !hasConcreteAnchor) {
    return true;
  }

  return false;
}

function parseRawOutputInput(raw: unknown): RawLlmRetrospectiveOutput {
  if (isRecord(raw)) {
    return raw as RawLlmRetrospectiveOutput;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const fenceStripped = trimmed
      .replace(/^```(?:json)?\s*/iu, '')
      .replace(/\s*```$/u, '')
      .trim();
    try {
      const parsed: unknown = JSON.parse(fenceStripped);
      if (isRecord(parsed)) {
        return parsed as RawLlmRetrospectiveOutput;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function clampConfidence(rawConfidence: unknown): number {
  if (typeof rawConfidence !== 'number' || !Number.isFinite(rawConfidence)) {
    return 0.7;
  }
  if (rawConfidence > 1 && rawConfidence <= 100) {
    return Math.max(0, Math.min(1, rawConfidence / 100));
  }
  return Math.max(0, Math.min(1, rawConfidence));
}

function synthesizeExecutiveSummary(dossier: ProjectCausalDossier): string {
  return `${dossier.projectName} 共复盘 ${dossier.stats.sessionCount} 个会话（${dossier.stats.turnCount} 轮交互），识别出 ${dossier.debugEpisodes.length} 个排障片段与 ${dossier.correctionEpisodes.length} 次用户纠正。`;
}

function validateViolatedExistingRules(rawRules: unknown): readonly ViolatedExistingRuleNote[] {
  if (!Array.isArray(rawRules)) return [];
  const out: ViolatedExistingRuleNote[] = [];
  for (const item of rawRules) {
    if (!isRecord(item)) continue;
    const ruleExcerpt = cleanText(item.ruleExcerpt);
    const sourceFile = cleanText(item.sourceFile);
    const violationSummary = cleanText(item.violationSummary);
    const suggestion = cleanText(item.suggestion);
    if (!ruleExcerpt || !sourceFile || !violationSummary || !suggestion) {
      continue;
    }
    out.push({
      ruleExcerpt,
      sourceFile,
      violationSummary,
      suggestion,
    });
  }
  return out;
}

interface VerifiedDraftCandidate {
  readonly category: RetrospectiveItemCategory;
  readonly exportKind: AssetExportKind;
  readonly title: string;
  readonly problemStatement: string;
  readonly rootCause: string;
  readonly solutionBody: string;
  readonly antiPattern?: string;
  readonly affectedFiles: readonly string[];
  readonly impactSummary: string;
  readonly confidence: number;
  readonly evidenceRefs: readonly RetrospectiveEvidenceRef[];
  readonly skillSteps?: readonly string[];
  readonly skillTriggerHint?: string;
  readonly guardKind?: 'commandGuard' | 'codeRule';
  readonly guardAction?: 'deny' | 'confirm';
  readonly guardPattern?: string;
  readonly guardFiles?: readonly string[];
  readonly blockedExample?: string;
  readonly allowedExample?: string;
  readonly originalOrder: number;
}

/**
 * 对 LLM 产出的单项目深度复盘 JSON 进行严格防幻觉与安全自检（Layer 3 内核校验）：
 * 1. 证据锚定校验（必须至少引用 1 条真实 episodeId/recipeId，自动补全真实日期）
 * 2. 去空话校验
 * 3. category 与 exportKind 强制对齐
 * 4. executable_skill 危险命令红线 + observedCommandCorpus 零幻觉匹配 + 去水货降级
 * 5. hard_guard 宽正则守卫 + blockedExample/allowedExample 沙箱自测（失败安全降级为 engineering_redline）
 * 6. 过滤已被 dossier.existingGuards 覆盖的重复门禁与裸全局命令规则
 * 7. 个人路径脱敏（/Users/<name>/、/home/<name>/ -> ~/）
 * 8. 跨分类同根因合并去重（1 根因 = 1 交付物）、排序与上限收敛（<= 8 条）
 */
export function verifyRetrospectiveOutput(
  raw: unknown,
  dossier: ProjectCausalDossier,
  meta: {
    readonly reportId: string;
    readonly modelId: string;
    readonly generatedAt: number;
    readonly usage?: ProjectRetrospectiveReport['usage'];
  },
): ProjectRetrospectiveReport {
  const parsed = parseRawOutputInput(raw);
  const evidenceRegistry = buildEvidenceRegistry(dossier);
  const corpusEntries = buildObservedCorpusEntries(dossier);
  const existingGuards = dossier.existingGuards ?? [];

  let filteredHallucinationCount = 0;
  const acceptedDrafts: VerifiedDraftCandidate[] = [];

  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const rawItem = rawItems[i];
    if (!isRecord(rawItem)) {
      filteredHallucinationCount += 1;
      continue;
    }

    const rawCategory = cleanText(rawItem.category);
    if (!VALID_CATEGORIES.has(rawCategory as RetrospectiveItemCategory)) {
      filteredHallucinationCount += 1;
      continue;
    }
    let category = rawCategory as RetrospectiveItemCategory;

    // a. 证据锚定校验
    const { refs: evidenceRefs, matchedEntries } = resolveEvidenceRefs(
      rawItem.evidenceRefs,
      evidenceRegistry,
    );
    if (evidenceRefs.length === 0) {
      filteredHallucinationCount += 1;
      continue;
    }

    const title = cleanText(rawItem.title);
    const problemStatement = cleanText(rawItem.problemStatement);
    const rootCause = cleanText(rawItem.rootCause) || problemStatement;
    const solutionBody = cleanText(rawItem.solutionBody);
    const antiPattern = cleanOptionalText(rawItem.antiPattern);
    const affectedFiles = cleanStringArray(rawItem.affectedFiles);
    const impactSummary =
      cleanText(rawItem.impactSummary) ||
      `关联 ${evidenceRefs.length} 条历史实证（${evidenceRefs.map((r) => r.episodeId).join(', ')}）`;
    const confidence = clampConfidence(rawItem.confidence);

    let skillSteps: readonly string[] | undefined;
    let skillTriggerHint: string | undefined;
    let guardKind: 'commandGuard' | 'codeRule' | undefined;
    let guardAction: 'deny' | 'confirm' | undefined;
    let guardPattern: string | undefined;
    let guardFiles: readonly string[] | undefined;
    let blockedExample: string | undefined;
    let allowedExample: string | undefined;

    // d. executable_skill 命令零幻觉安全锁
    if (category === 'executable_skill') {
      const cleanedSteps = cleanStringArray(rawItem.skillSteps);
      if (cleanedSteps.length === 0 || cleanedSteps.length > MAX_SKILL_STEPS) {
        filteredHallucinationCount += 1;
        continue;
      }

      if (cleanedSteps.some((step) => isDangerousSkillCommand(step))) {
        filteredHallucinationCount += 1;
        continue;
      }

      if (!cleanedSteps.every((step) => isSkillStepGroundedInCorpus(step, corpusEntries))) {
        filteredHallucinationCount += 1;
        continue;
      }

      const hasWorkaroundEvidence = matchedEntries.some(
        (entry) => entry.debugEpisode?.kind === 'exec_workaround',
      );
      const isNonTrivial =
        cleanedSteps.length >= 3 ||
        hasWorkaroundEvidence ||
        cleanedSteps.some((step) =>
          stepHasNonTrivialFlagsOrEnvOrScript(step, dossier.commandRecipes),
        );

      if (!isNonTrivial) {
        // 拒绝平庸 1~2 步水货技能：若排障论述扎实则降级为 L1 排障避坑手册，否则过滤
        if (
          isHollowItem({
            title,
            problemStatement,
            rootCause,
            solutionBody,
            affectedFiles,
          })
        ) {
          filteredHallucinationCount += 1;
          continue;
        }
        category = 'troubleshooting_playbook';
      } else {
        skillSteps = cleanedSteps.map((step) => sanitizePipefailGrepInCommand(step));
        skillTriggerHint = cleanOptionalText(rawItem.skillTriggerHint);
      }
    }

    // e. hard_guard 正则与沙箱自测校验
    if (category === 'hard_guard') {
      const rawGuardKind = cleanText(rawItem.guardKind);
      const resolvedKind: 'commandGuard' | 'codeRule' =
        rawGuardKind === 'codeRule' ? 'codeRule' : 'commandGuard';
      const rawGuardAction = cleanText(rawItem.guardAction);
      const resolvedAction: 'deny' | 'confirm' =
        rawGuardAction === 'deny' ? 'deny' : 'confirm';
      const candidatePattern = cleanText(rawItem.guardPattern);
      const candidateGuardFiles = cleanStringArray(rawItem.guardFiles);
      const candidateBlocked = cleanOptionalText(rawItem.blockedExample);
      const candidateAllowed = cleanOptionalText(rawItem.allowedExample);

      let guardValid = false;
      if (candidatePattern.length > 0 && !isForbiddenBroadRegex(candidatePattern).forbidden) {
        try {
          const compiledRe = new RegExp(candidatePattern);
          const blockedOk =
            candidateBlocked === undefined || compiledRe.test(candidateBlocked);
          const allowedOk =
            candidateAllowed === undefined || !compiledRe.test(candidateAllowed);
          guardValid = blockedOk && allowedOk;
        } catch {
          guardValid = false;
        }
      }

      if (guardValid) {
        guardKind = resolvedKind;
        guardAction = resolvedAction;
        guardPattern = candidatePattern;
        if (candidateGuardFiles.length > 0) {
          guardFiles = candidateGuardFiles;
        }
        blockedExample = candidateBlocked;
        allowedExample = candidateAllowed;
      } else {
        // 沙箱自测或宽正则校验失败 -> 安全降级为 engineering_redline (l1_rule)
        category = 'engineering_redline';
      }
    }

    // b. 去空话校验
    if (
      isHollowItem({
        title,
        problemStatement,
        rootCause,
        solutionBody,
        affectedFiles,
        skillSteps,
        guardPattern,
      })
    ) {
      filteredHallucinationCount += 1;
      continue;
    }

    // c. 分类与 exportKind 强制对齐
    const exportKind = CATEGORY_TO_EXPORT_KIND[category];

    // c2. 过滤已被 dossier.existingGuards 覆盖的重复门禁（去重跳过，不计入幻觉）
    if (
      existingGuards.length > 0 &&
      category === 'hard_guard' &&
      guardKind !== undefined &&
      guardAction !== undefined &&
      guardPattern !== undefined &&
      isHardGuardCoveredByExisting(
        {
          guardKind,
          guardAction,
          guardPattern,
          guardFiles,
          blockedExample,
          allowedExample,
        },
        existingGuards,
      )
    ) {
      continue;
    }

    if (
      existingGuards.length > 0 &&
      (category === 'engineering_redline' || category === 'troubleshooting_playbook') &&
      isBareL1RuleDuplicatingGlobalCommandGuard(
        {
          title,
          problemStatement,
          affectedFiles,
          antiPattern,
        },
        existingGuards,
      )
    ) {
      continue;
    }

    acceptedDrafts.push({
      category,
      exportKind,
      title,
      problemStatement,
      rootCause,
      solutionBody,
      ...(antiPattern !== undefined ? { antiPattern } : {}),
      affectedFiles,
      impactSummary,
      confidence,
      evidenceRefs,
      ...(skillSteps !== undefined ? { skillSteps } : {}),
      ...(skillTriggerHint !== undefined ? { skillTriggerHint } : {}),
      ...(guardKind !== undefined ? { guardKind } : {}),
      ...(guardAction !== undefined ? { guardAction } : {}),
      ...(guardPattern !== undefined ? { guardPattern } : {}),
      ...(guardFiles !== undefined ? { guardFiles } : {}),
      ...(blockedExample !== undefined ? { blockedExample } : {}),
      ...(allowedExample !== undefined ? { allowedExample } : {}),
      originalOrder: i,
    });
  }

  // f. 同根因跨分类去重合并（1 根因 = 1 交付物）
  const priorityOrderedDrafts = [...acceptedDrafts].sort((a, b) => {
    const priorityDiff =
      CATEGORY_EXECUTION_PRIORITY[b.category] - CATEGORY_EXECUTION_PRIORITY[a.category];
    if (priorityDiff !== 0) {
      return priorityDiff;
    }
    if (b.confidence !== a.confidence) {
      return b.confidence - a.confidence;
    }
    if (b.evidenceRefs.length !== a.evidenceRefs.length) {
      return b.evidenceRefs.length - a.evidenceRefs.length;
    }
    return a.originalOrder - b.originalOrder;
  });

  const mergedDrafts: VerifiedDraftCandidate[] = [];
  for (const draft of priorityOrderedDrafts) {
    const titleKey = normalizeTitleForDedup(draft.title);
    if (!titleKey) {
      continue;
    }

    const matchIndex = mergedDrafts.findIndex((existing) =>
      areSameRootCauseDrafts(existing, draft),
    );
    if (matchIndex >= 0) {
      mergedDrafts[matchIndex] = mergeDraftCluster(mergedDrafts[matchIndex]!, draft);
    } else {
      mergedDrafts.push(draft);
    }
  }

  // g. 高价值排序并收敛至最多 8 条
  const sortedDrafts = [...mergedDrafts].sort((a, b) => {
    if (b.confidence !== a.confidence) {
      return b.confidence - a.confidence;
    }
    if (b.evidenceRefs.length !== a.evidenceRefs.length) {
      return b.evidenceRefs.length - a.evidenceRefs.length;
    }
    return a.originalOrder - b.originalOrder;
  });

  const dedupedDrafts = sortedDrafts.slice(0, MAX_ITEMS_PER_REPORT);

  const usedItemIds = new Set<string>();
  const items: RetrospectiveDeliverableItem[] = dedupedDrafts.map((draft) => {
    const normalizedTitle = normalizeTitleForDedup(stripVolatileEpisodeTokens(draft.title));
    const sortedFiles = [...draft.affectedFiles]
      .map((f) => stripVolatileEpisodeTokens(f).trim().toLowerCase())
      .filter((f) => f.length > 0)
      .sort()
      .join(',');

    let corePayload: string;
    if (draft.category === 'hard_guard' && draft.guardPattern !== undefined) {
      const sortedGuardFiles = [...(draft.guardFiles ?? draft.affectedFiles)]
        .map((f) => f.trim().toLowerCase())
        .filter((f) => f.length > 0)
        .sort()
        .join(',');
      corePayload = `guard:${draft.guardKind ?? 'commandGuard'}:${draft.guardPattern.trim()}:${sortedGuardFiles}`;
    } else if (draft.category === 'executable_skill' && draft.skillSteps !== undefined) {
      const normSteps = draft.skillSteps
        .map((step) => normalizeCommandForCorpus(stripVolatileEpisodeTokens(step)))
        .join('&&');
      corePayload = `skill:${normSteps}:${normalizedTitle}:${sortedFiles}`;
    } else {
      corePayload = `rule:${normalizedTitle}:${sortedFiles}`;
    }

    const hashInput = [
      dossier.projectKey.trim(),
      draft.category,
      corePayload,
    ].join('|');
    const hash10 = fnv1aHashHex10(hashInput);
    const baseItemId = `retro_${draft.category}_${hash10}`;
    let itemId = baseItemId;
    if (usedItemIds.has(itemId)) {
      let suffix = 2;
      while (usedItemIds.has(`${baseItemId}_${suffix}`)) {
        suffix += 1;
      }
      itemId = `${baseItemId}_${suffix}`;
    }
    usedItemIds.add(itemId);

    return {
      itemId,
      category: draft.category,
      exportKind: draft.exportKind,
      title: draft.title,
      problemStatement: draft.problemStatement,
      rootCause: draft.rootCause,
      solutionBody: draft.solutionBody,
      ...(draft.antiPattern !== undefined ? { antiPattern: draft.antiPattern } : {}),
      affectedFiles: draft.affectedFiles,
      impactSummary: draft.impactSummary,
      confidence: draft.confidence,
      evidenceRefs: draft.evidenceRefs,
      ...(draft.skillSteps !== undefined ? { skillSteps: draft.skillSteps } : {}),
      ...(draft.skillTriggerHint !== undefined
        ? { skillTriggerHint: draft.skillTriggerHint }
        : {}),
      ...(draft.guardKind !== undefined ? { guardKind: draft.guardKind } : {}),
      ...(draft.guardAction !== undefined ? { guardAction: draft.guardAction } : {}),
      ...(draft.guardPattern !== undefined ? { guardPattern: draft.guardPattern } : {}),
      ...(draft.guardFiles !== undefined ? { guardFiles: draft.guardFiles } : {}),
      ...(draft.blockedExample !== undefined
        ? { blockedExample: draft.blockedExample }
        : {}),
      ...(draft.allowedExample !== undefined
        ? { allowedExample: draft.allowedExample }
        : {}),
      status: 'pending',
    };
  });

  const executiveSummary =
    cleanText(parsed.executiveSummary) || synthesizeExecutiveSummary(dossier);
  const recurringThemes = cleanStringArray(parsed.recurringThemes).slice(
    0,
    MAX_THEMES_PER_REPORT,
  );
  const violatedExistingRules = validateViolatedExistingRules(
    parsed.violatedExistingRules,
  );

  return {
    reportId: meta.reportId,
    projectKey: dossier.projectKey,
    projectName: dossier.projectName,
    ...(dossier.projectCwd !== undefined ? { projectCwd: dossier.projectCwd } : {}),
    generatedAt: meta.generatedAt,
    modelId: meta.modelId,
    dossierStats: {
      sessionCount: dossier.stats.sessionCount,
      turnCount: dossier.stats.turnCount,
      debugEpisodeCount: dossier.debugEpisodes.length,
      correctionEpisodeCount: dossier.correctionEpisodes.length,
      hotspotFileCount: dossier.hotspotFiles.length,
    },
    executiveSummary,
    recurringThemes,
    items,
    violatedExistingRules,
    filteredHallucinationCount,
    ...(meta.usage !== undefined ? { usage: meta.usage } : {}),
  };
}

const CATEGORY_SECTION_ORDER: readonly {
  readonly category: RetrospectiveItemCategory;
  readonly heading: string;
}[] = [
  { category: 'troubleshooting_playbook', heading: '排障避坑手册 (L1 Playbook)' },
  { category: 'engineering_redline', heading: '工程红线与规范 (L1 Redline)' },
  { category: 'executable_skill', heading: '专属可执行技能 (L2 Skill)' },
  { category: 'hard_guard', heading: '硬拦截守卫规则 (L3 Hard Guard)' },
];

/**
 * 将校验后的项目深度复盘报告渲染为结构清晰、可直接复制/分享的 Markdown 报告。
 */
export function renderRetrospectiveMarkdown(report: ProjectRetrospectiveReport): string {
  const lines: string[] = [];
  const generatedIso =
    Number.isFinite(report.generatedAt) && report.generatedAt > 0
      ? new Date(report.generatedAt).toISOString()
      : 'unknown';

  lines.push(`# ${report.projectName} 项目深度复盘报告`);
  lines.push('');
  lines.push(`- **报告 ID**: \`${report.reportId}\``);
  if (report.projectCwd) {
    lines.push(`- **项目路径**: \`${redactPersonalHomePaths(report.projectCwd)}\``);
  }
  lines.push(`- **分析模型**: \`${report.modelId}\``);
  lines.push(`- **生成时间**: ${generatedIso}`);
  lines.push(
    `- **样本统计**: ${report.dossierStats.sessionCount} 个会话 / ${report.dossierStats.turnCount} 轮交互 / ${report.dossierStats.debugEpisodeCount} 条排障片段 / ${report.dossierStats.correctionEpisodeCount} 条纠正记录 / ${report.dossierStats.hotspotFileCount} 个热点文件`,
  );
  if (report.filteredHallucinationCount > 0) {
    lines.push(
      `- **内核防幻觉拦截**: 已自动过滤 ${report.filteredHallucinationCount} 条无实证或越界条目`,
    );
  }
  lines.push('');

  lines.push('## 执行摘要');
  lines.push('');
  lines.push(redactPersonalHomePaths(report.executiveSummary));
  lines.push('');

  if (report.recurringThemes.length > 0) {
    lines.push('## 高频痛点主题');
    lines.push('');
    for (const theme of report.recurringThemes) {
      lines.push(`- ${redactPersonalHomePaths(theme)}`);
    }
    lines.push('');
  }

  lines.push('## 复盘交付条目');
  lines.push('');
  if (report.items.length === 0) {
    lines.push('本次复盘暂无通过证据校验的沉淀条目。');
    lines.push('');
  } else {
    for (const section of CATEGORY_SECTION_ORDER) {
      const group = report.items.filter((item) => item.category === section.category);
      if (group.length === 0) continue;

      lines.push(`### ${section.heading}`);
      lines.push('');
      for (const item of group) {
        const confidencePct = Math.round(item.confidence * 100);
        lines.push(`#### ${redactPersonalHomePaths(item.title)}`);
        lines.push('');
        lines.push(
          `- **条目 ID**: \`${item.itemId}\` | **目标层级**: \`${item.exportKind}\` | **置信度**: ${confidencePct}% | **状态**: \`${item.status}\``,
        );
        lines.push(`- **问题现象**: ${redactPersonalHomePaths(item.problemStatement)}`);
        lines.push(`- **根本原因**: ${redactPersonalHomePaths(item.rootCause)}`);
        lines.push(`- **解决方案**: ${redactPersonalHomePaths(item.solutionBody)}`);
        if (item.antiPattern) {
          lines.push(`- **反例警示**: ${redactPersonalHomePaths(item.antiPattern)}`);
        }
        if (item.affectedFiles.length > 0) {
          lines.push(
            `- **关联文件**: ${item.affectedFiles.map((f) => `\`${redactPersonalHomePaths(f)}\``).join(', ')}`,
          );
        }
        lines.push(`- **预期收益**: ${redactPersonalHomePaths(item.impactSummary)}`);

        if (item.skillSteps && item.skillSteps.length > 0) {
          if (item.skillTriggerHint) {
            lines.push(
              `- **触发时机**: ${redactPersonalHomePaths(item.skillTriggerHint)}`,
            );
          }
          lines.push('- **标准步骤**:');
          item.skillSteps.forEach((step, idx) => {
            lines.push(`  ${idx + 1}. \`${redactPersonalHomePaths(step)}\``);
          });
        }

        if (item.guardPattern) {
          lines.push(
            `- **拦截配置**: \`${item.guardKind ?? 'commandGuard'}\` / \`${item.guardAction ?? 'confirm'}\` / 模式 \`${item.guardPattern}\``,
          );
          if (item.guardFiles && item.guardFiles.length > 0) {
            lines.push(
              `- **适用范围**: ${item.guardFiles.map((f) => `\`${redactPersonalHomePaths(f)}\``).join(', ')}`,
            );
          }
          if (item.blockedExample) {
            lines.push(`- **拦截样例**: \`${redactPersonalHomePaths(item.blockedExample)}\``);
          }
          if (item.allowedExample) {
            lines.push(`- **放行样例**: \`${redactPersonalHomePaths(item.allowedExample)}\``);
          }
        }

        if (item.evidenceRefs.length > 0) {
          lines.push('- **证据锚点**:');
          for (const ref of item.evidenceRefs) {
            lines.push(
              `  - \`${ref.episodeId}\` (${ref.date}): ${redactPersonalHomePaths(ref.summary)}`,
            );
          }
        }
        lines.push('');
      }
    }
  }

  if (report.violatedExistingRules.length > 0) {
    lines.push('## 已有规范破戒提醒');
    lines.push('');
    for (const rule of report.violatedExistingRules) {
      lines.push(`- **来源**: \`${redactPersonalHomePaths(rule.sourceFile)}\``);
      lines.push(`  - **原规范摘录**: ${redactPersonalHomePaths(rule.ruleExcerpt)}`);
      lines.push(`  - **破戒情况**: ${redactPersonalHomePaths(rule.violationSummary)}`);
      lines.push(`  - **改进建议**: ${redactPersonalHomePaths(rule.suggestion)}`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}
