import type {
  ContextAblationSnapshot,
  ContextAblationVerdict,
  ContextAssetAuditItem,
  ContextAssetKind,
  ContextAssetScope,
  DeadContextReference,
  MechanicalRuleCandidate,
} from './types.js';

// ============================================================================
// Pure Layer 2 Context & Skill Ablation Evaluator
//
// Zero Node I/O, zero clocks, zero randomness, 100% deterministic.
// ============================================================================

export type ExtractedContextScriptRunner = 'npm' | 'pnpm' | 'yarn' | 'make' | 'script_file';

export interface ExtractedContextRef {
  readonly kind: 'file_path' | 'script_command';
  readonly rawText: string;
  readonly normalizedTarget: string;
  readonly line: number;
  readonly runner?: ExtractedContextScriptRunner;
}

export interface RawScannedContextAsset {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly kind: ContextAssetKind;
  readonly scope: ContextAssetScope;
  readonly hostSource: string;
  readonly content: string;
  readonly byteSize: number;
  readonly estimatedTokens: number;
  readonly alwaysInPrompt: boolean;
  readonly indexEstimatedTokens: number;
  readonly openCount30d: number;
  readonly lastOpenedAt?: number;
  readonly canArchive: boolean;
  readonly isSymlink?: boolean;
  readonly mountCount?: number;
  readonly mountedPaths?: readonly string[];
  readonly canonicalSourcePath?: string;
  readonly deadReferences?: readonly DeadContextReference[];
}

export interface RawArchivedContextAsset {
  readonly id: string;
  readonly name: string;
  readonly archivePath: string;
  readonly originalPath: string;
  readonly kind: ContextAssetKind;
  readonly scope: ContextAssetScope;
  readonly hostSource: string;
  readonly byteSize: number;
  readonly estimatedTokens: number;
  readonly indexEstimatedTokens: number;
  readonly archivedAt: number;
  readonly isSymlink?: boolean;
  readonly mountCount?: number;
  readonly mountedPaths?: readonly string[];
  readonly canonicalSourcePath?: string;
}

export interface BuildContextAblationInput {
  readonly scannedAt: number;
  readonly windowDays: number;
  readonly scannedSessionsCount: number;
  readonly assets: readonly RawScannedContextAsset[];
  readonly archivedAssets?: readonly RawArchivedContextAsset[];
}

const MAX_MECHANICAL_CANDIDATES_PER_ASSET = 6;
const MAX_LINE_EXCERPT_CHARS = 140;
const ZOMBIE_MIN_SCANNED_SESSIONS = 3;
const TOP_PROMPT_ITEMS_LIMIT = 8;

const FENCE_MARKER_RE = /^\s*(?:```|~~~)/u;
const LEADING_LIST_MARKER_RE = /^(?:[-*+]|\d+[.)])\s+/u;
const TABLE_DIVIDER_RE = /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/u;

const COMMAND_PROHIBITION_CUE_RE =
  /(?:禁止|严禁|切勿|不要|不得|勿用|\bnever\b|\bdo\s+not\s+run\b|\bdon't\s+run\b|\bmust\s+not\s+run\b|\bforbid(?:den)?\b|\bavoid\s+running\b)/iu;
const HIGH_RISK_COMMAND_RE =
  /(?:git\s+push\s+--force|git\s+push\s+-f|git\s+push|git\s+commit|git\s+reset\s+--hard|rm\s+-rf|pkill\s+-9|kill\s+-9|--no-verify|DROP\s+TABLE|chmod\s+777)/iu;

const CODE_PROHIBITION_CUE_RE =
  /(?:禁止|严禁|切勿|不要|不得|勿用|\bmust\s+not\b|\bforbid(?:den)?\b|\bnever\b|\bavoid\b|\bdo\s+not\s+use\b|\bdon't\s+use\b)/iu;
const CODE_ANTI_PATTERN_RE =
  /(?:\.blur\s*\(|\.compositingGroup\b|node:fs\b|node:child_process\b|node:net\b|@ts-ignore|@ts-nocheck|:\s*any\b|\bas\s+any\b|`any`|console\.log\b|!important\b|eslint-disable)/iu;

const DELIVERY_OBLIGATION_CUE_RE =
  /(?:修改后必须|每次改动必须|改动完成后必须|提交前必须|完成前必须|发布前必须|改动后必须|\balways\s+run\b|\bmust\s+pass\b|\bmust\s+run\b|\bbefore\s+committing\b|\bprior\s+to\s+commit\b)/iu;
const VERIFY_COMMAND_RE =
  /(?:npm\s+run\s+typecheck|npm\s+run\s+check:purity|npm\s+test|\bvitest\b|\bpytest\b|swift\s+test|check:purity|mcak\s+dev|\btsc\b|cargo\s+test|go\s+test)/iu;

function truncateExcerpt(text: string): string {
  if (text.length <= MAX_LINE_EXCERPT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_LINE_EXCERPT_CHARS - 1).trimEnd()}…`;
}

function normalizeCandidateLine(rawLine: string): string {
  const stripped = rawLine.trim().replace(LEADING_LIST_MARKER_RE, '').trim();
  return stripped.replace(/\s+/gu, ' ');
}

const INLINE_BACKTICK_RE = /`([^`\r\n]+)`/gu;
const URL_SCHEME_RE = /^(?:https?|file|mailto|wss?|ssh|ftp|conversation):\/\//iu;
const GIT_SSH_URL_RE = /^git@/iu;
const PLACEHOLDER_TOKEN_IN_REF_RE =
  /<[^>]+>|\.\.\.|…|\b(?:foo|bar|baz|example|sample|dummy|placeholder|your[_-]|my[_-]app|path\/to\/|xxx)\b/iu;
const GLOB_OR_TEMPLATE_CHAR_RE = /[*?{}[\]$]/u;
const DISALLOWED_PATH_CHAR_RE = /[\s|&;><=()"'\\]/u;
const KNOWN_ROOT_PREFIX_RE =
  /^(?:src|macos|packages|scripts|tests?|docs|extensions|config|apps|lib|cmd|internal)\//u;
const KNOWN_FILE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|swift|py|go|rs|java|kt|kts|md|mdx|json|ya?ml|toml|xml|sql|sh|bash|zsh|css|scss|html|proto|graphql|prisma|gradle)$/iu;
const TRAILING_LINE_REF_RE = /(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/u;

const NPM_RUN_RE = /^npm\s+run\s+([A-Za-z0-9:._-]+)(?:\s|$)/u;
const PNPM_CMD_RE = /^pnpm\s+(?:(run)\s+)?([A-Za-z0-9:._-]+)(?:\s|$)/u;
const YARN_CMD_RE = /^yarn\s+(?:(run)\s+)?([A-Za-z0-9:._-]+)(?:\s|$)/u;
const MAKE_CMD_RE = /^make\s+([A-Za-z0-9._-]+)(?:\s|$)/u;
const SCRIPT_FILE_CMD_RE = /^\.\/scripts\/([A-Za-z0-9._/-]+)(?:\s|$)/u;

const PACKAGE_MANAGER_BUILTINS: ReadonlySet<string> = new Set([
  'install',
  'i',
  'ci',
  'add',
  'remove',
  'rm',
  'uninstall',
  'update',
  'up',
  'upgrade',
  'exec',
  'dlx',
  'test',
  't',
  'start',
  'stop',
  'restart',
  'publish',
  'login',
  'logout',
  'init',
  'list',
  'ls',
  'outdated',
  'audit',
  'link',
  'unlink',
  'store',
  'env',
  'setup',
  'config',
  'version',
  'help',
  'patch',
  'why',
  'prune',
  'rebuild',
  'fetch',
  'deploy',
  'create',
  'workspace',
  'workspaces',
  'node',
  'set',
  'cache',
  'run',
  'info',
  'pack',
]);

function isPlaceholderOrUrlRef(raw: string): boolean {
  if (
    URL_SCHEME_RE.test(raw) ||
    GIT_SSH_URL_RE.test(raw) ||
    PLACEHOLDER_TOKEN_IN_REF_RE.test(raw) ||
    GLOB_OR_TEMPLATE_CHAR_RE.test(raw)
  ) {
    return true;
  }
  return false;
}

function classifyBacktickReference(
  rawText: string,
  line: number,
): ExtractedContextRef | undefined {
  const trimmed = rawText.trim();
  if (trimmed.length < 3 || isPlaceholderOrUrlRef(trimmed)) {
    return undefined;
  }

  // 1. Script command checks first so `./scripts/foo.sh` maps to `script_command`.
  const npmMatch = NPM_RUN_RE.exec(trimmed);
  if (npmMatch?.[1] !== undefined && !npmMatch[1].startsWith('-')) {
    return {
      kind: 'script_command',
      rawText: trimmed,
      normalizedTarget: npmMatch[1],
      line,
      runner: 'npm',
    };
  }

  const pnpmMatch = PNPM_CMD_RE.exec(trimmed);
  if (pnpmMatch?.[2] !== undefined && !pnpmMatch[2].startsWith('-')) {
    const hasRun = pnpmMatch[1] === 'run';
    if (hasRun || !PACKAGE_MANAGER_BUILTINS.has(pnpmMatch[2].toLowerCase())) {
      return {
        kind: 'script_command',
        rawText: trimmed,
        normalizedTarget: pnpmMatch[2],
        line,
        runner: 'pnpm',
      };
    }
    return undefined;
  }

  const yarnMatch = YARN_CMD_RE.exec(trimmed);
  if (yarnMatch?.[2] !== undefined && !yarnMatch[2].startsWith('-')) {
    const hasRun = yarnMatch[1] === 'run';
    if (hasRun || !PACKAGE_MANAGER_BUILTINS.has(yarnMatch[2].toLowerCase())) {
      return {
        kind: 'script_command',
        rawText: trimmed,
        normalizedTarget: yarnMatch[2],
        line,
        runner: 'yarn',
      };
    }
    return undefined;
  }

  const makeMatch = MAKE_CMD_RE.exec(trimmed);
  if (
    makeMatch?.[1] !== undefined &&
    !makeMatch[1].startsWith('-') &&
    !makeMatch[1].includes('=')
  ) {
    return {
      kind: 'script_command',
      rawText: trimmed,
      normalizedTarget: makeMatch[1],
      line,
      runner: 'make',
    };
  }

  const scriptFileMatch = SCRIPT_FILE_CMD_RE.exec(trimmed);
  if (scriptFileMatch?.[1] !== undefined) {
    const relScript = `scripts/${scriptFileMatch[1].replace(/^\/+/u, '')}`;
    return {
      kind: 'script_command',
      rawText: trimmed,
      normalizedTarget: relScript,
      line,
      runner: 'script_file',
    };
  }

  // 2. Relative file path check (must include `/` and avoid shell syntax / absolute paths).
  if (
    DISALLOWED_PATH_CHAR_RE.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/')
  ) {
    return undefined;
  }

  const strippedLineRef = trimmed.replace(TRAILING_LINE_REF_RE, '');
  const normalizedPath = strippedLineRef.replace(/^\.\//u, '');
  if (
    normalizedPath.length === 0 ||
    !normalizedPath.includes('/') ||
    normalizedPath.startsWith('..')
  ) {
    return undefined;
  }

  const hasKnownRoot = KNOWN_ROOT_PREFIX_RE.test(normalizedPath);
  const pathNoTrailingSlash = normalizedPath.replace(/\/+$/u, '');
  const hasKnownExt = KNOWN_FILE_EXT_RE.test(pathNoTrailingSlash);

  if (!hasKnownRoot && !hasKnownExt) {
    return undefined;
  }

  // Avoid bare trailing-slash paths that aren't under a known root prefix.
  if (normalizedPath.endsWith('/') && !hasKnownRoot) {
    return undefined;
  }

  return {
    kind: 'file_path',
    rawText: trimmed,
    normalizedTarget: normalizedPath,
    line,
  };
}

/**
 * Pure deterministic extractor for high-confidence backticked relative file paths
 * and script commands inside instruction/skill Markdown docs.
 * Skips fenced code blocks, URLs, globs, and placeholder examples (`<path>`, `foo/bar`, etc.).
 */
export function extractContextReferences(content: string): readonly ExtractedContextRef[] {
  if (content.trim().length === 0) {
    return [];
  }

  const lines = content.replace(/\r\n?/gu, '\n').split('\n');
  const refs: ExtractedContextRef[] = [];
  const seenKeys = new Set<string>();
  let inCodeFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    if (FENCE_MARKER_RE.test(rawLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }

    INLINE_BACKTICK_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_BACKTICK_RE.exec(rawLine)) !== null) {
      const candidate = match[1];
      if (candidate === undefined) {
        continue;
      }
      const ref = classifyBacktickReference(candidate, i + 1);
      if (ref === undefined) {
        continue;
      }
      const dedupKey = `${ref.kind}\0${ref.runner ?? ''}\0${ref.normalizedTarget}`;
      if (seenKeys.has(dedupKey)) {
        continue;
      }
      seenKeys.add(dedupKey);
      refs.push(ref);
    }
  }

  return refs;
}

/**
 * Deterministically scans markdown/instruction prose for clauses that can be
 * converted into 0-token mechanical guards (command hooks, lint/purity rules,
 * or pre-delivery verification gates). Caps at 6 deduplicated candidates.
 */
export function detectMechanicalRuleCandidates(
  content: string,
): readonly MechanicalRuleCandidate[] {
  if (content.trim().length === 0) {
    return [];
  }

  const lines = content.replace(/\r\n?/gu, '\n').split('\n');
  const candidates: MechanicalRuleCandidate[] = [];
  const seenKeys = new Set<string>();
  let inCodeFence = false;

  for (const rawLine of lines) {
    if (FENCE_MARKER_RE.test(rawLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }

    const cleaned = normalizeCandidateLine(rawLine);
    if (cleaned.length < 6 || TABLE_DIVIDER_RE.test(cleaned)) {
      continue;
    }

    let candidate: MechanicalRuleCandidate | undefined;
    if (COMMAND_PROHIBITION_CUE_RE.test(cleaned) && HIGH_RISK_COMMAND_RE.test(cleaned)) {
      candidate = {
        lineExcerpt: truncateExcerpt(cleaned),
        suggestedGuardKind: 'command_guard',
        reason: '建议转为执行前硬门禁拦截，无需在提示词中反复叮嘱',
      };
    } else if (CODE_PROHIBITION_CUE_RE.test(cleaned) && CODE_ANTI_PATTERN_RE.test(cleaned)) {
      candidate = {
        lineExcerpt: truncateExcerpt(cleaned),
        suggestedGuardKind: 'code_rule',
        reason: '建议转为 lint 或静态检查脚本，避免占用上下文',
      };
    } else if (DELIVERY_OBLIGATION_CUE_RE.test(cleaned) && VERIFY_COMMAND_RE.test(cleaned)) {
      candidate = {
        lineExcerpt: truncateExcerpt(cleaned),
        suggestedGuardKind: 'delivery_contract',
        reason: '建议转为提交前必检脚本，而非重复写入提示词',
      };
    }

    if (candidate === undefined) {
      continue;
    }

    const dedupKey = `${candidate.suggestedGuardKind}\0${candidate.lineExcerpt.toLowerCase()}`;
    if (seenKeys.has(dedupKey)) {
      continue;
    }
    seenKeys.add(dedupKey);
    candidates.push(candidate);

    if (candidates.length >= MAX_MECHANICAL_CANDIDATES_PER_ASSET) {
      break;
    }
  }

  return candidates;
}

function resolveUnarchivedVerdict(
  asset: RawScannedContextAsset,
  mechanicalCandidates: readonly MechanicalRuleCandidate[],
  scannedSessionsCount: number,
): ContextAblationVerdict {
  if (
    asset.kind === 'skill' &&
    asset.openCount30d === 0 &&
    scannedSessionsCount >= ZOMBIE_MIN_SCANNED_SESSIONS
  ) {
    return 'zombie_unused';
  }
  if (asset.kind !== 'skill' && mechanicalCandidates.length >= 2) {
    return 'mechanical_candidate';
  }
  if (asset.kind === 'skill' && asset.openCount30d === 1) {
    return 'low_usage';
  }
  return 'active';
}

function buildUnarchivedRecommendation(
  asset: RawScannedContextAsset,
  verdict: ContextAblationVerdict,
  mechanicalCandidates: readonly MechanicalRuleCandidate[],
  windowDays: number,
  scannedSessionsCount: number,
): string {
  switch (verdict) {
    case 'zombie_unused':
      if (!asset.canArchive) {
        return `近 ${windowDays} 天扫描 ${scannedSessionsCount} 个会话均未被打开，建议评估精简或停用（约 ${asset.indexEstimatedTokens} Token 索引开销）`;
      }
      if (asset.isSymlink === true) {
        const mountSuffix =
          asset.mountCount !== undefined && asset.mountCount > 1
            ? `（覆盖 ${asset.mountCount} 个宿主挂载，软链仅解除挂载并保留源目录，实体副本安全归档）`
            : '（仅解除宿主软链，保留源目录原样）';
        return `近 ${windowDays} 天扫描 ${scannedSessionsCount} 个会话均未被打开，可停用以每轮释放约 ${asset.indexEstimatedTokens} Token${mountSuffix}`;
      }
      return `近 ${windowDays} 天扫描 ${scannedSessionsCount} 个会话均未被打开，可归档停用以每轮释放约 ${asset.indexEstimatedTokens} Token 索引开销`;
    case 'mechanical_candidate':
      return `发现 ${mechanicalCandidates.length} 条可转硬门禁/必检脚本的条款，建议先落为代码检查再删减对应文字`;
    case 'low_usage':
      return `近 ${windowDays} 天仅被打开 1 次，建议观察或评估是否合并精简`;
    case 'active':
      if (mechanicalCandidates.length > 0) {
        return `近 ${windowDays} 天打开 ${asset.openCount30d} 次；另有 ${mechanicalCandidates.length} 条规则可考虑转为硬门禁`;
      }
      if (asset.kind === 'skill') {
        return `活跃使用中（近 ${windowDays} 天打开 ${asset.openCount30d} 次），继续保留`;
      }
      return `首轮常驻约 ${asset.estimatedTokens} Token，建议定期清理复述代码结构的段落`;
    case 'archived':
      return '已安全归档停用，可随时一键还原';
  }
}

const VERDICT_SORT_RANK: Readonly<Record<ContextAblationVerdict, number>> = {
  zombie_unused: 0,
  mechanical_candidate: 1,
  low_usage: 2,
  active: 3,
  archived: 4,
};

function compareAuditItems(left: ContextAssetAuditItem, right: ContextAssetAuditItem): number {
  const rankDiff = VERDICT_SORT_RANK[left.verdict] - VERDICT_SORT_RANK[right.verdict];
  if (rankDiff !== 0) {
    return rankDiff;
  }

  switch (left.verdict) {
    case 'zombie_unused': {
      const indexDiff = right.indexEstimatedTokens - left.indexEstimatedTokens;
      if (indexDiff !== 0) return indexDiff;
      const tokDiff = right.estimatedTokens - left.estimatedTokens;
      if (tokDiff !== 0) return tokDiff;
      return left.name.localeCompare(right.name);
    }
    case 'mechanical_candidate': {
      const candDiff = right.mechanicalCandidates.length - left.mechanicalCandidates.length;
      if (candDiff !== 0) return candDiff;
      const tokDiff = right.estimatedTokens - left.estimatedTokens;
      if (tokDiff !== 0) return tokDiff;
      return left.name.localeCompare(right.name);
    }
    case 'low_usage': {
      const indexDiff = right.indexEstimatedTokens - left.indexEstimatedTokens;
      if (indexDiff !== 0) return indexDiff;
      const tokDiff = right.estimatedTokens - left.estimatedTokens;
      if (tokDiff !== 0) return tokDiff;
      return left.name.localeCompare(right.name);
    }
    case 'active': {
      const tokDiff = right.estimatedTokens - left.estimatedTokens;
      if (tokDiff !== 0) return tokDiff;
      return left.name.localeCompare(right.name);
    }
    case 'archived': {
      const archivedDiff = (right.archivedAt ?? 0) - (left.archivedAt ?? 0);
      if (archivedDiff !== 0) return archivedDiff;
      return left.name.localeCompare(right.name);
    }
  }
}

function buildAblationPrompt(params: {
  readonly windowDays: number;
  readonly scannedSessionsCount: number;
  readonly totalAssets: number;
  readonly totalAlwaysInPromptTokens: number;
  readonly zombieItems: readonly ContextAssetAuditItem[];
  readonly zombieEstimatedTokens: number;
  readonly mechanicalCandidateCount: number;
  readonly deadRefCount: number;
  readonly unarchivedItems: readonly ContextAssetAuditItem[];
}): string {
  const lines: string[] = [
    '请帮我执行一次「上下文与指令文档消融重构」（只删废话与可机械化规则，保留不可替代的核心约束）：',
    '',
    '## 一、当前本机实测上下文负载',
    `- 扫描窗口：近 ${params.windowDays} 天，共统计 ${params.scannedSessionsCount} 个跨宿主会话日志`,
    `- 活跃上下文资产：${params.totalAssets} 份；每轮对话首轮常驻 Token 税：约 ${params.totalAlwaysInPromptTokens} tokens`,
    `- 检出 0 读取僵尸 Skill：${params.zombieItems.length} 个（每轮可立即释放约 ${params.zombieEstimatedTokens} tokens 索引开销）`,
    `- 检出可转为 0-Token 硬门禁/校验脚本的规则条文：${params.mechanicalCandidateCount} 条`,
    ...(params.deadRefCount > 0
      ? [`- 检出失效路径或脚本引用（死链）：${params.deadRefCount} 处`]
      : []),
    '',
    '## 二、僵尸 Skill 清单（Top 8）',
  ];

  const topZombies = params.zombieItems.slice(0, TOP_PROMPT_ITEMS_LIMIT);
  if (topZombies.length === 0) {
    lines.push('- （本次未检出 0 读取僵尸 Skill）');
  } else {
    for (const item of topZombies) {
      lines.push(
        `- \`${item.name}\`（索引约 ${item.indexEstimatedTokens} tok / 正文约 ${item.estimatedTokens} tok）：\`${item.path}\``,
      );
    }
  }

  lines.push('', '## 三、高常驻指令文档与可机械化条文摘录（Top 8）');

  const highTokenDocs = [...params.unarchivedItems]
    .filter((item) => item.alwaysInPrompt || item.mechanicalCandidates.length > 0)
    .sort((a, b) => {
      const candDiff = b.mechanicalCandidates.length - a.mechanicalCandidates.length;
      if (candDiff !== 0) return candDiff;
      return b.estimatedTokens - a.estimatedTokens;
    });

  const docLines: string[] = [];
  for (const doc of highTokenDocs.slice(0, 4)) {
    docLines.push(
      `- 文档 \`${doc.name}\`（${doc.alwaysInPrompt ? '每轮全量注入' : '索引常驻'} · 约 ${doc.estimatedTokens} tok · ${doc.mechanicalCandidates.length} 条可转硬门禁）：\`${doc.path}\``,
    );
  }

  const excerptEntries: Array<{
    readonly docName: string;
    readonly candidate: MechanicalRuleCandidate;
  }> = [];
  for (const doc of highTokenDocs) {
    for (const candidate of doc.mechanicalCandidates) {
      excerptEntries.push({ docName: doc.name, candidate });
      if (excerptEntries.length >= TOP_PROMPT_ITEMS_LIMIT) {
        break;
      }
    }
    if (excerptEntries.length >= TOP_PROMPT_ITEMS_LIMIT) {
      break;
    }
  }

  if (docLines.length === 0 && excerptEntries.length === 0) {
    lines.push('- （暂无高常驻文档或可机械化条文摘录）');
  } else {
    lines.push(...docLines);
    for (const entry of excerptEntries) {
      lines.push(
        `  - [${entry.candidate.suggestedGuardKind}] (${entry.docName}) ${entry.candidate.lineExcerpt}`,
      );
    }
  }

  lines.push(
    '',
    '## 四、请按以下三步执行消融',
    '1. **能写代码检查的先转为硬门禁，再删文档文字**：针对上述禁用命令（`command_guard`）、代码红线（`code_rule`）与提交前必检命令（`delivery_contract`），优先写成 lint 规则、PreToolUse Hook 或提交前必跑脚本，确认拦截生效后从文档删除对应自然语言条文；',
    '2. **删除复述代码结构、目录树与模型常识的废话**：清理仓库目录树抄写、已有类型说明及模型已知通用工程规范；',
    '3. **仅保留不可机械化的极简偏好（每条 ≤ 2 行）**：只保留项目特有的架构红线与无法用工具自动校验的取舍，完成后运行全量校验命令（如 `typecheck` / `test` / `check:purity`）确认零回归。',
  );

  return lines.join('\n');
}

/**
 * Builds a deterministic context & skill ablation audit snapshot from scanned
 * local context assets and archived items, including per-item verdicts, prompt
 * token tax totals, and a pre-filled @poteto-style ablation prompt.
 */
export function buildContextAblationSnapshot(
  input: BuildContextAblationInput,
): ContextAblationSnapshot {
  const unarchivedItems: ContextAssetAuditItem[] = input.assets.map((asset) => {
    const mechanicalCandidates = detectMechanicalRuleCandidates(asset.content);
    const verdict = resolveUnarchivedVerdict(
      asset,
      mechanicalCandidates,
      input.scannedSessionsCount,
    );
    const recommendation = buildUnarchivedRecommendation(
      asset,
      verdict,
      mechanicalCandidates,
      input.windowDays,
      input.scannedSessionsCount,
    );

    return {
      id: asset.id,
      name: asset.name,
      path: asset.path,
      kind: asset.kind,
      scope: asset.scope,
      hostSource: asset.hostSource,
      byteSize: asset.byteSize,
      estimatedTokens: asset.estimatedTokens,
      alwaysInPrompt: asset.alwaysInPrompt,
      indexEstimatedTokens: asset.indexEstimatedTokens,
      openCount30d: asset.openCount30d,
      ...(asset.lastOpenedAt !== undefined ? { lastOpenedAt: asset.lastOpenedAt } : {}),
      verdict,
      canArchive: asset.canArchive,
      ...(asset.isSymlink !== undefined ? { isSymlink: asset.isSymlink } : {}),
      ...(asset.mountCount !== undefined ? { mountCount: asset.mountCount } : {}),
      ...(asset.mountedPaths !== undefined && asset.mountedPaths.length > 0
        ? { mountedPaths: asset.mountedPaths }
        : {}),
      ...(asset.canonicalSourcePath !== undefined
        ? { canonicalSourcePath: asset.canonicalSourcePath }
        : {}),
      mechanicalCandidates,
      ...(asset.deadReferences !== undefined && asset.deadReferences.length > 0
        ? { deadReferences: asset.deadReferences }
        : {}),
      recommendation,
    };
  });

  const archivedItems: ContextAssetAuditItem[] = (input.archivedAssets ?? []).map((archived) => ({
    id: archived.id,
    name: archived.name,
    path: archived.archivePath,
    kind: archived.kind,
    scope: archived.scope,
    hostSource: archived.hostSource,
    byteSize: archived.byteSize,
    estimatedTokens: archived.estimatedTokens,
    alwaysInPrompt: false,
    indexEstimatedTokens: archived.indexEstimatedTokens,
    openCount30d: 0,
    verdict: 'archived',
    canArchive: false,
    archivedAt: archived.archivedAt,
    originalPath: archived.originalPath,
    ...(archived.isSymlink !== undefined ? { isSymlink: archived.isSymlink } : {}),
    ...(archived.mountCount !== undefined ? { mountCount: archived.mountCount } : {}),
    ...(archived.mountedPaths !== undefined && archived.mountedPaths.length > 0
      ? { mountedPaths: archived.mountedPaths }
      : {}),
    ...(archived.canonicalSourcePath !== undefined
      ? { canonicalSourcePath: archived.canonicalSourcePath }
      : {}),
    mechanicalCandidates: [],
    recommendation:
      archived.isSymlink === true
        ? '已安全解除宿主软链挂载（保留源目录），可随时一键还原'
        : '已安全归档停用，可随时一键还原',
  }));

  const sortedItems = [...unarchivedItems, ...archivedItems].sort(compareAuditItems);

  let totalAlwaysInPromptTokens = 0;
  let zombieCount = 0;
  let zombieEstimatedTokens = 0;
  let mechanicalCandidateCount = 0;
  let mechanicalFileCount = 0;
  let deadRefCount = 0;
  const zombieItems: ContextAssetAuditItem[] = [];

  for (const item of sortedItems) {
    if (item.verdict === 'archived') {
      continue;
    }
    totalAlwaysInPromptTokens += item.alwaysInPrompt
      ? item.estimatedTokens
      : item.indexEstimatedTokens;
    mechanicalCandidateCount += item.mechanicalCandidates.length;
    if (item.mechanicalCandidates.length > 0) {
      mechanicalFileCount += 1;
    }
    deadRefCount += item.deadReferences?.length ?? 0;
    if (item.verdict === 'zombie_unused') {
      zombieCount += 1;
      zombieEstimatedTokens += item.indexEstimatedTokens;
      zombieItems.push(item);
    }
  }

  const ablationPrompt = buildAblationPrompt({
    windowDays: input.windowDays,
    scannedSessionsCount: input.scannedSessionsCount,
    totalAssets: unarchivedItems.length,
    totalAlwaysInPromptTokens,
    zombieItems,
    zombieEstimatedTokens,
    mechanicalCandidateCount,
    deadRefCount,
    unarchivedItems,
  });

  return {
    scannedAt: input.scannedAt,
    windowDays: input.windowDays,
    scannedSessionsCount: input.scannedSessionsCount,
    totalAssets: unarchivedItems.length,
    totalAlwaysInPromptTokens,
    zombieCount,
    zombieEstimatedTokens,
    mechanicalCandidateCount,
    mechanicalFileCount,
    deadRefCount,
    archivedCount: archivedItems.length,
    items: sortedItems,
    ablationPrompt,
  };
}
