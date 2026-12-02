import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { CommandGuardRule } from '@agentpulse/policy';
import {
  loadSmartFlowConfig,
  type SmartFlowConfig,
  type SmartFlowRulebookConfig,
} from '@smartflow/adapters';
import {
  clusterInteractionVerdicts,
  type AssetTier,
  type DistilledCluster,
  type ExportTarget,
  type InteractionCategory,
  type InteractionVerdict,
  type InteractionVerdictEvidence,
} from '@smartflow/core';
import type {
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetEvidenceSnippet,
  AssetExportKind,
  AssetTargetOption,
  AssetWriteMode,
} from '../../domain/types.js';
import type { AssetWorkbenchPort } from '../../ports/index.js';

export interface SqliteAssetWorkbenchOptions {
  readonly dbPath?: string;
  readonly homeDir?: string;
}

interface WorkspaceStats {
  readonly repoRoot: string;
  readonly projectName: string;
  readonly exists: boolean;
  readonly totalSessions: number;
  readonly spanDays: number;
  readonly isUmbrella: boolean;
  readonly isCoreWorkspace: boolean;
}

interface ResolvedProject {
  readonly projectName: string;
  readonly projectCwd?: string;
  readonly exists: boolean;
  readonly isCoreWorkspace: boolean;
}

interface RawSessionAggRow {
  readonly session_id?: unknown;
  readonly project_key?: unknown;
  readonly cwd?: unknown;
  readonly started_at?: unknown;
  readonly last_active_at?: unknown;
}

interface RawAssetRow {
  readonly fingerprint?: unknown;
  readonly status?: unknown;
}

interface RawSignalRow {
  readonly signal_id?: unknown;
  readonly signal_type?: unknown;
  readonly project_key?: unknown;
  readonly fingerprint?: unknown;
  readonly session_id?: unknown;
  readonly detected_at?: unknown;
  readonly confidence?: unknown;
  readonly payload_json?: unknown;
}

interface ParsedTrapSignalPayload {
  readonly cmdPrefix?: unknown;
  readonly act1?: {
    readonly rawCommand?: unknown;
    readonly errorSnippet?: unknown;
  };
  readonly act3?: {
    readonly rawCommand?: unknown;
  };
}

interface CorpusLine {
  readonly raw: string;
  readonly lower: string;
  readonly normalizedCjk: string;
}

interface CorpusPool {
  readonly rawText: string;
  readonly lines: readonly CorpusLine[];
}

interface RulebookFileMeta {
  readonly fileName: string;
  readonly filePath: string;
  readonly headingText: string;
  readonly indexLine: string;
  readonly bodyText: string;
}

const MAX_CANDIDATES = 80;
const MAX_PREVIEW_LINES = 12;
const MAX_CORPUS_FILE_CHARS = 8192;
const MS_PER_DAY = 86_400_000;

const SUBDIR_BASENAMES: ReadonlySet<string> = new Set([
  'dist',
  'build',
  'out',
  'target',
  'src',
  'macos',
]);

const IGNORED_SIGNAL_PROJECTS: ReadonlySet<string> = new Set([
  'workdir',
  'multica-workdir',
  'tmp',
  '~home',
  'unknown',
]);

const PROJECT_ROOT_MARKERS: readonly string[] = [
  'package.json',
  'SKILL.md',
  'AGENTS.md',
  '.agentpulse',
  'Package.swift',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
];

const SMARTFLOW_SECTION_HEADING = '## SmartFlow 沉淀规范';

const HANDLED_ASSET_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'dismissed',
  'archived',
]);

const NOISY_COMMAND_RE =
  /^(?:echo|printf|cat|ls|sleep|pwd|rm|mkdir|cp|mv|curl|git\s+(?:add|status|log|diff)|swift\s+-e|node\s+-e|python3?\s+-c|npx\s+tsx\s+-e)(?:$|\s|>)|^!\s*grep\b/i;

const NOISY_ERROR_SNIPPET_RE =
  /output was truncated|traceback \(most recent call last\)|no license field|^-e:\d+:|command aborted|interrupted by user|user rejected|cancelled by user/i;

const ABORTED_ERROR_RE =
  /command aborted|interrupted by user|user rejected|cancelled by user/i;

const ONE_OFF_ID_OR_COMMIT_RE =
  /\bcommit\s+[0-9a-f]{6,}\b|\b[A-Z]{2,10}-\d{4,}\b/i;

const ONE_OFF_TEMP_PHRASE_RE =
  /先完全\s*mock|下载卡死|未生效是因|给产品讲|待查配置|需复核实现是否合规/u;

const EXPLICIT_RULE_CUES_RE =
  /(?:禁止|严禁|不得|必须|一律|切忌|立规矩|立了?红线|重申红线)/u;

const RULE_TITLE_PREFIX_RE =
  /^(?:立(?:了)?(?:规矩|红线)|红线|规矩|纪律|重申红线)\s*[:：]\s*/u;

const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  boundary: '协作红线',
  domain_context: '项目上下文',
  human_sop: '标准流程',
  tool_routing: '工具路由',
  trap: '历史避坑',
};

const TECH_STOP_WORDS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'onto',
  'only',
  'must',
  'not',
  'are',
  'was',
  'were',
  'can',
  'will',
  'use',
  'used',
  'using',
  'true',
  'false',
  'null',
  'undefined',
  'json',
  'file',
  'files',
  'code',
  'test',
  'tests',
  'run',
  'app',
  'cli',
  'api',
  'url',
  'path',
  'dir',
  'repo',
  'all',
  'new',
  'old',
  'dev',
  'prod',
  'local',
  'data',
  'info',
  'error',
  'warn',
  'log',
  'set',
  'get',
  'add',
  'key',
  'val',
  'value',
  'name',
  'type',
  'item',
  'list',
  'line',
  'page',
  'view',
  'user',
  'task',
  'job',
  'step',
  'mode',
  'config',
  'skill',
  'agent',
  'rule',
  'rules',
  'md',
  'ts',
  'js',
  'py',
  'java',
  'swift',
]);

const CJK_PARTICLE_SPLIT_RE =
  /[的了和与或及在把被将对向从到为以给让使而但且若如则就也都还再已着过吗呢吧啊之这那该各每某其此]+/gu;

const CJK_STOP_BIGRAMS: ReadonlySet<string> = new Set([
  '禁止',
  '严禁',
  '不得',
  '不要',
  '不能',
  '不许',
  '必须',
  '一律',
  '切忌',
  '应该',
  '需要',
  '可以',
  '允许',
  '如果',
  '否则',
  '因为',
  '所以',
  '时候',
  '地方',
  '问题',
  '方面',
  '情况',
  '进行',
  '通过',
  '使用',
  '相关',
  '对应',
  '所有',
  '任何',
  '一个',
  '没有',
  '已经',
  '直接',
  '统一',
  '一定',
  '规矩',
  '红线',
  '要求',
  '避免',
  '保证',
  '确保',
  '确认',
  '只用',
  '或者',
  '以及',
  '之后',
  '之前',
  '其中',
  '其他',
  '默认',
  '用户',
  '文件',
  '代码',
  '内容',
  '展示',
  '执行',
  '设计',
  '规则',
  '处理',
  '输出',
  '方案',
  '技术',
  '本地',
  '改动',
  '修改',
  '开发',
  '工作',
  '功能',
  '信息',
  '方式',
  '环境',
  '服务',
  '页面',
  '模块',
  '配置',
  '数据',
  '接口',
  '项目',
  '仓库',
  '明确',
  '原始',
  '标准',
  '列表',
  '名称',
  '分组',
  '流程',
  '阶段',
  '检查',
  '创建',
  '继续',
  '完成',
  '开始',
  '保持',
  '职责',
  '后续',
  '当前',
  '已有',
  '最新',
  '首先',
  '一起',
  '自动',
  '手动',
  '作为',
  '根据',
  '按照',
  '基于',
  '关于',
  '针对',
]);

const ASSETS_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS assets (
  asset_id               TEXT PRIMARY KEY,
  level                  TEXT NOT NULL,
  scope                  TEXT NOT NULL,
  project_key            TEXT,
  title                  TEXT NOT NULL,
  fingerprint            TEXT NOT NULL,
  target_paths_json      TEXT NOT NULL,
  content_hash           TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'draft',
  evidence_signal_ids    TEXT NOT NULL,
  violation_count        INTEGER NOT NULL DEFAULT 0,
  last_hit_at            INTEGER,
  created_at             INTEGER NOT NULL,
  adopted_at             INTEGER
);
CREATE INDEX IF NOT EXISTS idx_assets_fp ON assets(fingerprint, status);
`;

function sha1Hex(input: string): string {
  return createHash('sha1').update(input, 'utf8').digest('hex');
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function collapseWs(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function cleanRuleTitle(rawTitle: string): string {
  const stripped = rawTitle.trim().replace(RULE_TITLE_PREFIX_RE, '').trim();
  return stripped.length > 0 ? stripped : rawTitle.trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function expandHomePath(rawPath: string, homeDir: string): string {
  const resolvedHome = resolve(homeDir);
  if (rawPath === '~') {
    return resolvedHome;
  }
  if (rawPath.startsWith('~/')) {
    return resolve(join(resolvedHome, rawPath.slice(2)));
  }
  return rawPath;
}

function globToRegExp(pattern: string, homeDir: string): RegExp {
  const resolvedHome = resolve(homeDir).replace(/\\/gu, '/').replace(/\/+$/u, '');
  let normalized = pattern.trim().replace(/\\/gu, '/');
  if (normalized === '~') {
    normalized = resolvedHome;
  } else if (normalized.startsWith('~/')) {
    normalized = `${resolvedHome}/${normalized.slice(2)}`;
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/u, '');
  }

  let hasTrailingGlobstar = false;
  if (normalized.endsWith('/**')) {
    normalized = normalized.slice(0, -3);
    hasTrailingGlobstar = true;
  }

  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    if (normalized.startsWith('**/', i)) {
      regexStr += '(?:.*/)?';
      i += 3;
    } else if (normalized.startsWith('**', i)) {
      regexStr += '.*';
      i += 2;
    } else if (normalized[i] === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (normalized[i] === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += escapeRegExp(normalized[i] ?? '');
      i += 1;
    }
  }
  if (hasTrailingGlobstar) {
    regexStr += '(?:/.*)?';
  }
  regexStr += '$';
  return new RegExp(regexStr, 'u');
}

function matchesAnyGlob(targetPath: string, patterns: readonly RegExp[]): boolean {
  const normalized = targetPath.replace(/\\/gu, '/');
  return patterns.some((re) => re.test(normalized));
}

function buildPreviewDiff(text: string): string {
  const lines = text.trim().split(/\r?\n/u);
  const sliced = lines.slice(0, MAX_PREVIEW_LINES).map((line) => `+ ${line}`);
  if (lines.length > MAX_PREVIEW_LINES) {
    sliced.push('  ...');
  }
  return sliced.join('\n');
}

function candidateScore(candidate: AssetCandidate): number {
  const sourceBonus = candidate.source === 'verdict_cluster' ? 65 : 0;
  return (
    sourceBonus +
    candidate.distinctSessionCount * 25 +
    candidate.hitCount * 12 +
    candidate.confidence * 20
  );
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

function openReadOnlyDb(dbPath: string): DatabaseSync | undefined {
  if (!existsSync(dbPath)) {
    return undefined;
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
    } catch {
      // Some read-only environments may ignore PRAGMA busy_timeout
    }
    return db;
  } catch {
    return undefined;
  }
}

function openReadWriteDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(ASSETS_TABLE_DDL);
  return db;
}

function normalizeWorkspaceRoot(cwd: string, homeDir: string): string {
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(homeDir);
  const rootDir = parse(resolvedCwd).root;
  if (resolvedCwd === resolvedHome || resolvedCwd === rootDir) {
    return resolvedCwd;
  }

  // Only fold known build/module subdirectories (dist, build, src, macos, etc.) up to their parent project root;
  // keep standalone app workspaces intact so they match live workspace tabs 1:1.
  if (SUBDIR_BASENAMES.has(basename(resolvedCwd).toLowerCase())) {
    const parent = dirname(resolvedCwd);
    if (
      parent !== resolvedCwd &&
      parent !== resolvedHome &&
      parent !== rootDir &&
      (existsSync(join(parent, '.git')) ||
        PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(parent, marker))))
    ) {
      return parent;
    }
  }
  return resolvedCwd;
}

function isNoisyCommand(rawCmd: string): boolean {
  const stripped = collapseWs(rawCmd)
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u, '')
    .trim();
  return stripped.length === 0 || NOISY_COMMAND_RE.test(stripped);
}

function extractShortErrorLine(errorSnippet: string): string {
  const lines = errorSnippet
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const meaningful =
    lines.find((line) => !/^command exited with code/i.test(line) && !/^exit code/i.test(line)) ??
    lines[0] ??
    errorSnippet;
  return clipText(collapseWs(meaningful), 140);
}

function rowToInteractionVerdict(row: Record<string, unknown>): InteractionVerdict | undefined {
  const episodeId = asNonEmptyString(row.episode_id);
  const sessionId = asNonEmptyString(row.session_id);
  const userTurnId = asNonEmptyString(row.user_turn_id);
  const canonicalTopic = asNonEmptyString(row.canonical_topic);
  const humanSummary = asNonEmptyString(row.human_summary);
  const draftContent = typeof row.draft_content === 'string' ? row.draft_content : '';
  const evidenceRaw = typeof row.evidence_json === 'string' ? row.evidence_json : '';
  if (
    episodeId === undefined ||
    sessionId === undefined ||
    userTurnId === undefined ||
    canonicalTopic === undefined ||
    humanSummary === undefined ||
    evidenceRaw.length === 0
  ) {
    return undefined;
  }

  let evidence: InteractionVerdictEvidence;
  try {
    evidence = JSON.parse(evidenceRaw) as InteractionVerdictEvidence;
  } catch {
    return undefined;
  }

  const scope = row.scope === 'global' ? 'global' : 'project';
  const rawTier = typeof row.tier === 'string' ? row.tier : '';
  const tier: AssetTier =
    rawTier === 'feature_brief' ||
    rawTier === 'repo_rule' ||
    rawTier === 'global_stage' ||
    rawTier === 'none'
      ? rawTier
      : scope === 'global'
        ? 'global_stage'
        : 'repo_rule';

  return {
    episodeId,
    sessionId,
    projectKey: asNonEmptyString(row.project_key) ?? null,
    userTurnId,
    promptVersion: asNonEmptyString(row.prompt_version) ?? 'v1',
    modelId: asNonEmptyString(row.model_id) ?? 'unknown',
    tier,
    featureKey: asNonEmptyString(row.feature_key),
    category: (asNonEmptyString(row.category) ?? 'one_off') as InteractionCategory,
    scope,
    canonicalTopic,
    humanSummary,
    exportTarget: (asNonEmptyString(row.export_target) ?? 'NONE') as ExportTarget,
    draftContent,
    confidence: asFiniteNumber(row.confidence) ?? 0,
    evidence,
    createdAt: asFiniteNumber(row.created_at) ?? 0,
  };
}

function appendToAgentsMarkdown(existing: string, appendBlock: string): string {
  const headingMatch = /^## SmartFlow 沉淀规范[ \t]*$/mu.exec(existing);
  if (headingMatch === null) {
    const base = existing.replace(/\s+$/u, '');
    if (base.length === 0) {
      return `# AGENTS.md\n\n${SMARTFLOW_SECTION_HEADING}\n\n${appendBlock}\n`;
    }
    return `${base}\n\n${SMARTFLOW_SECTION_HEADING}\n\n${appendBlock}\n`;
  }

  const headingEnd = headingMatch.index + headingMatch[0].length;
  const rest = existing.slice(headingEnd);
  const nextHeadingMatch = /\r?\n##\s+/u.exec(rest);
  if (nextHeadingMatch === null) {
    const trimmed = existing.replace(/\s+$/u, '');
    return `${trimmed}\n\n${appendBlock}\n`;
  }

  const sectionBody = rest.slice(0, nextHeadingMatch.index).replace(/\s+$/u, '');
  const afterSection = rest.slice(nextHeadingMatch.index);
  const prefix = existing.slice(0, headingEnd);
  return `${prefix}${sectionBody}\n\n${appendBlock}\n${afterSection.replace(/^\r?\n/u, '\n')}`;
}

function normalizeCjkSynonyms(text: string): string {
  return text
    .replace(/双参/gu, '两参')
    .replace(/单元测试/gu, '单测')
    .replace(/严禁/gu, '禁止')
    .replace(/不许|不得|切忌/gu, '禁止');
}

function extractTechTokens(text: string): string[] {
  const matches = text.match(/\$?[A-Za-z][A-Za-z0-9_.-]{1,}/gu) ?? [];
  const tokens = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,-]+$/u, '').toLowerCase();
    if (cleaned.length < 3 || TECH_STOP_WORDS.has(cleaned)) {
      continue;
    }
    tokens.add(cleaned);
    if (cleaned.includes('.')) {
      for (const part of cleaned.split('.')) {
        if (part.length >= 4 && !TECH_STOP_WORDS.has(part)) {
          tokens.add(part);
        }
      }
    }
  }
  return [...tokens];
}

function extractCjkBigrams(text: string): string[] {
  const normalized = normalizeCjkSynonyms(text);
  const bigrams = new Set<string>();
  for (const segment of normalized.split(CJK_PARTICLE_SPLIT_RE)) {
    const runs = segment.match(/[\u4e00-\u9fff]{2,}/gu) ?? [];
    for (const run of runs) {
      for (let i = 0; i <= run.length - 2; i += 1) {
        const bg = run.slice(i, i + 2);
        if (!CJK_STOP_BIGRAMS.has(bg)) {
          bigrams.add(bg);
        }
      }
    }
  }
  return [...bigrams];
}

function lineContainsTechToken(lineLower: string, token: string): boolean {
  const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(token)}(?![a-z0-9_])`, 'u');
  return re.test(lineLower);
}

function isCompoundTechToken(token: string): boolean {
  return token.includes('.') || token.includes('_') || token.includes('$') || token.includes('-');
}

function countNonOverlappingBigramMatches(
  lineNormalizedCjk: string,
  bigrams: readonly string[],
): number {
  const ranges: Array<readonly [number, number]> = [];
  for (const bg of bigrams) {
    let from = 0;
    while (from < lineNormalizedCjk.length) {
      const idx = lineNormalizedCjk.indexOf(bg, from);
      if (idx === -1) {
        break;
      }
      const overlaps = ranges.some(([s, e]) => idx < e && idx + 2 > s);
      if (!overlaps) {
        ranges.push([idx, idx + 2]);
        break;
      }
      from = idx + 1;
    }
  }
  return ranges.length;
}

function extractCorpusBulletLines(content: string): CorpusLine[] {
  const lines: CorpusLine[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const isRuleLine =
      /^(?:[-*+]|\d+\.)\s+/u.test(trimmed) ||
      /^\*\*/u.test(trimmed) ||
      /^\|/u.test(trimmed) ||
      /"(?:reason|pattern)"\s*:/u.test(trimmed);
    if (!isRuleLine) {
      continue;
    }
    lines.push({
      raw: trimmed,
      lower: trimmed.toLowerCase(),
      normalizedCjk: normalizeCjkSynonyms(trimmed),
    });
  }
  return lines;
}

function collectMarkdownFilesRecursive(dirPath: string, out: string[]): void {
  if (!existsSync(dirPath)) {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(dirPath).sort();
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith('.')) {
      continue;
    }
    const full = join(dirPath, entry);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        collectMarkdownFilesRecursive(full, out);
      } else if (st.isFile() && entry.endsWith('.md')) {
        out.push(full);
      }
    } catch {
      // Ignore unreadable entries
    }
  }
}

function isOneOffTaskCluster(cluster: DistilledCluster): boolean {
  if (cluster.distinctSessionCount >= 2) {
    return false;
  }
  const combined = `${cluster.humanSummary}\n${cluster.draftContent}`;
  return ONE_OFF_ID_OR_COMMIT_RE.test(combined) || ONE_OFF_TEMP_PHRASE_RE.test(combined);
}

function passesRecurrenceOrInvariantGate(cluster: DistilledCluster): boolean {
  if (cluster.distinctSessionCount >= 2) {
    return true;
  }
  if (cluster.hitCount >= 2 && cluster.avgConfidence >= 0.78) {
    return true;
  }
  if (
    cluster.avgConfidence >= 0.85 &&
    cluster.category === 'boundary' &&
    EXPLICIT_RULE_CUES_RE.test(`${cluster.humanSummary}\n${cluster.draftContent}`)
  ) {
    return true;
  }
  return false;
}

function detectGitGuardPattern(text: string): string | undefined {
  const hasProhibitionOrConfirmCue =
    /(?:禁止|严禁|不得|不要|未经|确认|拦截|切忌|勿|forbidden|never|must not|confirm)/iu.test(
      text,
    );
  if (!hasProhibitionOrConfirmCue) {
    return undefined;
  }

  if (/\bgit\s+reset\s+--hard\b/iu.test(text)) {
    return '\\bgit\\s+reset\\s+--hard\\b';
  }
  if (/(?:\bgit\s+push\s+(?:--force|-f|--force-with-lease)\b|强推)/iu.test(text)) {
    return '\\bgit\\s+push\\s+(?:--force|-f|--force-with-lease)\\b';
  }

  const guardsCommit =
    /(?:\bgit\s+commit\b|(?:禁止|严禁|不得|不要|未经)[^。\n]{0,24}\bcommit\b)/iu.test(text);
  const guardsPush =
    /(?:\bgit\s+push\b|(?:禁止|严禁|不得|不要|未经)[^。\n]{0,24}\bpush\b)/iu.test(text);

  if (guardsCommit && guardsPush) {
    return '\\bgit\\s+(?:commit|push)\\b';
  }
  if (guardsCommit) {
    return '\\bgit\\s+commit\\b';
  }
  if (guardsPush) {
    return '\\bgit\\s+push\\b';
  }
  return undefined;
}

function scoreRulebookFile(
  fileMeta: RulebookFileMeta,
  queryTechTokens: readonly string[],
  queryCjkBigrams: readonly string[],
): number {
  const highSignalText = `${basename(fileMeta.fileName, '.md')} ${fileMeta.headingText} ${fileMeta.indexLine}`;
  const highSignalLower = highSignalText.toLowerCase();
  const highSignalCjk = normalizeCjkSynonyms(highSignalText);
  const bodyLower = fileMeta.bodyText.toLowerCase();
  const bodyCjk = normalizeCjkSynonyms(fileMeta.bodyText);

  let score = 0;
  for (const tok of queryTechTokens) {
    if (lineContainsTechToken(highSignalLower, tok)) {
      score += 8;
    } else if (lineContainsTechToken(bodyLower, tok)) {
      score += 3;
    }
  }

  for (const bg of queryCjkBigrams) {
    if (highSignalCjk.includes(bg)) {
      score += 5;
    } else if (bodyCjk.includes(bg)) {
      score += 1;
    }
  }
  return score;
}

export class SqliteAssetWorkbenchAdapter implements AssetWorkbenchPort {
  private readonly dbPath: string;
  private readonly homeDir: string;
  private readonly configPath?: string;

  constructor(options?: SqliteAssetWorkbenchOptions) {
    this.homeDir = options?.homeDir ?? homedir();
    this.dbPath = options?.dbPath ?? join(this.homeDir, '.smartflow', 'trace.db');
    this.configPath =
      options?.homeDir !== undefined
        ? join(this.homeDir, '.smartflow', 'config.json')
        : undefined;
  }

  listCandidates(): readonly AssetCandidate[] {
    const db = openReadOnlyDb(this.dbPath);
    if (db === undefined) {
      return [];
    }

    try {
      const config = loadSmartFlowConfig(this.configPath);
      const projectMap = this.loadProjectMap(db, config);
      const handledFingerprints = this.loadHandledFingerprints(db);
      const fileCache = new Map<string, string | null>();
      const globalCorpus = this.buildGlobalCorpus(fileCache);
      const projectCorpusCache = new Map<string, CorpusPool>();
      const candidates: AssetCandidate[] = [];

      candidates.push(
        ...this.buildVerdictCandidates(
          db,
          config,
          projectMap,
          handledFingerprints,
          fileCache,
          globalCorpus,
          projectCorpusCache,
        ),
      );
      candidates.push(
        ...this.buildSignalCandidates(
          db,
          config,
          projectMap,
          handledFingerprints,
          fileCache,
          projectCorpusCache,
        ),
      );

      return this.rankAndCapCandidates(candidates);
    } catch {
      return [];
    } finally {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  applyDecision(decision: AssetDecisionRequest): AssetDecisionResult {
    const candidate = this.listCandidates().find(
      (item) => item.id === decision.candidateId,
    );
    if (candidate === undefined) {
      return {
        candidateId: decision.candidateId,
        action: decision.action,
        ok: false,
        message: '该候选已处理或不存在',
      };
    }

    if (decision.action === 'dismiss') {
      return this.applyDismiss(candidate);
    }
    return this.applyPromote(candidate, decision.targetOptionId);
  }

  private applyDismiss(candidate: AssetCandidate): AssetDecisionResult {
    if (!existsSync(this.dbPath)) {
      return {
        candidateId: candidate.id,
        action: 'dismiss',
        ok: false,
        message: 'SmartFlow 数据库不存在',
      };
    }
    let db: DatabaseSync | undefined;
    try {
      db = openReadWriteDb(this.dbPath);
      const now = Date.now();
      this.upsertAssetRow(db, candidate, 'dismissed', now, undefined);
      return {
        candidateId: candidate.id,
        action: 'dismiss',
        ok: true,
        message: '已忽略该条经验，后续不再提示',
      };
    } catch (error) {
      return {
        candidateId: candidate.id,
        action: 'dismiss',
        ok: false,
        message: `忽略失败：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      if (db !== undefined) {
        try {
          db.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  private resolveSelectedTarget(
    candidate: AssetCandidate,
    targetOptionId?: string,
  ): AssetTargetOption {
    const options = candidate.targetOptions ?? [];
    if (targetOptionId !== undefined) {
      const matched = options.find((opt) => opt.id === targetOptionId);
      if (matched !== undefined) {
        return matched;
      }
    }
    if (options[0] !== undefined) {
      return options[0];
    }
    return {
      id: candidate.scope === 'global' ? 'global:agents' : 'repo:agents',
      label: candidate.displayTargetPath,
      exportKind: candidate.exportKind,
      targetPath: candidate.targetPath,
      displayTargetPath: candidate.displayTargetPath,
      writeMode: candidate.writeMode,
      draftContent: candidate.draftContent,
      previewDiff: candidate.previewDiff,
      canWrite: candidate.canWrite,
    };
  }

  private applyPromote(
    candidate: AssetCandidate,
    targetOptionId?: string,
  ): AssetDecisionResult {
    const option = this.resolveSelectedTarget(candidate, targetOptionId);
    if (!option.canWrite) {
      return {
        candidateId: candidate.id,
        action: 'promote',
        ok: false,
        message: '目标仓库目录不在本机，请使用复制草案',
      };
    }

    try {
      mkdirSync(dirname(option.targetPath), { recursive: true });
      if (option.exportKind === 'l3_hook') {
        this.writeCommandGuardPolicy(option.targetPath, option.draftContent, candidate.id);
      } else if (option.id.startsWith('rulebook:')) {
        this.appendToRulebookMarkdown(option.targetPath, option.draftContent, candidate.id);
      } else if (option.writeMode === 'create') {
        const content = option.draftContent.endsWith('\n')
          ? option.draftContent
          : `${option.draftContent}\n`;
        writeFileSync(option.targetPath, content, 'utf8');
      } else {
        const appendBlock = option.draftContent.trim();
        const marker = `smartflow-asset: ${candidate.id}`;
        if (!existsSync(option.targetPath)) {
          writeFileSync(
            option.targetPath,
            `# AGENTS.md\n\n${SMARTFLOW_SECTION_HEADING}\n\n${appendBlock}\n`,
            'utf8',
          );
        } else {
          const existing = readFileSync(option.targetPath, 'utf8');
          if (!existing.includes(marker)) {
            const updated = appendToAgentsMarkdown(existing, appendBlock);
            writeFileSync(option.targetPath, updated, 'utf8');
          }
        }
      }
    } catch (error) {
      return {
        candidateId: candidate.id,
        action: 'promote',
        ok: false,
        message: `写入目标文件失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (!existsSync(this.dbPath)) {
      return {
        candidateId: candidate.id,
        action: 'promote',
        ok: true,
        targetPath: option.targetPath,
        message: `已沉淀至 ${option.displayTargetPath} ✓`,
      };
    }

    let db: DatabaseSync | undefined;
    try {
      db = openReadWriteDb(this.dbPath);
      const now = Date.now();
      this.upsertAssetRow(db, candidate, 'active', now, now, option);
    } catch (error) {
      return {
        candidateId: candidate.id,
        action: 'promote',
        ok: false,
        targetPath: option.targetPath,
        message: `文件已写入，但台账更新失败：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      if (db !== undefined) {
        try {
          db.close();
        } catch {
          // Ignore close errors
        }
      }
    }

    return {
      candidateId: candidate.id,
      action: 'promote',
      ok: true,
      targetPath: option.targetPath,
      message: `已沉淀至 ${option.displayTargetPath} ✓`,
    };
  }

  private writeCommandGuardPolicy(
    targetPath: string,
    draftContent: string,
    candidateId: string,
  ): void {
    const parsedGuard = JSON.parse(draftContent) as CommandGuardRule;
    const guardAssetId = parsedGuard.assetId ?? candidateId;

    let policy: {
      version: number;
      commandGuards: CommandGuardRule[];
      codeRules: unknown[];
      deliveryContracts: unknown[];
    } = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };

    if (existsSync(targetPath)) {
      const rawText = readFileSync(targetPath, 'utf8').trim();
      if (rawText.length > 0) {
        const loaded = JSON.parse(rawText) as Record<string, unknown>;
        policy = {
          version: typeof loaded.version === 'number' ? loaded.version : 1,
          commandGuards: Array.isArray(loaded.commandGuards)
            ? (loaded.commandGuards as CommandGuardRule[])
            : [],
          codeRules: Array.isArray(loaded.codeRules) ? loaded.codeRules : [],
          deliveryContracts: Array.isArray(loaded.deliveryContracts)
            ? loaded.deliveryContracts
            : [],
        };
      }
    }

    const existsAlready = policy.commandGuards.some(
      (entry) => entry.assetId === guardAssetId || entry.id === parsedGuard.id,
    );
    if (!existsAlready) {
      policy.commandGuards.push(parsedGuard);
      writeFileSync(targetPath, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
    }
  }

  private appendToRulebookMarkdown(
    targetPath: string,
    draftContent: string,
    candidateId: string,
  ): void {
    const appendLine = draftContent.trim();
    const marker = `smartflow-asset: ${candidateId}`;
    if (!existsSync(targetPath)) {
      writeFileSync(targetPath, `${appendLine}\n`, 'utf8');
      return;
    }
    const existing = readFileSync(targetPath, 'utf8');
    if (existing.includes(marker)) {
      return;
    }
    const base = existing.replace(/\s+$/u, '');
    const updated = base.length === 0 ? `${appendLine}\n` : `${base}\n${appendLine}\n`;
    writeFileSync(targetPath, updated, 'utf8');
  }

  private upsertAssetRow(
    db: DatabaseSync,
    candidate: AssetCandidate,
    status: 'active' | 'dismissed',
    now: number,
    adoptedAt: number | undefined,
    selectedOption?: AssetTargetOption,
  ): void {
    const exportKind = selectedOption?.exportKind ?? candidate.exportKind;
    const targetPath = selectedOption?.targetPath ?? candidate.targetPath;
    const draftContent = selectedOption?.draftContent ?? candidate.draftContent;
    const effectiveScope =
      selectedOption?.id === 'global:agents' || selectedOption?.id === 'global:policy'
        ? 'global'
        : candidate.scope;

    const level =
      exportKind === 'l2_skill'
        ? 'L2_SKILL'
        : exportKind === 'l3_hook'
          ? 'L3_HOOK'
          : exportKind === 'feature_brief'
            ? 'FEATURE_BRIEF'
            : 'L1_RULE';

    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint,
         target_paths_json, content_hash, status, evidence_signal_ids,
         violation_count, last_hit_at, created_at, adopted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(asset_id) DO UPDATE SET
         level = excluded.level,
         scope = excluded.scope,
         project_key = excluded.project_key,
         title = excluded.title,
         fingerprint = excluded.fingerprint,
         target_paths_json = excluded.target_paths_json,
         content_hash = excluded.content_hash,
         status = excluded.status,
         evidence_signal_ids = excluded.evidence_signal_ids,
         adopted_at = COALESCE(excluded.adopted_at, assets.adopted_at)`,
    ).run(
      candidate.id,
      level,
      effectiveScope,
      effectiveScope === 'global' ? null : candidate.projectName,
      candidate.title,
      candidate.fingerprint,
      JSON.stringify([targetPath]),
      sha1Hex(draftContent),
      status,
      JSON.stringify(candidate.evidences.map((item) => item.id)),
      0,
      candidate.latestAt,
      now,
      adoptedAt ?? null,
    );
  }

  private loadProjectMap(
    db: DatabaseSync,
    config: SmartFlowConfig,
  ): Map<string, ResolvedProject> {
    const map = new Map<string, ResolvedProject>();
    if (!tableExists(db, 'sessions')) {
      return map;
    }

    const rows = db
      .prepare(
        `SELECT session_id, project_key, cwd, started_at, last_active_at
         FROM sessions
         WHERE agent != 'multica' AND project_key IS NOT NULL AND cwd IS NOT NULL`,
      )
      .all() as readonly RawSessionAggRow[];

    const byRoot = new Map<
      string,
      {
        readonly exists: boolean;
        readonly sessionIds: Set<string>;
        minStartedAt: number;
        maxLastActiveAt: number;
      }
    >();

    const keyCandidates = new Map<
      string,
      Array<{ readonly repoRoot: string; readonly exists: boolean; readonly lastActiveAt: number }>
    >();

    for (const row of rows) {
      const sessionId = asNonEmptyString(row.session_id);
      const projectKey = asNonEmptyString(row.project_key);
      const cwd = asNonEmptyString(row.cwd);
      if (sessionId === undefined || projectKey === undefined || cwd === undefined) {
        continue;
      }

      const cwdExists = existsSync(cwd);
      const repoRoot = cwdExists ? normalizeWorkspaceRoot(cwd, this.homeDir) : resolve(cwd);
      const exists = cwdExists && existsSync(repoRoot);
      const lastActiveAt = asFiniteNumber(row.last_active_at) ?? 0;
      const startedAtRaw = asFiniteNumber(row.started_at) ?? lastActiveAt;
      const startedAt = startedAtRaw > 0 ? startedAtRaw : lastActiveAt;

      let agg = byRoot.get(repoRoot);
      if (agg === undefined) {
        agg = {
          exists,
          sessionIds: new Set<string>(),
          minStartedAt: startedAt,
          maxLastActiveAt: lastActiveAt,
        };
        byRoot.set(repoRoot, agg);
      }
      agg.sessionIds.add(sessionId);
      if (startedAt > 0 && (agg.minStartedAt === 0 || startedAt < agg.minStartedAt)) {
        agg.minStartedAt = startedAt;
      }
      if (lastActiveAt > agg.maxLastActiveAt) {
        agg.maxLastActiveAt = lastActiveAt;
      }

      const list = keyCandidates.get(projectKey) ?? [];
      list.push({ repoRoot, exists, lastActiveAt });
      keyCandidates.set(projectKey, list);
    }

    const activeExistingRoots = [...byRoot.entries()]
      .filter(([, agg]) => agg.exists)
      .map(([root]) => root.replace(/\/+$/u, ''));

    const pinRegexes = (config.workspaces?.pin ?? []).map((p) => globToRegExp(p, this.homeDir));
    const ignoreRegexes = (config.workspaces?.ignore ?? []).map((p) =>
      globToRegExp(p, this.homeDir),
    );
    const resolvedHome = resolve(this.homeDir).replace(/\/+$/u, '');

    const statsByRoot = new Map<string, WorkspaceStats>();
    for (const [repoRoot, agg] of byRoot.entries()) {
      const normalizedRoot = repoRoot.replace(/\/+$/u, '');
      const hasGit = agg.exists && existsSync(join(repoRoot, '.git'));
      const isUmbrella =
        agg.exists &&
        !hasGit &&
        activeExistingRoots.some(
          (other) => other !== normalizedRoot && other.startsWith(`${normalizedRoot}/`),
        );

      const totalSessions = agg.sessionIds.size;
      const spanDays =
        agg.maxLastActiveAt > agg.minStartedAt && agg.minStartedAt > 0
          ? (agg.maxLastActiveAt - agg.minStartedAt) / MS_PER_DAY
          : 0;

      let isCoreWorkspace: boolean;
      if (
        !agg.exists ||
        isUmbrella ||
        normalizedRoot === resolvedHome ||
        normalizedRoot === '/tmp' ||
        normalizedRoot === '/private/tmp' ||
        normalizedRoot === '/' ||
        matchesAnyGlob(normalizedRoot, ignoreRegexes)
      ) {
        isCoreWorkspace = false;
      } else if (matchesAnyGlob(normalizedRoot, pinRegexes)) {
        isCoreWorkspace = true;
      } else {
        isCoreWorkspace = totalSessions >= 10 || (totalSessions >= 5 && spanDays >= 3);
      }

      statsByRoot.set(repoRoot, {
        repoRoot,
        projectName: basename(repoRoot) || repoRoot,
        exists: agg.exists,
        totalSessions,
        spanDays,
        isUmbrella,
        isCoreWorkspace,
      });
    }

    for (const [projectKey, entries] of keyCandidates.entries()) {
      const sorted = [...entries].sort((a, b) => {
        const aStats = statsByRoot.get(a.repoRoot);
        const bStats = statsByRoot.get(b.repoRoot);
        const aCore = aStats?.isCoreWorkspace ? 1 : 0;
        const bCore = bStats?.isCoreWorkspace ? 1 : 0;
        if (aCore !== bCore) return bCore - aCore;
        if (a.exists !== b.exists) return a.exists ? -1 : 1;
        return b.lastActiveAt - a.lastActiveAt;
      });
      const best = sorted[0];
      if (best === undefined) {
        continue;
      }
      const stats = statsByRoot.get(best.repoRoot);
      map.set(projectKey, {
        projectName: stats?.projectName || projectKey,
        projectCwd: best.repoRoot,
        exists: best.exists,
        isCoreWorkspace: stats?.isCoreWorkspace ?? false,
      });
    }

    return map;
  }

  private resolveProject(
    projectKey: string | null | undefined,
    projectMap: ReadonlyMap<string, ResolvedProject>,
  ): ResolvedProject {
    const key = asNonEmptyString(projectKey);
    if (key === undefined) {
      return { projectName: 'unknown', exists: false, isCoreWorkspace: false };
    }
    return projectMap.get(key) ?? { projectName: key, exists: false, isCoreWorkspace: false };
  }

  private loadHandledFingerprints(db: DatabaseSync): Set<string> {
    const handled = new Set<string>();
    if (!tableExists(db, 'assets')) {
      return handled;
    }

    const rows = db
      .prepare('SELECT fingerprint, status FROM assets')
      .all() as readonly RawAssetRow[];

    for (const row of rows) {
      const fingerprint = asNonEmptyString(row.fingerprint);
      const status = asNonEmptyString(row.status);
      if (
        fingerprint !== undefined &&
        status !== undefined &&
        HANDLED_ASSET_STATUSES.has(status)
      ) {
        handled.add(fingerprint);
      }
    }
    return handled;
  }

  private readTargetFileCached(
    targetPath: string,
    cache: Map<string, string | null>,
  ): string | null {
    if (cache.has(targetPath)) {
      return cache.get(targetPath) ?? null;
    }
    let content: string | null = null;
    try {
      if (existsSync(targetPath)) {
        content = readFileSync(targetPath, 'utf8');
      }
    } catch {
      content = null;
    }
    cache.set(targetPath, content);
    return content;
  }

  private readCorpusSnippet(
    filePath: string,
    cache: Map<string, string | null>,
  ): string | null {
    const full = this.readTargetFileCached(filePath, cache);
    if (full === null) {
      return null;
    }
    return full.length > MAX_CORPUS_FILE_CHARS
      ? full.slice(0, MAX_CORPUS_FILE_CHARS)
      : full;
  }

  private collectSkillCorpusFiles(skillsRoot: string, out: string[]): void {
    if (!existsSync(skillsRoot)) {
      return;
    }
    let dirs: string[];
    try {
      dirs = readdirSync(skillsRoot).sort();
    } catch {
      return;
    }
    for (const name of dirs) {
      if (name.startsWith('.') || name.startsWith('_backup')) {
        continue;
      }
      const skillDir = join(skillsRoot, name);
      try {
        if (!statSync(skillDir).isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }
      const skillFile = join(skillDir, 'SKILL.md');
      if (existsSync(skillFile)) {
        out.push(skillFile);
      }
      collectMarkdownFilesRecursive(join(skillDir, 'rules'), out);
      collectMarkdownFilesRecursive(join(skillDir, 'references'), out);
    }
  }

  private buildCorpusPoolFromFiles(
    filePaths: readonly string[],
    cache: Map<string, string | null>,
  ): CorpusPool {
    const chunks: string[] = [];
    const seen = new Set<string>();
    for (const filePath of filePaths) {
      const resolved = resolve(filePath);
      if (seen.has(resolved)) {
        continue;
      }
      seen.add(resolved);
      const snippet = this.readCorpusSnippet(resolved, cache);
      if (snippet !== null && snippet.length > 0) {
        chunks.push(snippet);
      }
    }
    const rawText = chunks.join('\n');
    return {
      rawText,
      lines: extractCorpusBulletLines(rawText),
    };
  }

  private buildGlobalCorpus(cache: Map<string, string | null>): CorpusPool {
    const files: string[] = [
      join(this.homeDir, '.pi', 'agent', 'AGENTS.md'),
      join(this.homeDir, '.claude', 'CLAUDE.md'),
      join(this.homeDir, '.gemini', 'antigravity', 'AGENTS.md'),
      join(this.homeDir, '.agentpulse', 'rules.json'),
    ];
    this.collectSkillCorpusFiles(join(this.homeDir, '.agents', 'skills'), files);
    this.collectSkillCorpusFiles(join(this.homeDir, '.pi', 'agent', 'skills'), files);
    return this.buildCorpusPoolFromFiles(files, cache);
  }

  private getProjectCorpus(
    repoRoot: string,
    matchedRulebook: SmartFlowRulebookConfig | undefined,
    cache: Map<string, string | null>,
    projectCorpusCache: Map<string, CorpusPool>,
  ): CorpusPool {
    const cacheKey = `${repoRoot}::${matchedRulebook?.skillDir ?? ''}`;
    const existing = projectCorpusCache.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }

    const files: string[] = [
      join(repoRoot, 'AGENTS.md'),
      join(repoRoot, 'CLAUDE.md'),
      join(repoRoot, '.agentpulse', 'rules.json'),
    ];
    if (matchedRulebook !== undefined) {
      const skillDir = expandHomePath(matchedRulebook.skillDir, this.homeDir);
      if (existsSync(skillDir)) {
        files.push(join(skillDir, 'SKILL.md'));
        collectMarkdownFilesRecursive(join(skillDir, 'rules'), files);
      }
    }

    const pool = this.buildCorpusPoolFromFiles(files, cache);
    projectCorpusCache.set(cacheKey, pool);
    return pool;
  }

  private isAlreadyExported(
    targetPath: string,
    id: string,
    humanSummary: string | undefined,
    cache: Map<string, string | null>,
  ): boolean {
    const content = this.readTargetFileCached(targetPath, cache);
    if (content === null) {
      return false;
    }
    if (content.includes(`smartflow-asset: ${id}`)) {
      return true;
    }
    if (humanSummary !== undefined && humanSummary.length >= 8 && content.includes(humanSummary)) {
      return true;
    }
    return false;
  }

  private isCoveredByCorpus(
    candidateText: string,
    id: string,
    humanSummary: string | undefined,
    corpus: CorpusPool,
  ): boolean {
    if (corpus.rawText.length === 0) {
      return false;
    }
    if (corpus.rawText.includes(`smartflow-asset: ${id}`)) {
      return true;
    }
    if (
      humanSummary !== undefined &&
      humanSummary.length >= 8 &&
      corpus.rawText.includes(humanSummary)
    ) {
      return true;
    }

    const techTokens = extractTechTokens(candidateText);
    const cjkBigrams = extractCjkBigrams(candidateText);
    if (techTokens.length === 0 && cjkBigrams.length < 3) {
      return false;
    }

    for (const line of corpus.lines) {
      const matchedTech = techTokens.filter((tok) => lineContainsTechToken(line.lower, tok));
      const cjkMatches = countNonOverlappingBigramMatches(line.normalizedCjk, cjkBigrams);
      const hasCompoundTech = matchedTech.some((tok) => isCompoundTechToken(tok));

      if (matchedTech.length >= 2 && (cjkMatches >= 1 || hasCompoundTech)) {
        return true;
      }
      if (matchedTech.length >= 1 && cjkMatches >= 2) {
        return true;
      }
      if (matchedTech.length === 0 && cjkMatches >= 4) {
        return true;
      }
    }
    return false;
  }

  private findMatchingRulebook(
    projectCwd: string | undefined,
    config: SmartFlowConfig,
  ): SmartFlowRulebookConfig | undefined {
    if (projectCwd === undefined || config.rulebooks === undefined) {
      return undefined;
    }
    const normalizedCwd = resolve(projectCwd).replace(/\\/gu, '/');
    for (const rb of config.rulebooks) {
      const skillDir = expandHomePath(rb.skillDir, this.homeDir);
      if (!existsSync(skillDir)) {
        continue;
      }
      const patterns = rb.matchWorkspaces.map((p) => globToRegExp(p, this.homeDir));
      if (matchesAnyGlob(normalizedCwd, patterns)) {
        return rb;
      }
    }
    return undefined;
  }

  private selectRulebookTargetFile(
    rulebook: SmartFlowRulebookConfig,
    queryText: string,
    fileCache: Map<string, string | null>,
  ): { readonly fileName: string; readonly targetPath: string; readonly displayTargetPath: string } {
    const skillDir = expandHomePath(rulebook.skillDir, this.homeDir);
    const skillFolderName = basename(skillDir);
    const rulesDir = join(skillDir, 'rules');

    let ruleFiles: string[] = [];
    if (existsSync(rulesDir)) {
      try {
        ruleFiles = readdirSync(rulesDir)
          .filter((name) => name.endsWith('.md') && !name.startsWith('.'))
          .sort();
      } catch {
        ruleFiles = [];
      }
    }

    if (ruleFiles.length === 0) {
      return {
        fileName: 'SKILL.md',
        targetPath: join(skillDir, 'SKILL.md'),
        displayTargetPath: `${skillFolderName}/SKILL.md`,
      };
    }

    const skillIndexText = this.readTargetFileCached(join(skillDir, 'SKILL.md'), fileCache) ?? '';
    const skillIndexLines = skillIndexText.split(/\r?\n/u);
    const queryTechTokens = extractTechTokens(queryText);
    const queryCjkBigrams = extractCjkBigrams(queryText);

    let bestFile = ruleFiles.includes('coding.md') ? 'coding.md' : ruleFiles[0]!;
    let bestScore = -1;

    for (const fileName of ruleFiles) {
      const filePath = join(rulesDir, fileName);
      const bodyText = this.readTargetFileCached(filePath, fileCache) ?? '';
      const headingText = bodyText
        .split(/\r?\n/u)
        .filter((line) => /^#{1,3}\s+/u.test(line))
        .map((line) => line.replace(/^#+\s*/u, '').trim())
        .join(' ');
      const indexLine = skillIndexLines
        .filter((line) => line.includes(`rules/${fileName}`) || line.includes(fileName))
        .join(' ');

      const score = scoreRulebookFile(
        { fileName, filePath, headingText, indexLine, bodyText },
        queryTechTokens,
        queryCjkBigrams,
      );
      if (score > bestScore) {
        bestScore = score;
        bestFile = fileName;
      }
    }

    if (bestScore <= 0 && ruleFiles.includes('coding.md')) {
      bestFile = 'coding.md';
    }

    return {
      fileName: bestFile,
      targetPath: join(rulesDir, bestFile),
      displayTargetPath: `${skillFolderName}/rules/${bestFile}`,
    };
  }

  private buildProjectTargetOptions(params: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly projectName: string;
    readonly projectCwd: string;
    readonly matchedRulebook: SmartFlowRulebookConfig | undefined;
    readonly queryText: string;
    readonly fileCache: Map<string, string | null>;
  }): AssetTargetOption[] {
    const cleanTitle = cleanRuleTitle(params.title);
    const cleanBody = params.body.trim().replace(/^-\s+/u, '');
    const agentsDraft = `<!-- smartflow-asset: ${params.id} -->\n- **${cleanTitle}**：${cleanBody}`;
    const repoAgentsPath = join(params.projectCwd, 'AGENTS.md');
    const globalAgentsPath = join(this.homeDir, '.pi', 'agent', 'AGENTS.md');

    const repoOption: AssetTargetOption = {
      id: 'repo:agents',
      label: '本仓 · AGENTS.md',
      exportKind: 'l1_rule',
      targetPath: repoAgentsPath,
      displayTargetPath: `${params.projectName}/AGENTS.md`,
      writeMode: 'append',
      draftContent: agentsDraft,
      previewDiff: buildPreviewDiff(agentsDraft),
      canWrite: true,
    };

    const globalOption: AssetTargetOption = {
      id: 'global:agents',
      label: '全局 · AGENTS.md',
      exportKind: 'l1_rule',
      targetPath: globalAgentsPath,
      displayTargetPath: '~/.pi/agent/AGENTS.md',
      writeMode: 'append',
      draftContent: agentsDraft,
      previewDiff: buildPreviewDiff(agentsDraft),
      canWrite: true,
    };

    if (params.matchedRulebook === undefined) {
      return [repoOption, globalOption];
    }

    const picked = this.selectRulebookTargetFile(
      params.matchedRulebook,
      params.queryText,
      params.fileCache,
    );
    const rulebookDraft = `- **${cleanTitle}**：${cleanBody} <!-- smartflow-asset: ${params.id} -->`;
    const rulebookOption: AssetTargetOption = {
      id: `rulebook:${picked.fileName}`,
      label: `${params.matchedRulebook.label} · ${picked.fileName}`,
      exportKind: 'l1_rule',
      targetPath: picked.targetPath,
      displayTargetPath: picked.displayTargetPath,
      writeMode: 'append',
      draftContent: rulebookDraft,
      previewDiff: buildPreviewDiff(rulebookDraft),
      canWrite: true,
    };

    return [rulebookOption, repoOption, globalOption];
  }

  private buildGlobalTargetOptions(params: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
  }): AssetTargetOption[] {
    const cleanTitle = cleanRuleTitle(params.title);
    const cleanBody = params.body.trim().replace(/^-\s+/u, '');
    const agentsDraft = `<!-- smartflow-asset: ${params.id} -->\n- **${cleanTitle}**：${cleanBody}`;
    const globalAgentsPath = join(this.homeDir, '.pi', 'agent', 'AGENTS.md');

    const globalOption: AssetTargetOption = {
      id: 'global:agents',
      label: '全局 · AGENTS.md',
      exportKind: 'l1_rule',
      targetPath: globalAgentsPath,
      displayTargetPath: '~/.pi/agent/AGENTS.md',
      writeMode: 'append',
      draftContent: agentsDraft,
      previewDiff: buildPreviewDiff(agentsDraft),
      canWrite: true,
    };

    const gitPattern = detectGitGuardPattern(`${params.title}\n${params.body}`);
    if (gitPattern === undefined) {
      return [globalOption];
    }

    const guardRule: CommandGuardRule = {
      id: `sf-guard-${params.id.replace(/^sf_cluster_/u, '')}`,
      pattern: gitPattern,
      action: 'confirm',
      reason: clipText(cleanTitle, 120),
      source: 'smartflow',
      assetId: params.id,
    };
    const policyDraft = JSON.stringify(guardRule, null, 2);
    const policyPath = join(this.homeDir, '.agentpulse', 'rules.json');
    const policyOption: AssetTargetOption = {
      id: 'global:policy',
      label: '硬门禁 · rules.json',
      exportKind: 'l3_hook',
      targetPath: policyPath,
      displayTargetPath: '~/.agentpulse/rules.json',
      writeMode: 'append',
      draftContent: policyDraft,
      previewDiff: buildPreviewDiff(policyDraft),
      canWrite: true,
    };

    return [globalOption, policyOption];
  }

  private buildVerdictCandidates(
    db: DatabaseSync,
    config: SmartFlowConfig,
    projectMap: ReadonlyMap<string, ResolvedProject>,
    handledFingerprints: ReadonlySet<string>,
    fileCache: Map<string, string | null>,
    globalCorpus: CorpusPool,
    projectCorpusCache: Map<string, CorpusPool>,
  ): AssetCandidate[] {
    if (!tableExists(db, 'interaction_verdicts')) {
      return [];
    }

    const rows = db
      .prepare('SELECT * FROM interaction_verdicts ORDER BY created_at DESC')
      .all() as readonly Record<string, unknown>[];

    const verdicts: InteractionVerdict[] = [];
    for (const row of rows) {
      const verdict = rowToInteractionVerdict(row);
      if (verdict !== undefined) {
        verdicts.push(verdict);
      }
    }
    if (verdicts.length === 0) {
      return [];
    }

    const report = clusterInteractionVerdicts(verdicts);
    const out: AssetCandidate[] = [];

    for (const cluster of report.clusters) {
      // Gate 1: Remove short-lived feature briefs & one-off task chatter
      if (cluster.tier === 'feature_brief' || cluster.recommendedTarget === 'FEATURE_BRIEF') {
        continue;
      }
      if (isOneOffTaskCluster(cluster)) {
        continue;
      }

      const candidate = this.buildClusterCandidate(
        cluster,
        config,
        projectMap,
        handledFingerprints,
        fileCache,
        globalCorpus,
        projectCorpusCache,
      );
      if (candidate !== undefined) {
        out.push(candidate);
      }
    }

    return out;
  }

  private buildClusterCandidate(
    cluster: DistilledCluster,
    config: SmartFlowConfig,
    projectMap: ReadonlyMap<string, ResolvedProject>,
    handledFingerprints: ReadonlySet<string>,
    fileCache: Map<string, string | null>,
    globalCorpus: CorpusPool,
    projectCorpusCache: Map<string, CorpusPool>,
  ): AssetCandidate | undefined {
    const fingerprint = `cluster:${cluster.clusterKey}`;
    if (handledFingerprints.has(fingerprint)) {
      return undefined;
    }

    const scope: 'project' | 'global' =
      cluster.tier === 'global_stage' || cluster.scopeKey === 'global' ? 'global' : 'project';

    const resolved: ResolvedProject =
      scope === 'global'
        ? { projectName: 'global', exists: true, isCoreWorkspace: true }
        : this.resolveProject(cluster.scopeKey, projectMap);

    // Gate 2: Living Core Repo Gate
    if (scope === 'project' && (!resolved.isCoreWorkspace || resolved.projectCwd === undefined)) {
      return undefined;
    }

    // Gate 3: Recurrence & Explicit Invariant Gate
    if (!passesRecurrenceOrInvariantGate(cluster)) {
      return undefined;
    }

    const id = `sf_cluster_${sha1Hex(fingerprint).slice(0, 12)}`;
    const projectName = scope === 'global' ? 'global' : resolved.projectName;
    const categoryLabel = CATEGORY_LABELS[cluster.category] ?? '沉淀规范';
    const queryText = `${cluster.humanSummary} ${cluster.draftContent} ${cluster.canonicalTopic}`;

    const matchedRulebook =
      scope === 'project' ? this.findMatchingRulebook(resolved.projectCwd, config) : undefined;

    // Gate 4: Full Existing Corpus Deduplication
    const corpus =
      scope === 'global'
        ? globalCorpus
        : this.getProjectCorpus(
            resolved.projectCwd!,
            matchedRulebook,
            fileCache,
            projectCorpusCache,
          );
    if (this.isCoveredByCorpus(queryText, id, cluster.humanSummary, corpus)) {
      return undefined;
    }

    const targetOptions =
      scope === 'global'
        ? this.buildGlobalTargetOptions({
            id,
            title: cluster.humanSummary,
            body: cluster.draftContent,
          })
        : this.buildProjectTargetOptions({
            id,
            title: cluster.humanSummary,
            body: cluster.draftContent,
            projectName,
            projectCwd: resolved.projectCwd!,
            matchedRulebook,
            queryText,
            fileCache,
          });

    const primaryOption = targetOptions[0];
    if (primaryOption === undefined) {
      return undefined;
    }

    if (this.isAlreadyExported(primaryOption.targetPath, id, cluster.humanSummary, fileCache)) {
      return undefined;
    }

    const evidences: AssetEvidenceSnippet[] = cluster.evidences
      .slice(0, 6)
      .map((ev) => ({
        id: ev.episodeId,
        timestamp: ev.timestamp,
        quote: clipText(collapseWs(ev.userText), 200),
        contextNote: ev.featureKey ? `${projectName}/${ev.featureKey}` : projectName,
      }));

    return {
      id,
      fingerprint,
      source: 'verdict_cluster',
      tier: cluster.tier,
      exportKind: primaryOption.exportKind,
      scope,
      projectName,
      ...(resolved.projectCwd === undefined ? {} : { projectCwd: resolved.projectCwd }),
      ...(cluster.featureKey === undefined ? {} : { featureKey: cluster.featureKey }),
      categoryLabel,
      title: cluster.humanSummary,
      draftContent: primaryOption.draftContent,
      targetPath: primaryOption.targetPath,
      displayTargetPath: primaryOption.displayTargetPath,
      writeMode: primaryOption.writeMode,
      previewDiff: primaryOption.previewDiff,
      canWrite: primaryOption.canWrite,
      targetOptions,
      hitCount: cluster.hitCount,
      distinctSessionCount: cluster.distinctSessionCount,
      totalFollowupTokens: cluster.totalFollowupBurnTokens,
      confidence: cluster.avgConfidence,
      latestAt: cluster.latestTimestamp,
      evidences,
    };
  }

  private buildSignalCandidates(
    db: DatabaseSync,
    config: SmartFlowConfig,
    projectMap: ReadonlyMap<string, ResolvedProject>,
    handledFingerprints: ReadonlySet<string>,
    fileCache: Map<string, string | null>,
    projectCorpusCache: Map<string, CorpusPool>,
  ): AssetCandidate[] {
    if (!tableExists(db, 'signals')) {
      return [];
    }

    // Gate 1: Remove workflow pseudo-skills; keep high-threshold trap signals only
    const rows = db
      .prepare(
        `SELECT signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, payload_json
         FROM signals
         WHERE status = 'raw' AND signal_type = 'trap'
         ORDER BY detected_at DESC`,
      )
      .all() as readonly RawSignalRow[];

    interface TrapSignalGroup {
      readonly resolved: ResolvedProject;
      readonly rawFingerprint: string;
      readonly rows: Array<{
        readonly signalId: string;
        readonly sessionId: string;
        readonly detectedAt: number;
        readonly confidence: number;
        readonly payload: unknown;
      }>;
    }

    const groups = new Map<string, TrapSignalGroup>();

    for (const row of rows) {
      const signalId = asNonEmptyString(row.signal_id);
      const signalType = asNonEmptyString(row.signal_type);
      const rawFingerprint = asNonEmptyString(row.fingerprint);
      const sessionId = asNonEmptyString(row.session_id);
      const payloadRaw = typeof row.payload_json === 'string' ? row.payload_json : '';
      if (
        signalId === undefined ||
        signalType !== 'trap' ||
        rawFingerprint === undefined ||
        sessionId === undefined ||
        payloadRaw.length === 0
      ) {
        continue;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(payloadRaw) as unknown;
      } catch {
        continue;
      }

      const resolved = this.resolveProject(asNonEmptyString(row.project_key), projectMap);
      const groupKey = `trap::${resolved.projectName}::${rawFingerprint}`;
      let group = groups.get(groupKey);
      if (group === undefined) {
        group = {
          resolved,
          rawFingerprint,
          rows: [],
        };
        groups.set(groupKey, group);
      }
      group.rows.push({
        signalId,
        sessionId,
        detectedAt: asFiniteNumber(row.detected_at) ?? 0,
        confidence: asFiniteNumber(row.confidence) ?? 0.9,
        payload,
      });
    }

    const out: AssetCandidate[] = [];

    for (const group of groups.values()) {
      if (
        IGNORED_SIGNAL_PROJECTS.has(group.resolved.projectName) ||
        group.rows.some((r) => r.sessionId.startsWith('multica:'))
      ) {
        continue;
      }

      // Gate 2: Living Core Repo Gate
      if (!group.resolved.isCoreWorkspace || group.resolved.projectCwd === undefined) {
        continue;
      }

      // Gate 1: Require distinctSessionCount >= 3 for trap signals
      const distinctSessions = new Set(group.rows.map((item) => item.sessionId));
      if (distinctSessions.size < 3) {
        continue;
      }

      const fingerprint = `signal:trap:${group.resolved.projectName}:${group.rawFingerprint}`;
      if (handledFingerprints.has(fingerprint)) {
        continue;
      }

      const candidate = this.buildTrapSignalCandidate(
        fingerprint,
        config,
        group.resolved,
        group.rows,
        distinctSessions.size,
        fileCache,
        projectCorpusCache,
      );
      if (candidate !== undefined) {
        out.push(candidate);
      }
    }

    return out;
  }

  private buildTrapSignalCandidate(
    fingerprint: string,
    config: SmartFlowConfig,
    resolved: ResolvedProject,
    rows: ReadonlyArray<{
      readonly signalId: string;
      readonly sessionId: string;
      readonly detectedAt: number;
      readonly confidence: number;
      readonly payload: unknown;
    }>,
    distinctSessionCount: number,
    fileCache: Map<string, string | null>,
    projectCorpusCache: Map<string, CorpusPool>,
  ): AssetCandidate | undefined {
    let validTrap:
      | {
          readonly cmdPrefix: string;
          readonly act1Cmd: string;
          readonly act3Cmd: string;
          readonly errorSnippet: string;
        }
      | undefined;

    for (const row of rows) {
      if (typeof row.payload !== 'object' || row.payload === null) {
        continue;
      }
      const payload = row.payload as ParsedTrapSignalPayload;
      const act1Cmd = asNonEmptyString(payload.act1?.rawCommand) ?? '';
      const errorSnippet = asNonEmptyString(payload.act1?.errorSnippet);
      const act3Cmd = asNonEmptyString(payload.act3?.rawCommand);
      const cmdPrefix = asNonEmptyString(payload.cmdPrefix) ?? act1Cmd.split(/\s+/u)[0] ?? '';

      if (errorSnippet === undefined || act3Cmd === undefined || cmdPrefix.length === 0) {
        continue;
      }
      if (
        ABORTED_ERROR_RE.test(errorSnippet) ||
        NOISY_ERROR_SNIPPET_RE.test(errorSnippet)
      ) {
        continue;
      }
      if (isNoisyCommand(cmdPrefix) || isNoisyCommand(act1Cmd) || isNoisyCommand(act3Cmd)) {
        continue;
      }

      validTrap = { cmdPrefix, act1Cmd, act3Cmd, errorSnippet };
      break;
    }

    if (validTrap === undefined || resolved.projectCwd === undefined) {
      return undefined;
    }

    const id = `sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`;
    const shortErr = extractShortErrorLine(validTrap.errorSnippet);
    const shortFix = clipText(collapseWs(validTrap.act3Cmd), 180);
    const title = `避坑（${validTrap.cmdPrefix}）：${clipText(shortErr, 48)}`;
    const body = `遇到报错 \`${shortErr}\` 时，验证通过的修复命令为 \`${shortFix}\`（已在 ${distinctSessionCount} 个会话复现）。`;

    const matchedRulebook = this.findMatchingRulebook(resolved.projectCwd, config);
    const corpus = this.getProjectCorpus(
      resolved.projectCwd,
      matchedRulebook,
      fileCache,
      projectCorpusCache,
    );
    const queryText = `${title} ${body}`;
    if (this.isCoveredByCorpus(queryText, id, title, corpus)) {
      return undefined;
    }

    const targetOptions = this.buildProjectTargetOptions({
      id,
      title,
      body,
      projectName: resolved.projectName,
      projectCwd: resolved.projectCwd,
      matchedRulebook,
      queryText,
      fileCache,
    });
    const primaryOption = targetOptions[0];
    if (primaryOption === undefined) {
      return undefined;
    }

    if (this.isAlreadyExported(primaryOption.targetPath, id, title, fileCache)) {
      return undefined;
    }

    const latestAt = Math.max(...rows.map((item) => item.detectedAt));
    const avgConfidence =
      rows.reduce((sum, item) => sum + item.confidence, 0) / rows.length;
    const evidences: AssetEvidenceSnippet[] = rows.slice(0, 6).map((item) => {
      const p =
        typeof item.payload === 'object' && item.payload !== null
          ? (item.payload as ParsedTrapSignalPayload)
          : undefined;
      const err = asNonEmptyString(p?.act1?.errorSnippet) ?? shortErr;
      return {
        id: item.signalId,
        timestamp: item.detectedAt,
        quote: extractShortErrorLine(err),
        contextNote: `解法：${clipText(collapseWs(asNonEmptyString(p?.act3?.rawCommand) ?? shortFix), 90)}`,
      };
    });

    return {
      id,
      fingerprint,
      source: 'mined_signal',
      tier: 'repo_rule',
      exportKind: primaryOption.exportKind,
      scope: 'project',
      projectName: resolved.projectName,
      projectCwd: resolved.projectCwd,
      categoryLabel: CATEGORY_LABELS.trap ?? '历史避坑',
      title,
      draftContent: primaryOption.draftContent,
      targetPath: primaryOption.targetPath,
      displayTargetPath: primaryOption.displayTargetPath,
      writeMode: primaryOption.writeMode,
      previewDiff: primaryOption.previewDiff,
      canWrite: primaryOption.canWrite,
      targetOptions,
      hitCount: rows.length,
      distinctSessionCount,
      totalFollowupTokens: 0,
      confidence: avgConfidence,
      latestAt,
      evidences,
    };
  }

  private rankAndCapCandidates(candidates: readonly AssetCandidate[]): AssetCandidate[] {
    const sorted = [...candidates].sort(
      (a, b) =>
        candidateScore(b) - candidateScore(a) ||
        b.latestAt - a.latestAt ||
        a.id.localeCompare(b.id),
    );
    if (sorted.length <= MAX_CANDIDATES) {
      return sorted;
    }

    const selected: AssetCandidate[] = [];
    const selectedIds = new Set<string>();
    const byBucket = new Map<string, AssetCandidate[]>();
    for (const item of sorted) {
      const key = item.scope === 'global' ? 'global' : item.projectName;
      const list = byBucket.get(key) ?? [];
      list.push(item);
      byBucket.set(key, list);
    }

    // Stratified round-robin up to 6 top items per project/global so no single busy repo starves others
    const bucketQueues = [...byBucket.values()];
    for (let round = 0; round < 6 && selected.length < MAX_CANDIDATES; round += 1) {
      for (const queue of bucketQueues) {
        if (selected.length >= MAX_CANDIDATES) {
          break;
        }
        const item = queue[round];
        if (item !== undefined && !selectedIds.has(item.id)) {
          selected.push(item);
          selectedIds.add(item.id);
        }
      }
    }

    for (const item of sorted) {
      if (selected.length >= MAX_CANDIDATES) {
        break;
      }
      if (!selectedIds.has(item.id)) {
        selected.push(item);
        selectedIds.add(item.id);
      }
    }

    return selected.sort(
      (a, b) =>
        candidateScore(b) - candidateScore(a) ||
        b.latestAt - a.latestAt ||
        a.id.localeCompare(b.id),
    );
  }
}
