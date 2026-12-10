import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  parsePolicyJson,
  type CodeRedlineRule,
  type CommandGuardRule,
  type DeliveryContractRule,
  type PolicySeverity,
} from '@agentpulse/policy';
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
import {
  DEFAULT_SHADOW_REPLAY_WINDOW_DAYS,
  buildShadowReplaySummary,
  extractCandidateReplayMatcher,
  matchesInvocationForReplay,
  type ReplayInvocationSample,
} from '../../domain/artifact-effectiveness.js';
import type {
  AssetAiReview,
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetDismissReason,
  AssetEvidenceSnippet,
  AssetOverrideDraft,
  AssetTargetOption,
} from '../../domain/types.js';
import type { AssetReviewContext, AssetWorkbenchPort } from '../../ports/index.js';
import type { HandbookRuleTopic } from '../../ports/managed-artifacts.js';
import {
  writeExecutableSkillSync,
  type ExecutableSkillStep,
} from '../managed-artifacts/fs-executable-skill-store.js';
import {
  FsHandbookStore,
  writeTextFilePreservingSymlinkSync,
} from '../managed-artifacts/fs-handbook-store.js';
import {
  listLiveCorrectionClusters,
  type LiveCorrectionCluster,
} from './correction-recorder.js';
import {
  computeVigilProjectSlug,
  formatDisplayPath,
  vigilHandbookProjectsDir,
  vigilHandbookRulesDir,
  vigilManagedSkillMdPath,
  vigilProjectHandbookPath,
  vigilProjectMetaPath,
  vigilProjectPolicyPath,
  vigilProjectsDir,
  type VigilPathOptions,
} from '../managed-artifacts/paths.js';

export interface SqliteAssetWorkbenchOptions {
  readonly dbPath?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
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
  readonly projectKey?: string;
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
  readonly asset_id?: unknown;
  readonly level?: unknown;
  readonly scope?: unknown;
  readonly project_key?: unknown;
  readonly title?: unknown;
  readonly fingerprint?: unknown;
  readonly signal_fingerprint?: unknown;
  readonly target_paths_json?: unknown;
  readonly evidence_signal_ids?: unknown;
  readonly violation_count?: unknown;
  readonly last_hit_at?: unknown;
  readonly created_at?: unknown;
  readonly status?: unknown;
  readonly dismiss_reason?: unknown;
  readonly ai_review_json?: unknown;
  readonly source_digest?: unknown;
  readonly final_content?: unknown;
}

interface DraftReviewEntry {
  readonly review: AssetAiReview;
  readonly sourceDigest?: string;
}

type ParsedL3Rule =
  | { readonly kind: 'commandGuard'; readonly rule: CommandGuardRule }
  | { readonly kind: 'codeRule'; readonly rule: CodeRedlineRule }
  | { readonly kind: 'deliveryContract'; readonly rule: DeliveryContractRule };

export type PolicyDraftEnvelope = (
  | { readonly kind: 'codeRule'; readonly rule: CodeRedlineRule }
  | { readonly kind: 'deliveryContract'; readonly rule: DeliveryContractRule }
  | { readonly kind: 'commandGuard'; readonly rule: CommandGuardRule }
) & {
  readonly humanLabel: string;
  readonly triggerSummary: string;
  readonly examples: {
    readonly blocked: string;
    readonly allowed: string;
  };
};

interface ParsedWorkflowStepSample {
  readonly step?: unknown;
  readonly skeleton?: unknown;
  readonly samples?: unknown;
}

interface ParsedWorkflowSignalPayload {
  readonly workflowHash?: unknown;
  readonly stepCount?: unknown;
  readonly skeletons?: unknown;
  readonly stepSamples?: unknown;
  readonly distinctSessionCount?: unknown;
}

interface RawToolInvocationAggRow {
  readonly project_key?: unknown;
  readonly cmd_key?: unknown;
  readonly sample_raw_cmd?: unknown;
  readonly total_count?: unknown;
  readonly pass_count?: unknown;
  readonly session_ids_csv?: unknown;
  readonly latest_at?: unknown;
}

interface RawShadowReplayInvocationRow {
  readonly tool_name?: unknown;
  readonly action_kind?: unknown;
  readonly raw_command?: unknown;
  readonly cmd_skeleton?: unknown;
  readonly primary_target?: unknown;
  readonly error_snippet?: unknown;
  readonly is_error?: unknown;
  readonly timestamp?: unknown;
  readonly project_key?: unknown;
}

interface ParsedCorrectionSignalPayload {
  readonly userText?: unknown;
  readonly matchedKeywords?: unknown;
  readonly isRework?: unknown;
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
const MAX_REVIEW_EXCERPT_CHARS = 3500;
const MAX_REVIEW_FILE_EXCERPT_CHARS = 1200;
const MAX_RECENT_DISMISSED_HINTS = 8;
const MS_PER_DAY = 86_400_000;

const CATASTROPHIC_REGEX_RE =
  /^\^?(?:\(\?:)?(?:\.\*|\.\+|\[\\s\\S\]\*|\[\\s\\S\]\+)(?:\))?\$?$/u;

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
  'upgraded',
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
  delivery_contract: '交付契约',
  workflow_skill: '可执行脚本',
};

const MAX_WORKFLOW_SKILLS_PER_PROJECT = 2;
const MAX_WORKFLOW_SKILLS_TOTAL = 4;

const READONLY_WORKFLOW_STEP_RE =
  /^(?:ls|cat|head|tail|less|more|grep|rg|ag|find|pwd|which|echo|printf|wc|stat|file|tree|git\s+(?:status|diff|log|show|branch))\b/i;

const WORKFLOW_TEMP_DB_NOISE_RE =
  /<PATH:\.db>|\brm\b[^\n]*\.db\b|\bsqlite3\b[^\n]*\.db\b/iu;

const HIGH_VALUE_WORKFLOW_ACTION_RE =
  /(?:check-architecture|\bswift\s+test\b|\bxcodebuild\b|\bnpm\s+run\s+check:purity\b|\bnpm\s+(?:run\s+)?test(?::[a-z0-9_-]+)?\b|\bvitest\b|\bbash\s+scripts\/|\bbash\s+Tools\/|\bnode\s+probes\/|\bmvn\b|\bmcak\b)/iu;

const PROHIBITION_CUE_RE =
  /(?:禁止|严禁|不得|不要|不可|切忌|勿|avoid|forbidden|never|must\s+not|do\s+not|forbid)/iu;

const PROHIBITION_OR_CONFIRM_CUE_RE =
  /(?:禁止|严禁|不得|不要|不可|未经|确认|拦截|切忌|勿|forbidden|never|must\s+not|confirm)/iu;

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
  signal_fingerprint     TEXT,
  target_paths_json      TEXT NOT NULL,
  content_hash           TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'draft',
  evidence_signal_ids    TEXT NOT NULL,
  violation_count        INTEGER NOT NULL DEFAULT 0,
  last_hit_at            INTEGER,
  created_at             INTEGER NOT NULL,
  adopted_at             INTEGER,
  ai_review_json         TEXT,
  ai_reviewed_at         INTEGER,
  source_digest          TEXT,
  final_content          TEXT,
  dismiss_reason         TEXT
);
CREATE INDEX IF NOT EXISTS idx_assets_fp ON assets(fingerprint, status);
`;

const ASSETS_REVIEW_COLUMNS: readonly (readonly [string, string])[] = [
  ['signal_fingerprint', 'TEXT'],
  ['ai_review_json', 'TEXT'],
  ['ai_reviewed_at', 'INTEGER'],
  ['source_digest', 'TEXT'],
  ['final_content', 'TEXT'],
  ['dismiss_reason', 'TEXT'],
];

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as readonly {
    readonly name?: unknown;
  }[];
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string' && row.name.length > 0) {
      cols.add(row.name);
    }
  }
  return cols;
}

export function ensureAssetsReviewColumns(db: DatabaseSync): void {
  const cols = getTableColumns(db, 'assets');
  for (const [colName, colType] of ASSETS_REVIEW_COLUMNS) {
    if (!cols.has(colName)) {
      db.exec(`ALTER TABLE assets ADD COLUMN ${colName} ${colType};`);
    }
  }
}

function computeCandidateSourceDigest(
  title: string,
  draftContent: string,
  evidences: readonly AssetEvidenceSnippet[],
): string {
  const raw = `${title}\n${draftContent}\n${evidences.map((e) => e.id).join(',')}`;
  return sha1Hex(raw).slice(0, 16);
}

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
  const violatedUpgradeBonus =
    candidate.violatedAssetId !== undefined
      ? 10_000 + Math.max(1, candidate.violationCount ?? 1) * 100
      : 0;
  const sourceBonus =
    candidate.source === 'verdict_cluster'
      ? 65
      : candidate.source === 'live_correction'
        ? 45
        : 0;
  const exportKindBonus =
    candidate.exportKind === 'l3_hook'
      ? 140
      : candidate.exportKind === 'l2_skill'
        ? 120
        : 0;
  return (
    violatedUpgradeBonus +
    exportKindBonus +
    sourceBonus +
    candidate.distinctSessionCount * 25 +
    candidate.hitCount * 12 +
    candidate.confidence * 20
  );
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

function extractSignalFingerprint(candidate: AssetCandidate): string {
  const raw = asNonEmptyString(candidate.rawSignalFingerprint);
  if (raw !== undefined) {
    return raw;
  }
  const signalMatch = /^signal:[^:]+:[^:]+:(.+)$/u.exec(candidate.fingerprint);
  if (signalMatch?.[1] !== undefined && signalMatch[1].length > 0) {
    return signalMatch[1];
  }
  return candidate.fingerprint;
}

function resolveEffectiveProjectKey(
  candidate: AssetCandidate,
  scope: 'project' | 'global',
): string | null {
  if (scope === 'global') {
    return null;
  }
  return (
    asNonEmptyString(candidate.projectKey) ??
    asNonEmptyString(candidate.projectCwd) ??
    candidate.projectName
  );
}

const L0_SMALL_TASK_RE =
  /(?:小活|小改|确定性小改|1~2\s*个?文件|1-2\s*个?文件|单文件|简单修改).{0,18}(?:直改|直接改|原地改|原地完成|别建清单|不建清单|别列清单|不列清单|别派子代理|不派子代理|别拆子任务|不拆子任务|跳过清单|无需清单)|(?:别建|不建|别列|不列|不要建|禁止建)\s*(?:步骤|阶段|任务)?清单.{0,18}(?:小活|小改|1~2|子代理|直改)/iu;

const L0_CHECKLIST_ANCHOR_RE =
  /(?:≥?\s*3\s*(?:步|个?文件)|多文件|跨模块|多模块).{0,24}(?:先建|先列|首轮.{0,8}建|建立).{0,14}(?:3~8|3-8)?\s*(?:步|阶段|任务)?清单|(?:TodoWrite|TaskCreate|TaskUpdate|update_plan|update_steps).{0,24}(?:3~8|3-8|阶段清单|清单锚定)/iu;

const L0_DISJOINT_SUBAGENT_RE =
  /(?:并行|并发|多(?:个|路)?)\s*(?:子代理|子任务|subagent).{0,24}(?:文件.{0,8}互斥|互斥|隔离|独占|不重叠|disjoint|所有权)|(?:文件(?:所有权)?互斥|所有权互斥).{0,24}(?:子代理|子任务|subagent)/iu;

const L0_TARGETED_VERIFY_FIRST_RE =
  /(?:先跑|优先(?:跑|运行|执行)|先执行).{0,16}(?:定向|受影响(?:模块)?|相关|局部)\s*(?:单测|测试|校验).{0,24}(?:再|后).{0,12}(?:全量|完整|全部)|(?:精准校验前移|定向单测优先)/iu;

/**
 * 识别与 L0 全局效率围栏 4 个 Playbook 主题同义的泛化方法论规则，防止 L1 全局规则与 L0 撞车。
 */
export function overlapsL0EfficiencyPlaybook(text: string): boolean {
  const normalized = collapseWs(text);
  if (normalized.length === 0) {
    return false;
  }
  return (
    L0_SMALL_TASK_RE.test(normalized) ||
    L0_CHECKLIST_ANCHOR_RE.test(normalized) ||
    L0_DISJOINT_SUBAGENT_RE.test(normalized) ||
    L0_TARGETED_VERIFY_FIRST_RE.test(normalized)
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
  ensureAssetsReviewColumns(db);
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

interface VerifyFamilySpec {
  readonly key: string;
  readonly matchRe: RegExp;
  readonly whenModified: readonly string[];
  readonly requireVerify: string;
  readonly label: string;
  readonly verifyHint: string;
  readonly blockedExample: string;
  readonly allowedExample: string;
}

const VERIFY_FAMILY_SPECS: readonly VerifyFamilySpec[] = [
  {
    key: 'check_purity',
    matchRe: /(?:\bnpm\s+run\s+check:purity\b|\bcheck:purity\b)/iu,
    whenModified: ['src/domain/**', 'src/ports/**', '**/*.ts'],
    requireVerify: 'check:purity',
    label: '领域纯净度校验 (check:purity)',
    verifyHint: 'npm run check:purity',
    blockedExample: '修改 src/domain/foo.ts 后未运行 npm run check:purity 直接交付',
    allowedExample: '修改后执行 npm run check:purity 且退出码为 0',
  },
  {
    key: 'typecheck',
    matchRe: /(?:\bnpm\s+run\s+typecheck\b|\bpnpm\s+typecheck\b|\btypecheck\b|\btsc\b)/iu,
    whenModified: ['**/*.ts', '**/*.tsx'],
    requireVerify: 'npm\\s+run\\s+typecheck|\\btsc\\b',
    label: 'TypeScript 类型检查',
    verifyHint: 'npm run typecheck',
    blockedExample: '修改 .ts 文件后未运行 npm run typecheck 直接交付',
    allowedExample: '修改后运行 npm run typecheck 通过',
  },
  {
    key: 'vitest',
    matchRe: /(?:\b(?:npx\s+)?vitest\b|\bnpm\s+(?:run\s+)?test(?::[a-z0-9_-]+)?\b)/iu,
    whenModified: ['src/**/*.ts', 'packages/**/*.ts', 'tests/**/*.ts'],
    requireVerify: '\\bvitest\\b|\\bnpm\\s+(?:run\\s+)?test\\b',
    label: 'Vitest 单元测试校验',
    verifyHint: 'npx vitest run',
    blockedExample: '修改源码后未运行 vitest / npm test 直接汇报完成',
    allowedExample: '运行 npx vitest run 全部通过后交付',
  },
  {
    key: 'swift_test',
    matchRe: /\bswift\s+test\b/iu,
    whenModified: ['**/*.swift'],
    requireVerify: '\\bswift\\s+test\\b',
    label: 'Swift 单元测试校验',
    verifyHint: 'swift test',
    blockedExample: '修改 Swift 源码后未执行 swift test 直接交付',
    allowedExample: '执行 swift test 通过后交付',
  },
  {
    key: 'xcodebuild',
    matchRe: /\bxcodebuild\b.*\bbuild\b/iu,
    whenModified: ['**/*.swift', '**/*.xcodeproj/**'],
    requireVerify: '\\bxcodebuild\\b.*\\bbuild\\b',
    label: 'Xcode 编译构建校验',
    verifyHint: 'xcodebuild build',
    blockedExample: '修改 macOS 工程后未跑通 xcodebuild build 直接交付',
    allowedExample: '执行 xcodebuild build 成功后交付',
  },
  {
    key: 'check_arch',
    matchRe: /\bcheck-architecture\b/iu,
    whenModified: ['**/*.swift', '**/*.ts', '**/*.java'],
    requireVerify: 'check-architecture',
    label: '架构红线脚本校验',
    verifyHint: 'bash scripts/check-architecture.sh',
    blockedExample: '改动核心模块后未执行 check-architecture 校验',
    allowedExample: '执行 check-architecture 校验通过后交付',
  },
  {
    key: 'mcak',
    matchRe: /\bmcak\b/iu,
    whenModified: ['macos/**/*.swift', '**/*.swift'],
    requireVerify: '\\bmcak\\b',
    label: 'macOS App 构建与签名校验 (mcak)',
    verifyHint: 'mcak dev',
    blockedExample: '修改 macOS App 后跳过 mcak 构建与签名检查直接汇报',
    allowedExample: '执行 mcak dev 构建签名通过后交付',
  },
  {
    key: 'mvn',
    matchRe: /\bmvn\s+(?:test|verify|install|compile)\b/iu,
    whenModified: ['**/*.java', '**/pom.xml'],
    requireVerify: '\\bmvn\\s+(?:test|verify|install)\\b',
    label: 'Maven 构建与单测校验',
    verifyHint: 'mvn install',
    blockedExample: '修改 Java 代码后未执行 mvn install / mvn test 直接提交',
    allowedExample: '执行 mvn test / mvn install 通过后交付',
  },
  {
    key: 'pytest',
    matchRe: /\bpytest\b/iu,
    whenModified: ['**/*.py'],
    requireVerify: '\\bpytest\\b',
    label: 'Pytest 单元测试校验',
    verifyHint: 'pytest',
    blockedExample: '修改 Python 代码后未运行 pytest 直接交付',
    allowedExample: '运行 pytest 全部通过后交付',
  },
];

function inferCommandGuardAction(text: string, defaultAction: 'deny' | 'confirm'): 'deny' | 'confirm' {
  if (/(?:未经[^。\n]{0,12}确认|确认后|弹窗确认)/u.test(text)) {
    return 'confirm';
  }
  return defaultAction;
}

function buildPolicyPreviewDiff(envelope: PolicyDraftEnvelope): string {
  const modeText =
    envelope.kind === 'codeRule'
      ? '改文件前 5ms 自动拦截'
      : envelope.kind === 'commandGuard'
        ? envelope.rule.action === 'deny'
          ? '执行命令前直接拦截'
          : '执行命令前弹窗/拦截'
        : '交付与提交前自动核验';
  const scopeText =
    envelope.kind === 'codeRule'
      ? envelope.rule.files.join(', ')
      : envelope.kind === 'commandGuard'
        ? envelope.rule.pattern
        : envelope.rule.whenModified.join(', ');
  const ruleText =
    envelope.kind === 'deliveryContract'
      ? `${envelope.rule.label}（需通过：${envelope.rule.verifyHint}）`
      : envelope.rule.reason;
  return [
    `+ 生效方式：${modeText}`,
    `+ 作用范围：${scopeText}`,
    `+ 拦截规则：${ruleText}`,
    `+ ❌ 会拦截：${envelope.examples.blocked}`,
    `+ ✅ 会放行：${envelope.examples.allowed}`,
  ].join('\n');
}

function compileCodeProtectPathRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
): PolicyDraftEnvelope | undefined {
  if (!PROHIBITION_CUE_RE.test(text)) {
    return undefined;
  }

  if (/\bthrift\b/iu.test(text) && /(?:生成|产物|generated|auto-?generated|\.java)/iu.test(text)) {
    const files = ['**/generated/**', '**/*Thrift*.java', '**/thrift-gen/**'];
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        protectPath: true,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'Thrift 生成产物路径保护',
      triggerSummary: files.join(', '),
      examples: {
        blocked: 'src/main/java/com/example/generated/OrderThrift.java',
        allowed: 'src/main/java/com/example/service/OrderService.java',
      },
    };
  }

  if (
    /(?:lockfile|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Podfile\.lock|Cargo\.lock)/iu.test(
      text,
    )
  ) {
    const files = [
      '**/package-lock.json',
      '**/yarn.lock',
      '**/pnpm-lock.yaml',
      '**/Cargo.lock',
      '**/Podfile.lock',
    ];
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        protectPath: true,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '依赖锁文件 (lockfile) 路径保护',
      triggerSummary: files.join(', '),
      examples: {
        blocked: 'package-lock.json',
        allowed: 'package.json',
      },
    };
  }

  if (
    /(?:node_modules|\bdist\/?\b|\bbuild\/?\b|构建产物|编译产物|依赖目录)/iu.test(text) &&
    /(?:改|修改|编辑|写入|直改|edit|modify|write|touch)/iu.test(text)
  ) {
    const files: string[] = [];
    if (/node_modules|依赖目录/iu.test(text)) files.push('**/node_modules/**');
    if (/\bdist\/?\b|构建产物|编译产物/iu.test(text)) files.push('**/dist/**');
    if (/\bbuild\/?\b|构建产物|编译产物/iu.test(text)) files.push('**/build/**');
    if (files.length === 0) {
      files.push('**/node_modules/**', '**/dist/**', '**/build/**');
    }
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        protectPath: true,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '构建产物/依赖目录路径保护',
      triggerSummary: files.join(', '),
      examples: {
        blocked: files[0]!.includes('node_modules') ? 'node_modules/pkg/index.js' : 'dist/index.js',
        allowed: 'src/index.ts',
      },
    };
  }

  return undefined;
}

function compileCodeForbidPatternRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
): PolicyDraftEnvelope | undefined {
  if (!PROHIBITION_CUE_RE.test(text)) {
    return undefined;
  }

  // 1. Java Util / Impl static inner class or enum
  if (
    /(?:util|impl|工具类|实现类)/iu.test(text) &&
    /(?:静态内部类|静态枚举|static\s+(?:class|enum|inner))/iu.test(text)
  ) {
    const files = ['**/*Util.java', '**/*Impl.java'];
    const forbidPattern = '\\bstatic\\s+(?:class|enum)\\b';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'Java Util/Impl 禁止静态内部类/枚举',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'public static class Helper {} (FooUtil.java)',
        allowed: 'public class Helper {} (standalone Helper.java)',
      },
    };
  }

  // 2. Java JSON snake_case annotations
  if (
    /(?:json|jackson|fastjson|gson|序列化|反序列化)/iu.test(text) &&
    /(?:蛇形|snake_case|下划线|JsonProperty|JSONField|SerializedName)/iu.test(text)
  ) {
    const files = ['**/*.java'];
    const forbidPattern = '@(?:JsonProperty|JSONField|SerializedName)\\(\\s*"[a-z0-9]+_[a-z0-9_]+"';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'Java JSON 禁止蛇形命名映射',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: '@JsonProperty("user_id")',
        allowed: '@JsonProperty("userId")',
      },
    };
  }

  // 3. log.warn
  if (/\blog\.warn\b/iu.test(text)) {
    const files = /\.java\b|\bjava\b/iu.test(text)
      ? ['**/*.java']
      : /\.(?:ts|tsx)\b|\btypescript\b/iu.test(text)
        ? ['**/*.ts', '**/*.tsx']
        : ['**/*.java', '**/*.ts', '**/*.js'];
    const forbidPattern = '\\blog\\.warn\\s*\\(';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止使用 log.warn',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'log.warn("unexpected state: {}", id);',
        allowed: 'log.error("unexpected state: {}", id);',
      },
    };
  }

  // 4. SwiftUI .blur( / .compositingGroup(
  const hasBlur = /\.blur\s*\(/iu.test(text);
  const hasCompositingGroup = /\.compositingGroup\s*\(/iu.test(text);
  if (hasBlur || hasCompositingGroup) {
    const files = ['**/*.swift'];
    const forbidPattern =
      hasBlur && hasCompositingGroup
        ? '\\.(?:blur|compositingGroup)\\s*\\('
        : hasBlur
          ? '\\.blur\\s*\\('
          : '\\.compositingGroup\\s*\\(';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'SwiftUI 渲染红线拦截',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: hasBlur ? '.blur(radius: 8)' : '.compositingGroup()',
        allowed: '.background(.ultraThinMaterial)',
      },
    };
  }

  // 5. console.log
  if (/\bconsole\.log\b/iu.test(text)) {
    const files = ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'];
    const exclude = ['**/*.test.ts', '**/*.test.js', '**/tests/**'];
    const forbidPattern = '\\bconsole\\.log\\s*\\(';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        exclude,
        forbidPattern,
        severity: /(?:严禁|禁止|不得)/u.test(text) ? 'red' : 'amber',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止在生产代码残留 console.log',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'console.log("debug payload", data);',
        allowed: 'logger.debug({ data }, "debug payload");',
      },
    };
  }

  // 6. pkill -9 / kill -9 inside source code/scripts
  if (
    /\bp?kill\s+-9\b/iu.test(text) &&
    /(?:代码中|源码|脚本中|\.(?:ts|js|swift|sh|py)\b|Process|NSTask)/iu.test(text)
  ) {
    const files = ['**/*.ts', '**/*.js', '**/*.swift', '**/*.sh'];
    const forbidPattern = '\\bp?kill\\s+-9\\b';
    return {
      kind: 'codeRule',
      rule: {
        id: `sf-code-${shortId}`,
        files,
        forbidPattern,
        severity: 'red',
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止在代码/脚本中写入 kill -9 / pkill -9',
      triggerSummary: `${files.join(', ')} (${forbidPattern})`,
      examples: {
        blocked: 'pkill -9 AgentPulseNotch',
        allowed: 'pkill -TERM AgentPulseNotch',
      },
    };
  }

  return undefined;
}

function compileCommandGuardRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
  recommendedTarget?: ExportTarget,
): PolicyDraftEnvelope | undefined {
  if (!PROHIBITION_OR_CONFIRM_CUE_RE.test(text)) {
    return undefined;
  }

  if (/\bgit\s+reset\s+--hard\b/iu.test(text)) {
    const pattern = '\\bgit\\s+reset\\s+--hard\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git reset --hard 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git reset --hard HEAD~1',
        allowed: 'git status && git diff',
      },
    };
  }

  if (/(?:\bgit\s+push\s+(?:--force|-f|--force-with-lease)\b|强推)/iu.test(text)) {
    const pattern = '\\bgit\\s+push\\s+(?:--force|-f|--force-with-lease)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git push --force 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git push --force origin main',
        allowed: 'git push origin feat/safe',
      },
    };
  }

  if (
    /(?:\bgit\s+(?:checkout\s+-b|switch\s+-c)\b|(?:创建|新建|切|切换)[^。\n]{0,16}(?:新)?分支)/iu.test(
      text,
    )
  ) {
    const pattern = '\\bgit\\s+(?:checkout\\s+-b|switch\\s+-c)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止擅自创建新分支',
      triggerSummary: pattern,
      examples: {
        blocked: 'git checkout -b feat/auto-new',
        allowed: 'git status && git branch --show-current',
      },
    };
  }

  if (
    /(?:(?:\bgit\s+(?:add|push)|push|推送|提交|暂存)[^。\n]{0,24}\bmock\b|\bmock\b[^。\n]{0,20}(?:push|推送|提交|git))/iu.test(
      text,
    )
  ) {
    const pattern = '\\bgit\\s+(?:add|push).*[Mm][Oo][Cc][Kk]';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止提交/推送本地 mock 文件',
      triggerSummary: pattern,
      examples: {
        blocked: 'git push origin mock-test && git add local-mock.json',
        allowed: 'git add src/domain/types.ts',
      },
    };
  }

  if (
    /(?:\bgit\s+merge\s+(?:origin\/)?(?:stage|main|master)\b|(?:合并|merge)[^。\n]{0,24}\b(?:stage|main|master)\b)/iu.test(
      text,
    )
  ) {
    const pattern = '\\bgit\\s+merge\\s+(?:origin\\/)?(?:stage|main|master)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止直接合并主干/stage 分支',
      triggerSummary: pattern,
      examples: {
        blocked: 'git merge main',
        allowed: 'git diff main...HEAD',
      },
    };
  }

  if (/\bp?kill\s+-9\b/iu.test(text)) {
    const pattern = '\\bp?kill\\s+-9\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '禁止 kill -9 / pkill -9 强杀进程',
      triggerSummary: pattern,
      examples: {
        blocked: 'pkill -9 AgentPulseNotch',
        allowed: 'pkill -TERM AgentPulseNotch',
      },
    };
  }

  if (/\brm\s+-[a-zA-Z]*(?:rf|fr)\b/iu.test(text)) {
    const pattern = '\\brm\\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'deny'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: '高危 rm -rf 命令门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'rm -rf ./dist',
        allowed: 'rm ./tmp-single-file.log',
      },
    };
  }

  const guardsCommit =
    /(?:\bgit\s+commit\b|(?:禁止|严禁|不得|不要|未经)[^。\n]{0,24}\bcommit\b)/iu.test(text);
  const guardsPush =
    /(?:\bgit\s+push\b|(?:禁止|严禁|不得|不要|未经)[^。\n]{0,24}\bpush\b)/iu.test(text);

  if (guardsCommit && guardsPush) {
    const pattern = '\\bgit\\s+(?:commit|push)\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git commit / push 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git commit -m "auto" && git push',
        allowed: 'git status && git diff --stat',
      },
    };
  }
  if (guardsCommit) {
    const pattern = '\\bgit\\s+commit\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git commit 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git commit -m "auto"',
        allowed: 'git diff --staged',
      },
    };
  }
  if (guardsPush) {
    const pattern = '\\bgit\\s+push\\b';
    return {
      kind: 'commandGuard',
      rule: {
        id: `sf-guard-${shortId}`,
        pattern,
        action: inferCommandGuardAction(text, 'confirm'),
        reason,
        source: 'smartflow',
        assetId,
      },
      humanLabel: 'git push 门禁',
      triggerSummary: pattern,
      examples: {
        blocked: 'git push origin HEAD',
        allowed: 'git status',
      },
    };
  }

  if (recommendedTarget === 'L3_HOOK') {
    const backtickMatch = /`([a-zA-Z0-9_.-]+(?:\s+[a-zA-Z0-9_./-]+)?)`/u.exec(text);
    const cmdCandidate = backtickMatch?.[1]?.trim();
    if (
      cmdCandidate !== undefined &&
      /^(?:rm|npm|pnpm|yarn|docker|kubectl|terraform|git)\b/iu.test(cmdCandidate)
    ) {
      const tokens = cmdCandidate.split(/\s+/u).slice(0, 2);
      const pattern = `\\b${tokens.map((t) => escapeRegExp(t)).join('\\s+')}\\b`;
      if (validateSafeRegexPattern(pattern, 'pattern').ok) {
        return {
          kind: 'commandGuard',
          rule: {
            id: `sf-guard-${shortId}`,
            pattern,
            action: 'confirm',
            reason,
            source: 'smartflow',
            assetId,
          },
          humanLabel: `${tokens.join(' ')} 命令门禁`,
          triggerSummary: pattern,
          examples: {
            blocked: cmdCandidate,
            allowed: 'git status',
          },
        };
      }
    }
  }

  return undefined;
}

function compileDeliveryContractRule(
  text: string,
  shortId: string,
  assetId: string,
  reason: string,
): PolicyDraftEnvelope | undefined {
  const hasDeliveryCue =
    /(?:改完|修改[^。\n]{0,24}后|提交前|交付前|完成前|推送前|发版前|before\s+(?:commit|push|delivery|pr)|after\s+(?:edit|modify))[^。\n]{0,36}(?:必须|务必|需要|一定|一律|先)?(?:跑|运行|执行|通过|校验|验证|run|pass)/iu.test(
      text,
    ) ||
    /(?:必须|一律)(?:运行|执行|跑通|通过)[^。\n]{0,24}(?:typecheck|vitest|swift\s+test|check:purity|check-architecture|mcak|mvn\s+(?:test|verify|install)|pytest)/iu.test(
      text,
    );
  if (!hasDeliveryCue) {
    return undefined;
  }

  const matchedSpecs = VERIFY_FAMILY_SPECS.filter((spec) => spec.matchRe.test(text));
  if (matchedSpecs.length === 0) {
    return undefined;
  }

  const whenModified = [...new Set(matchedSpecs.flatMap((s) => s.whenModified))];
  const requireVerify = [...new Set(matchedSpecs.map((s) => s.requireVerify))];
  const verifyHint = matchedSpecs.map((s) => s.verifyHint).join(' && ');
  const label =
    matchedSpecs.length === 1
      ? matchedSpecs[0]!.label
      : clipText(reason, 48);

  return {
    kind: 'deliveryContract',
    rule: {
      id: `sf-contract-${shortId}`,
      whenModified,
      requireVerify,
      label,
      verifyHint,
      source: 'smartflow',
      assetId,
    },
    humanLabel: label,
    triggerSummary: `${whenModified.join(', ')} -> ${verifyHint}`,
    examples: {
      blocked: matchedSpecs[0]!.blockedExample,
      allowed: matchedSpecs[0]!.allowedExample,
    },
  };
}

export function compilePolicyDraftForCandidate(params: {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly canonicalTopic?: string;
  readonly recommendedTarget?: ExportTarget;
}): PolicyDraftEnvelope | undefined {
  const combined = `${params.title}\n${params.body}${params.canonicalTopic ? `\n${params.canonicalTopic}` : ''}`;
  const shortId = params.id.replace(/^sf_(?:cluster|sig|contract|upgrade)_/u, '');
  const reason = clipText(cleanRuleTitle(params.title), 120);

  return (
    compileCodeProtectPathRule(combined, shortId, params.id, reason) ??
    compileCodeForbidPatternRule(combined, shortId, params.id, reason) ??
    compileDeliveryContractRule(combined, shortId, params.id, reason) ??
    compileCommandGuardRule(combined, shortId, params.id, reason, params.recommendedTarget)
  );
}

function mapCategoryToTopic(category: string): HandbookRuleTopic {
  if (category === 'boundary') return 'boundary';
  if (category === 'trap') return 'trap';
  if (category === 'human_sop' || category === 'tool_routing') return 'workflow';
  return 'context';
}

function mapCategoryLabelToTopic(categoryLabel: string): HandbookRuleTopic {
  if (categoryLabel === '协作红线') return 'boundary';
  if (categoryLabel === '历史避坑') return 'trap';
  if (categoryLabel === '标准流程' || categoryLabel === '工具路由') return 'workflow';
  return 'context';
}

function extractHandbookRuleBody(draftContent: string, fallbackTitle: string): string {
  const lines = draftContent
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith('### ');
    });
  if (lines.length === 0) {
    return fallbackTitle;
  }
  if (lines.length === 1 && lines[0]!.trim().startsWith('- ')) {
    return lines[0]!.trim().slice(2).trim();
  }
  return lines.join('\n').trim();
}

function formatCandidateEvidence(candidate: AssetCandidate): string {
  const sessionNote = `${candidate.distinctSessionCount} 个会话`;
  const firstQuote = candidate.evidences[0]?.quote?.trim();
  if (firstQuote !== undefined && firstQuote.length > 0) {
    return `${sessionNote} · ${clipText(firstQuote, 36)}`;
  }
  return sessionNote;
}

function parseCachedAiReview(raw: unknown): AssetAiReview | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.candidateId !== 'string' ||
      typeof obj.verdict !== 'string' ||
      typeof obj.summary !== 'string' ||
      !Array.isArray(obj.proposals)
    ) {
      return undefined;
    }
    return parsed as AssetAiReview;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const str = asNonEmptyString(item);
    if (str !== undefined && !out.includes(str)) {
      out.push(str);
    }
  }
  return out;
}

function validateSafeRegexPattern(
  rawPattern: unknown,
  fieldName: string,
): { readonly ok: true; readonly pattern: string } | { readonly ok: false; readonly message: string } {
  const pattern = asNonEmptyString(rawPattern);
  if (pattern === undefined) {
    return { ok: false, message: `规则语法校验未通过：${fieldName} 不能为空` };
  }
  if (CATASTROPHIC_REGEX_RE.test(pattern)) {
    return {
      ok: false,
      message: `规则语法校验未通过：${fieldName} 不能使用无边界全匹配正则 (${pattern})`,
    };
  }
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'u');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `规则语法校验未通过：${fieldName} 不是合法正则 (${detail})`,
    };
  }
  if (
    re.test('') ||
    (re.test('echo benign_safe_command_1') &&
      re.test('ls -la /tmp/workspace') &&
      re.test('npm run build'))
  ) {
    return {
      ok: false,
      message: `规则语法校验未通过：${fieldName} 过于宽泛，会误伤正常输入`,
    };
  }
  return { ok: true, pattern };
}

function parseAndValidateL3Rule(
  draftContent: string,
  candidateId: string,
): { readonly ok: true; readonly parsed: ParsedL3Rule } | { readonly ok: false; readonly message: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(draftContent);
  } catch {
    return { ok: false, message: '规则语法校验未通过：L3 规则草案不是合法 JSON' };
  }

  const root = asRecord(raw);
  if (root === undefined) {
    return { ok: false, message: '规则语法校验未通过：L3 规则必须是 JSON 对象' };
  }

  const shortId = candidateId.replace(/^sf_(?:cluster|sig|contract|upgrade)_/u, '');
  const wrapperKind = asNonEmptyString(root.kind);
  const targetObj = wrapperKind !== undefined ? asRecord(root.rule) : root;
  if (targetObj === undefined) {
    return { ok: false, message: '规则语法校验未通过：包装对象缺少 rule 字段' };
  }

  if (wrapperKind === undefined || wrapperKind === 'commandGuard') {
    const patternCheck = validateSafeRegexPattern(targetObj.pattern, 'pattern');
    if (!patternCheck.ok) {
      return patternCheck;
    }
    const action = targetObj.action;
    if (action !== 'deny' && action !== 'confirm') {
      return {
        ok: false,
        message: '规则语法校验未通过：CommandGuardRule.action 必须是 deny 或 confirm',
      };
    }
    const reason = asNonEmptyString(targetObj.reason);
    if (reason === undefined) {
      return { ok: false, message: '规则语法校验未通过：CommandGuardRule.reason 不能为空' };
    }
    const id = asNonEmptyString(targetObj.id) ?? `sf-guard-${shortId}`;
    const enabled = typeof targetObj.enabled === 'boolean' ? targetObj.enabled : undefined;
    const rule: CommandGuardRule = {
      id,
      pattern: patternCheck.pattern,
      action,
      reason,
      ...(enabled === undefined ? {} : { enabled }),
      assetId: asNonEmptyString(targetObj.assetId) ?? candidateId,
      source:
        targetObj.source === 'manual' || targetObj.source === 'smartflow'
          ? targetObj.source
          : 'smartflow',
    };
    return { ok: true, parsed: { kind: 'commandGuard', rule } };
  }

  if (wrapperKind === 'codeRule') {
    const files = readStringArray(targetObj.files);
    if (files.length === 0) {
      return { ok: false, message: '规则语法校验未通过：CodeRedlineRule.files 不能为空' };
    }
    const reason = asNonEmptyString(targetObj.reason);
    if (reason === undefined) {
      return { ok: false, message: '规则语法校验未通过：CodeRedlineRule.reason 不能为空' };
    }
    const protectPath = targetObj.protectPath === true;
    let forbidPattern: string | undefined;
    if (!protectPath || targetObj.forbidPattern !== undefined) {
      const check = validateSafeRegexPattern(targetObj.forbidPattern, 'forbidPattern');
      if (!check.ok) {
        return check;
      }
      forbidPattern = check.pattern;
    }
    const rawSeverity = targetObj.severity;
    const severity: PolicySeverity = rawSeverity === 'amber' ? 'amber' : 'red';
    const exclude = readStringArray(targetObj.exclude);
    const fixHint = asNonEmptyString(targetObj.fixHint);
    const ignoreCommentLines =
      typeof targetObj.ignoreCommentLines === 'boolean'
        ? targetObj.ignoreCommentLines
        : undefined;
    const enabled = typeof targetObj.enabled === 'boolean' ? targetObj.enabled : undefined;
    const rule: CodeRedlineRule = {
      id: asNonEmptyString(targetObj.id) ?? `sf-code-${shortId}`,
      files,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(forbidPattern === undefined ? {} : { forbidPattern }),
      ...(protectPath ? { protectPath: true } : {}),
      ...(ignoreCommentLines === undefined ? {} : { ignoreCommentLines }),
      severity,
      reason,
      ...(fixHint === undefined ? {} : { fixHint }),
      ...(enabled === undefined ? {} : { enabled }),
      assetId: asNonEmptyString(targetObj.assetId) ?? candidateId,
      source:
        targetObj.source === 'manual' || targetObj.source === 'smartflow'
          ? targetObj.source
          : 'smartflow',
    };
    return { ok: true, parsed: { kind: 'codeRule', rule } };
  }

  if (wrapperKind === 'deliveryContract') {
    const whenModified = readStringArray(targetObj.whenModified);
    if (whenModified.length === 0) {
      return {
        ok: false,
        message: '规则语法校验未通过：DeliveryContractRule.whenModified 不能为空',
      };
    }
    if (!Array.isArray(targetObj.requireVerify) || targetObj.requireVerify.length === 0) {
      return {
        ok: false,
        message: '规则语法校验未通过：DeliveryContractRule.requireVerify 不能为空',
      };
    }
    const requireVerify: string[] = [];
    for (const rawEntry of targetObj.requireVerify) {
      const check = validateSafeRegexPattern(rawEntry, 'requireVerify');
      if (!check.ok) {
        return check;
      }
      requireVerify.push(check.pattern);
    }
    const label = asNonEmptyString(targetObj.label);
    const verifyHint = asNonEmptyString(targetObj.verifyHint);
    if (label === undefined || verifyHint === undefined) {
      return {
        ok: false,
        message: '规则语法校验未通过：DeliveryContractRule 缺少 label 或 verifyHint',
      };
    }
    const exclude = readStringArray(targetObj.exclude);
    const enabled = typeof targetObj.enabled === 'boolean' ? targetObj.enabled : undefined;
    const rule: DeliveryContractRule = {
      id: asNonEmptyString(targetObj.id) ?? `sf-contract-${shortId}`,
      whenModified,
      ...(exclude.length > 0 ? { exclude } : {}),
      requireVerify,
      label,
      verifyHint,
      ...(enabled === undefined ? {} : { enabled }),
      assetId: asNonEmptyString(targetObj.assetId) ?? candidateId,
      source:
        targetObj.source === 'manual' || targetObj.source === 'smartflow'
          ? targetObj.source
          : 'smartflow',
    };
    return { ok: true, parsed: { kind: 'deliveryContract', rule } };
  }

  return {
    ok: false,
    message: `规则语法校验未通过：不支持的 L3 规则类型 ${wrapperKind}`,
  };
}

function ensureSmartFlowMarkerInMarkdown(
  draftContent: string,
  candidateId: string,
  mode: 'agents' | 'rulebook',
): string {
  const marker = `smartflow-asset: ${candidateId}`;
  const trimmed = draftContent.trim();
  if (trimmed.includes(marker)) {
    return trimmed;
  }
  const comment = `<!-- ${marker} -->`;
  return mode === 'rulebook' ? `${trimmed} ${comment}` : `${comment}\n${trimmed}`;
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

function sanitizeSlugPart(raw: string, maxLen = 20): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, maxLen)
    .replace(/-+$/gu, '');
  return cleaned.length > 0 ? cleaned : 'project';
}

function classifyWorkflowAction(steps: readonly ExecutableSkillStep[]): {
  readonly tag: string;
  readonly label: string;
} {
  const joined = steps.map((s) => s.command).join('\n');
  if (/check-architecture/iu.test(joined)) return { tag: 'arch-check', label: '架构校验' };
  if (/\bmcak\b/iu.test(joined)) return { tag: 'mcak-flow', label: 'App 构建与签名' };
  if (/\bswift\s+test\b/iu.test(joined)) return { tag: 'swift-test', label: 'Swift 单测' };
  if (/\bxcodebuild\b/iu.test(joined)) return { tag: 'xcode-build', label: 'Xcode 编译' };
  if (/check:purity/iu.test(joined)) return { tag: 'purity-check', label: '纯净度校验' };
  if (/\bvitest\b|\bnpm\s+(?:run\s+)?test/iu.test(joined)) {
    return { tag: 'test-verify', label: '单测验证' };
  }
  if (/\bmvn\b/iu.test(joined)) return { tag: 'mvn-verify', label: 'Maven 校验' };
  return { tag: 'script-flow', label: '脚本执行' };
}

function extractExecutableSkillFromDraft(
  effectiveDraft: string,
  fallbackDraft: string,
  targetPath: string,
): { readonly slug: string; readonly steps: readonly ExecutableSkillStep[] } {
  const slugMatch =
    /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(effectiveDraft) ??
    /<!--\s*vigil-executable-skill\s+slug=([a-z0-9_-]+)\s*-->/u.exec(fallbackDraft);
  const slug = slugMatch?.[1] ?? basename(dirname(targetPath));

  const bashBlockMatch = /```(?:bash|sh)?\r?\n([\s\S]*?)```/u.exec(effectiveDraft);
  const steps: ExecutableSkillStep[] = [];
  if (bashBlockMatch !== null) {
    for (const rawLine of (bashBlockMatch[1] ?? '').split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (
        line.length === 0 ||
        line.startsWith('#') ||
        line === 'set -euo pipefail'
      ) {
        continue;
      }
      steps.push({ command: line });
    }
  } else {
    for (const rawLine of effectiveDraft.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line.startsWith('$ ')) {
        steps.push({ command: line.slice(2).trim() });
      }
    }
  }

  return { slug, steps };
}

function extractCleanedWorkflowSteps(payload: unknown): ExecutableSkillStep[] {
  if (typeof payload !== 'object' || payload === null) {
    return [];
  }
  const obj = payload as ParsedWorkflowSignalPayload;
  const rawSteps: ExecutableSkillStep[] = [];

  if (Array.isArray(obj.stepSamples) && obj.stepSamples.length > 0) {
    for (const item of obj.stepSamples) {
      if (typeof item !== 'object' || item === null) continue;
      const sample = item as ParsedWorkflowStepSample;
      const samples = Array.isArray(sample.samples)
        ? sample.samples
            .map(asNonEmptyString)
            .filter((s): s is string => s !== undefined)
        : [];
      const skeleton = asNonEmptyString(sample.skeleton);
      const command = collapseWs(samples[0] ?? skeleton ?? '');
      if (command.length === 0) continue;
      rawSteps.push({
        command,
        ...(skeleton === undefined ? {} : { skeleton }),
      });
    }
  } else if (Array.isArray(obj.skeletons)) {
    for (const rawSkel of obj.skeletons) {
      const skel = asNonEmptyString(rawSkel);
      if (skel !== undefined) {
        rawSteps.push({ command: collapseWs(skel), skeleton: skel });
      }
    }
  }

  // Wash adjacent duplicate commands
  const deduped: ExecutableSkillStep[] = [];
  for (const step of rawSteps) {
    const prev = deduped[deduped.length - 1];
    if (prev !== undefined && prev.command.toLowerCase() === step.command.toLowerCase()) {
      continue;
    }
    deduped.push(step);
  }
  return deduped;
}

function isReadOnlyOrNoisyWorkflowStep(cmd: string): boolean {
  const stripped = collapseWs(cmd)
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u, '')
    .trim();
  return stripped.length === 0 || READONLY_WORKFLOW_STEP_RE.test(stripped);
}

export class SqliteAssetWorkbenchAdapter implements AssetWorkbenchPort {
  private readonly dbPath: string;
  private readonly homeDir: string;
  private readonly configPath?: string;
  private readonly pathOpts: VigilPathOptions;
  private readonly handbookStore: FsHandbookStore;

  constructor(options?: SqliteAssetWorkbenchOptions) {
    this.homeDir = options?.homeDir ?? homedir();
    this.dbPath = options?.dbPath ?? join(this.homeDir, '.smartflow', 'trace.db');
    this.configPath =
      options?.homeDir !== undefined
        ? join(this.homeDir, '.smartflow', 'config.json')
        : undefined;
    this.pathOpts = {
      homeDir: this.homeDir,
      ...(options?.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
    };
    this.handbookStore = new FsHandbookStore(this.pathOpts);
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
      const draftReviews = this.loadDraftAiReviews(db);
      const fileCache = new Map<string, string | null>();
      const globalCorpus = this.buildGlobalCorpus(fileCache);
      const projectCorpusCache = new Map<string, CorpusPool>();
      const candidates: AssetCandidate[] = [];

      const {
        candidates: violatedUpgradeCandidates,
        coveredFingerprints: violatedSourceFingerprints,
      } = this.buildViolatedUpgradeCandidates(
        db,
        projectMap,
        handledFingerprints,
        fileCache,
      );
      candidates.push(...violatedUpgradeCandidates);

      const effectiveHandled = new Set<string>([
        ...handledFingerprints,
        ...violatedSourceFingerprints,
      ]);

      const verdictCandidates = this.buildVerdictCandidates(
        db,
        config,
        projectMap,
        effectiveHandled,
        fileCache,
        globalCorpus,
        projectCorpusCache,
      );
      candidates.push(...verdictCandidates);
      candidates.push(
        ...this.buildSignalCandidates(
          db,
          config,
          projectMap,
          effectiveHandled,
          fileCache,
          projectCorpusCache,
        ),
      );
      candidates.push(
        ...this.buildAutoDeliveryContractCandidates(
          db,
          projectMap,
          effectiveHandled,
          verdictCandidates,
          fileCache,
        ),
      );

      try {
        const handledAssetIds = this.loadHandledAssetIds(db);
        const existingIds = new Set(candidates.map((item) => item.id));
        const existingFingerprints = new Set(candidates.map((item) => item.fingerprint));
        const correctionCandidates = this.buildLiveCorrectionCandidates(
          projectMap,
          effectiveHandled,
          handledAssetIds,
        );
        for (const candidate of correctionCandidates) {
          if (
            existingIds.has(candidate.id) ||
            existingFingerprints.has(candidate.fingerprint)
          ) {
            continue;
          }
          existingIds.add(candidate.id);
          existingFingerprints.add(candidate.fingerprint);
          candidates.push(candidate);
        }
      } catch {
        // Fail-open: never break existing candidates if live_correction_events is absent or malformed
      }

      const filteredCandidates = candidates.filter(
        (candidate) =>
          !(
            candidate.scope === 'global' &&
            candidate.exportKind === 'l1_rule' &&
            overlapsL0EfficiencyPlaybook(`${candidate.title}\n${candidate.draftContent}`)
          ),
      );

      const enriched = filteredCandidates.map((candidate) => {
        const matched =
          draftReviews.byFingerprint.get(candidate.fingerprint) ??
          draftReviews.byAssetId.get(candidate.id);
        if (
          matched === undefined ||
          (matched.sourceDigest !== undefined &&
            candidate.sourceDigest !== undefined &&
            matched.sourceDigest !== candidate.sourceDigest)
        ) {
          return candidate;
        }
        return {
          ...candidate,
          aiReview: matched.review,
        };
      });

      const rankedCandidates = this.rankAndCapCandidates(enriched);
      return this.attachShadowReplay(db, rankedCandidates);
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

  buildReviewContext(candidateId: string): AssetReviewContext | undefined {
    const candidate = this.listCandidates().find((item) => item.id === candidateId);
    if (candidate === undefined) {
      return undefined;
    }

    const sourceDigest =
      candidate.sourceDigest ??
      computeCandidateSourceDigest(candidate.title, candidate.draftContent, candidate.evidences);
    const fileCache = new Map<string, string | null>();
    const existingRulesExcerpt = this.collectExistingRulesExcerpt(candidate, fileCache);
    const recentDismissedHints = this.loadRecentDismissedHints();

    return {
      candidate: {
        ...candidate,
        sourceDigest,
      },
      sourceDigest,
      existingRulesExcerpt,
      ...(recentDismissedHints.length > 0 ? { recentDismissedHints } : {}),
    };
  }

  saveAiReview(candidateId: string, review: AssetAiReview): void {
    const candidate = this.listCandidates().find((item) => item.id === candidateId);
    if (candidate === undefined) {
      return;
    }

    mkdirSync(dirname(this.dbPath), { recursive: true });
    let db: DatabaseSync | undefined;
    try {
      db = openReadWriteDb(this.dbPath);
      const existing = db
        .prepare(
          'SELECT asset_id, status, dismiss_reason FROM assets WHERE fingerprint = ? OR asset_id = ? LIMIT 1',
        )
        .get(candidate.fingerprint, candidate.id) as RawAssetRow | undefined;

      const existingStatus = asNonEmptyString(existing?.status);
      const existingDismissReason = asNonEmptyString(existing?.dismiss_reason);
      const isUninstalledArchived =
        existingStatus === 'archived' && existingDismissReason === 'uninstalled';
      if (
        existingStatus !== undefined &&
        HANDLED_ASSET_STATUSES.has(existingStatus) &&
        !isUninstalledArchived
      ) {
        return;
      }

      const serializedReview = JSON.stringify(review);
      const reviewedAt = Number.isFinite(review.reviewedAt) ? review.reviewedAt : Date.now();
      const digest =
        asNonEmptyString(review.sourceDigest) ??
        candidate.sourceDigest ??
        computeCandidateSourceDigest(candidate.title, candidate.draftContent, candidate.evidences);

      const existingAssetId = asNonEmptyString(existing?.asset_id);
      if (existingAssetId !== undefined) {
        db.prepare(
          `UPDATE assets
           SET ai_review_json = ?, ai_reviewed_at = ?, source_digest = ?
           WHERE asset_id = ? AND (status = 'draft' OR (status = 'archived' AND dismiss_reason = 'uninstalled'))`,
        ).run(serializedReview, reviewedAt, digest, existingAssetId);
        return;
      }

      const level =
        candidate.exportKind === 'l2_skill'
          ? 'L2_SKILL'
          : candidate.exportKind === 'l3_hook'
            ? 'L3_HOOK'
            : candidate.exportKind === 'feature_brief'
              ? 'FEATURE_BRIEF'
              : 'L1_RULE';

      db.prepare(
        `INSERT INTO assets (
           asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint,
           target_paths_json, content_hash, status, evidence_signal_ids,
           violation_count, last_hit_at, created_at, adopted_at,
           ai_review_json, ai_reviewed_at, source_digest
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, 0, ?, ?, NULL, ?, ?, ?)`,
      ).run(
        candidate.id,
        level,
        candidate.scope,
        resolveEffectiveProjectKey(candidate, candidate.scope),
        candidate.title,
        candidate.fingerprint,
        extractSignalFingerprint(candidate),
        JSON.stringify([candidate.targetPath]),
        sha1Hex(candidate.draftContent),
        JSON.stringify(candidate.evidences.map((item) => item.id)),
        candidate.latestAt,
        Date.now(),
        serializedReview,
        reviewedAt,
        digest,
      );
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

  archiveAssetsForUninstalledArtifacts(input: {
    readonly targetPaths?: readonly string[];
    readonly assetIds?: readonly string[];
    readonly purgeAllActive?: boolean;
  }): number {
    if (!existsSync(this.dbPath)) {
      return 0;
    }

    const assetIdSet = new Set(
      (input.assetIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    );
    const targetPathSet = new Set<string>();
    for (const rawPath of input.targetPaths ?? []) {
      const trimmed = rawPath.trim();
      if (trimmed.length === 0) continue;
      targetPathSet.add(trimmed);
      targetPathSet.add(resolve(trimmed));
    }
    const purgeAllActive = input.purgeAllActive === true;

    if (!purgeAllActive && assetIdSet.size === 0 && targetPathSet.size === 0) {
      return 0;
    }

    let db: DatabaseSync | undefined;
    try {
      db = openReadWriteDb(this.dbPath);
      if (!tableExists(db, 'assets')) {
        return 0;
      }

      const rows = db
        .prepare(
          `SELECT asset_id, scope, project_key, fingerprint, signal_fingerprint,
                  target_paths_json, evidence_signal_ids
           FROM assets
           WHERE status IN ('active', 'violated')`,
        )
        .all() as readonly RawAssetRow[];

      const matchedRows: Array<{
        readonly assetId: string;
        readonly projectKey?: string;
        readonly signalFingerprint?: string;
        readonly evidenceSignalIds: readonly string[];
      }> = [];

      for (const row of rows) {
        const assetId = asNonEmptyString(row.asset_id);
        if (assetId === undefined) continue;
        const targetPaths = parseJsonStringArray(row.target_paths_json);
        const matchesPath = targetPaths.some(
          (tp) => targetPathSet.has(tp) || targetPathSet.has(resolve(tp)),
        );
        const matchesId = assetIdSet.has(assetId);
        if (!purgeAllActive && !matchesId && !matchesPath) {
          continue;
        }
        const projectKey = asNonEmptyString(row.project_key);
        const signalFingerprint = asNonEmptyString(row.signal_fingerprint);
        matchedRows.push({
          assetId,
          ...(projectKey === undefined ? {} : { projectKey }),
          ...(signalFingerprint === undefined ? {} : { signalFingerprint }),
          evidenceSignalIds: parseJsonStringArray(row.evidence_signal_ids),
        });
      }

      if (matchedRows.length === 0) {
        return 0;
      }

      const updateAssetStmt = db.prepare(
        "UPDATE assets SET status = 'archived', dismiss_reason = 'uninstalled' WHERE asset_id = ?",
      );
      const hasSignalsTable = tableExists(db, 'signals');
      const resetSignalByIdStmt = hasSignalsTable
        ? db.prepare("UPDATE signals SET status = 'raw' WHERE signal_id = ? AND status != 'raw'")
        : undefined;
      const resetSignalByFpAnyStmt = hasSignalsTable
        ? db.prepare(
            "UPDATE signals SET status = 'raw' WHERE fingerprint = ? AND status != 'raw'",
          )
        : undefined;
      const resetSignalByFpProjStmt = hasSignalsTable
        ? db.prepare(
            "UPDATE signals SET status = 'raw' WHERE fingerprint = ? AND (project_key = ? OR project_key = ? OR project_key IS NULL) AND status != 'raw'",
          )
        : undefined;

      for (const matched of matchedRows) {
        updateAssetStmt.run(matched.assetId);
        if (resetSignalByIdStmt !== undefined) {
          for (const signalId of matched.evidenceSignalIds) {
            resetSignalByIdStmt.run(signalId);
          }
        }
        if (matched.signalFingerprint !== undefined) {
          if (matched.projectKey !== undefined && resetSignalByFpProjStmt !== undefined) {
            resetSignalByFpProjStmt.run(
              matched.signalFingerprint,
              matched.projectKey,
              basename(matched.projectKey),
            );
          } else if (resetSignalByFpAnyStmt !== undefined) {
            resetSignalByFpAnyStmt.run(matched.signalFingerprint);
          }
        }
      }

      return matchedRows.length;
    } catch {
      return 0;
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

    if (decision.action === 'archive_covered') {
      return this.applyTerminalDismiss(
        candidate,
        'archive_covered',
        'archived',
        decision.dismissReason ?? 'covered',
        '已确认覆盖并归档 ✓',
      );
    }
    if (decision.action === 'dismiss') {
      return this.applyTerminalDismiss(
        candidate,
        'dismiss',
        'dismissed',
        decision.dismissReason,
        '已忽略该条经验，后续不再提示',
      );
    }
    return this.applyPromote(candidate, decision.targetOptionId, decision.overrideDraft);
  }

  private applyTerminalDismiss(
    candidate: AssetCandidate,
    action: 'dismiss' | 'archive_covered',
    status: 'dismissed' | 'archived',
    dismissReason: AssetDismissReason | undefined,
    successMessage: string,
  ): AssetDecisionResult {
    if (!existsSync(this.dbPath)) {
      return {
        candidateId: candidate.id,
        action,
        ok: false,
        message: 'SmartFlow 数据库不存在',
      };
    }
    let db: DatabaseSync | undefined;
    try {
      db = openReadWriteDb(this.dbPath);
      const now = Date.now();
      this.upsertAssetRow(db, candidate, status, now, undefined, undefined, {
        dismissReason,
      });
      return {
        candidateId: candidate.id,
        action,
        ok: true,
        message: successMessage,
      };
    } catch (error) {
      return {
        candidateId: candidate.id,
        action,
        ok: false,
        message: `操作失败：${error instanceof Error ? error.message : String(error)}`,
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
      id: candidate.scope === 'global' ? 'vigil:handbook:global' : 'vigil:handbook:project',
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

  private resolveTrustedPolicyTarget(candidate: AssetCandidate): AssetTargetOption {
    const options = candidate.targetOptions ?? [];
    if (candidate.scope === 'project' && candidate.projectCwd !== undefined) {
      const existing = options.find((opt) => opt.id === 'vigil:policy:project');
      if (existing !== undefined) {
        return existing;
      }
      const policyPath = vigilProjectPolicyPath(candidate.projectCwd, this.pathOpts);
      return {
        id: 'vigil:policy:project',
        label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
        exportKind: 'l3_hook',
        targetPath: policyPath,
        displayTargetPath: formatDisplayPath(policyPath, this.homeDir),
        writeMode: 'append',
        draftContent: candidate.draftContent,
        previewDiff: candidate.previewDiff,
        canWrite: true,
      };
    }

    const existingGlobal = options.find((opt) => opt.id === 'global:policy');
    if (existingGlobal !== undefined) {
      return existingGlobal;
    }
    const globalPolicyPath = join(this.homeDir, '.agentpulse', 'rules.json');
    return {
      id: 'global:policy',
      label: '硬门禁 · rules.json',
      exportKind: 'l3_hook',
      targetPath: globalPolicyPath,
      displayTargetPath: '~/.agentpulse/rules.json',
      writeMode: 'append',
      draftContent: candidate.draftContent,
      previewDiff: candidate.previewDiff,
      canWrite: true,
    };
  }

  private resolveTrustedHandbookTarget(candidate: AssetCandidate): AssetTargetOption {
    const options = candidate.targetOptions ?? [];
    if (candidate.scope === 'project' && candidate.projectCwd !== undefined) {
      const existing = options.find((opt) => opt.id === 'vigil:handbook:project');
      if (existing !== undefined) {
        return existing;
      }
      const handbookPath = vigilProjectHandbookPath(candidate.projectCwd, this.pathOpts);
      return {
        id: 'vigil:handbook:project',
        label: 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）',
        exportKind: 'l1_rule',
        targetPath: handbookPath,
        displayTargetPath: formatDisplayPath(handbookPath, this.homeDir),
        writeMode: 'append',
        draftContent: candidate.draftContent,
        previewDiff: candidate.previewDiff,
        canWrite: true,
      };
    }

    const existingGlobal = options.find((opt) => opt.id === 'vigil:handbook:global');
    if (existingGlobal !== undefined) {
      return existingGlobal;
    }
    const topic = mapCategoryLabelToTopic(candidate.categoryLabel);
    const globalHandbookPath = join(vigilHandbookRulesDir(this.pathOpts), `${topic}.md`);
    return {
      id: 'vigil:handbook:global',
      label: 'Vigil 托管手册（全局渐进披露 · 可卸载）',
      exportKind: 'l1_rule',
      targetPath: globalHandbookPath,
      displayTargetPath: formatDisplayPath(globalHandbookPath, this.homeDir),
      writeMode: 'append',
      draftContent: candidate.draftContent,
      previewDiff: candidate.previewDiff,
      canWrite: true,
    };
  }

  private applyPromote(
    candidate: AssetCandidate,
    targetOptionId?: string,
    overrideDraft?: AssetOverrideDraft,
  ): AssetDecisionResult {
    let option = this.resolveSelectedTarget(candidate, targetOptionId);
    if (overrideDraft?.exportKind === 'l3_hook' && option.exportKind !== 'l3_hook') {
      option = this.resolveTrustedPolicyTarget(candidate);
    } else if (overrideDraft?.exportKind === 'l1_rule' && option.exportKind === 'l3_hook') {
      option = this.resolveTrustedHandbookTarget(candidate);
    }

    const allowOverrideOnUpgradeTemplate =
      candidate.violatedAssetId !== undefined &&
      overrideDraft !== undefined &&
      option.exportKind === 'l3_hook' &&
      (option.id === 'vigil:policy:project' ||
        option.id === 'repo:policy' ||
        option.id === 'global:policy');

    if (!option.canWrite && !allowOverrideOnUpgradeTemplate) {
      return {
        candidateId: candidate.id,
        action: 'promote',
        ok: false,
        message: '目标仓库目录不在本机，请使用复制草案',
      };
    }

    const effectiveTitle = cleanRuleTitle(overrideDraft?.title ?? candidate.title);
    const effectiveDraft = overrideDraft?.draftContent ?? option.draftContent;

    let parsedL3Rule: ParsedL3Rule | undefined;
    if (option.exportKind === 'l3_hook') {
      const validation = parseAndValidateL3Rule(effectiveDraft, candidate.id);
      if (!validation.ok) {
        return {
          candidateId: candidate.id,
          action: 'promote',
          ok: false,
          message: validation.message,
        };
      }
      parsedL3Rule = validation.parsed;
    }

    try {
      if (option.id === 'vigil:skill:executable') {
        const extracted = extractExecutableSkillFromDraft(
          effectiveDraft,
          option.draftContent,
          option.targetPath,
        );
        if (extracted.steps.length === 0) {
          return {
            candidateId: candidate.id,
            action: 'promote',
            ok: false,
            message: '可执行脚本 Skill 至少需要 1 条有效命令步骤',
          };
        }
        const skillRes = writeExecutableSkillSync(
          {
            slug: extracted.slug,
            assetId: candidate.id,
            title: effectiveTitle,
            description: `${effectiveTitle}（${candidate.projectName} · ${extracted.steps.length} 步固化工作流）`,
            projectName: candidate.projectName,
            ...(candidate.projectCwd === undefined ? {} : { projectCwd: candidate.projectCwd }),
            steps: extracted.steps,
            createdAt: candidate.latestAt,
          },
          this.pathOpts,
        );
        option = {
          ...option,
          targetPath: skillRes.skillMdPath,
          displayTargetPath: formatDisplayPath(skillRes.skillMdPath, this.homeDir),
        };
      } else if (
        option.id === 'vigil:handbook:project' ||
        option.id === 'vigil:handbook:global'
      ) {
        const isGlobal = option.id === 'vigil:handbook:global';
        const topic = mapCategoryLabelToTopic(candidate.categoryLabel);
        this.handbookStore.upsertRuleSync({
          id: candidate.id,
          title: effectiveTitle,
          body: extractHandbookRuleBody(effectiveDraft, effectiveTitle),
          scope: isGlobal ? 'global' : 'project',
          topic,
          origin: '沉淀工坊',
          evidence: formatCandidateEvidence(candidate),
          ...(!isGlobal ? { projectName: candidate.projectName } : {}),
          ...(!isGlobal && candidate.projectCwd !== undefined
            ? { projectCwd: candidate.projectCwd }
            : {}),
          createdAt: candidate.latestAt,
        });
      } else if (option.exportKind === 'l3_hook' && parsedL3Rule !== undefined) {
        mkdirSync(dirname(option.targetPath), { recursive: true });
        this.writeL3PolicyRule(option.targetPath, parsedL3Rule, candidate.id);
        if (option.id === 'vigil:policy:project' && candidate.projectCwd !== undefined) {
          const slug = computeVigilProjectSlug(candidate.projectCwd);
          writeTextFilePreservingSymlinkSync(
            vigilProjectMetaPath(candidate.projectCwd, this.pathOpts),
            `${JSON.stringify(
              {
                repoRoot: candidate.projectCwd,
                projectName: candidate.projectName,
                slug,
                updatedAt: new Date().toISOString(),
              },
              null,
              2,
            )}\n`,
          );
        }
      } else if (option.id.startsWith('rulebook:')) {
        mkdirSync(dirname(option.targetPath), { recursive: true });
        const marked = ensureSmartFlowMarkerInMarkdown(effectiveDraft, candidate.id, 'rulebook');
        this.appendToRulebookMarkdown(option.targetPath, marked, candidate.id);
      } else if (option.writeMode === 'create') {
        const content = effectiveDraft.endsWith('\n')
          ? effectiveDraft
          : `${effectiveDraft}\n`;
        writeTextFilePreservingSymlinkSync(option.targetPath, content);
      } else {
        const appendBlock = ensureSmartFlowMarkerInMarkdown(effectiveDraft, candidate.id, 'agents');
        const marker = `smartflow-asset: ${candidate.id}`;
        if (!existsSync(option.targetPath)) {
          writeTextFilePreservingSymlinkSync(
            option.targetPath,
            `# ${basename(option.targetPath)}\n\n${SMARTFLOW_SECTION_HEADING}\n\n${appendBlock}\n`,
          );
        } else {
          const existing = readFileSync(option.targetPath, 'utf8');
          if (!existing.includes(marker)) {
            const updated = appendToAgentsMarkdown(existing, appendBlock);
            writeTextFilePreservingSymlinkSync(option.targetPath, updated);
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
      this.upsertAssetRow(db, candidate, 'active', now, now, option, {
        titleOverride: effectiveTitle,
        finalContent: effectiveDraft,
      });
      if (option.exportKind === 'l3_hook') {
        this.markSourceL1AssetsUpgraded(db, candidate);
      }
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

  private writeL3PolicyRule(
    targetPath: string,
    parsed: ParsedL3Rule,
    candidateId: string,
  ): void {
    let policy: {
      version: number;
      commandGuards: CommandGuardRule[];
      codeRules: CodeRedlineRule[];
      deliveryContracts: DeliveryContractRule[];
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
          codeRules: Array.isArray(loaded.codeRules)
            ? (loaded.codeRules as CodeRedlineRule[])
            : [],
          deliveryContracts: Array.isArray(loaded.deliveryContracts)
            ? (loaded.deliveryContracts as DeliveryContractRule[])
            : [],
        };
      }
    }

    let changed = false;
    if (parsed.kind === 'commandGuard') {
      const guardAssetId = parsed.rule.assetId ?? candidateId;
      const existsAlready = policy.commandGuards.some(
        (entry) => entry.assetId === guardAssetId || entry.id === parsed.rule.id,
      );
      if (!existsAlready) {
        policy.commandGuards.push(parsed.rule);
        changed = true;
      }
    } else if (parsed.kind === 'codeRule') {
      const codeAssetId = parsed.rule.assetId ?? candidateId;
      const existsAlready = policy.codeRules.some(
        (entry) => entry.assetId === codeAssetId || entry.id === parsed.rule.id,
      );
      if (!existsAlready) {
        policy.codeRules.push(parsed.rule);
        changed = true;
      }
    } else {
      const contractAssetId = parsed.rule.assetId ?? candidateId;
      const existsAlready = policy.deliveryContracts.some(
        (entry) => entry.assetId === contractAssetId || entry.id === parsed.rule.id,
      );
      if (!existsAlready) {
        policy.deliveryContracts.push(parsed.rule);
        changed = true;
      }
    }

    if (changed) {
      writeTextFilePreservingSymlinkSync(
        targetPath,
        `${JSON.stringify(policy, null, 2)}\n`,
      );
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
      writeTextFilePreservingSymlinkSync(targetPath, `${appendLine}\n`);
      return;
    }
    const existing = readFileSync(targetPath, 'utf8');
    if (existing.includes(marker)) {
      return;
    }
    const base = existing.replace(/\s+$/u, '');
    const updated = base.length === 0 ? `${appendLine}\n` : `${base}\n${appendLine}\n`;
    writeTextFilePreservingSymlinkSync(targetPath, updated);
  }

  private upsertAssetRow(
    db: DatabaseSync,
    candidate: AssetCandidate,
    status: 'active' | 'dismissed' | 'archived',
    now: number,
    adoptedAt: number | undefined,
    selectedOption?: AssetTargetOption,
    extras?: {
      readonly titleOverride?: string;
      readonly finalContent?: string;
      readonly dismissReason?: AssetDismissReason;
    },
  ): void {
    const exportKind = selectedOption?.exportKind ?? candidate.exportKind;
    const targetPath = selectedOption?.targetPath ?? candidate.targetPath;
    const finalContent = extras?.finalContent ?? selectedOption?.draftContent ?? candidate.draftContent;
    const effectiveTitle = extras?.titleOverride ?? candidate.title;
    const effectiveScope =
      selectedOption?.id === 'vigil:handbook:global' ||
      selectedOption?.id.startsWith('global:') === true
        ? 'global'
        : selectedOption?.id === 'vigil:handbook:project' ||
            selectedOption?.id === 'vigil:policy:project' ||
            selectedOption?.id.startsWith('repo:') === true
          ? 'project'
          : candidate.scope;

    const level =
      exportKind === 'l2_skill'
        ? 'L2_SKILL'
        : exportKind === 'l3_hook'
          ? 'L3_HOOK'
          : exportKind === 'feature_brief'
            ? 'FEATURE_BRIEF'
            : 'L1_RULE';

    const sourceDigest =
      candidate.sourceDigest ??
      computeCandidateSourceDigest(candidate.title, candidate.draftContent, candidate.evidences);
    const signalFingerprint = extractSignalFingerprint(candidate);
    const effectiveProjectKey = resolveEffectiveProjectKey(candidate, effectiveScope);

    db.prepare(
      `INSERT INTO assets (
         asset_id, level, scope, project_key, title, fingerprint, signal_fingerprint,
         target_paths_json, content_hash, status, evidence_signal_ids,
         violation_count, last_hit_at, created_at, adopted_at,
         source_digest, final_content, dismiss_reason
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(asset_id) DO UPDATE SET
         level = excluded.level,
         scope = excluded.scope,
         project_key = excluded.project_key,
         title = excluded.title,
         fingerprint = excluded.fingerprint,
         signal_fingerprint = COALESCE(excluded.signal_fingerprint, assets.signal_fingerprint),
         target_paths_json = excluded.target_paths_json,
         content_hash = excluded.content_hash,
         status = excluded.status,
         evidence_signal_ids = excluded.evidence_signal_ids,
         adopted_at = COALESCE(excluded.adopted_at, assets.adopted_at),
         source_digest = COALESCE(excluded.source_digest, assets.source_digest),
         final_content = excluded.final_content,
         dismiss_reason = excluded.dismiss_reason`,
    ).run(
      candidate.id,
      level,
      effectiveScope,
      effectiveProjectKey,
      effectiveTitle,
      candidate.fingerprint,
      signalFingerprint,
      JSON.stringify([targetPath]),
      sha1Hex(finalContent),
      status,
      JSON.stringify(candidate.evidences.map((item) => item.id)),
      0,
      candidate.latestAt,
      now,
      adoptedAt ?? null,
      sourceDigest,
      status === 'active' ? finalContent : null,
      status === 'active' ? null : (extras?.dismissReason ?? null),
    );

    if (status === 'active' || status === 'dismissed') {
      this.syncSignalsStatus(
        db,
        candidate,
        status === 'active' ? 'promoted' : 'dismissed',
        signalFingerprint,
        effectiveProjectKey,
      );
    }
  }

  private syncSignalsStatus(
    db: DatabaseSync,
    candidate: AssetCandidate,
    nextSignalStatus: 'promoted' | 'dismissed',
    signalFingerprint: string,
    effectiveProjectKey: string | null,
  ): void {
    if (!tableExists(db, 'signals')) {
      return;
    }
    const updateByIdStmt = db.prepare(
      "UPDATE signals SET status = ? WHERE signal_id = ? AND status = 'raw'",
    );
    for (const ev of candidate.evidences) {
      updateByIdStmt.run(nextSignalStatus, ev.id);
    }
    if (candidate.rawSignalFingerprint !== undefined || candidate.fingerprint.startsWith('signal:')) {
      if (effectiveProjectKey !== null) {
        db.prepare(
          "UPDATE signals SET status = ? WHERE fingerprint = ? AND (project_key = ? OR project_key = ? OR project_key IS NULL) AND status = 'raw'",
        ).run(
          nextSignalStatus,
          signalFingerprint,
          effectiveProjectKey,
          basename(effectiveProjectKey),
        );
      } else {
        db.prepare(
          "UPDATE signals SET status = ? WHERE fingerprint = ? AND status = 'raw'",
        ).run(nextSignalStatus, signalFingerprint);
      }
    }
  }

  private markSourceL1AssetsUpgraded(
    db: DatabaseSync,
    candidate: AssetCandidate,
  ): void {
    if (!tableExists(db, 'assets')) {
      return;
    }
    if (candidate.violatedAssetId !== undefined) {
      db.prepare(
        "UPDATE assets SET status = 'upgraded' WHERE asset_id = ? AND level = 'L1_RULE'",
      ).run(candidate.violatedAssetId);
    }
    const signalFp = extractSignalFingerprint(candidate);
    db.prepare(
      `UPDATE assets
       SET status = 'upgraded'
       WHERE level = 'L1_RULE'
         AND status = 'violated'
         AND (fingerprint = ? OR signal_fingerprint = ?)`,
    ).run(candidate.fingerprint, signalFp);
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
        projectKey,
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
    return (
      projectMap.get(key) ?? {
        projectName: key,
        projectKey: key,
        exists: false,
        isCoreWorkspace: false,
      }
    );
  }

  private loadHandledFingerprints(db: DatabaseSync): Set<string> {
    const handled = new Set<string>();
    if (!tableExists(db, 'assets')) {
      return handled;
    }

    const cols = getTableColumns(db, 'assets');
    const selectDismissReason = cols.has('dismiss_reason') ? ', dismiss_reason' : '';
    const rows = db
      .prepare(`SELECT fingerprint, status${selectDismissReason} FROM assets`)
      .all() as readonly RawAssetRow[];

    for (const row of rows) {
      const fingerprint = asNonEmptyString(row.fingerprint);
      const status = asNonEmptyString(row.status);
      const dismissReason = asNonEmptyString(row.dismiss_reason);
      if (status === 'archived' && dismissReason === 'uninstalled') {
        continue;
      }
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

  private loadHandledAssetIds(db: DatabaseSync): Set<string> {
    const handled = new Set<string>();
    if (!tableExists(db, 'assets')) {
      return handled;
    }

    const cols = getTableColumns(db, 'assets');
    const selectDismissReason = cols.has('dismiss_reason') ? ', dismiss_reason' : '';
    const rows = db
      .prepare(`SELECT asset_id, status${selectDismissReason} FROM assets`)
      .all() as readonly RawAssetRow[];

    for (const row of rows) {
      const assetId = asNonEmptyString(row.asset_id);
      const status = asNonEmptyString(row.status);
      const dismissReason = asNonEmptyString(row.dismiss_reason);
      if (status === 'archived' && dismissReason === 'uninstalled') {
        continue;
      }
      if (
        assetId !== undefined &&
        status !== undefined &&
        HANDLED_ASSET_STATUSES.has(status)
      ) {
        handled.add(assetId);
      }
    }
    return handled;
  }

  private loadDraftAiReviews(db: DatabaseSync): {
    readonly byFingerprint: ReadonlyMap<string, DraftReviewEntry>;
    readonly byAssetId: ReadonlyMap<string, DraftReviewEntry>;
  } {
    const byFingerprint = new Map<string, DraftReviewEntry>();
    const byAssetId = new Map<string, DraftReviewEntry>();
    if (!tableExists(db, 'assets')) {
      return { byFingerprint, byAssetId };
    }

    const cols = getTableColumns(db, 'assets');
    if (!cols.has('ai_review_json')) {
      return { byFingerprint, byAssetId };
    }

    const selectDigest = cols.has('source_digest') ? ', source_digest' : '';
    const selectDismissReason = cols.has('dismiss_reason') ? ', dismiss_reason' : '';
    const rows = db
      .prepare(
        `SELECT asset_id, fingerprint, status, ai_review_json${selectDigest}${selectDismissReason}
         FROM assets
         WHERE ai_review_json IS NOT NULL`,
      )
      .all() as readonly RawAssetRow[];

    for (const row of rows) {
      const status = asNonEmptyString(row.status) ?? 'draft';
      const dismissReason = asNonEmptyString(row.dismiss_reason);
      if (
        HANDLED_ASSET_STATUSES.has(status) &&
        !(status === 'archived' && dismissReason === 'uninstalled')
      ) {
        continue;
      }
      const review = parseCachedAiReview(row.ai_review_json);
      if (review === undefined) {
        continue;
      }
      const sourceDigest = asNonEmptyString(row.source_digest);
      const entry: DraftReviewEntry = {
        review,
        ...(sourceDigest === undefined ? {} : { sourceDigest }),
      };
      const fp = asNonEmptyString(row.fingerprint);
      const assetId = asNonEmptyString(row.asset_id);
      if (fp !== undefined) {
        byFingerprint.set(fp, entry);
      }
      if (assetId !== undefined) {
        byAssetId.set(assetId, entry);
      }
    }

    return { byFingerprint, byAssetId };
  }

  private collectExistingRulesExcerpt(
    candidate: AssetCandidate,
    fileCache: Map<string, string | null>,
  ): string {
    const files: string[] = [];
    if (candidate.projectCwd !== undefined) {
      files.push(
        join(candidate.projectCwd, 'AGENTS.md'),
        join(candidate.projectCwd, 'CLAUDE.md'),
        vigilProjectHandbookPath(candidate.projectCwd, this.pathOpts),
        vigilProjectPolicyPath(candidate.projectCwd, this.pathOpts),
        join(candidate.projectCwd, '.agentpulse', 'rules.json'),
      );
      const config = loadSmartFlowConfig(this.configPath);
      const matchedRulebook = this.findMatchingRulebook(candidate.projectCwd, config);
      if (matchedRulebook !== undefined) {
        const skillDir = expandHomePath(matchedRulebook.skillDir, this.homeDir);
        if (existsSync(skillDir)) {
          files.push(join(skillDir, 'SKILL.md'));
          collectMarkdownFilesRecursive(join(skillDir, 'rules'), files);
        }
      }
    }

    collectMarkdownFilesRecursive(vigilHandbookRulesDir(this.pathOpts), files);
    files.push(
      join(this.homeDir, '.agentpulse', 'rules.json'),
      join(this.homeDir, '.pi', 'agent', 'AGENTS.md'),
      join(this.homeDir, '.claude', 'CLAUDE.md'),
      join(this.homeDir, '.gemini', 'config', 'AGENTS.md'),
    );

    const seen = new Set<string>();
    const blocks: string[] = [];
    let usedChars = 0;

    for (const filePath of files) {
      const resolved = resolve(filePath);
      if (seen.has(resolved)) {
        continue;
      }
      seen.add(resolved);

      const content = this.readTargetFileCached(resolved, fileCache);
      if (content === null) {
        continue;
      }
      const trimmed = content.trim();
      if (trimmed.length === 0) {
        continue;
      }

      const header = `### ${formatDisplayPath(resolved, this.homeDir)}\n`;
      const remaining = MAX_REVIEW_EXCERPT_CHARS - usedChars;
      if (remaining <= header.length + 24) {
        break;
      }

      const maxBodyChars = Math.min(MAX_REVIEW_FILE_EXCERPT_CHARS, remaining - header.length);
      const body = clipText(trimmed, maxBodyChars);
      const block = `${header}${body}`;
      blocks.push(block);
      usedChars += block.length + 2;
    }

    return blocks.join('\n\n').slice(0, MAX_REVIEW_EXCERPT_CHARS);
  }

  private loadRecentDismissedHints(): string[] {
    const db = openReadOnlyDb(this.dbPath);
    if (db === undefined) {
      return [];
    }
    try {
      if (!tableExists(db, 'assets')) {
        return [];
      }
      const cols = getTableColumns(db, 'assets');
      if (!cols.has('dismiss_reason')) {
        return [];
      }
      const rows = db
        .prepare(
          `SELECT title, dismiss_reason
           FROM assets
           WHERE status IN ('dismissed', 'archived')
             AND dismiss_reason IS NOT NULL
             AND TRIM(dismiss_reason) != ''
           ORDER BY COALESCE(adopted_at, created_at) DESC
           LIMIT ?`,
        )
        .all(MAX_RECENT_DISMISSED_HINTS) as readonly {
        readonly title?: unknown;
        readonly dismiss_reason?: unknown;
      }[];

      const hints: string[] = [];
      for (const row of rows) {
        const title = asNonEmptyString(row.title);
        const reason = asNonEmptyString(row.dismiss_reason);
        if (title !== undefined && reason !== undefined) {
          hints.push(`[${reason}] ${clipText(collapseWs(title), 100)}`);
        }
      }
      return hints;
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
      join(this.homeDir, '.codex', 'AGENTS.md'),
      join(this.homeDir, '.workbuddy', 'AGENTS.md'),
      join(this.homeDir, '.gemini', 'config', 'AGENTS.md'),
      join(this.homeDir, '.agentpulse', 'rules.json'),
    ];
    this.collectSkillCorpusFiles(join(this.homeDir, '.agents', 'skills'), files);
    this.collectSkillCorpusFiles(join(this.homeDir, '.pi', 'agent', 'skills'), files);
    collectMarkdownFilesRecursive(vigilHandbookRulesDir(this.pathOpts), files);
    collectMarkdownFilesRecursive(vigilHandbookProjectsDir(this.pathOpts), files);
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
      vigilProjectHandbookPath(repoRoot, this.pathOpts),
      vigilProjectPolicyPath(repoRoot, this.pathOpts),
    ];
    collectMarkdownFilesRecursive(vigilHandbookRulesDir(this.pathOpts), files);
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
    if (
      content.includes(`smartflow-asset: ${id}`) ||
      content.includes(`vigil-rule:start id=${id}`) ||
      content.includes(`"assetId": "${id}"`)
    ) {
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
    if (
      corpus.rawText.includes(`smartflow-asset: ${id}`) ||
      corpus.rawText.includes(`vigil-rule:start id=${id}`) ||
      corpus.rawText.includes(`"assetId": "${id}"`)
    ) {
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
    readonly canonicalTopic?: string;
    readonly topic: HandbookRuleTopic;
    readonly recommendedTarget?: ExportTarget;
    readonly projectName: string;
    readonly projectCwd: string;
    readonly matchedRulebook: SmartFlowRulebookConfig | undefined;
    readonly queryText: string;
    readonly fileCache: Map<string, string | null>;
  }): AssetTargetOption[] {
    const cleanTitle = cleanRuleTitle(params.title);
    const cleanBody = params.body.trim().replace(/^-\s+/u, '');
    const handbookDraft = `### ${cleanTitle}\n- ${cleanBody}`;
    const agentsDraft = `<!-- smartflow-asset: ${params.id} -->\n- **${cleanTitle}**：${cleanBody}`;
    const vigilHandbookPath = vigilProjectHandbookPath(params.projectCwd, this.pathOpts);
    const repoAgentsPath = join(params.projectCwd, 'AGENTS.md');
    const repoClaudePath = join(params.projectCwd, 'CLAUDE.md');

    const vigilHandbookOption: AssetTargetOption = {
      id: 'vigil:handbook:project',
      label: 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）',
      exportKind: 'l1_rule',
      targetPath: vigilHandbookPath,
      displayTargetPath: formatDisplayPath(vigilHandbookPath, this.homeDir),
      writeMode: 'append',
      draftContent: handbookDraft,
      previewDiff: buildPreviewDiff(handbookDraft),
      canWrite: true,
    };

    const repoOption: AssetTargetOption = {
      id: 'repo:agents',
      label: '团队仓库 AGENTS.md（团队共享 · 写入 Git）',
      exportKind: 'l1_rule',
      targetPath: repoAgentsPath,
      displayTargetPath: `${params.projectName}/AGENTS.md`,
      writeMode: 'append',
      draftContent: agentsDraft,
      previewDiff: buildPreviewDiff(agentsDraft),
      canWrite: true,
    };

    const repoClaudeOption: AssetTargetOption = {
      id: 'repo:claude',
      label: '团队仓库 CLAUDE.md（团队共享 · 写入 Git）',
      exportKind: 'l1_rule',
      targetPath: repoClaudePath,
      displayTargetPath: `${params.projectName}/CLAUDE.md`,
      writeMode: 'append',
      draftContent: agentsDraft,
      previewDiff: buildPreviewDiff(agentsDraft),
      canWrite: true,
    };

    let rulebookOption: AssetTargetOption | undefined;
    if (params.matchedRulebook !== undefined) {
      const picked = this.selectRulebookTargetFile(
        params.matchedRulebook,
        params.queryText,
        params.fileCache,
      );
      const rulebookDraft = `- **${cleanTitle}**：${cleanBody} <!-- smartflow-asset: ${params.id} -->`;
      rulebookOption = {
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
    }

    const compiledEnvelope = compilePolicyDraftForCandidate({
      id: params.id,
      title: params.title,
      body: params.body,
      ...(params.canonicalTopic === undefined ? {} : { canonicalTopic: params.canonicalTopic }),
      ...(params.recommendedTarget === undefined
        ? {}
        : { recommendedTarget: params.recommendedTarget }),
    });
    let vigilPolicyOption: AssetTargetOption | undefined;
    let repoPolicyOption: AssetTargetOption | undefined;
    if (compiledEnvelope !== undefined) {
      const policyDraft = JSON.stringify(
        {
          kind: compiledEnvelope.kind,
          rule: compiledEnvelope.rule,
          examples: compiledEnvelope.examples,
        },
        null,
        2,
      );
      const policyPreview = buildPolicyPreviewDiff(compiledEnvelope);
      const vigilPolicyPath = vigilProjectPolicyPath(params.projectCwd, this.pathOpts);
      const repoPolicyPath = join(params.projectCwd, '.agentpulse', 'rules.json');
      vigilPolicyOption = {
        id: 'vigil:policy:project',
        label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
        exportKind: 'l3_hook',
        targetPath: vigilPolicyPath,
        displayTargetPath: formatDisplayPath(vigilPolicyPath, this.homeDir),
        writeMode: 'append',
        draftContent: policyDraft,
        previewDiff: policyPreview,
        canWrite: true,
      };
      repoPolicyOption = {
        id: 'repo:policy',
        label: '团队仓库 .agentpulse/rules.json（团队共享 · 写入 Git）',
        exportKind: 'l3_hook',
        targetPath: repoPolicyPath,
        displayTargetPath: `${params.projectName}/.agentpulse/rules.json`,
        writeMode: 'append',
        draftContent: policyDraft,
        previewDiff: policyPreview,
        canWrite: true,
      };
    }

    const secondaryHandbookOptions: AssetTargetOption[] = [
      ...(rulebookOption === undefined ? [] : [rulebookOption]),
      repoOption,
      repoClaudeOption,
    ];

    if (vigilPolicyOption !== undefined && repoPolicyOption !== undefined) {
      return [
        vigilPolicyOption,
        repoPolicyOption,
        vigilHandbookOption,
        ...secondaryHandbookOptions,
      ];
    }

    return [
      vigilHandbookOption,
      ...secondaryHandbookOptions,
    ];
  }

  private buildGlobalTargetOptions(params: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly canonicalTopic?: string;
    readonly topic: HandbookRuleTopic;
    readonly recommendedTarget?: ExportTarget;
  }): AssetTargetOption[] {
    const cleanTitle = cleanRuleTitle(params.title);
    const cleanBody = params.body.trim().replace(/^-\s+/u, '');
    const handbookDraft = `### ${cleanTitle}\n- ${cleanBody}`;
    const vigilGlobalPath = join(
      vigilHandbookRulesDir(this.pathOpts),
      `${params.topic}.md`,
    );

    const vigilHandbookOption: AssetTargetOption = {
      id: 'vigil:handbook:global',
      label: 'Vigil 托管手册（全局渐进披露 · 可卸载）',
      exportKind: 'l1_rule',
      targetPath: vigilGlobalPath,
      displayTargetPath: formatDisplayPath(vigilGlobalPath, this.homeDir),
      writeMode: 'append',
      draftContent: handbookDraft,
      previewDiff: buildPreviewDiff(handbookDraft),
      canWrite: true,
    };

    const compiledEnvelope = compilePolicyDraftForCandidate({
      id: params.id,
      title: params.title,
      body: params.body,
      ...(params.canonicalTopic === undefined ? {} : { canonicalTopic: params.canonicalTopic }),
      ...(params.recommendedTarget === undefined
        ? {}
        : { recommendedTarget: params.recommendedTarget }),
    });
    if (compiledEnvelope === undefined) {
      return [vigilHandbookOption];
    }

    const policyDraft = JSON.stringify(
      {
        kind: compiledEnvelope.kind,
        rule: compiledEnvelope.rule,
        examples: compiledEnvelope.examples,
      },
      null,
      2,
    );
    const policyPreview = buildPolicyPreviewDiff(compiledEnvelope);
    const policyPath = join(this.homeDir, '.agentpulse', 'rules.json');
    const policyOption: AssetTargetOption = {
      id: 'global:policy',
      label: '硬门禁 · rules.json',
      exportKind: 'l3_hook',
      targetPath: policyPath,
      displayTargetPath: '~/.agentpulse/rules.json',
      writeMode: 'append',
      draftContent: policyDraft,
      previewDiff: policyPreview,
      canWrite: true,
    };

    return [policyOption, vigilHandbookOption];
  }

  private resolveProjectCwdFromAssetRow(
    rawProjectKey: string | undefined,
    targetPaths: readonly string[],
    projectMap: ReadonlyMap<string, ResolvedProject>,
  ): ResolvedProject {
    const fromMap = this.resolveProject(rawProjectKey, projectMap);
    if (fromMap.projectCwd !== undefined) {
      return fromMap;
    }

    if (rawProjectKey !== undefined && existsSync(rawProjectKey)) {
      return {
        projectName: basename(rawProjectKey) || rawProjectKey,
        projectKey: rawProjectKey,
        projectCwd: resolve(rawProjectKey),
        exists: true,
        isCoreWorkspace: true,
      };
    }

    // Fallback: resolve from ~/.vigil/projects/<slug>/meta.json via targetPaths or slug match
    const projectsRoot = vigilProjectsDir(this.pathOpts);
    if (existsSync(projectsRoot)) {
      try {
        for (const tp of targetPaths) {
          const slugMatch = /[/\\]projects[/\\]([a-z0-9-]+)\.md$/iu.exec(tp);
          if (slugMatch?.[1] !== undefined) {
            const metaFile = join(projectsRoot, slugMatch[1], 'meta.json');
            if (existsSync(metaFile)) {
              const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as {
                readonly repoRoot?: string;
                readonly projectName?: string;
              };
              if (typeof meta.repoRoot === 'string' && meta.repoRoot.length > 0) {
                return {
                  projectName: meta.projectName || basename(meta.repoRoot) || rawProjectKey || 'project',
                  ...(rawProjectKey === undefined ? {} : { projectKey: rawProjectKey }),
                  projectCwd: meta.repoRoot,
                  exists: existsSync(meta.repoRoot),
                  isCoreWorkspace: true,
                };
              }
            }
          }
        }
      } catch {
        // Ignore meta read errors
      }
    }

    return fromMap;
  }

  private buildViolatedUpgradeCandidates(
    db: DatabaseSync,
    projectMap: ReadonlyMap<string, ResolvedProject>,
    handledFingerprints: ReadonlySet<string>,
    fileCache: Map<string, string | null>,
  ): {
    readonly candidates: AssetCandidate[];
    readonly coveredFingerprints: ReadonlySet<string>;
  } {
    const out: AssetCandidate[] = [];
    const coveredFingerprints = new Set<string>();
    if (!tableExists(db, 'assets')) {
      return { candidates: out, coveredFingerprints };
    }

    const cols = getTableColumns(db, 'assets');
    const selectSignalFp = cols.has('signal_fingerprint') ? ', signal_fingerprint' : '';
    const selectFinalContent = cols.has('final_content') ? ', final_content' : '';

    const rows = db
      .prepare(
        `SELECT asset_id, level, scope, project_key, title, fingerprint, target_paths_json,
                evidence_signal_ids, violation_count, last_hit_at, created_at${selectSignalFp}${selectFinalContent}
         FROM assets
         WHERE status = 'violated' AND level = 'L1_RULE'
         ORDER BY violation_count DESC, COALESCE(last_hit_at, created_at) DESC`,
      )
      .all() as readonly RawAssetRow[];

    for (const row of rows) {
      const originalAssetId = asNonEmptyString(row.asset_id);
      const originalTitle = asNonEmptyString(row.title);
      const originalFingerprint = asNonEmptyString(row.fingerprint);
      if (
        originalAssetId === undefined ||
        originalTitle === undefined ||
        originalFingerprint === undefined
      ) {
        continue;
      }

      const upgradeId = `sf_upgrade_${sha1Hex(originalAssetId).slice(0, 12)}`;
      const upgradeFingerprint = `upgrade:${originalAssetId}:${originalFingerprint}`;
      if (handledFingerprints.has(upgradeFingerprint)) {
        continue;
      }

      coveredFingerprints.add(originalFingerprint);
      const rawSignalFp = asNonEmptyString(row.signal_fingerprint);
      if (rawSignalFp !== undefined) {
        coveredFingerprints.add(rawSignalFp);
      }

      const scope: 'project' | 'global' = row.scope === 'global' ? 'global' : 'project';
      const targetPaths = parseJsonStringArray(row.target_paths_json);
      const rawProjectKey = asNonEmptyString(row.project_key);
      const resolved =
        scope === 'global'
          ? { projectName: 'global', exists: true, isCoreWorkspace: true }
          : this.resolveProjectCwdFromAssetRow(rawProjectKey, targetPaths, projectMap);

      const cleanTitle = cleanRuleTitle(originalTitle);
      let bodyText = asNonEmptyString(row.final_content) ?? cleanTitle;
      if (bodyText === cleanTitle && targetPaths[0] !== undefined) {
        const fileText = this.readTargetFileCached(targetPaths[0], fileCache);
        if (fileText !== null && fileText.includes(cleanTitle)) {
          bodyText = cleanTitle;
        }
      }

      const violationCount = Math.max(1, asFiniteNumber(row.violation_count) ?? 1);
      const upgradeSummary = `该已生效手册规则已复发 ${violationCount} 次，建议升维为 5ms 物理拦截`;
      const lastHitAt =
        asFiniteNumber(row.last_hit_at) ?? asFiniteNumber(row.created_at) ?? Date.now();

      const compiledEnvelope = compilePolicyDraftForCandidate({
        id: upgradeId,
        title: cleanTitle,
        body: bodyText,
        recommendedTarget: 'L3_HOOK',
      });

      const targetOptions: AssetTargetOption[] = [];
      if (compiledEnvelope !== undefined) {
        const policyDraft = JSON.stringify(
          {
            kind: compiledEnvelope.kind,
            rule: compiledEnvelope.rule,
            examples: compiledEnvelope.examples,
          },
          null,
          2,
        );
        const policyPreview = `+ 升维原因：${upgradeSummary}\n${buildPolicyPreviewDiff(compiledEnvelope)}`;
        if (scope === 'project' && resolved.projectCwd !== undefined) {
          const vigilPolicyPath = vigilProjectPolicyPath(resolved.projectCwd, this.pathOpts);
          const repoPolicyPath = join(resolved.projectCwd, '.agentpulse', 'rules.json');
          targetOptions.push(
            {
              id: 'vigil:policy:project',
              label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
              exportKind: 'l3_hook',
              targetPath: vigilPolicyPath,
              displayTargetPath: formatDisplayPath(vigilPolicyPath, this.homeDir),
              writeMode: 'append',
              draftContent: policyDraft,
              previewDiff: policyPreview,
              canWrite: true,
            },
            {
              id: 'repo:policy',
              label: '团队仓库 .agentpulse/rules.json（团队共享 · 写入 Git）',
              exportKind: 'l3_hook',
              targetPath: repoPolicyPath,
              displayTargetPath: `${resolved.projectName}/.agentpulse/rules.json`,
              writeMode: 'append',
              draftContent: policyDraft,
              previewDiff: policyPreview,
              canWrite: true,
            },
          );
        } else {
          const globalPolicyPath = join(this.homeDir, '.agentpulse', 'rules.json');
          targetOptions.push({
            id: 'global:policy',
            label: '全局硬门禁 · rules.json',
            exportKind: 'l3_hook',
            targetPath: globalPolicyPath,
            displayTargetPath: '~/.agentpulse/rules.json',
            writeMode: 'append',
            draftContent: policyDraft,
            previewDiff: policyPreview,
            canWrite: true,
          });
        }
      } else {
        const fallbackDraft = JSON.stringify(
          {
            kind: 'commandGuard',
            rule: {
              id: `sf-guard-${upgradeId.replace(/^sf_upgrade_/u, '')}`,
              pattern: '',
              action: 'deny',
              reason: cleanTitle,
              source: 'smartflow',
              assetId: upgradeId,
            },
          },
          null,
          2,
        );
        const fallbackPreview = `+ 升维原因：${upgradeSummary}\n+ 请点击「AI 复核」或手动补全 L3 拦截规则 JSON 后晋升`;
        if (scope === 'project' && resolved.projectCwd !== undefined) {
          const vigilPolicyPath = vigilProjectPolicyPath(resolved.projectCwd, this.pathOpts);
          targetOptions.push({
            id: 'vigil:policy:project',
            label: 'Vigil 私密硬门禁（需补全拦截规则）',
            exportKind: 'l3_hook',
            targetPath: vigilPolicyPath,
            displayTargetPath: formatDisplayPath(vigilPolicyPath, this.homeDir),
            writeMode: 'append',
            draftContent: fallbackDraft,
            previewDiff: fallbackPreview,
            canWrite: false,
          });
        } else {
          const globalPolicyPath = join(this.homeDir, '.agentpulse', 'rules.json');
          targetOptions.push({
            id: 'global:policy',
            label: '全局硬门禁 · rules.json（需补全拦截规则）',
            exportKind: 'l3_hook',
            targetPath: globalPolicyPath,
            displayTargetPath: '~/.agentpulse/rules.json',
            writeMode: 'append',
            draftContent: fallbackDraft,
            previewDiff: fallbackPreview,
            canWrite: false,
          });
        }
      }

      const primaryOption = targetOptions[0]!;
      const evidences: AssetEvidenceSnippet[] = [
        {
          id: originalAssetId,
          timestamp: lastHitAt,
          quote: upgradeSummary,
          contextNote: `${resolved.projectName} · L1 已复发 ${violationCount} 次`,
        },
      ];
      const title = `建议升维 L3：${cleanTitle}`;
      const sourceDigest = computeCandidateSourceDigest(
        title,
        primaryOption.draftContent,
        evidences,
      );

      out.push({
        id: upgradeId,
        fingerprint: upgradeFingerprint,
        rawSignalFingerprint: rawSignalFp ?? originalFingerprint,
        source: 'mined_signal',
        tier: scope === 'global' ? 'global_stage' : 'repo_rule',
        exportKind: 'l3_hook',
        scope,
        projectName: resolved.projectName,
        ...(scope === 'project' && (resolved.projectKey ?? rawProjectKey) !== undefined
          ? { projectKey: resolved.projectKey ?? rawProjectKey }
          : {}),
        ...(resolved.projectCwd === undefined ? {} : { projectCwd: resolved.projectCwd }),
        categoryLabel: '规则升维 · L3 拦截',
        title,
        draftContent: primaryOption.draftContent,
        targetPath: primaryOption.targetPath,
        displayTargetPath: primaryOption.displayTargetPath,
        writeMode: primaryOption.writeMode,
        previewDiff: primaryOption.previewDiff,
        canWrite: primaryOption.canWrite,
        targetOptions,
        hitCount: violationCount,
        distinctSessionCount: violationCount,
        totalFollowupTokens: 0,
        confidence: 0.98,
        latestAt: lastHitAt,
        evidences,
        sourceDigest,
        violatedAssetId: originalAssetId,
        violationCount,
      });
    }

    return { candidates: out, coveredFingerprints };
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

    const topic = mapCategoryToTopic(cluster.category);
    const targetOptions =
      scope === 'global'
        ? this.buildGlobalTargetOptions({
            id,
            title: cluster.humanSummary,
            body: cluster.draftContent,
            canonicalTopic: cluster.canonicalTopic,
            topic,
            recommendedTarget: cluster.recommendedTarget,
          })
        : this.buildProjectTargetOptions({
            id,
            title: cluster.humanSummary,
            body: cluster.draftContent,
            canonicalTopic: cluster.canonicalTopic,
            topic,
            recommendedTarget: cluster.recommendedTarget,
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

    if (
      scope === 'global' &&
      primaryOption.exportKind === 'l1_rule' &&
      overlapsL0EfficiencyPlaybook(queryText)
    ) {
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
    const sourceDigest = computeCandidateSourceDigest(
      cluster.humanSummary,
      primaryOption.draftContent,
      evidences,
    );

    return {
      id,
      fingerprint,
      source: 'verdict_cluster',
      tier: cluster.tier,
      exportKind: primaryOption.exportKind,
      scope,
      projectName,
      ...(scope === 'project' && (resolved.projectKey ?? cluster.scopeKey) !== undefined
        ? { projectKey: resolved.projectKey ?? cluster.scopeKey }
        : {}),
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
      sourceDigest,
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

    const rows = db
      .prepare(
        `SELECT signal_id, signal_type, project_key, fingerprint, session_id, detected_at, confidence, payload_json
         FROM signals
         WHERE status = 'raw' AND signal_type IN ('trap', 'workflow', 'correction')
         ORDER BY detected_at DESC`,
      )
      .all() as readonly RawSignalRow[];

    interface SignalGroup {
      readonly signalType: 'trap' | 'workflow' | 'correction';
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

    const groups = new Map<string, SignalGroup>();

    for (const row of rows) {
      const signalId = asNonEmptyString(row.signal_id);
      const signalType = asNonEmptyString(row.signal_type);
      const rawFingerprint = asNonEmptyString(row.fingerprint);
      const sessionId = asNonEmptyString(row.session_id);
      const payloadRaw = typeof row.payload_json === 'string' ? row.payload_json : '';
      if (
        signalId === undefined ||
        (signalType !== 'trap' && signalType !== 'workflow' && signalType !== 'correction') ||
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
      const groupKey = `${signalType}::${resolved.projectKey ?? resolved.projectName}::${rawFingerprint}`;
      let group = groups.get(groupKey);
      if (group === undefined) {
        group = {
          signalType,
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

    const trapCandidates: AssetCandidate[] = [];
    const correctionCandidates: AssetCandidate[] = [];
    const workflowCandidates: Array<{ readonly candidate: AssetCandidate; readonly score: number }> =
      [];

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

      const distinctSessions = new Set(group.rows.map((item) => item.sessionId));

      if (group.signalType === 'trap') {
        // Gate 1: Require distinctSessionCount >= 3 for trap signals
        if (distinctSessions.size < 3) {
          continue;
        }
        const fingerprint = `signal:trap:${group.resolved.projectName}:${group.rawFingerprint}`;
        if (handledFingerprints.has(fingerprint) || handledFingerprints.has(group.rawFingerprint)) {
          continue;
        }
        const candidate = this.buildTrapSignalCandidate(
          fingerprint,
          group.rawFingerprint,
          config,
          group.resolved,
          group.rows,
          distinctSessions.size,
          fileCache,
          projectCorpusCache,
        );
        if (candidate !== undefined) {
          trapCandidates.push(candidate);
        }
        continue;
      }

      if (group.signalType === 'correction') {
        const fingerprint = `signal:correction:${group.resolved.projectName}:${group.rawFingerprint}`;
        if (handledFingerprints.has(fingerprint) || handledFingerprints.has(group.rawFingerprint)) {
          continue;
        }
        const candidate = this.buildCorrectionSignalCandidate(
          fingerprint,
          group.rawFingerprint,
          config,
          group.resolved,
          group.rows,
          distinctSessions.size,
          fileCache,
          projectCorpusCache,
        );
        if (candidate !== undefined) {
          correctionCandidates.push(candidate);
        }
        continue;
      }

      // High-threshold workflow signals -> L2 executable script skill
      if (distinctSessions.size < 2) {
        continue;
      }
      const fingerprint = `signal:workflow:${group.resolved.projectName}:${group.rawFingerprint}`;
      if (handledFingerprints.has(fingerprint) || handledFingerprints.has(group.rawFingerprint)) {
        continue;
      }
      const built = this.buildWorkflowSkillCandidate(
        fingerprint,
        group.rawFingerprint,
        group.resolved,
        group.rows,
        distinctSessions.size,
      );
      if (built !== undefined) {
        workflowCandidates.push(built);
      }
    }

    workflowCandidates.sort(
      (a, b) =>
        b.score - a.score ||
        b.candidate.latestAt - a.candidate.latestAt ||
        a.candidate.id.localeCompare(b.candidate.id),
    );

    const selectedWorkflows: AssetCandidate[] = [];
    const perProjectCount = new Map<string, number>();
    for (const item of workflowCandidates) {
      if (selectedWorkflows.length >= MAX_WORKFLOW_SKILLS_TOTAL) {
        break;
      }
      const projKey = item.candidate.projectCwd ?? item.candidate.projectName;
      const count = perProjectCount.get(projKey) ?? 0;
      if (count >= MAX_WORKFLOW_SKILLS_PER_PROJECT) {
        continue;
      }
      selectedWorkflows.push(item.candidate);
      perProjectCount.set(projKey, count + 1);
    }

    return [...correctionCandidates, ...trapCandidates, ...selectedWorkflows];
  }

  private buildCorrectionSignalCandidate(
    fingerprint: string,
    rawSignalFingerprint: string,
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
    if (resolved.projectCwd === undefined) {
      return undefined;
    }

    let bestUserText: string | undefined;
    let hasRuleKeywords = false;
    const validTexts = new Map<string, string>();

    for (const row of rows) {
      if (typeof row.payload !== 'object' || row.payload === null) {
        continue;
      }
      const payload = row.payload as ParsedCorrectionSignalPayload;
      const userText = asNonEmptyString(payload.userText);
      if (userText === undefined || userText.length < 6) {
        continue;
      }
      if (ONE_OFF_ID_OR_COMMIT_RE.test(userText) || ONE_OFF_TEMP_PHRASE_RE.test(userText)) {
        continue;
      }
      validTexts.set(row.signalId, userText);
      if (
        bestUserText === undefined ||
        (EXPLICIT_RULE_CUES_RE.test(userText) && !EXPLICIT_RULE_CUES_RE.test(bestUserText)) ||
        userText.length > bestUserText.length
      ) {
        bestUserText = userText;
      }
      if (
        EXPLICIT_RULE_CUES_RE.test(userText) ||
        PROHIBITION_CUE_RE.test(userText) ||
        (Array.isArray(payload.matchedKeywords) &&
          payload.matchedKeywords.length > 0 &&
          PROHIBITION_OR_CONFIRM_CUE_RE.test(userText))
      ) {
        hasRuleKeywords = true;
      }
    }

    if (bestUserText === undefined) {
      return undefined;
    }

    const id = `sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`;
    const cleanTitle = clipText(cleanRuleTitle(collapseWs(bestUserText)), 64);
    const body = collapseWs(bestUserText);
    const hasExplicitRuleCue =
      hasRuleKeywords || EXPLICIT_RULE_CUES_RE.test(body) || PROHIBITION_CUE_RE.test(body);

    const compiledL3 = compilePolicyDraftForCandidate({
      id,
      title: cleanTitle,
      body,
      ...(hasExplicitRuleCue ? { recommendedTarget: 'L3_HOOK' as const } : {}),
    });

    // High-quality gate: cross-session recurrence (>= 2) OR explicit rule cue compilable to L3 hook
    if (distinctSessionCount < 2 && !(hasExplicitRuleCue && compiledL3 !== undefined)) {
      return undefined;
    }

    const matchedRulebook = this.findMatchingRulebook(resolved.projectCwd, config);
    const corpus = this.getProjectCorpus(
      resolved.projectCwd,
      matchedRulebook,
      fileCache,
      projectCorpusCache,
    );
    const queryText = `${cleanTitle} ${body}`;
    if (this.isCoveredByCorpus(queryText, id, cleanTitle, corpus)) {
      return undefined;
    }

    const isBoundary = hasExplicitRuleCue || PROHIBITION_OR_CONFIRM_CUE_RE.test(body);
    const categoryLabel = isBoundary
      ? (CATEGORY_LABELS.boundary ?? '协作红线')
      : (CATEGORY_LABELS.human_sop ?? '标准流程');
    const topic: HandbookRuleTopic = isBoundary ? 'boundary' : 'workflow';

    const targetOptions = this.buildProjectTargetOptions({
      id,
      title: cleanTitle,
      body,
      topic,
      ...(compiledL3 !== undefined ? { recommendedTarget: 'L3_HOOK' as const } : {}),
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

    if (this.isAlreadyExported(primaryOption.targetPath, id, cleanTitle, fileCache)) {
      return undefined;
    }

    const latestAt = Math.max(...rows.map((item) => item.detectedAt));
    const avgConfidence =
      rows.reduce((sum, item) => sum + item.confidence, 0) / rows.length;
    const evidences: AssetEvidenceSnippet[] = rows.slice(0, 6).map((item) => ({
      id: item.signalId,
      timestamp: item.detectedAt,
      quote: clipText(collapseWs(validTexts.get(item.signalId) ?? body), 200),
      contextNote: `${resolved.projectName} · 对话纠偏`,
    }));
    const sourceDigest = computeCandidateSourceDigest(
      cleanTitle,
      primaryOption.draftContent,
      evidences,
    );

    return {
      id,
      fingerprint,
      rawSignalFingerprint,
      source: 'mined_signal',
      tier: 'repo_rule',
      exportKind: primaryOption.exportKind,
      scope: 'project',
      projectName: resolved.projectName,
      ...(resolved.projectKey !== undefined || resolved.projectCwd !== undefined
        ? { projectKey: resolved.projectKey ?? resolved.projectCwd }
        : {}),
      projectCwd: resolved.projectCwd,
      categoryLabel,
      title: cleanTitle,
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
      sourceDigest,
    };
  }

  private buildWorkflowSkillCandidate(
    fingerprint: string,
    rawSignalFingerprint: string,
    resolved: ResolvedProject,
    rows: ReadonlyArray<{
      readonly signalId: string;
      readonly sessionId: string;
      readonly detectedAt: number;
      readonly confidence: number;
      readonly payload: unknown;
    }>,
    distinctSessionCount: number,
  ): { readonly candidate: AssetCandidate; readonly score: number } | undefined {
    if (resolved.projectCwd === undefined) {
      return undefined;
    }

    let cleanedSteps: ExecutableSkillStep[] = [];
    for (const row of rows) {
      const candidateSteps = extractCleanedWorkflowSteps(row.payload);
      if (candidateSteps.length >= 2) {
        cleanedSteps = candidateSteps;
        break;
      }
    }

    if (cleanedSteps.length < 2 || cleanedSteps.length > 6) {
      return undefined;
    }
    if (cleanedSteps.some((step) => WORKFLOW_TEMP_DB_NOISE_RE.test(step.command))) {
      return undefined;
    }
    if (cleanedSteps.every((step) => isReadOnlyOrNoisyWorkflowStep(step.command))) {
      return undefined;
    }

    const highValueSteps = cleanedSteps.filter((step) =>
      HIGH_VALUE_WORKFLOW_ACTION_RE.test(step.command),
    );
    if (highValueSteps.length === 0) {
      return undefined;
    }

    const actionMeta = classifyWorkflowAction(cleanedSteps);
    const slug = `${sanitizeSlugPart(resolved.projectName, 20)}-${actionMeta.tag}-${sha1Hex(fingerprint).slice(0, 6)}`;
    const skillMdPath = vigilManagedSkillMdPath(slug, this.pathOpts);
    if (existsSync(skillMdPath)) {
      return undefined;
    }

    const id = `sf_sig_${sha1Hex(fingerprint).slice(0, 12)}`;
    const title = `${resolved.projectName} · ${actionMeta.label}工作流 (${cleanedSteps.length} 步)`;
    const bashLines = cleanedSteps.map((s) => s.command);
    const draftContent = [
      `<!-- vigil-executable-skill slug=${slug} -->`,
      `### ${title}`,
      '',
      `固化脚本：\`~/.vigil/skills/${slug}/scripts/run.sh\`（支持 \`--dry-run\` 预演）`,
      '',
      '```bash',
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      ...bashLines,
      '```',
    ].join('\n');

    const previewDiff = [
      `+ 生效方式：固化为可执行脚本 Skill (vigil-${slug})`,
      `+ 产物路径：${formatDisplayPath(skillMdPath, this.homeDir)}`,
      `+ 预演支持：bash ./scripts/run.sh --dry-run`,
      ...cleanedSteps.map((s, idx) => `+ [${idx + 1}] ${s.command}`),
    ].join('\n');

    const executableOption: AssetTargetOption = {
      id: 'vigil:skill:executable',
      label: `Vigil 可执行脚本 Skill（~/.vigil/skills/${slug}/ · 自动软链分发）`,
      exportKind: 'l2_skill',
      targetPath: skillMdPath,
      displayTargetPath: formatDisplayPath(skillMdPath, this.homeDir),
      writeMode: 'create',
      draftContent,
      previewDiff,
      canWrite: true,
    };

    const handbookBody = cleanedSteps
      .map((s, idx) => `${idx + 1}. \`${s.command}\``)
      .join('\n');
    const handbookPath = vigilProjectHandbookPath(resolved.projectCwd, this.pathOpts);
    const handbookDraft = `### ${title}\n${handbookBody}`;
    const handbookOption: AssetTargetOption = {
      id: 'vigil:handbook:project',
      label: 'Vigil 托管手册（仅记录步骤文本 · 可卸载）',
      exportKind: 'l1_rule',
      targetPath: handbookPath,
      displayTargetPath: formatDisplayPath(handbookPath, this.homeDir),
      writeMode: 'append',
      draftContent: handbookDraft,
      previewDiff: buildPreviewDiff(handbookDraft),
      canWrite: true,
    };

    const latestAt = Math.max(...rows.map((item) => item.detectedAt));
    const avgConfidence =
      rows.reduce((sum, item) => sum + item.confidence, 0) / rows.length;
    const evidences: AssetEvidenceSnippet[] = rows.slice(0, 6).map((item) => ({
      id: item.signalId,
      timestamp: item.detectedAt,
      quote: cleanedSteps.map((s) => s.command).join(' -> '),
      contextNote: `${resolved.projectName} · ${cleanedSteps.length} 步工作流`,
    }));
    const sourceDigest = computeCandidateSourceDigest(
      title,
      executableOption.draftContent,
      evidences,
    );

    const score =
      distinctSessionCount * 30 +
      highValueSteps.length * 18 +
      cleanedSteps.length * 6 +
      avgConfidence * 15;

    return {
      score,
      candidate: {
        id,
        fingerprint,
        rawSignalFingerprint,
        source: 'mined_signal',
        tier: 'repo_rule',
        exportKind: 'l2_skill',
        scope: 'project',
        projectName: resolved.projectName,
        ...(resolved.projectKey !== undefined || resolved.projectCwd !== undefined
          ? { projectKey: resolved.projectKey ?? resolved.projectCwd }
          : {}),
        projectCwd: resolved.projectCwd,
        categoryLabel: CATEGORY_LABELS.workflow_skill ?? '可执行脚本',
        title,
        draftContent: executableOption.draftContent,
        targetPath: executableOption.targetPath,
        displayTargetPath: executableOption.displayTargetPath,
        writeMode: executableOption.writeMode,
        previewDiff: executableOption.previewDiff,
        canWrite: true,
        targetOptions: [executableOption, handbookOption],
        hitCount: rows.length,
        distinctSessionCount,
        totalFollowupTokens: 0,
        confidence: avgConfidence,
        latestAt,
        evidences,
        sourceDigest,
      },
    };
  }

  private readExistingDeliveryContracts(
    policyPath: string,
    fileCache: Map<string, string | null>,
  ): readonly DeliveryContractRule[] {
    const raw = this.readTargetFileCached(policyPath, fileCache);
    if (raw === null || raw.trim().length === 0) {
      return [];
    }
    return parsePolicyJson(raw).deliveryContracts;
  }

  private buildAutoDeliveryContractCandidates(
    db: DatabaseSync,
    projectMap: ReadonlyMap<string, ResolvedProject>,
    handledFingerprints: ReadonlySet<string>,
    verdictCandidates: readonly AssetCandidate[],
    fileCache: Map<string, string | null>,
  ): AssetCandidate[] {
    if (!tableExists(db, 'tool_invocations') || !tableExists(db, 'sessions')) {
      return [];
    }

    const rows = db
      .prepare(
        `SELECT
           s.project_key AS project_key,
           COALESCE(NULLIF(TRIM(ti.cmd_skeleton), ''), TRIM(ti.raw_command)) AS cmd_key,
           MIN(COALESCE(NULLIF(TRIM(ti.raw_command), ''), TRIM(ti.cmd_skeleton))) AS sample_raw_cmd,
           COUNT(*) AS total_count,
           SUM(CASE WHEN COALESCE(ti.is_error, 0) = 0 AND (ti.exit_code IS NULL OR ti.exit_code = 0) THEN 1 ELSE 0 END) AS pass_count,
           GROUP_CONCAT(DISTINCT s.session_id) AS session_ids_csv,
           MAX(ti.timestamp) AS latest_at
         FROM tool_invocations ti
         JOIN sessions s ON s.session_id = ti.session_id
         WHERE s.agent != 'multica'
           AND s.session_id NOT LIKE 'multica:%'
           AND s.project_key IS NOT NULL
           AND (ti.raw_command IS NOT NULL OR ti.cmd_skeleton IS NOT NULL)
           AND (
             LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%typecheck%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%tsc%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%vitest%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%test%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%check:purity%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%check-architecture%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%xcodebuild%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%mcak%'
             OR LOWER(COALESCE(ti.cmd_skeleton, '') || ' ' || COALESCE(ti.raw_command, '')) LIKE '%mvn%'
           )
         GROUP BY s.project_key, COALESCE(NULLIF(TRIM(ti.cmd_skeleton), ''), TRIM(ti.raw_command))`,
      )
      .all() as readonly RawToolInvocationAggRow[];

    interface FamilyAgg {
      readonly spec: VerifyFamilySpec;
      readonly sessions: Set<string>;
      totalCount: number;
      passCount: number;
      latestAt: number;
      readonly cmdCounts: Map<string, number>;
    }

    interface ProjectAgg {
      readonly resolved: ResolvedProject;
      readonly families: Map<string, FamilyAgg>;
    }

    const byProject = new Map<string, ProjectAgg>();

    for (const row of rows) {
      const resolved = this.resolveProject(asNonEmptyString(row.project_key), projectMap);
      if (
        !resolved.isCoreWorkspace ||
        resolved.projectCwd === undefined ||
        IGNORED_SIGNAL_PROJECTS.has(resolved.projectName)
      ) {
        continue;
      }

      const cmdKey = asNonEmptyString(row.cmd_key);
      const sampleRawCmd = asNonEmptyString(row.sample_raw_cmd);
      const primaryCmd =
        cmdKey !== undefined && !/<(?:PATH|ARG|FILE)>/u.test(cmdKey)
          ? cmdKey
          : (sampleRawCmd ?? cmdKey);
      if (primaryCmd === undefined) {
        continue;
      }
      const normalizedCmd = collapseWs(primaryCmd);
      if (isNoisyCommand(normalizedCmd)) {
        continue;
      }

      const strippedCmd = normalizedCmd
        .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u, '')
        .trim();
      const matchedSpecs = VERIFY_FAMILY_SPECS.filter(
        (spec) =>
          spec.matchRe.test(strippedCmd) ||
          (sampleRawCmd !== undefined && spec.matchRe.test(collapseWs(sampleRawCmd))),
      );
      if (matchedSpecs.length === 0) {
        continue;
      }

      const totalCount = Math.max(0, asFiniteNumber(row.total_count) ?? 0);
      const passCount = Math.max(0, asFiniteNumber(row.pass_count) ?? 0);
      const ts = asFiniteNumber(row.latest_at) ?? 0;
      const sessionCsv = asNonEmptyString(row.session_ids_csv) ?? '';
      const sessionIds = sessionCsv
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && !id.startsWith('multica:'));
      if (totalCount === 0 || sessionIds.length === 0) {
        continue;
      }

      let projAgg = byProject.get(resolved.projectCwd);
      if (projAgg === undefined) {
        projAgg = { resolved, families: new Map() };
        byProject.set(resolved.projectCwd, projAgg);
      }

      for (const spec of matchedSpecs) {
        let fam = projAgg.families.get(spec.key);
        if (fam === undefined) {
          fam = {
            spec,
            sessions: new Set<string>(),
            totalCount: 0,
            passCount: 0,
            latestAt: ts,
            cmdCounts: new Map<string, number>(),
          };
          projAgg.families.set(spec.key, fam);
        }
        for (const sid of sessionIds) {
          fam.sessions.add(sid);
        }
        fam.totalCount += totalCount;
        fam.passCount += passCount;
        if (ts > fam.latestAt) {
          fam.latestAt = ts;
        }
        fam.cmdCounts.set(strippedCmd, (fam.cmdCounts.get(strippedCmd) ?? 0) + totalCount);
      }
    }

    const out: AssetCandidate[] = [];

    for (const projAgg of byProject.values()) {
      const projectCwd = projAgg.resolved.projectCwd!;
      const qualifying = [...projAgg.families.values()].filter(
        (fam) =>
          fam.sessions.size >= 4 &&
          fam.totalCount > 0 &&
          fam.passCount / fam.totalCount >= 0.6,
      );
      if (qualifying.length === 0) {
        continue;
      }

      const existingContracts = [
        ...this.readExistingDeliveryContracts(
          vigilProjectPolicyPath(projectCwd, this.pathOpts),
          fileCache,
        ),
        ...this.readExistingDeliveryContracts(
          join(projectCwd, '.agentpulse', 'rules.json'),
          fileCache,
        ),
      ].filter((c) => c.enabled !== false);

      // Also avoid duplicating a deliveryContract already surfaced by verdict_cluster for the same repo
      const pendingVerdictContracts: DeliveryContractRule[] = [];
      for (const vc of verdictCandidates) {
        if (vc.projectCwd !== projectCwd || vc.exportKind !== 'l3_hook') {
          continue;
        }
        const parsed = parseAndValidateL3Rule(vc.draftContent, vc.id);
        if (parsed.ok && parsed.parsed.kind === 'deliveryContract') {
          pendingVerdictContracts.push(parsed.parsed.rule);
        }
      }

      const allKnownContracts = [...existingContracts, ...pendingVerdictContracts];
      const uncovered = qualifying.filter((fam) => {
        const covered = allKnownContracts.some((contract) =>
          contract.requireVerify.some((pattern) => {
            if (pattern === fam.spec.requireVerify) {
              return true;
            }
            try {
              return new RegExp(pattern, 'iu').test(fam.spec.verifyHint);
            } catch {
              return false;
            }
          }),
        );
        return !covered;
      });

      if (uncovered.length === 0) {
        continue;
      }

      uncovered.sort(
        (a, b) => b.sessions.size - a.sessions.size || b.totalCount - a.totalCount,
      );
      const fingerprint = `auto_contract:${projAgg.resolved.projectName}:${uncovered
        .map((u) => u.spec.key)
        .sort()
        .join('+')}`;
      if (handledFingerprints.has(fingerprint)) {
        continue;
      }

      const id = `sf_contract_${sha1Hex(fingerprint).slice(0, 12)}`;
      const shortId = sha1Hex(fingerprint).slice(0, 12);
      const whenModified = [...new Set(uncovered.flatMap((u) => u.spec.whenModified))];
      const requireVerify = [...new Set(uncovered.map((u) => u.spec.requireVerify))];
      const hints = uncovered.map((u) => {
        const sortedCmds = [...u.cmdCounts.entries()].sort((a, b) => b[1] - a[1]);
        const bestCmd = sortedCmds[0]?.[0];
        if (bestCmd !== undefined && bestCmd.length <= 80 && !/[;&|]/u.test(bestCmd)) {
          return bestCmd;
        }
        return u.spec.verifyHint;
      });
      const verifyHint = [...new Set(hints)].join(' && ');
      const shortSummary = uncovered.map((u) => u.spec.label.replace(/校验$/u, '')).join(' + ');
      const label = `${projAgg.resolved.projectName} 核心交付校验（${shortSummary}）`;

      const rule: DeliveryContractRule = {
        id: `sf-contract-${shortId}`,
        whenModified,
        requireVerify,
        label,
        verifyHint,
        source: 'smartflow',
        assetId: id,
      };
      const envelope: PolicyDraftEnvelope = {
        kind: 'deliveryContract',
        rule,
        humanLabel: label,
        triggerSummary: `${whenModified.join(', ')} -> ${verifyHint}`,
        examples: {
          blocked: uncovered[0]!.spec.blockedExample,
          allowed: uncovered[0]!.spec.allowedExample,
        },
      };

      const policyDraft = JSON.stringify(
        {
          kind: envelope.kind,
          rule: envelope.rule,
          examples: envelope.examples,
        },
        null,
        2,
      );
      const policyPreview = buildPolicyPreviewDiff(envelope);
      const vigilPolicyPath = vigilProjectPolicyPath(projectCwd, this.pathOpts);
      const repoPolicyPath = join(projectCwd, '.agentpulse', 'rules.json');
      if (this.isAlreadyExported(vigilPolicyPath, id, label, fileCache)) {
        continue;
      }

      const vigilPolicyOption: AssetTargetOption = {
        id: 'vigil:policy:project',
        label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
        exportKind: 'l3_hook',
        targetPath: vigilPolicyPath,
        displayTargetPath: formatDisplayPath(vigilPolicyPath, this.homeDir),
        writeMode: 'append',
        draftContent: policyDraft,
        previewDiff: policyPreview,
        canWrite: true,
      };
      const repoPolicyOption: AssetTargetOption = {
        id: 'repo:policy',
        label: '团队仓库 .agentpulse/rules.json（团队共享 · 写入 Git）',
        exportKind: 'l3_hook',
        targetPath: repoPolicyPath,
        displayTargetPath: `${projAgg.resolved.projectName}/.agentpulse/rules.json`,
        writeMode: 'append',
        draftContent: policyDraft,
        previewDiff: policyPreview,
        canWrite: true,
      };

      const handbookPath = vigilProjectHandbookPath(projectCwd, this.pathOpts);
      const handbookDraft = `### ${label}\n- 修改 \`${whenModified.join('`, `')}\` 后，交付前必须执行 \`${verifyHint}\` 并通过。`;
      const handbookOption: AssetTargetOption = {
        id: 'vigil:handbook:project',
        label: 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）',
        exportKind: 'l1_rule',
        targetPath: handbookPath,
        displayTargetPath: formatDisplayPath(handbookPath, this.homeDir),
        writeMode: 'append',
        draftContent: handbookDraft,
        previewDiff: buildPreviewDiff(handbookDraft),
        canWrite: true,
      };

      const maxSessions = Math.max(...uncovered.map((u) => u.sessions.size));
      const totalHits = uncovered.reduce((sum, u) => sum + u.totalCount, 0);
      const avgPassRate =
        uncovered.reduce((sum, u) => sum + u.passCount / u.totalCount, 0) / uncovered.length;
      const latestAt = Math.max(...uncovered.map((u) => u.latestAt));

      const evidences: AssetEvidenceSnippet[] = uncovered.slice(0, 6).map((u) => {
        const passPct = Math.round((u.passCount / u.totalCount) * 100);
        return {
          id: `inv_${u.spec.key}`,
          timestamp: u.latestAt,
          quote: `命令 ${u.spec.verifyHint} 在 ${u.sessions.size} 个会话执行 ${u.totalCount} 次（通过率 ${passPct}%）`,
          contextNote: `${projAgg.resolved.projectName} · 交付校验`,
        };
      });
      const sourceDigest = computeCandidateSourceDigest(label, policyDraft, evidences);

      out.push({
        id,
        fingerprint,
        source: 'mined_signal',
        tier: 'repo_rule',
        exportKind: 'l3_hook',
        scope: 'project',
        projectName: projAgg.resolved.projectName,
        ...(projAgg.resolved.projectKey !== undefined || projectCwd !== undefined
          ? { projectKey: projAgg.resolved.projectKey ?? projectCwd }
          : {}),
        projectCwd,
        categoryLabel: CATEGORY_LABELS.delivery_contract ?? '交付契约',
        title: `自动交付契约：${label}`,
        draftContent: policyDraft,
        targetPath: vigilPolicyOption.targetPath,
        displayTargetPath: vigilPolicyOption.displayTargetPath,
        writeMode: 'append',
        previewDiff: policyPreview,
        canWrite: true,
        targetOptions: [vigilPolicyOption, repoPolicyOption, handbookOption],
        hitCount: totalHits,
        distinctSessionCount: maxSessions,
        totalFollowupTokens: 0,
        confidence: Math.min(0.98, Math.max(0.6, avgPassRate)),
        latestAt,
        evidences,
        sourceDigest,
      });
    }

    return out;
  }

  private buildTrapSignalCandidate(
    fingerprint: string,
    rawSignalFingerprint: string,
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
      topic: 'trap',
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
    const sourceDigest = computeCandidateSourceDigest(
      title,
      primaryOption.draftContent,
      evidences,
    );

    return {
      id,
      fingerprint,
      rawSignalFingerprint,
      source: 'mined_signal',
      tier: 'repo_rule',
      exportKind: primaryOption.exportKind,
      scope: 'project',
      projectName: resolved.projectName,
      ...(resolved.projectKey !== undefined || resolved.projectCwd !== undefined
        ? { projectKey: resolved.projectKey ?? resolved.projectCwd }
        : {}),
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
      sourceDigest,
    };
  }

  private buildLiveCorrectionCandidates(
    projectMap: ReadonlyMap<string, ResolvedProject>,
    handledFingerprints: ReadonlySet<string>,
    handledAssetIds: ReadonlySet<string>,
  ): AssetCandidate[] {
    const clusters = listLiveCorrectionClusters({
      dbPath: this.dbPath,
      minCount: 2,
    });
    if (clusters.length === 0) {
      return [];
    }

    const out: AssetCandidate[] = [];
    for (const cluster of clusters) {
      const candidate = this.buildSingleLiveCorrectionCandidate(
        cluster,
        projectMap,
        handledFingerprints,
        handledAssetIds,
      );
      if (candidate !== undefined) {
        out.push(candidate);
      }
    }
    return out;
  }

  private buildSingleLiveCorrectionCandidate(
    cluster: LiveCorrectionCluster,
    projectMap: ReadonlyMap<string, ResolvedProject>,
    handledFingerprints: ReadonlySet<string>,
    handledAssetIds: ReadonlySet<string>,
  ): AssetCandidate | undefined {
    if (cluster.kind === 'cold_cache_handoff') {
      return undefined;
    }

    const shortHash = createHash('sha256')
      .update(`${cluster.fingerprint}\0${cluster.projectKey ?? ''}`)
      .digest('hex')
      .slice(0, 12);
    const id = `sf_corr_${shortHash}`;
    const fingerprint = `live_corr:${cluster.fingerprint}:${cluster.projectKey ?? 'global'}`;
    if (handledAssetIds.has(id) || handledFingerprints.has(fingerprint)) {
      return undefined;
    }

    const rawCwd = asNonEmptyString(cluster.cwd) ?? asNonEmptyString(cluster.projectKey);
    const resolvedFromMap = this.resolveProject(rawCwd, projectMap);
    const effectiveCwd = resolvedFromMap.projectCwd ?? rawCwd;
    const scope: 'project' | 'global' = effectiveCwd !== undefined ? 'project' : 'global';
    const projectName =
      resolvedFromMap.projectCwd !== undefined
        ? resolvedFromMap.projectName
        : (asNonEmptyString(cluster.projectName) ??
          (effectiveCwd !== undefined ? basename(effectiveCwd) || effectiveCwd : '全局'));

    const kindLabelMap: Readonly<Record<LiveCorrectionCluster['kind'], string>> = {
      approval_deny: '审批拒绝',
      approval_deny_rule: '拦截底线',
      wave_rollback: '波次回退',
      manual_interrupt: '人工打断',
      copy_steering: '纠偏指令',
      cold_cache_handoff: '冷对话开新窗',
    };
    const titlePrefixMap: Readonly<Record<LiveCorrectionCluster['kind'], string>> = {
      approval_deny: '高频人工拦截',
      approval_deny_rule: '高频底线拦截',
      wave_rollback: '高频波次纠偏',
      manual_interrupt: '高频人工打断',
      copy_steering: '高频纠偏指令',
      cold_cache_handoff: '高频冷对话切新窗',
    };
    const kindLabel = kindLabelMap[cluster.kind];
    const cleanBaseTitle = clipText(cleanRuleTitle(cluster.title), 48) || kindLabel;
    const title = `${titlePrefixMap[cluster.kind]}：${cleanBaseTitle}`;

    const cmd = asNonEmptyString(cluster.command);
    const isCommandGuardCandidate =
      cmd !== undefined &&
      (cluster.kind === 'approval_deny' || cluster.kind === 'approval_deny_rule');
    const reasonSuffix = cluster.reason ? `（原因：${clipText(cluster.reason, 80)}）` : '';
    const cmdSuffix = cmd !== undefined ? `，涉及命令 \`${clipText(cmd, 80)}\`` : '';
    const summaryText = `已触发 ${cluster.count} 次（${kindLabel}）${cmdSuffix}${reasonSuffix}。建议沉淀为显式规则或门禁，避免同类问题重复出现。`;

    let targetOptions: AssetTargetOption[] = [];
    if (isCommandGuardCandidate && cmd !== undefined) {
      const tokens = cmd.replace(/\s+/gu, ' ').trim().split(' ').slice(0, 2);
      const rawPattern = `\\b${tokens.map((t) => escapeRegExp(t)).join('\\s+')}\\b`;
      let pattern = rawPattern;
      try {
        new RegExp(pattern, 'u');
      } catch {
        pattern = escapeRegExp(tokens[0] ?? cmd.slice(0, 24));
      }
      const guardRule: CommandGuardRule = {
        id: `corr-${shortHash}`,
        pattern,
        action: cluster.kind === 'approval_deny_rule' ? 'deny' : 'confirm',
        reason: clipText(
          cluster.reason ?? `高频人工拦截（已触发 ${cluster.count} 次）：${cleanBaseTitle}`,
          120,
        ),
        enabled: true,
        assetId: id,
        source: 'smartflow',
      };
      const policyDraft = JSON.stringify(
        {
          kind: 'commandGuard',
          rule: guardRule,
          examples: {
            blocked: cmd,
            allowed: '# 确认安全参数或改用替代命令后执行',
          },
        },
        null,
        2,
      );
      const policyPreview = `+ 已触发 ${cluster.count} 次（${kindLabel}）\n${buildPreviewDiff(policyDraft)}`;
      const policyPath =
        scope === 'project' && effectiveCwd !== undefined
          ? vigilProjectPolicyPath(effectiveCwd, this.pathOpts)
          : join(this.homeDir, '.agentpulse', 'rules.json');
      const policyOption: AssetTargetOption = {
        id: scope === 'project' ? 'vigil:policy:project' : 'global:policy',
        label:
          scope === 'project'
            ? 'Vigil 私密硬门禁（不脏 Git · 自动生效）'
            : '硬门禁 · rules.json',
        exportKind: 'l3_hook',
        targetPath: policyPath,
        displayTargetPath: formatDisplayPath(policyPath, this.homeDir),
        writeMode: 'append',
        draftContent: policyDraft,
        previewDiff: policyPreview,
        canWrite: true,
      };
      const handbookPath =
        scope === 'project' && effectiveCwd !== undefined
          ? vigilProjectHandbookPath(effectiveCwd, this.pathOpts)
          : join(vigilHandbookRulesDir(this.pathOpts), 'boundary.md');
      const handbookDraft = `### ${cleanRuleTitle(title)}\n- ${summaryText}`;
      const handbookOption: AssetTargetOption = {
        id: scope === 'project' ? 'vigil:handbook:project' : 'vigil:handbook:global',
        label:
          scope === 'project'
            ? 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）'
            : 'Vigil 托管手册（全局渐进披露 · 可卸载）',
        exportKind: 'l1_rule',
        targetPath: handbookPath,
        displayTargetPath: formatDisplayPath(handbookPath, this.homeDir),
        writeMode: 'append',
        draftContent: handbookDraft,
        previewDiff: buildPreviewDiff(handbookDraft),
        canWrite: true,
      };
      targetOptions = [policyOption, handbookOption];
    } else {
      const handbookPath =
        scope === 'project' && effectiveCwd !== undefined
          ? vigilProjectHandbookPath(effectiveCwd, this.pathOpts)
          : join(vigilHandbookRulesDir(this.pathOpts), 'boundary.md');
      const handbookDraft = `### ${cleanRuleTitle(title)}\n- ${summaryText}`;
      const handbookOption: AssetTargetOption = {
        id: scope === 'project' && effectiveCwd !== undefined ? 'vigil:handbook:project' : 'vigil:handbook:global',
        label:
          scope === 'project' && effectiveCwd !== undefined
            ? 'Vigil 托管手册（项目私密 · 不脏 Git · 可卸载）'
            : 'Vigil 托管手册（全局渐进披露 · 可卸载）',
        exportKind: 'l1_rule',
        targetPath: handbookPath,
        displayTargetPath: formatDisplayPath(handbookPath, this.homeDir),
        writeMode: 'append',
        draftContent: handbookDraft,
        previewDiff: buildPreviewDiff(handbookDraft),
        canWrite: true,
      };
      targetOptions = [handbookOption];
      if (scope === 'project' && effectiveCwd !== undefined && existsSync(effectiveCwd)) {
        const agentsDraft = `<!-- smartflow-asset: ${id} -->\n- **${cleanRuleTitle(title)}**：${summaryText}`;
        targetOptions.push({
          id: 'repo:agents',
          label: '团队仓库 AGENTS.md（团队共享 · 写入 Git）',
          exportKind: 'l1_rule',
          targetPath: join(effectiveCwd, 'AGENTS.md'),
          displayTargetPath: `${projectName}/AGENTS.md`,
          writeMode: 'append',
          draftContent: agentsDraft,
          previewDiff: buildPreviewDiff(agentsDraft),
          canWrite: true,
        });
      }
    }

    const primaryOption = targetOptions[0];
    if (primaryOption === undefined) {
      return undefined;
    }

    const evidences: AssetEvidenceSnippet[] = cluster.sampleEvents.map((ev) => ({
      id: ev.eventId,
      timestamp: ev.timestamp,
      quote: clipText(ev.command ?? ev.detail ?? ev.title, 200),
      contextNote: `${projectName} · ${kindLabel}${ev.reason ? ` · ${clipText(ev.reason, 48)}` : ''}`,
    }));
    const sourceDigest = computeCandidateSourceDigest(
      title,
      primaryOption.draftContent,
      evidences,
    );

    return {
      id,
      fingerprint,
      source: 'live_correction',
      tier: scope === 'project' ? 'repo_rule' : 'global_stage',
      exportKind: isCommandGuardCandidate ? 'l3_hook' : 'l1_rule',
      scope,
      projectName,
      ...(cluster.projectKey !== undefined || effectiveCwd !== undefined
        ? { projectKey: cluster.projectKey ?? effectiveCwd }
        : {}),
      ...(effectiveCwd === undefined ? {} : { projectCwd: effectiveCwd }),
      categoryLabel:
        isCommandGuardCandidate || cluster.kind === 'wave_rollback'
          ? (CATEGORY_LABELS.boundary ?? '协作红线')
          : (CATEGORY_LABELS.trap ?? '历史避坑'),
      title,
      draftContent: primaryOption.draftContent,
      targetPath: primaryOption.targetPath,
      displayTargetPath: primaryOption.displayTargetPath,
      writeMode: primaryOption.writeMode,
      previewDiff: primaryOption.previewDiff,
      canWrite: primaryOption.canWrite,
      targetOptions,
      hitCount: cluster.count,
      distinctSessionCount: Math.max(1, cluster.distinctSessionCount),
      totalFollowupTokens: 0,
      confidence: Math.min(0.95, 0.65 + cluster.count * 0.08),
      latestAt: cluster.latestTs,
      evidences,
      sourceDigest,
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

  /**
   * 事前 30 天历史日志「影子回放（Shadow Replay）」（纯确定性 0-Token）。
   * 仅在 `rankAndCapCandidates` 收敛到最终展示候选集之后执行一次批量只读查询，
   * 避免 N+1 SQL；表缺失或查询异常时严格 fail-open 原样返回。
   */
  private attachShadowReplay(
    db: DatabaseSync,
    candidates: readonly AssetCandidate[],
  ): AssetCandidate[] {
    if (candidates.length === 0) {
      return [];
    }

    let samples: ReplayInvocationSample[];
    try {
      if (!tableExists(db, 'tool_invocations')) {
        return [...candidates];
      }

      const sinceMs = Date.now() - DEFAULT_SHADOW_REPLAY_WINDOW_DAYS * MS_PER_DAY;
      const rows = db
        .prepare(
          `SELECT ti.tool_name, ti.action_kind, ti.raw_command, ti.cmd_skeleton,
                  ti.primary_target, ti.error_snippet, ti.is_error, ti.timestamp,
                  s.project_key
           FROM tool_invocations ti
           LEFT JOIN sessions s ON s.session_id = ti.session_id
           WHERE ti.timestamp >= ?
           ORDER BY ti.timestamp DESC
           LIMIT 8000`,
        )
        .all(sinceMs) as readonly RawShadowReplayInvocationRow[];

      samples = rows.map((row) => ({
        toolName: asNonEmptyString(row.tool_name) ?? '',
        actionKind: asNonEmptyString(row.action_kind) ?? '',
        rawCommand: asNonEmptyString(row.raw_command) ?? null,
        cmdSkeleton: asNonEmptyString(row.cmd_skeleton) ?? null,
        primaryTarget: asNonEmptyString(row.primary_target) ?? null,
        errorSnippet: asNonEmptyString(row.error_snippet) ?? null,
        isError: (asFiniteNumber(row.is_error) ?? 0) !== 0 || row.is_error === true,
        projectKey: asNonEmptyString(row.project_key) ?? null,
        timestamp: asFiniteNumber(row.timestamp) ?? 0,
      }));
    } catch {
      return [...candidates];
    }

    return candidates.map((candidate) => {
      const matcher = extractCandidateReplayMatcher(candidate);
      const isDeliveryContract =
        candidate.id.startsWith('sf_contract_') ||
        /"kind"\s*:\s*"deliveryContract"/u.test(candidate.draftContent);
      const isSkillAutomation = candidate.exportKind === 'l2_skill';
      let scannedInvocations = 0;
      let matchedFailureCount = 0;
      let potentialFalsePositiveCount = 0;
      const failureSamples: string[] = [];
      const nonFailureSamples: string[] = [];

      for (const inv of samples) {
        const scopeMatches =
          candidate.scope === 'global' ||
          (candidate.projectKey !== undefined && inv.projectKey === candidate.projectKey);
        if (!scopeMatches) {
          continue;
        }
        scannedInvocations += 1;

        const match = matchesInvocationForReplay(matcher, inv);
        if (!match.matched) {
          continue;
        }

        if (isSkillAutomation || isDeliveryContract) {
          // L2 可执行脚本替代的是高频手工命令流，自动交付契约守护的是该仓真实校验命令：
          // 历史中每一次命中的命令执行（无论成功或报错）都是正样本，不构成阻断误伤。
          matchedFailureCount += 1;
          if (match.sampleText !== undefined && failureSamples.length < 6) {
            failureSamples.push(match.sampleText);
          }
        } else if (inv.isError) {
          matchedFailureCount += 1;
          if (match.sampleText !== undefined && failureSamples.length < 6) {
            failureSamples.push(match.sampleText);
          }
        } else if (candidate.exportKind === 'l3_hook') {
          // 关键产品区分：只有对 `l3_hook` 硬拦截规则（非交付契约），正常成功调用被命中才算真正的“潜在误伤 False Positive”。
          // 对于 `l1_rule` / `l2_skill` / `feature_brief`，它们属于参考规范、可复用技能或需求简报，
          // 并不物理阻断工具调用，正常成功命中属于预期适用场景，不应计入误杀率或误报 `noisy`。
          potentialFalsePositiveCount += 1;
          if (match.sampleText !== undefined && nonFailureSamples.length < 4) {
            nonFailureSamples.push(match.sampleText);
          }
        }
      }

      const sampleMatches: string[] = [...failureSamples];
      const isKnownReworkSignal =
        candidate.source === 'verdict_cluster' ||
        candidate.source === 'live_correction' ||
        candidate.violatedAssetId !== undefined ||
        candidate.fingerprint.startsWith('signal:trap:') ||
        candidate.fingerprint.startsWith('signal:correction:') ||
        isSkillAutomation ||
        isDeliveryContract;
      if (matchedFailureCount === 0 && candidate.hitCount > 0 && isKnownReworkSignal) {
        matchedFailureCount = candidate.hitCount;
        if (sampleMatches.length === 0) {
          for (const ev of candidate.evidences) {
            const quote = ev.quote.trim();
            if (quote.length > 0) {
              sampleMatches.push(quote);
            }
            if (sampleMatches.length >= 2) {
              break;
            }
          }
        }
      }
      if (
        sampleMatches.length === 0 &&
        candidate.exportKind === 'l3_hook' &&
        !isDeliveryContract &&
        potentialFalsePositiveCount > 0
      ) {
        sampleMatches.push(...nonFailureSamples);
      }

      const estimatedAvoidedTokens =
        candidate.totalFollowupTokens > 0
          ? candidate.totalFollowupTokens
          : !isDeliveryContract && matchedFailureCount > 0
            ? matchedFailureCount * 8_000
            : 0;

      const shadowReplay = buildShadowReplaySummary({
        windowDays: DEFAULT_SHADOW_REPLAY_WINDOW_DAYS,
        scannedInvocations,
        matchedFailureCount,
        potentialFalsePositiveCount,
        estimatedAvoidedTokens,
        sampleMatches,
        replayKind: isDeliveryContract
          ? 'delivery_contract'
          : isSkillAutomation
            ? 'skill_automation'
            : 'guard',
      });

      return {
        ...candidate,
        shadowReplay,
      };
    });
  }
}
