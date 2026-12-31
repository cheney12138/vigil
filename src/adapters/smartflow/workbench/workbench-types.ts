import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  CodeRedlineRule,
  CommandGuardRule,
  DeliveryContractRule,
} from '@agentpulse/policy';
import type {
  AssetTier,
  ExportTarget,
  InteractionCategory,
  InteractionVerdict,
  InteractionVerdictEvidence,
} from '@smartflow/core';
import type {
  DistilledObservabilitySnapshot,
  WorkflowSkillStepInput,
} from '../../../domain/distillation/index.js';
import type {
  AssetAiReview,
  AssetCandidate,
  AssetEvidenceSnippet,
  AtomDetectorId,
  DismissedNegativeMemory,
  DistillPolicyConfig,
  DistillStrictness,
  ExistingRuleDocument,
  RejectedAtomRecord,
  SignalAtom,
} from '../../../domain/types.js';
import type { HandbookRuleTopic } from '../../../ports/managed-artifacts.js';
import type { ExecutableSkillStep } from '../../managed-artifacts/fs-executable-skill-store.js';
import type { VigilPathOptions } from '../../managed-artifacts/paths.js';
import type { PersistedDistillState } from '../distill-policy-store.js';

export interface SqliteAssetWorkbenchOptions {
  readonly dbPath?: string;
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly policyStore?: import('../distill-policy-store.js').DistillPolicyStore;
  readonly distillPolicyPath?: string;
  readonly hasLlmConfigured?: boolean | (() => boolean);
}

export interface WorkspaceStats {
  readonly repoRoot: string;
  readonly projectName: string;
  readonly exists: boolean;
  readonly totalSessions: number;
  readonly spanDays: number;
  readonly isUmbrella: boolean;
  readonly isCoreWorkspace: boolean;
}

export interface ResolvedProject {
  readonly projectName: string;
  readonly projectKey?: string;
  readonly projectCwd?: string;
  readonly exists: boolean;
  readonly isCoreWorkspace: boolean;
}

export interface RawSessionAggRow {
  readonly session_id?: unknown;
  readonly project_key?: unknown;
  readonly cwd?: unknown;
  readonly started_at?: unknown;
  readonly last_active_at?: unknown;
}

export interface RawAssetRow {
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
  readonly adopted_at?: unknown;
  readonly status?: unknown;
  readonly dismiss_reason?: unknown;
  readonly ai_review_json?: unknown;
  readonly source_digest?: unknown;
  readonly final_content?: unknown;
  readonly meta_json?: unknown;
}

export interface DraftReviewEntry {
  readonly review: AssetAiReview;
  readonly sourceDigest?: string;
}

export type ParsedL3Rule =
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

export interface ParsedWorkflowStepSample {
  readonly step?: unknown;
  readonly skeleton?: unknown;
  readonly samples?: unknown;
}

export interface ParsedWorkflowSignalPayload {
  readonly workflowHash?: unknown;
  readonly stepCount?: unknown;
  readonly skeletons?: unknown;
  readonly stepSamples?: unknown;
  readonly distinctSessionCount?: unknown;
}

export interface RawToolInvocationAggRow {
  readonly project_key?: unknown;
  readonly cmd_key?: unknown;
  readonly sample_raw_cmd?: unknown;
  readonly total_count?: unknown;
  readonly pass_count?: unknown;
  readonly session_ids_csv?: unknown;
  readonly latest_at?: unknown;
}

export interface RawShadowReplayInvocationRow {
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

export interface ParsedCorrectionSignalPayload {
  readonly userText?: unknown;
  readonly matchedKeywords?: unknown;
  readonly isRework?: unknown;
}

export interface RawSignalRow {
  readonly signal_id?: unknown;
  readonly signal_type?: unknown;
  readonly project_key?: unknown;
  readonly fingerprint?: unknown;
  readonly session_id?: unknown;
  readonly detected_at?: unknown;
  readonly confidence?: unknown;
  readonly payload_json?: unknown;
}

export interface ParsedTrapSignalPayload {
  readonly cmdPrefix?: unknown;
  readonly act1?: {
    readonly rawCommand?: unknown;
    readonly errorSnippet?: unknown;
  };
  readonly act3?: {
    readonly rawCommand?: unknown;
  };
}

export interface CorpusLine {
  readonly raw: string;
  readonly lower: string;
  readonly normalizedCjk: string;
}

export interface CorpusPool {
  readonly rawText: string;
  readonly lines: readonly CorpusLine[];
}

export interface RulebookFileMeta {
  readonly fileName: string;
  readonly filePath: string;
  readonly headingText: string;
  readonly indexLine: string;
  readonly bodyText: string;
}

export interface DistillRunContext {
  readonly policy: DistillPolicyConfig;
  readonly policyState: PersistedDistillState;
  readonly hasLlmConfigured: boolean;
  readonly nowMs: number;
  readonly remainingSemanticBudget: number;
  readonly idleBudgetUsedToday: number;
  readonly rescuedFingerprints: ReadonlySet<string>;
  readonly dismissedMemories: readonly DismissedNegativeMemory[];
  readonly rejected: RejectedAtomRecord[];
  readonly pendingSemanticBatch: SignalAtom[];
  readonly existingRuleDocs: ExistingRuleDocument[];
  filteredLegacyCount: number;
}

export interface RawLiveCorrectionRow {
  readonly event_id?: unknown;
  readonly timestamp?: unknown;
  readonly kind?: unknown;
  readonly fingerprint?: unknown;
  readonly agent?: unknown;
  readonly project_key?: unknown;
  readonly project_name?: unknown;
  readonly cwd?: unknown;
  readonly title?: unknown;
  readonly detail?: unknown;
  readonly command?: unknown;
  readonly reason?: unknown;
  readonly session_id?: unknown;
}

export interface VerifyFamilySpec {
  readonly key: string;
  readonly matchRe: RegExp;
  readonly whenModified: readonly string[];
  readonly requireVerify: string;
  readonly label: string;
  readonly verifyHint: string;
  readonly blockedExample: string;
  readonly allowedExample: string;
}

export interface L3ObservabilityMeta {
  readonly ruleIds: readonly string[];
  readonly pattern?: string;
  readonly guardAction?: 'deny' | 'confirm' | 'warn';
  readonly hasDiskTarget: boolean;
  readonly foundOnDisk: boolean;
}

export interface WorkbenchPathContext {
  readonly dbPath: string;
  readonly homeDir: string;
  readonly configPath?: string;
  readonly pathOpts: VigilPathOptions;
}

export const MAX_CANDIDATES = 80;
export const MAX_PREVIEW_LINES = 12;
export const MAX_CORPUS_FILE_CHARS = 256 * 1024;
export const MAX_REVIEW_EXCERPT_CHARS = 3500;
export const MAX_REVIEW_FILE_EXCERPT_CHARS = 1200;
export const MAX_RECENT_DISMISSED_HINTS = 8;
export const MS_PER_DAY = 86_400_000;
export const PENDING_SEMANTIC_WINDOW_MS = 14 * MS_PER_DAY;
export const THIRTY_DAYS_MS = 30 * MS_PER_DAY;
export const READ_LIKE_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'cat',
  'view',
  'open',
]);

export const DETECTOR_LABELS: Readonly<Record<AtomDetectorId, string>> = {
  approval_reject_exact: '精确命令拒批',
  wave_rollback_context: '波次回退纠偏',
  real_env_trap: '环境暗坑排查',
  l1_violation_upgrade: 'L1 复发升维',
  semantic_correction: '对话语义精判',
  workflow_skill: '高频多步工作流',
};

export const CATASTROPHIC_REGEX_RE =
  /^\^?(?:\(\?:)?(?:\.\*|\.\+|\[\\s\\S\]\*|\[\\s\\S\]\+)(?:\))?\$?$/u;

export const SUBDIR_BASENAMES: ReadonlySet<string> = new Set([
  'dist',
  'build',
  'out',
  'target',
  'src',
  'macos',
]);

export const IGNORED_SIGNAL_PROJECTS: ReadonlySet<string> = new Set([
  'workdir',
  'multica-workdir',
  'tmp',
  '~home',
  'unknown',
]);

export const PROJECT_ROOT_MARKERS: readonly string[] = [
  'package.json',
  'SKILL.md',
  'AGENTS.md',
  '.agentpulse',
  'Package.swift',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
];

export const SMARTFLOW_SECTION_HEADING = '## SmartFlow 沉淀规范';

export const NON_SKILL_TOKEN_BASENAMES: ReadonlySet<string> = new Set([
  'rules.json',
  'file-hints.json',
  'meta.json',
  'agents.md',
  'claude.md',
  'skill.md',
  'run.sh',
]);

export const HANDLED_ASSET_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'dismissed',
  'archived',
  'upgraded',
]);

export function isReturnableArchived(
  status: string | undefined,
  dismissReason: string | undefined,
): boolean {
  return (
    status === 'archived' &&
    (dismissReason === 'uninstalled' || dismissReason === 'disabled_by_user')
  );
}

export const NOISY_COMMAND_RE =
  /^(?:echo|printf|cat|ls|sleep|pwd|rm|mkdir|cp|mv|curl|git\s+(?:add|status|log|diff)|swift\s+-e|node\s+-e|python3?\s+-c|npx\s+tsx\s+-e)(?:$|\s|>)|^!\s*grep\b/i;

export const NOISY_ERROR_SNIPPET_RE =
  /output was truncated|traceback \(most recent call last\)|no license field|^-e:\d+:|command aborted|interrupted by user|user rejected|cancelled by user/i;

export const ABORTED_ERROR_RE =
  /command aborted|interrupted by user|user rejected|cancelled by user/i;

export const ONE_OFF_ID_OR_COMMIT_RE =
  /\bcommit\s+[0-9a-f]{6,}\b|\b[A-Z]{2,10}-\d{4,}\b/i;

export const ONE_OFF_TEMP_PHRASE_RE =
  /先完全\s*mock|下载卡死|未生效是因|给产品讲|待查配置|需复核实现是否合规/u;

export const EXPLICIT_RULE_CUES_RE =
  /(?:禁止|严禁|不得|必须|一律|切忌|立规矩|立了?红线|重申红线)/u;

export const RULE_TITLE_PREFIX_RE =
  /^(?:立(?:了)?(?:规矩|红线)|红线|规矩|纪律|重申红线)\s*[:：]\s*/u;

export const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  boundary: '协作红线',
  domain_context: '项目上下文',
  human_sop: '标准流程',
  tool_routing: '工具路由',
  trap: '历史避坑',
  delivery_contract: '交付契约',
  workflow_skill: '可执行技能',
};

export const MAX_WORKFLOW_SKILLS_PER_PROJECT = 3;
export const MAX_WORKFLOW_SKILLS_TOTAL = 12;

export const PROHIBITION_CUE_RE =
  /(?:禁止|严禁|不得|不要|不可|切忌|勿|avoid|forbidden|never|must\s+not|do\s+not|forbid)/iu;

export const PROHIBITION_OR_CONFIRM_CUE_RE =
  /(?:禁止|严禁|不得|不要|不可|未经|确认|拦截|切忌|勿|forbidden|never|must\s+not|confirm)/iu;

export const TECH_STOP_WORDS: ReadonlySet<string> = new Set([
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

export const CJK_PARTICLE_SPLIT_RE =
  /[的了和与或及在把被将对向从到为以给让使而但且若如则就也都还再已着过吗呢吧啊之这那该各每某其此]+/gu;

export const CJK_STOP_BIGRAMS: ReadonlySet<string> = new Set([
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

export const ASSETS_TABLE_DDL = `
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
  dismiss_reason         TEXT,
  meta_json              TEXT
);
CREATE INDEX IF NOT EXISTS idx_assets_fp ON assets(fingerprint, status);
`;

export const ASSETS_REVIEW_COLUMNS: readonly (readonly [string, string])[] = [
  ['signal_fingerprint', 'TEXT'],
  ['ai_review_json', 'TEXT'],
  ['ai_reviewed_at', 'INTEGER'],
  ['source_digest', 'TEXT'],
  ['final_content', 'TEXT'],
  ['dismiss_reason', 'TEXT'],
  ['meta_json', 'TEXT'],
];

export const VERIFY_FAMILY_SPECS: readonly VerifyFamilySpec[] = [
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

export function mergeAssetMetaJson(
  existingRaw: unknown,
  patch: Record<string, unknown>,
): string {
  let base: Record<string, unknown> = {};
  if (typeof existingRaw === 'string' && existingRaw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(existingRaw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed meta_json
    }
  }
  return JSON.stringify({ ...base, ...patch });
}

export function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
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

export function computeCandidateSourceDigest(
  title: string,
  draftContent: string,
  evidences: readonly AssetEvidenceSnippet[],
  meta?: {
    readonly exportKind?: AssetCandidate['exportKind'];
    readonly scope?: AssetCandidate['scope'];
    readonly shadowReplay?: AssetCandidate['shadowReplay'];
  },
): string {
  const replayPart =
    meta?.shadowReplay === undefined
      ? ''
      : `\nreplay:${meta.shadowReplay.matchedFailureCount}:${meta.shadowReplay.potentialFalsePositiveCount}:${meta.shadowReplay.overBroadWarning ?? ''}`;
  const metaPart =
    meta === undefined
      ? ''
      : `\nmeta:${meta.exportKind ?? ''}:${meta.scope ?? ''}${replayPart}`;
  const raw = `${title}\n${draftContent}\n${evidences.map((e) => e.id).join(',')}${metaPart}`;
  return sha1Hex(raw).slice(0, 16);
}

export function emptyObservabilitySnapshot(nowMs: number): DistilledObservabilitySnapshot {
  return {
    generatedAt: nowMs,
    summary: {
      totalActive: 0,
      hitRuleCount: 0,
      effectiveCount: 0,
      attentionCount: 0,
      unnecessaryCount: 0,
      totalAuditEvents30d: 0,
    },
    activeRules: [],
    auditRecords: [],
  };
}

export function normalizeTimestampMs(value: unknown): number | undefined {
  const num = asFiniteNumber(value);
  if (num === undefined || num <= 0) {
    return undefined;
  }
  return num < 100_000_000_000 ? Math.trunc(num * 1000) : Math.trunc(num);
}

export function stripAssetRuleFromMarkdown(
  content: string,
  assetId: string,
  title: string,
): { readonly changed: boolean; readonly content: string } {
  const lines = content.split(/\r?\n/u);
  const marker = `smartflow-asset: ${assetId}`;
  const cleanTitle = cleanRuleTitle(title);
  const out: string[] = [];
  let changed = false;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.includes(marker)) {
      changed = true;
      i += 1;
      if (i < lines.length && /^#{2,4}\s+/u.test(lines[i]!)) {
        i += 1;
        while (
          i < lines.length &&
          !/^#{1,4}\s+/u.test(lines[i]!) &&
          !lines[i]!.includes('smartflow-asset:')
        ) {
          i += 1;
        }
      } else if (i < lines.length && /^\s*[-*]\s+/u.test(lines[i]!)) {
        i += 1;
        while (i < lines.length && /^\s{2,}\S/u.test(lines[i]!)) {
          i += 1;
        }
      }
      continue;
    }

    const headingMatch = /^#{2,4}\s+(.+)$/u.exec(line);
    if (
      headingMatch !== null &&
      (headingMatch[1]!.includes(assetId) ||
        (cleanTitle.length > 0 && cleanRuleTitle(headingMatch[1]!) === cleanTitle))
    ) {
      changed = true;
      i += 1;
      while (
        i < lines.length &&
        !/^#{1,4}\s+/u.test(lines[i]!) &&
        !lines[i]!.includes('smartflow-asset:')
      ) {
        i += 1;
      }
      continue;
    }

    if (
      cleanTitle.length > 0 &&
      /^\s*[-*]\s+/u.test(line) &&
      (line.includes(`**${cleanTitle}**`) || line.includes(assetId))
    ) {
      changed = true;
      i += 1;
      while (i < lines.length && /^\s{2,}\S/u.test(lines[i]!)) {
        i += 1;
      }
      continue;
    }

    out.push(line);
    i += 1;
  }

  if (!changed) {
    return { changed: false, content };
  }

  const normalized = out
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return {
    changed: true,
    content: normalized.length > 0 ? `${normalized}\n` : '',
  };
}

export function sha1Hex(input: string): string {
  return createHash('sha1').update(input, 'utf8').digest('hex');
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

export function collapseWs(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function cleanRuleTitle(rawTitle: string): string {
  const stripped = rawTitle.trim().replace(RULE_TITLE_PREFIX_RE, '').trim();
  return stripped.length > 0 ? stripped : rawTitle.trim();
}

export function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function expandHomePath(rawPath: string, homeDir: string): string {
  const resolvedHome = resolve(homeDir);
  if (rawPath === '~') {
    return resolvedHome;
  }
  if (rawPath.startsWith('~/')) {
    return resolve(join(resolvedHome, rawPath.slice(2)));
  }
  return rawPath;
}

export function globToRegExp(pattern: string, homeDir: string): RegExp {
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

export function matchesAnyGlob(targetPath: string, patterns: readonly RegExp[]): boolean {
  const normalized = targetPath.replace(/\\/gu, '/');
  return patterns.some((re) => re.test(normalized));
}

export function buildPreviewDiff(text: string): string {
  const lines = text.trim().split(/\r?\n/u);
  const sliced = lines.slice(0, MAX_PREVIEW_LINES).map((line) => `+ ${line}`);
  if (lines.length > MAX_PREVIEW_LINES) {
    sliced.push('  ...');
  }
  return sliced.join('\n');
}

export function candidateScore(candidate: AssetCandidate): number {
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

export function parseJsonStringArray(raw: unknown): string[] {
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

export function extractSignalFingerprint(candidate: AssetCandidate): string {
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

export function resolveEffectiveProjectKey(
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

export function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

const SQLITE_RO_PRAGMAS =
  'PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;';
const SQLITE_RW_PRAGMAS =
  'PRAGMA busy_timeout = 3000; PRAGMA cache_size = -4000; PRAGMA temp_store = DEFAULT;';
const MAX_ENSURED_ASSETS_SCHEMA_PATHS = 32;
const ensuredAssetsSchemaSignatures = new Map<string, string>();

function getDbFileSignature(resolvedPath: string): string | undefined {
  try {
    const st = statSync(resolvedPath);
    return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  } catch {
    return undefined;
  }
}

function rememberEnsuredAssetsSchema(resolvedPath: string, signature: string): void {
  if (ensuredAssetsSchemaSignatures.has(resolvedPath)) {
    ensuredAssetsSchemaSignatures.delete(resolvedPath);
  }
  ensuredAssetsSchemaSignatures.set(resolvedPath, signature);
  if (ensuredAssetsSchemaSignatures.size > MAX_ENSURED_ASSETS_SCHEMA_PATHS) {
    const oldest = ensuredAssetsSchemaSignatures.keys().next().value;
    if (oldest !== undefined) {
      ensuredAssetsSchemaSignatures.delete(oldest);
    }
  }
}

export function openReadOnlyDb(dbPath: string): DatabaseSync | undefined {
  if (!existsSync(dbPath)) {
    return undefined;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec(SQLITE_RO_PRAGMAS);
    } catch {
      // Some read-only environments may ignore PRAGMA settings
    }
    return db;
  } catch {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
    return undefined;
  }
}

export function ensureTraceDbPerformanceIndexes(dbPath: string): void {
  if (!existsSync(dbPath)) {
    return;
  }
  const ro = openReadOnlyDb(dbPath);
  if (ro === undefined) {
    return;
  }
  const missingStatements: string[] = [];
  try {
    const hasIndex = (name: string): boolean =>
      ro
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1")
        .get(name) !== undefined;
    if (tableExists(ro, 'tool_invocations') && !hasIndex('idx_inv_ts')) {
      missingStatements.push(
        'CREATE INDEX IF NOT EXISTS idx_inv_ts ON tool_invocations(timestamp DESC);',
      );
    }
    if (tableExists(ro, 'signals')) {
      if (!hasIndex('idx_signals_detected_at')) {
        missingStatements.push(
          'CREATE INDEX IF NOT EXISTS idx_signals_detected_at ON signals(detected_at DESC);',
        );
      }
      if (!hasIndex('idx_signals_type_detected')) {
        missingStatements.push(
          'CREATE INDEX IF NOT EXISTS idx_signals_type_detected ON signals(signal_type, detected_at DESC);',
        );
      }
    }
  } catch {
    return;
  } finally {
    try {
      ro.close();
    } catch {
      // Ignore close errors
    }
  }
  if (missingStatements.length === 0) {
    return;
  }
  let rw: DatabaseSync | undefined;
  try {
    rw = new DatabaseSync(dbPath);
    rw.exec(SQLITE_RW_PRAGMAS);
    for (const stmt of missingStatements) {
      rw.exec(stmt);
    }
  } catch {
    // Best-effort upgrade migration; read-only callers still succeed without throwing
  } finally {
    if (rw !== undefined) {
      try {
        rw.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

export function openReadWriteDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(SQLITE_RW_PRAGMAS);
    const isMemory = dbPath === ':memory:';
    const resolvedPath = isMemory ? '' : resolve(dbPath);
    const beforeSig = isMemory ? undefined : getDbFileSignature(resolvedPath);
    const needsSchema =
      isMemory ||
      beforeSig === undefined ||
      ensuredAssetsSchemaSignatures.get(resolvedPath) !== beforeSig;
    if (needsSchema) {
      db.exec(ASSETS_TABLE_DDL);
      ensureAssetsReviewColumns(db);
      if (!isMemory) {
        const afterSig = getDbFileSignature(resolvedPath);
        if (afterSig !== undefined) {
          rememberEnsuredAssetsSchema(resolvedPath, afterSig);
        }
      }
    }
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close errors while unwinding failed setup
    }
    throw err;
  }
}

export function countActiveAssets(db: DatabaseSync): number {
  if (!tableExists(db, 'assets')) return 0;
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS cnt FROM assets WHERE status = 'active'")
      .get() as { readonly cnt?: unknown } | undefined;
    return Math.max(0, asFiniteNumber(row?.cnt) ?? 0);
  } catch {
    return 0;
  }
}

export function readTargetFileCached(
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

export function normalizeWorkspaceRoot(cwd: string, homeDir: string): string {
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

export function isNoisyCommand(rawCmd: string): boolean {
  const stripped = collapseWs(rawCmd)
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/u, '')
    .trim();
  return stripped.length === 0 || NOISY_COMMAND_RE.test(stripped);
}

export function extractShortErrorLine(errorSnippet: string): string {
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

export function rowToInteractionVerdict(row: Record<string, unknown>): InteractionVerdict | undefined {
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

export function appendToAgentsMarkdown(existing: string, appendBlock: string): string {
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

export function normalizeCjkSynonyms(text: string): string {
  return text
    .replace(/双参/gu, '两参')
    .replace(/单元测试/gu, '单测')
    .replace(/严禁/gu, '禁止')
    .replace(/不许|不得|切忌/gu, '禁止');
}

export function extractTechTokens(text: string): string[] {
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

export function extractCjkBigrams(text: string): string[] {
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

export function lineContainsTechToken(lineLower: string, token: string): boolean {
  const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(token)}(?![a-z0-9_])`, 'u');
  return re.test(lineLower);
}

export function isCompoundTechToken(token: string): boolean {
  return token.includes('.') || token.includes('_') || token.includes('$') || token.includes('-');
}

export function countNonOverlappingBigramMatches(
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

export function extractCorpusBulletLines(content: string): CorpusLine[] {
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

export function collectMarkdownFilesRecursive(dirPath: string, out: string[]): void {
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

export function isOneOffTaskCluster(cluster: {
  readonly distinctSessionCount: number;
  readonly humanSummary: string;
  readonly draftContent: string;
}): boolean {
  if (cluster.distinctSessionCount >= 2) {
    return false;
  }
  const combined = `${cluster.humanSummary}\n${cluster.draftContent}`;
  return ONE_OFF_ID_OR_COMMIT_RE.test(combined) || ONE_OFF_TEMP_PHRASE_RE.test(combined);
}

export function passesRecurrenceOrInvariantGate(
  cluster: {
    readonly distinctSessionCount: number;
    readonly hitCount: number;
    readonly avgConfidence: number;
    readonly category: string;
    readonly humanSummary: string;
    readonly draftContent: string;
  },
  strictness: DistillStrictness = 'strict',
): boolean {
  if (cluster.distinctSessionCount >= 2) {
    return true;
  }
  const minMultiHitConfidence = strictness === 'strict' ? 0.80 : 0.72;
  if (cluster.hitCount >= 2 && cluster.avgConfidence >= minMultiHitConfidence) {
    return true;
  }
  const minBoundaryConfidence = strictness === 'strict' ? 0.85 : 0.78;
  if (
    cluster.avgConfidence >= minBoundaryConfidence &&
    cluster.category === 'boundary' &&
    EXPLICIT_RULE_CUES_RE.test(`${cluster.humanSummary}\n${cluster.draftContent}`)
  ) {
    return true;
  }
  return false;
}

export function mapCategoryToTopic(category: string): HandbookRuleTopic {
  if (category === 'boundary') return 'boundary';
  if (category === 'trap') return 'trap';
  if (category === 'human_sop' || category === 'tool_routing') return 'workflow';
  return 'context';
}

export function mapCategoryLabelToTopic(categoryLabel: string): HandbookRuleTopic {
  if (categoryLabel === '协作红线') return 'boundary';
  if (categoryLabel === '历史避坑') return 'trap';
  if (categoryLabel === '标准流程' || categoryLabel === '工具路由') return 'workflow';
  return 'context';
}

export function extractHandbookRuleBody(draftContent: string, fallbackTitle: string): string {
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

export function formatCandidateEvidence(candidate: AssetCandidate): string {
  const sessionNote = `${candidate.distinctSessionCount} 个会话`;
  const firstQuote = candidate.evidences[0]?.quote?.trim();
  if (firstQuote !== undefined && firstQuote.length > 0) {
    return `${sessionNote} · ${clipText(firstQuote, 36)}`;
  }
  return sessionNote;
}

export function parseCachedAiReview(raw: unknown): AssetAiReview | undefined {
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

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function readStringArray(value: unknown): string[] {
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

export function validateSafeRegexPattern(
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

export function ensureSmartFlowMarkerInMarkdown(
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

export function scoreRulebookFile(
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

export function sanitizeSlugPart(raw: string, maxLen = 20): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, maxLen)
    .replace(/-+$/gu, '');
  return cleaned.length > 0 ? cleaned : 'project';
}

const WORKFLOW_PLACEHOLDER_SAMPLE_RE =
  /<(?:STR|VER|PATH|NUM|SHA|ID|URL|ARG|FILE|DIR|BRANCH|COMMIT|HASH|ENV|TOKEN|PORT|HOST)(?::[^>]+)?>/iu;

export function extractRawWorkflowStepsFromPayload(payload: unknown): {
  readonly steps: WorkflowSkillStepInput[];
  readonly hasStepSamples: boolean;
} {
  if (typeof payload !== 'object' || payload === null) {
    return { steps: [], hasStepSamples: false };
  }
  const obj = payload as ParsedWorkflowSignalPayload;
  const rawSteps: WorkflowSkillStepInput[] = [];

  if (Array.isArray(obj.stepSamples) && obj.stepSamples.length > 0) {
    for (const item of obj.stepSamples) {
      if (typeof item !== 'object' || item === null) continue;
      const sample = item as ParsedWorkflowStepSample;
      const samples = Array.isArray(sample.samples)
        ? sample.samples
            .map(asNonEmptyString)
            .filter((s): s is string => s !== undefined)
        : [];
      const concreteSample = samples.find((s) => !WORKFLOW_PLACEHOLDER_SAMPLE_RE.test(s));
      const skeleton = asNonEmptyString(sample.skeleton);
      const command = collapseWs(concreteSample ?? samples[0] ?? skeleton ?? '');
      if (command.length === 0) continue;
      rawSteps.push({
        command,
        ...(skeleton === undefined ? {} : { skeleton }),
      });
    }
    return { steps: rawSteps, hasStepSamples: true };
  }

  if (Array.isArray(obj.skeletons)) {
    for (const rawSkel of obj.skeletons) {
      const skel = asNonEmptyString(rawSkel);
      if (skel !== undefined) {
        rawSteps.push({ command: collapseWs(skel), skeleton: skel });
      }
    }
  }
  return { steps: rawSteps, hasStepSamples: false };
}

const SKILL_UNRESOLVED_PLACEHOLDER_RE =
  /<(?:STR|VER|PATH|NUM|SHA|ID|URL|ARG|FILE|DIR|BRANCH|COMMIT|HASH|ENV|TOKEN|PORT|HOST)(?::[^>]+)?>/iu;
const SKILL_UNSAFE_GIT_WRITE_RE =
  /(?:^|\s|\/)git(?:\s+(?:-C\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(?:add|commit|push|reset|rebase|checkout\s+-b|switch\s+-c|clean|tag|merge|cherry-pick)\b/iu;
const SKILL_EXTERNAL_RELEASE_RE =
  /\b(?:mcak\s+release|(?:npm|pnpm|yarn)\s+publish|gh\s+release\s+create|docker\s+push|kubectl(?:\s+(?:-[a-zA-Z]\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(?:apply|delete)|terraform\s+(?:apply|destroy)|helm\s+(?:upgrade|install))\b/iu;
const SKILL_DESTRUCTIVE_RM_RF_RE =
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\b/iu;
const SKILL_SAFE_TMP_RM_RE =
  /^rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)(?:\s+\/tmp\/[^\s;&|]+)+\s*$/iu;
const SKILL_SUDO_RE = /\bsudo\b/iu;

export function extractSkillTriggerDescription(text: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    const match = /^(?:\*\*)?触发描述[：:](?:\*\*)?\s*(.+)$/u.exec(trimmed);
    if (match !== null) {
      const value = (match[1] ?? '').trim();
      if (value.length > 0) {
        return value;
      }
    }
  }
  return undefined;
}

export function extractSkillFileScopes(text: string): readonly string[] | undefined {
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    const match = /^(?:\*\*)?关联文件范围[：:](?:\*\*)?\s*(.+)$/u.exec(trimmed);
    if (match === null) {
      continue;
    }
    const rawValue = (match[1] ?? '').trim();
    if (rawValue.length === 0) {
      continue;
    }
    const scopes: string[] = [];
    const seen = new Set<string>();
    for (const part of rawValue.split(/[、,，]+/u)) {
      const cleaned = part.trim().replace(/^`+|`+$/gu, '').replace(/^["']|["']$/gu, '').trim();
      if (cleaned.length > 0 && !seen.has(cleaned)) {
        seen.add(cleaned);
        scopes.push(cleaned);
      }
    }
    if (scopes.length > 0) {
      return scopes;
    }
  }
  return undefined;
}

export function extractSkillMarkdownSection(text: string, headingName: string): string | undefined {
  const lines = text.split(/\r?\n/u);
  const headingRe = new RegExp(`^#{1,6}\\s+${headingName}\\s*$`, 'u');
  let inSection = false;
  const collected: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!inSection) {
      if (headingRe.test(trimmed)) {
        inSection = true;
      }
      continue;
    }
    if (/^#{1,6}\s+/u.test(trimmed) || trimmed.startsWith('```')) {
      break;
    }
    collected.push(rawLine);
  }

  if (!inSection) {
    return undefined;
  }
  const normalized = collected.join('\n').trim();
  return normalized.length > 0 ? normalized : undefined;
}

export function validateManualSkillSteps(steps: readonly ExecutableSkillStep[]): string | undefined {
  for (const step of steps) {
    const cmd = step.command;
    if (SKILL_UNRESOLVED_PLACEHOLDER_RE.test(cmd)) {
      return `手动编辑的 Skill 命令包含未具象化占位符（${cmd}），禁止写入可执行脚本`;
    }
    const hasUnsafeGit = SKILL_UNSAFE_GIT_WRITE_RE.test(cmd);
    const hasExternalRelease = SKILL_EXTERNAL_RELEASE_RE.test(cmd);
    const hasUnsafeRm =
      SKILL_DESTRUCTIVE_RM_RF_RE.test(cmd) &&
      (!SKILL_SAFE_TMP_RM_RE.test(cmd) || cmd.includes('..'));
    const hasSudo = SKILL_SUDO_RE.test(cmd);
    if (hasUnsafeGit || hasExternalRelease || hasUnsafeRm || hasSudo) {
      return `手动编辑的 Skill 包含高危 Git 写操作、外部发版发布或破坏性系统命令（${cmd}），拒绝写入可执行脚本`;
    }
  }
  return undefined;
}

export function extractExecutableSkillFromDraft(
  effectiveDraft: string,
  fallbackDraft: string,
  targetPath: string,
): {
  readonly slug: string;
  readonly steps: readonly ExecutableSkillStep[];
  readonly description?: string;
  readonly triggerHint?: string;
  readonly failureHint?: string;
  readonly fileScopes?: readonly string[];
} {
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

  const description =
    extractSkillTriggerDescription(effectiveDraft) ??
    extractSkillTriggerDescription(fallbackDraft);
  const triggerHint =
    extractSkillMarkdownSection(effectiveDraft, '适用场景') ??
    extractSkillMarkdownSection(fallbackDraft, '适用场景');
  const failureHint =
    extractSkillMarkdownSection(effectiveDraft, '失败排查') ??
    extractSkillMarkdownSection(fallbackDraft, '失败排查');
  const fileScopes =
    extractSkillFileScopes(effectiveDraft) ??
    extractSkillFileScopes(fallbackDraft);

  return {
    slug,
    steps,
    ...(description !== undefined ? { description } : {}),
    ...(triggerHint !== undefined ? { triggerHint } : {}),
    ...(failureHint !== undefined ? { failureHint } : {}),
    ...(fileScopes !== undefined && fileScopes.length > 0 ? { fileScopes } : {}),
  };
}

export function isLegacyMigratedSignal(
  timestampMs: number | undefined,
  policyState: PersistedDistillState,
): boolean {
  const hasLegacyVersion =
    policyState.previousEngineVersion !== undefined &&
    policyState.previousEngineVersion < 2;
  if (policyState.migrationCompletedAt === undefined) {
    return hasLegacyVersion;
  }
  if (!hasLegacyVersion) {
    return false;
  }
  if (timestampMs === undefined || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return false;
  }
  return timestampMs < policyState.migrationCompletedAt;
}
