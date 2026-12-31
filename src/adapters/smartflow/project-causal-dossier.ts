import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  redactPersonalHomePaths,
} from '../../domain/distillation/retrospective-verifier.js';
import type {
  DossierCommandRecipe,
  DossierCorrectionEpisode,
  DossierDebugEpisode,
  DossierExistingGuard,
  DossierExistingRuleDoc,
  DossierHotspotFile,
  ProjectCausalDossier,
  ProjectRetrospectiveReport,
  RetrospectiveProjectSummary,
} from '../../domain/distillation/retrospective-types.js';
import {
  isVerificationSkillSteps,
  normalizeStepCommandForMatch,
} from '../../domain/distillation/skill-runtime-matcher.js';
import { listExecutableSkillsSync } from '../managed-artifacts/fs-executable-skill-store.js';
import {
  computeVigilProjectSlug,
  formatDisplayPath,
  vigilHandbookDir,
  vigilHandbookRulesDir,
  vigilProjectHandbookPath,
  vigilProjectPolicyPath,
  vigilSkillsDir,
  type VigilPathOptions,
} from '../managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../policy/fs-policy-loader.js';

export interface ListRetrospectiveProjectsOptions {
  readonly dbPath?: string;
  readonly reportsByProjectKey?: Readonly<Record<string, ProjectRetrospectiveReport>>;
  readonly maxProjects?: number;
}

export interface BuildProjectCausalDossierOptions {
  readonly projectKey: string;
  readonly dbPath?: string;
  readonly projectCwdOverride?: string;
  readonly homeDir?: string;
  readonly nowMs?: number;
  readonly maxDebugEpisodes?: number;
  readonly maxCorrectionEpisodes?: number;
  readonly maxHotspotFiles?: number;
  readonly maxCommandRecipes?: number;
}

const DEFAULT_MAX_PROJECTS = 24;
const DEFAULT_MAX_DEBUG_EPISODES = 16;
const DEFAULT_MAX_CORRECTION_EPISODES = 14;
const DEFAULT_MAX_HOTSPOT_FILES = 10;
const DEFAULT_MAX_COMMAND_RECIPES = 12;
const MAX_OBSERVED_COMMAND_CORPUS = 160;
const MAX_EXISTING_RULE_DOCS = 6;
const MAX_RULE_DOC_EXCERPT_CHARS = 1800;
const MAX_EXISTING_GUARDS = 30;
const MAX_GUARD_REASON_CHARS = 180;
const MAX_SYMPTOM_CHARS = 220;
const MAX_RESOLUTION_CHARS = 320;
const MAX_CORRECTION_FIELD_CHARS = 260;
const MAX_LOOKAHEAD_INVOCATIONS = 18;
const MAX_LOOKAHEAD_USER_BUG_TURNS = 15;
const MAX_DOSSIER_TURNS = 4000;
const MAX_DOSSIER_INVOCATIONS = 6000;
const MIN_USER_BUG_TEXT_CHARS = 14;
const MIN_ASSISTANT_DIAGNOSIS_CHARS = 50;
const MAX_TOUCHED_FILES_PER_EPISODE = 6;

const PSEUDO_PROJECT_KEYS: ReadonlySet<string> = new Set([
  '~home',
  'tmp',
  'temp',
  'private',
  'multica-workdir',
  'dist',
  'build',
  'out',
  'project',
  'work',
  'workspace',
  'workspaces',
  '/',
  '.',
  'unknown',
  'workdir',
]);

const IGNORED_PATH_SEGMENTS_RE =
  /(?:^|\/)(?:dist|node_modules|\.build|\.next|\.turbo|coverage|\.git|\.gemini|\.pi|\.claude|\.agentpulse)(?:\/|$)|\/(?:scratch|brain)(?:\/|$)/iu;

const TEMP_PATH_PREFIX_RE = /^(?:\/private\/tmp|\/tmp|\/var\/folders|\/private\/var\/folders)(?:\/|$)/iu;

const SYSTEM_OR_META_MESSAGE_RE =
  /(?:<CONTEXT_SUMMARY>|<SYSTEM_MESSAGE>|<acp-session|<command-name>|^\[Message\]|^\/compact(?:\s|$)|刚才遇到了临时\s*LLM\s*报错|请检查你已完成的改动，继续完成剩余文件的修改|You are running as a subagent|^You are an?\s+(?:focused|autonomous|expert|senior|coding|implementation|research)|running interactively inside a\s+|^你是\s*Vigil\s*的)/iu;

const USER_BUG_SYMPTOM_RE =
  /(?:报错|失败|卡住|闪烁|崩溃|不生效|没生效|不工作|改错了|不对|bug|crash|hang|fail|error|exception|不流畅|重叠|空掉|消失|误判|拦截|权限|签名|覆盖|异常)/iu;

const RESOLUTION_HINT_LINE_RE =
  /(?:真因|根因|原因|修复|解决|绕过|root\s*cause|fix|workaround)/iu;

const ABORTED_ERROR_RE =
  /(?:command aborted|interrupted by user|user rejected|cancelled by user)/iu;

const LEADING_ENV_ASSIGN_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+)+/u;

const GENERIC_WORKAROUND_SUMMARY_PREFIX = '通过调整参数或环境变量执行';
const GENERIC_CODE_FIX_SUMMARY_PREFIX = '修改代码后重新执行';

const SIMPLE_PROBE_BINS_RE =
  /^(?:\/[^\s]+\/)?(?:sqlite3|echo|printf|cat|ls|rg|grep|head|tail|wc|pwd|which|cd|sleep|ps|pgrep|pkill|kill|true|false|sed|awk|perl|sips|curl|wget|gh|jq|lsof|open|chmod|mkdir|cp|mv|rm|touch|find|stat|file|basename|dirname)(?:$|\s)/iu;

const TRIVIAL_GIT_CMD_RE =
  /^(?:\/[^\s]+\/)?git(?:\s+(?:-C\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(?:add|checkout|commit|push|pull|fetch|status|diff|log|show|branch|stash|reset|merge|rebase)(?:$|\s)/iu;

const PYTHON_INLINE_RE = /^(?:\/[^\s]+\/)?python3?(?:\s+(.*))?$/iu;
const NODE_INLINE_RE = /^(?:\/[^\s]+\/)?node(?:\s+(.*))?$/iu;
const OSASCRIPT_INLINE_RE = /^(?:\/[^\s]+\/)?osascript(?:\s+(.*))?$/iu;

const MAX_DEBUG_SCRIPT_CHARS = 280;

const SUBCOMMAND_TOOL_BINS: ReadonlySet<string> = new Set([
  'git',
  'swift',
  'cargo',
  'go',
  'mcak',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'pnpx',
  'bunx',
  'docker',
  'kubectl',
  'mvn',
  'mvnw',
  'gradle',
  'gradlew',
]);

const NON_TRIVIAL_TOOL_OR_SCRIPT_RE =
  /(?:^|\/|\s)(?:scripts\/|Tools\/|mcak\b|\.\/[^\s]+\.(?:sh|py|ts|js|mjs))/u;

const NON_TRIVIAL_FLAG_RE =
  /(?:^|\s)(?:--disable-sandbox|-module-cache-path|--package-path|--scratch-path|--filter|--config|--scheme|--workspace|--project|--destination|--[a-z0-9][a-z0-9-]{2,}|-[a-zA-Z]{2,})(?=\s|=|$)/u;

interface SessionRow {
  readonly session_id: string;
  readonly agent: string;
  readonly cwd?: string;
  readonly last_active_at: number;
  readonly turn_count: number;
}

interface TurnRow {
  readonly turn_id: string;
  readonly session_id: string;
  readonly seq: number;
  readonly role: string;
  readonly timestamp: number;
  readonly text_content: string;
}

interface InvocationRow {
  readonly invocation_id: string;
  readonly session_id: string;
  readonly turn_id: string;
  readonly seq: number;
  readonly timestamp: number;
  readonly tool_name: string;
  readonly action_kind: string;
  readonly raw_command: string;
  readonly cmd_skeleton: string;
  readonly primary_target: string;
  readonly is_error: boolean;
  readonly error_fingerprint: string;
  readonly error_snippet: string;
}

function defaultTraceDbPath(): string {
  return join(homedir(), '.smartflow', 'trace.db');
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function normalizeTimestampMs(raw: unknown): number {
  const num = asFiniteNumber(raw);
  if (num === undefined || num <= 0) return 0;
  return num < 1e11 ? num * 1000 : num;
}

function formatUtcDate(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return 'unknown';
  try {
    return new Date(tsMs).toISOString().slice(0, 10);
  } catch {
    return 'unknown';
  }
}

function collapseWs(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clipText(text: string, maxChars: number, preserveNewlines = false): string {
  const cleaned = preserveNewlines
    ? text.replace(/\r\n/gu, '\n').trim()
    : collapseWs(text);
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, maxChars);
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function redactAndClip(
  text: string,
  maxChars: number,
  preserveNewlines = false,
): string {
  return clipText(redactPersonalHomePaths(text), maxChars, preserveNewlines);
}

function openReadOnlyDb(dbPath: string): DatabaseSync | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000; PRAGMA temp_store = DEFAULT;');
    } catch {
      // Ignore pragma failures in read-only mode.
    }
    return db;
  } catch {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
    return undefined;
  }
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName);
    return row !== undefined;
  } catch {
    return false;
  }
}

function hasTableColumn(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as readonly {
      readonly name?: unknown;
    }[];
    return rows.some((row) => row.name === columnName);
  } catch {
    return false;
  }
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

function isPseudoProjectKey(projectKey: string): boolean {
  const lower = projectKey.trim().toLowerCase();
  if (PSEUDO_PROJECT_KEYS.has(lower)) return true;
  if (lower.includes('/')) {
    const base = basename(lower);
    if (PSEUDO_PROJECT_KEYS.has(base)) return true;
  }
  return false;
}

function pickBestProjectCwd(
  candidates: ReadonlyArray<{
    readonly cwd: string;
    readonly count: number;
    readonly lastActiveAt: number;
  }>,
  existsCache: Map<string, boolean>,
): { readonly projectCwd?: string; readonly isGitRepo: boolean } {
  const checkExists = (p: string): boolean => {
    const cached = existsCache.get(p);
    if (cached !== undefined) return cached;
    const ok = existsSync(p);
    existsCache.set(p, ok);
    return ok;
  };

  let bestCwd: string | undefined;
  let bestIsGit = false;
  let bestScore = -1;

  for (const cand of candidates) {
    const resolved = resolve(cand.cwd);
    const exists = checkExists(resolved);
    const isGit = exists && checkExists(join(resolved, '.git'));
    const isTemp = TEMP_PATH_PREFIX_RE.test(resolved);

    let score = 0;
    if (isGit) score += 1_000_000;
    if (exists) score += 100_000;
    if (!isTemp) score += 50_000;
    score += Math.min(cand.count, 500) * 10;

    if (
      score > bestScore ||
      (score === bestScore &&
        cand.lastActiveAt >
          (candidates.find((c) => resolve(c.cwd) === bestCwd)?.lastActiveAt ?? 0))
    ) {
      bestScore = score;
      bestCwd = resolved;
      bestIsGit = isGit;
    }
  }

  return {
    ...(bestCwd === undefined ? {} : { projectCwd: bestCwd }),
    isGitRepo: bestIsGit,
  };
}

function normalizeRelativeTargetPath(
  rawTarget: string,
  projectCwd?: string,
): string | undefined {
  const trimmed = rawTarget.trim().replace(/\\/gu, '/');
  if (trimmed.length === 0) return undefined;
  if (IGNORED_PATH_SEGMENTS_RE.test(trimmed)) return undefined;

  let rel = trimmed;
  if (isAbsolute(trimmed)) {
    if (projectCwd !== undefined) {
      const normCwd = resolve(projectCwd).replace(/\\/gu, '/').replace(/\/+$/u, '');
      const normTarget = resolve(trimmed).replace(/\\/gu, '/');
      if (normTarget === normCwd) {
        return undefined;
      }
      const computed = relative(normCwd, normTarget).replace(/\\/gu, '/');
      if (
        computed.length === 0 ||
        computed === '.' ||
        computed.startsWith('..') ||
        isAbsolute(computed)
      ) {
        return undefined;
      }
      rel = computed;
    } else {
      if (TEMP_PATH_PREFIX_RE.test(trimmed)) return undefined;
      rel = redactPersonalHomePaths(trimmed);
    }
  }

  rel = rel.replace(/^\.\//u, '').replace(/\/+/gu, '/').trim();
  if (rel.length === 0 || rel === '.' || rel === '..' || rel.startsWith('../')) {
    return undefined;
  }
  if (IGNORED_PATH_SEGMENTS_RE.test(rel)) return undefined;
  if (basename(rel).toLowerCase() === '.ds_store') return undefined;
  return redactPersonalHomePaths(rel);
}

function unwrapRawExecCommand(rawCommand: string): string {
  let current = rawCommand.trim();
  for (let i = 0; i < 2; i += 1) {
    if (current.startsWith('"') && current.endsWith('"') && current.length >= 2) {
      try {
        const parsed: unknown = JSON.parse(current);
        if (typeof parsed === 'string') {
          current = parsed.trim();
          continue;
        }
      } catch {
        // Not a JSON-encoded string literal; stop unwrapping.
      }
    }
    break;
  }
  // 去掉前导 `# ...\n` 注释行
  return current.replace(/^(?:\s*#[^\r\n]*(?:\r?\n|$))+/u, '').trim();
}

function cleanExecCommand(rawCommand: string): string {
  const unwrapped = unwrapRawExecCommand(rawCommand);
  if (unwrapped.length === 0) return '';
  const normalized = normalizeStepCommandForMatch(unwrapped);
  return redactPersonalHomePaths(collapseWs(normalized));
}

function isOneOffProbeOrNoiseCommand(
  bodyWithoutEnv: string,
  unwrappedRaw?: string,
): boolean {
  if (bodyWithoutEnv.length === 0) return true;
  if (bodyWithoutEnv.includes('<<')) return true;
  if (
    unwrappedRaw !== undefined &&
    (unwrappedRaw.includes('<<') ||
      (unwrappedRaw.includes('\n') && unwrappedRaw.length > MAX_DEBUG_SCRIPT_CHARS))
  ) {
    return true;
  }
  if (SIMPLE_PROBE_BINS_RE.test(bodyWithoutEnv)) return true;
  if (TRIVIAL_GIT_CMD_RE.test(bodyWithoutEnv)) return true;

  const pyMatch = PYTHON_INLINE_RE.exec(bodyWithoutEnv);
  if (pyMatch !== null) {
    const args = pyMatch[1] ?? '';
    if (/(?:^|\s)(?:-c|--eval)(?=\s|=|$)|(?:^|\s)-\s*<</u.test(args)) {
      return true;
    }
  }

  const nodeMatch = NODE_INLINE_RE.exec(bodyWithoutEnv);
  if (nodeMatch !== null) {
    const args = nodeMatch[1] ?? '';
    if (/(?:^|\s)(?:-e|--eval)(?=\s|=|$)/u.test(args)) {
      return true;
    }
  }

  const osaMatch = OSASCRIPT_INLINE_RE.exec(bodyWithoutEnv);
  if (osaMatch !== null) {
    const args = osaMatch[1] ?? '';
    if (/(?:^|\s)-e(?=\s|$)/u.test(args)) {
      return true;
    }
  }

  return false;
}

function extractEnvAndFlags(cmdWithoutCd: string): {
  readonly envTokens: readonly string[];
  readonly flagTokens: readonly string[];
  readonly bodyWithoutEnv: string;
} {
  let rest = cmdWithoutCd.trim();
  const envTokens: string[] = [];
  while (true) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+))\s+(.*)$/u.exec(
      rest,
    );
    if (!match?.[1] || match[2] === undefined) break;
    envTokens.push(match[1]);
    rest = match[2].trim();
  }

  const tokens = rest.split(/\s+/u).filter((t) => t.length > 0);
  const flagTokens = tokens.filter((t) => t.startsWith('-'));
  return { envTokens, flagTokens, bodyWithoutEnv: rest };
}

function extractCommandFamilyKey(cmdWithoutCd: string): string | undefined {
  const { bodyWithoutEnv } = extractEnvAndFlags(cmdWithoutCd);
  if (bodyWithoutEnv.length === 0) return undefined;

  const tokens = bodyWithoutEnv.split(/\s+/u).filter((t) => t.length > 0);
  const binRaw = tokens[0];
  if (!binRaw) return undefined;
  const bin = basename(binRaw).toLowerCase();

  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    const sub = tokens[1]?.toLowerCase();
    if (!sub) return `pm:${bin}`;
    if (sub === 'run' || sub === 'run-script' || sub === 'exec') {
      const script = tokens[2]?.toLowerCase();
      return script ? `pm:${bin}:${script}` : `pm:${bin}`;
    }
    return `pm:${bin}:${sub}`;
  }

  if (bin === 'npx' || bin === 'pnpx' || bin === 'bunx') {
    const target = tokens.slice(1).find((t) => !t.startsWith('-'))?.toLowerCase();
    return target ? `runner:${bin}:${basename(target)}` : `runner:${bin}`;
  }

  if (bin === 'bash' || bin === 'sh' || bin === 'zsh' || bin === 'python' || bin === 'python3' || bin === 'node') {
    const arg = tokens[1];
    if (arg && !arg.startsWith('-')) {
      return `script:${bin}:${arg.replace(/^\.\//u, '').toLowerCase()}`;
    }
    return `script:${bin}`;
  }

  if (SUBCOMMAND_TOOL_BINS.has(bin)) {
    const sub = tokens.slice(1).find((t) => !t.startsWith('-'))?.toLowerCase();
    return sub ? `tool:${bin}:${sub}` : `tool:${bin}`;
  }

  return `bin:${bin}`;
}

function hasAddedEnvOrFlags(failCmd: string, succCmd: string): boolean {
  const failParsed = extractEnvAndFlags(failCmd);
  const succParsed = extractEnvAndFlags(succCmd);

  const failEnvSet = new Set(failParsed.envTokens);
  for (const env of succParsed.envTokens) {
    if (!failEnvSet.has(env)) return true;
  }

  const failFlagSet = new Set(failParsed.flagTokens);
  for (const flag of succParsed.flagTokens) {
    if (!failFlagSet.has(flag)) return true;
  }

  return false;
}

function extractResolutionParagraph(rawText: string, maxChars: number): string {
  const redacted = redactPersonalHomePaths(rawText).trim();
  if (redacted.length === 0) return '';

  const paragraphs = redacted
    .split(/\n{2,}/u)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  for (const para of paragraphs) {
    if (RESOLUTION_HINT_LINE_RE.test(para)) {
      return clipText(para, maxChars);
    }
  }

  const lines = redacted
    .split(/\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (const line of lines) {
    if (RESOLUTION_HINT_LINE_RE.test(line)) {
      return clipText(line, maxChars);
    }
  }

  return clipText(redacted, maxChars);
}

function isHollowOrMetaUserText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (SYSTEM_OR_META_MESSAGE_RE.test(trimmed)) return true;
  return false;
}

function isNonTrivialRecipeCommand(cleanedCmd: string): boolean {
  if (cleanedCmd.length === 0 || cleanedCmd.length > 260) return false;
  if (cleanedCmd.includes('\n') || cleanedCmd.includes('<<')) return false;
  const { bodyWithoutEnv } = extractEnvAndFlags(cleanedCmd);
  if (isOneOffProbeOrNoiseCommand(bodyWithoutEnv)) return false;
  return true;
}

function hasNonTrivialFlagsOrEnv(cleanedCmd: string): boolean {
  if (LEADING_ENV_ASSIGN_RE.test(cleanedCmd)) return true;
  if (NON_TRIVIAL_TOOL_OR_SCRIPT_RE.test(cleanedCmd)) return true;

  const { bodyWithoutEnv } = extractEnvAndFlags(cleanedCmd);
  if (NON_TRIVIAL_FLAG_RE.test(bodyWithoutEnv)) {
    const strippedFlags = bodyWithoutEnv
      .replace(/(?:^|\s)--noEmit(?=\s|$)/giu, ' ')
      .trim();
    if (NON_TRIVIAL_FLAG_RE.test(strippedFlags)) return true;
  }
  return false;
}

/**
 * 列出 `~/.smartflow/trace.db` 中可供深度复盘的高价值项目摘要。
 * 全部采用分组聚合 SQL 一次性读取，确保 < 150ms。
 */
export function listRetrospectiveProjects(
  options?: ListRetrospectiveProjectsOptions,
): RetrospectiveProjectSummary[] {
  const dbPath = options?.dbPath ?? defaultTraceDbPath();
  const reportsByProjectKey = options?.reportsByProjectKey ?? {};
  const maxProjects = Math.max(1, options?.maxProjects ?? DEFAULT_MAX_PROJECTS);

  const db = openReadOnlyDb(dbPath);
  if (db === undefined) return [];

  try {
    if (!tableExists(db, 'sessions')) return [];

    const sessionAggRows = db
      .prepare(
        `SELECT project_key,
                cwd,
                COUNT(*) AS session_cnt,
                COALESCE(SUM(turn_count), 0) AS turn_cnt,
                MAX(last_active_at) AS max_active
         FROM sessions
         WHERE project_key IS NOT NULL AND TRIM(project_key) != ''
         GROUP BY project_key, cwd
         ORDER BY max_active DESC`,
      )
      .all() as ReadonlyArray<{
      readonly project_key?: unknown;
      readonly cwd?: unknown;
      readonly session_cnt?: unknown;
      readonly turn_cnt?: unknown;
      readonly max_active?: unknown;
    }>;

    interface AggProject {
      projectKey: string;
      sessionCount: number;
      turnCount: number;
      lastActiveAt: number;
      cwdCandidates: Array<{
        cwd: string;
        count: number;
        lastActiveAt: number;
      }>;
    }

    const projectMap = new Map<string, AggProject>();
    for (const row of sessionAggRows) {
      const projectKey = asNonEmptyString(row.project_key);
      if (projectKey === undefined) continue;
      const sessionCnt = Math.max(0, asFiniteNumber(row.session_cnt) ?? 0);
      const turnCnt = Math.max(0, asFiniteNumber(row.turn_cnt) ?? 0);
      const lastActive = normalizeTimestampMs(row.max_active);
      const cwd = asNonEmptyString(row.cwd);

      let agg = projectMap.get(projectKey);
      if (agg === undefined) {
        agg = {
          projectKey,
          sessionCount: 0,
          turnCount: 0,
          lastActiveAt: 0,
          cwdCandidates: [],
        };
        projectMap.set(projectKey, agg);
      }
      agg.sessionCount += sessionCnt;
      agg.turnCount += turnCnt;
      if (lastActive > agg.lastActiveAt) {
        agg.lastActiveAt = lastActive;
      }
      if (cwd !== undefined) {
        agg.cwdCandidates.push({
          cwd,
          count: sessionCnt,
          lastActiveAt: lastActive,
        });
      }
    }

    if (projectMap.size === 0) return [];

    const existsCache = new Map<string, boolean>();
    const resolvedByKey = new Map<
      string,
      {
        readonly agg: AggProject;
        readonly projectCwd?: string;
        readonly isGitRepo: boolean;
      }
    >();

    for (const agg of projectMap.values()) {
      const { projectCwd, isGitRepo } = pickBestProjectCwd(
        agg.cwdCandidates,
        existsCache,
      );
      const hasExistingReport = reportsByProjectKey[agg.projectKey] !== undefined;

      if (!hasExistingReport) {
        if (/^(?:pi|vigil|agent)-worktree-[a-z0-9-]+$/iu.test(agg.projectKey.trim())) {
          continue;
        }
        if (!isGitRepo && isPseudoProjectKey(agg.projectKey)) {
          continue;
        }
        if (agg.sessionCount < 2 && agg.turnCount < 10) {
          continue;
        }
      }

      resolvedByKey.set(agg.projectKey, {
        agg,
        ...(projectCwd === undefined ? {} : { projectCwd }),
        isGitRepo,
      });
    }

    if (resolvedByKey.size === 0) return [];

    const trapCounts = new Map<string, number>();
    const signalCorrectionCounts = new Map<string, number>();
    const hasSignals = tableExists(db, 'signals');
    const hasVerdicts = tableExists(db, 'interaction_verdicts');
    const hasToolInvocations = tableExists(db, 'tool_invocations');

    if (hasSignals) {
      const hasSignalStatus = hasTableColumn(db, 'signals', 'status');
      const trapRows = db
        .prepare(
          `SELECT project_key, COUNT(*) AS cnt
           FROM signals
           WHERE signal_type = 'trap' AND project_key IS NOT NULL${hasSignalStatus ? " AND (status IS NULL OR status != 'dismissed')" : ''}
           GROUP BY project_key`,
        )
        .all() as ReadonlyArray<{
        readonly project_key?: unknown;
        readonly cnt?: unknown;
      }>;
      for (const row of trapRows) {
        const pk = asNonEmptyString(row.project_key);
        if (pk !== undefined) {
          trapCounts.set(pk, Math.max(0, asFiniteNumber(row.cnt) ?? 0));
        }
      }

      const corrSql = hasVerdicts
        ? `SELECT s.project_key,
                  COUNT(DISTINCT s.session_id || ':' || s.fingerprint) AS cnt
           FROM signals s
           WHERE s.signal_type = 'correction'
             AND s.project_key IS NOT NULL${hasSignalStatus ? "\n             AND (s.status IS NULL OR s.status != 'dismissed')" : ''}
             AND NOT EXISTS (
               SELECT 1
               FROM interaction_verdicts iv
               WHERE iv.session_id = s.session_id
                 AND iv.project_key = s.project_key
                 AND iv.category NOT IN ('one_off', 'chatter')
             )
           GROUP BY s.project_key`
        : `SELECT project_key,
                  COUNT(DISTINCT session_id || ':' || fingerprint) AS cnt
           FROM signals
           WHERE signal_type = 'correction' AND project_key IS NOT NULL${hasSignalStatus ? " AND (status IS NULL OR status != 'dismissed')" : ''}
           GROUP BY project_key`;
      const corrRows = db.prepare(corrSql).all() as ReadonlyArray<{
        readonly project_key?: unknown;
        readonly cnt?: unknown;
      }>;
      for (const row of corrRows) {
        const pk = asNonEmptyString(row.project_key);
        if (pk !== undefined) {
          signalCorrectionCounts.set(pk, Math.max(0, asFiniteNumber(row.cnt) ?? 0));
        }
      }
    }

    const verdictCorrectionCounts = new Map<string, number>();
    if (hasVerdicts) {
      const verdictRows = db
        .prepare(
          `SELECT project_key, COUNT(DISTINCT canonical_topic) AS cnt
           FROM interaction_verdicts
           WHERE category NOT IN ('one_off', 'chatter')
             AND project_key IS NOT NULL
           GROUP BY project_key`,
        )
        .all() as ReadonlyArray<{
        readonly project_key?: unknown;
        readonly cnt?: unknown;
      }>;
      for (const row of verdictRows) {
        const pk = asNonEmptyString(row.project_key);
        if (pk !== undefined) {
          verdictCorrectionCounts.set(pk, Math.max(0, asFiniteNumber(row.cnt) ?? 0));
        }
      }
    }

    const failedClusterCounts = new Map<string, number>();
    const hotspotByProject = new Map<string, Map<string, number>>();
    if (hasToolInvocations) {
      const failRows = db
        .prepare(
          `SELECT s.project_key,
                  COUNT(DISTINCT COALESCE(NULLIF(TRIM(ti.error_fingerprint), ''), NULLIF(TRIM(ti.cmd_skeleton), ''), ti.tool_name)) AS cnt
           FROM tool_invocations ti
           JOIN sessions s ON s.session_id = ti.session_id
           WHERE ti.action_kind = 'exec'
             AND ti.is_error = 1
             AND s.project_key IS NOT NULL
           GROUP BY s.project_key`,
        )
        .all() as ReadonlyArray<{
        readonly project_key?: unknown;
        readonly cnt?: unknown;
      }>;
      for (const row of failRows) {
        const pk = asNonEmptyString(row.project_key);
        if (pk !== undefined) {
          failedClusterCounts.set(pk, Math.max(0, asFiniteNumber(row.cnt) ?? 0));
        }
      }

      const mutateRows = db
        .prepare(
          `SELECT s.project_key, ti.primary_target, COUNT(*) AS cnt
           FROM tool_invocations ti
           JOIN sessions s ON s.session_id = ti.session_id
           WHERE ti.action_kind = 'file_mutate'
             AND ti.primary_target IS NOT NULL
             AND TRIM(ti.primary_target) != ''
             AND s.project_key IS NOT NULL
           GROUP BY s.project_key, ti.primary_target`,
        )
        .all() as ReadonlyArray<{
        readonly project_key?: unknown;
        readonly primary_target?: unknown;
        readonly cnt?: unknown;
      }>;
      for (const row of mutateRows) {
        const pk = asNonEmptyString(row.project_key);
        const rawTarget = asNonEmptyString(row.primary_target);
        if (pk === undefined || rawTarget === undefined) continue;
        const resolved = resolvedByKey.get(pk);
        if (resolved === undefined) continue;
        const rel = normalizeRelativeTargetPath(rawTarget, resolved.projectCwd);
        if (rel === undefined) continue;
        const cnt = Math.max(1, asFiniteNumber(row.cnt) ?? 1);
        let fileCounts = hotspotByProject.get(pk);
        if (fileCounts === undefined) {
          fileCounts = new Map<string, number>();
          hotspotByProject.set(pk, fileCounts);
        }
        fileCounts.set(rel, (fileCounts.get(rel) ?? 0) + cnt);
      }
    }

    const summaries: RetrospectiveProjectSummary[] = [];
    for (const [projectKey, info] of resolvedByKey) {
      const { agg, projectCwd, isGitRepo } = info;
      const projectName = basename(projectCwd ?? projectKey) || projectKey;
      const debugEpisodeCount =
        (trapCounts.get(projectKey) ?? 0) +
        (failedClusterCounts.get(projectKey) ?? 0);
      const correctionCount =
        (verdictCorrectionCounts.get(projectKey) ?? 0) +
        (signalCorrectionCounts.get(projectKey) ?? 0);

      const fileMap = hotspotByProject.get(projectKey);
      const hotspotFiles =
        fileMap === undefined
          ? []
          : [...fileMap.entries()]
              .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
              .slice(0, 3)
              .map(([path]) => path);

      const report = reportsByProjectKey[projectKey];
      const pendingItemCount =
        report?.items.filter((item) => item.status === 'pending').length ?? 0;
      const adoptedItemCount =
        report?.items.filter((item) => item.status === 'adopted').length ?? 0;
      const hasNewActivitySinceLastRun = report
        ? agg.lastActiveAt > report.generatedAt
        : true;

      summaries.push({
        projectKey,
        projectName,
        ...(projectCwd === undefined ? {} : { projectCwd }),
        sessionCount: agg.sessionCount,
        turnCount: agg.turnCount,
        debugEpisodeCount,
        correctionCount,
        hotspotFiles,
        lastActiveAt: agg.lastActiveAt,
        ...(report === undefined ? {} : { lastRetrospectiveAt: report.generatedAt }),
        pendingItemCount,
        adoptedItemCount,
        hasNewActivitySinceLastRun,
        isGitRepo,
      });
    }

    summaries.sort((a, b) => {
      if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
      const scoreA =
        a.debugEpisodeCount * 4 +
        a.correctionCount * 4 +
        Math.min(a.sessionCount, 50) +
        Math.min(a.turnCount / 20, 30);
      const scoreB =
        b.debugEpisodeCount * 4 +
        b.correctionCount * 4 +
        Math.min(b.sessionCount, 50) +
        Math.min(b.turnCount / 20, 30);
      if (scoreB !== scoreA) return scoreB - scoreA;
      if (b.lastActiveAt !== a.lastActiveAt) return b.lastActiveAt - a.lastActiveAt;
      return a.projectName.localeCompare(b.projectName);
    });

    return summaries.slice(0, maxProjects);
  } finally {
    db.close();
  }
}

interface RawDebugCandidate {
  readonly kind: DossierDebugEpisode['kind'];
  readonly sessionId: string;
  readonly agent: string;
  readonly timestampMs: number;
  readonly date: string;
  readonly clusterKey: string;
  readonly symptom: string;
  readonly failingCommand?: string;
  readonly errorSignature?: string;
  readonly workaroundOrVerifyCommand?: string;
  readonly touchedFiles: readonly string[];
  readonly resolutionSummary: string;
}

function collectExecDebugEpisodes(
  invocationsBySession: ReadonlyMap<string, readonly InvocationRow[]>,
  turnsBySession: ReadonlyMap<string, readonly TurnRow[]>,
  sessionById: ReadonlyMap<string, SessionRow>,
  projectCwd?: string,
): RawDebugCandidate[] {
  const candidates: RawDebugCandidate[] = [];

  for (const [sessionId, invs] of invocationsBySession) {
    const session = sessionById.get(sessionId);
    const agent = session?.agent ?? 'unknown';
    const sessionTurns = turnsBySession.get(sessionId) ?? [];
    const turnIndexById = new Map<string, number>();
    for (let tIdx = 0; tIdx < sessionTurns.length; tIdx += 1) {
      turnIndexById.set(sessionTurns[tIdx]!.turn_id, tIdx);
    }

    for (let i = 0; i < invs.length; i += 1) {
      const failInv = invs[i]!;
      if (failInv.action_kind !== 'exec' || !failInv.is_error) continue;
      const rawFail = failInv.raw_command || failInv.cmd_skeleton;
      const unwrappedFail = unwrapRawExecCommand(rawFail);
      const failCmd = cleanExecCommand(rawFail);
      if (failCmd.length === 0) continue;
      if (
        isOneOffProbeOrNoiseCommand(
          extractEnvAndFlags(failCmd).bodyWithoutEnv,
          unwrappedFail,
        )
      ) {
        continue;
      }
      if (ABORTED_ERROR_RE.test(failInv.error_snippet)) continue;

      const failFamily = extractCommandFamilyKey(failCmd);
      if (failFamily === undefined) continue;

      const touchedSet = new Set<string>();
      const limit = Math.min(invs.length, i + 1 + MAX_LOOKAHEAD_INVOCATIONS);

      for (let j = i + 1; j < limit; j += 1) {
        const nextInv = invs[j]!;
        if (nextInv.action_kind === 'file_mutate') {
          const rel = normalizeRelativeTargetPath(nextInv.primary_target, projectCwd);
          if (rel !== undefined) touchedSet.add(rel);
          continue;
        }
        if (nextInv.action_kind !== 'exec' || nextInv.is_error) continue;

        const rawSucc = nextInv.raw_command || nextInv.cmd_skeleton;
        const unwrappedSucc = unwrapRawExecCommand(rawSucc);
        const succCmd = cleanExecCommand(rawSucc);
        if (succCmd.length === 0) continue;
        if (
          isOneOffProbeOrNoiseCommand(
            extractEnvAndFlags(succCmd).bodyWithoutEnv,
            unwrappedSucc,
          )
        ) {
          continue;
        }
        const succFamily = extractCommandFamilyKey(succCmd);
        if (succFamily !== failFamily) continue;

        let kind: DossierDebugEpisode['kind'] | undefined;
        if (touchedSet.size > 0) {
          kind = 'exec_code_fix';
        } else if (hasAddedEnvOrFlags(failCmd, succCmd)) {
          kind = 'exec_workaround';
        }

        if (kind === undefined) continue;

        const assistantChunks: string[] = [];
        let succTurnIdx = turnIndexById.get(nextInv.turn_id);
        if (succTurnIdx === undefined && sessionTurns.length > 0) {
          succTurnIdx = sessionTurns.findIndex(
            (t) => t.role === 'assistant' && t.timestamp >= nextInv.timestamp,
          );
          if (succTurnIdx < 0) succTurnIdx = undefined;
        }
        if (succTurnIdx !== undefined) {
          const ownTurn = sessionTurns[succTurnIdx];
          if (
            ownTurn !== undefined &&
            ownTurn.role === 'assistant' &&
            ownTurn.text_content.trim().length > 0
          ) {
            assistantChunks.push(ownTurn.text_content.trim());
          } else {
            for (
              let t = succTurnIdx + 1;
              t < Math.min(sessionTurns.length, succTurnIdx + 3);
              t += 1
            ) {
              const turn = sessionTurns[t]!;
              if (turn.role === 'user') break;
              if (turn.role === 'assistant' && turn.text_content.trim().length > 0) {
                assistantChunks.push(turn.text_content.trim());
                break;
              }
            }
          }
        }
        const resolutionText = assistantChunks.join('\n\n');

        const errorSig = redactPersonalHomePaths(
          failInv.error_snippet || failInv.error_fingerprint,
        ).trim();
        const symptomSource =
          errorSig.length > 0
            ? `${failCmd} 失败：${errorSig}`
            : `${failCmd} 执行失败`;
        const resolutionSummary =
          resolutionText.length > 0
            ? extractResolutionParagraph(resolutionText, MAX_RESOLUTION_CHARS)
            : kind === 'exec_workaround'
              ? redactAndClip(
                  `${GENERIC_WORKAROUND_SUMMARY_PREFIX} \`${succCmd}\` 绕过失败`,
                  MAX_RESOLUTION_CHARS,
                )
              : redactAndClip(
                  `${GENERIC_CODE_FIX_SUMMARY_PREFIX} \`${succCmd}\` 验证通过`,
                  MAX_RESOLUTION_CHARS,
                );

        const clusterKey =
          failInv.error_fingerprint.trim().length > 0
            ? `${kind}:${failInv.error_fingerprint.trim()}`
            : `${kind}:${failFamily}:${collapseWs(errorSig).slice(0, 60)}`;

        candidates.push({
          kind,
          sessionId,
          agent,
          timestampMs: failInv.timestamp,
          date: formatUtcDate(failInv.timestamp),
          clusterKey,
          symptom: redactAndClip(symptomSource, MAX_SYMPTOM_CHARS),
          failingCommand: redactAndClip(failCmd, 200),
          ...(errorSig.length > 0
            ? { errorSignature: clipText(errorSig, 140) }
            : {}),
          workaroundOrVerifyCommand: redactAndClip(succCmd, 220),
          touchedFiles: [...touchedSet].slice(0, MAX_TOUCHED_FILES_PER_EPISODE),
          resolutionSummary,
        });
        break;
      }
    }
  }

  return candidates;
}

function collectUserBugFixEpisodes(
  turnsBySession: ReadonlyMap<string, readonly TurnRow[]>,
  invocationsBySession: ReadonlyMap<string, readonly InvocationRow[]>,
  sessionById: ReadonlyMap<string, SessionRow>,
  projectCwd?: string,
): RawDebugCandidate[] {
  const candidates: RawDebugCandidate[] = [];

  for (const [sessionId, turns] of turnsBySession) {
    const session = sessionById.get(sessionId);
    const agent = session?.agent ?? 'unknown';
    const invs = invocationsBySession.get(sessionId) ?? [];

    const invsByTurnId = new Map<string, InvocationRow[]>();
    for (const inv of invs) {
      let arr = invsByTurnId.get(inv.turn_id);
      if (arr === undefined) {
        arr = [];
        invsByTurnId.set(inv.turn_id, arr);
      }
      arr.push(inv);
    }

    for (let i = 0; i < turns.length; i += 1) {
      const userTurn = turns[i]!;
      if (userTurn.role !== 'user') continue;
      const userText = userTurn.text_content.trim();
      if (userText.length < MIN_USER_BUG_TEXT_CHARS) continue;
      if (isHollowOrMetaUserText(userText)) continue;
      if (!USER_BUG_SYMPTOM_RE.test(userText)) continue;

      const windowTurns: TurnRow[] = [];
      const windowEndLimit = Math.min(turns.length, i + 1 + MAX_LOOKAHEAD_USER_BUG_TURNS);
      for (let j = i + 1; j < windowEndLimit; j += 1) {
        const t = turns[j]!;
        if (t.role === 'user') break;
        windowTurns.push(t);
      }
      if (windowTurns.length === 0) continue;

      const touchedSet = new Set<string>();
      const windowInvs: InvocationRow[] = [];
      for (const t of windowTurns) {
        const list = invsByTurnId.get(t.turn_id);
        if (list !== undefined) {
          for (const inv of list) {
            windowInvs.push(inv);
            if (inv.action_kind === 'file_mutate') {
              const rel = normalizeRelativeTargetPath(inv.primary_target, projectCwd);
              if (rel !== undefined) touchedSet.add(rel);
            }
          }
        }
      }

      // Also include invocations occurring in time/seq between userTurn and last window turn if turn_id didn't match
      if (windowInvs.length === 0 && invs.length > 0) {
        const startTs = userTurn.timestamp;
        const endTs = windowTurns[windowTurns.length - 1]!.timestamp;
        for (const inv of invs) {
          if (inv.timestamp >= startTs && inv.timestamp <= endTs) {
            windowInvs.push(inv);
            if (inv.action_kind === 'file_mutate') {
              const rel = normalizeRelativeTargetPath(inv.primary_target, projectCwd);
              if (rel !== undefined) touchedSet.add(rel);
            }
          }
        }
      }

      let lastSuccessNonTrivialCmd: string | undefined;
      let hasExecRecovery = false;
      let sawExecError = false;
      for (const inv of windowInvs) {
        if (inv.action_kind !== 'exec') continue;
        const cmd = cleanExecCommand(inv.raw_command || inv.cmd_skeleton);
        if (cmd.length === 0) continue;
        if (inv.is_error) {
          sawExecError = true;
          continue;
        }
        if (isNonTrivialRecipeCommand(cmd)) {
          lastSuccessNonTrivialCmd = cmd;
          if (sawExecError) hasExecRecovery = true;
        }
      }

      if (touchedSet.size === 0 && !hasExecRecovery) continue;

      const assistantTexts = windowTurns
        .filter((t) => t.role === 'assistant' && t.text_content.trim().length > 0)
        .map((t) => t.text_content.trim());
      if (assistantTexts.length === 0) continue;

      const lastAssistantText = assistantTexts[assistantTexts.length - 1]!;
      if (lastAssistantText.length < MIN_ASSISTANT_DIAGNOSIS_CHARS) continue;

      const combinedAssistant = assistantTexts.join('\n\n');
      const resolutionSummary = extractResolutionParagraph(
        combinedAssistant,
        MAX_RESOLUTION_CHARS,
      );

      candidates.push({
        kind: 'user_bug_fix',
        sessionId,
        agent,
        timestampMs: userTurn.timestamp,
        date: formatUtcDate(userTurn.timestamp),
        clusterKey: `user_bug_fix:${sessionId}:${userTurn.seq}`,
        symptom: redactAndClip(userText, MAX_SYMPTOM_CHARS),
        ...(lastSuccessNonTrivialCmd === undefined
          ? {}
          : { workaroundOrVerifyCommand: redactAndClip(lastSuccessNonTrivialCmd, 220) }),
        touchedFiles: [...touchedSet].slice(0, MAX_TOUCHED_FILES_PER_EPISODE),
        resolutionSummary,
      });
    }
  }

  return candidates;
}

function finalizeDebugEpisodes(
  execCandidates: readonly RawDebugCandidate[],
  userCandidates: readonly RawDebugCandidate[],
  maxEpisodes: number,
): DossierDebugEpisode[] {
  interface ClusteredEntry {
    representative: RawDebugCandidate;
    sessionIds: Set<string>;
    failureCount: number;
    touchedFiles: Set<string>;
  }

  const clusters = new Map<string, ClusteredEntry>();

  const ingest = (cand: RawDebugCandidate) => {
    const existing = clusters.get(cand.clusterKey);
    if (existing === undefined) {
      clusters.set(cand.clusterKey, {
        representative: cand,
        sessionIds: new Set([cand.sessionId]),
        failureCount: 1,
        touchedFiles: new Set(cand.touchedFiles),
      });
      return;
    }

    existing.sessionIds.add(cand.sessionId);
    existing.failureCount += 1;
    for (const f of cand.touchedFiles) existing.touchedFiles.add(f);

    const rep = existing.representative;
    const candBetter =
      (cand.workaroundOrVerifyCommand !== undefined &&
        rep.workaroundOrVerifyCommand === undefined) ||
      (cand.resolutionSummary.length > rep.resolutionSummary.length + 20 &&
        cand.timestampMs >= rep.timestampMs);
    if (candBetter) {
      existing.representative = cand;
    }
  };

  for (const c of execCandidates) ingest(c);

  // Deduplicate user_bug_fix against exec episodes in same session with same verify command & overlapping files
  const execWorkaroundsBySession = new Map<string, Set<string>>();
  for (const c of execCandidates) {
    if (c.workaroundOrVerifyCommand !== undefined) {
      let set = execWorkaroundsBySession.get(c.sessionId);
      if (set === undefined) {
        set = new Set<string>();
        execWorkaroundsBySession.set(c.sessionId, set);
      }
      set.add(c.workaroundOrVerifyCommand);
    }
  }

  for (const u of userCandidates) {
    const sessionWorkarounds = execWorkaroundsBySession.get(u.sessionId);
    if (
      u.kind === 'user_bug_fix' &&
      u.workaroundOrVerifyCommand !== undefined &&
      sessionWorkarounds?.has(u.workaroundOrVerifyCommand) &&
      u.touchedFiles.length === 0
    ) {
      continue;
    }
    ingest(u);
  }

  const isGenericWorkaround = (summary: string): boolean =>
    summary.startsWith(GENERIC_WORKAROUND_SUMMARY_PREFIX);
  const isGenericCodeFix = (summary: string): boolean =>
    summary.startsWith(GENERIC_CODE_FIX_SUMMARY_PREFIX);

  const workaroundPool: ClusteredEntry[] = [];
  const codeFixPool: ClusteredEntry[] = [];
  const userBugPool: ClusteredEntry[] = [];

  for (const entry of clusters.values()) {
    const kind = entry.representative.kind;
    if (kind === 'exec_workaround') {
      if (entry.representative.workaroundOrVerifyCommand !== undefined) {
        workaroundPool.push(entry);
      }
    } else if (kind === 'exec_code_fix') {
      if (entry.touchedFiles.size > 0) {
        codeFixPool.push(entry);
      }
    } else {
      userBugPool.push(entry);
    }
  }

  workaroundPool.sort((a, b) => {
    const recA = a.sessionIds.size >= 2 ? 1 : 0;
    const recB = b.sessionIds.size >= 2 ? 1 : 0;
    if (recB !== recA) return recB - recA;

    const summaryQuality = (summary: string): number => {
      if (isGenericWorkaround(summary)) return 0;
      return RESOLUTION_HINT_LINE_RE.test(summary) ? 2 : 1;
    };
    const qualA = summaryQuality(a.representative.resolutionSummary);
    const qualB = summaryQuality(b.representative.resolutionSummary);
    if (qualB !== qualA) return qualB - qualA;

    if (b.sessionIds.size !== a.sessionIds.size) {
      return b.sessionIds.size - a.sessionIds.size;
    }
    if (b.failureCount !== a.failureCount) return b.failureCount - a.failureCount;
    return b.representative.timestampMs - a.representative.timestampMs;
  });

  codeFixPool.sort((a, b) => {
    const realSummaryA = isGenericCodeFix(a.representative.resolutionSummary) ? 0 : 1;
    const realSummaryB = isGenericCodeFix(b.representative.resolutionSummary) ? 0 : 1;
    if (realSummaryB !== realSummaryA) return realSummaryB - realSummaryA;

    if (b.sessionIds.size !== a.sessionIds.size) {
      return b.sessionIds.size - a.sessionIds.size;
    }
    if (b.touchedFiles.size !== a.touchedFiles.size) {
      return b.touchedFiles.size - a.touchedFiles.size;
    }
    if (b.failureCount !== a.failureCount) return b.failureCount - a.failureCount;
    return b.representative.timestampMs - a.representative.timestampMs;
  });

  userBugPool.sort((a, b) => {
    const score = (entry: ClusteredEntry): number => {
      const hasRootCause = RESOLUTION_HINT_LINE_RE.test(
        entry.representative.resolutionSummary,
      )
        ? 10
        : 0;
      const filesScore = Math.min(entry.touchedFiles.size, 6) * 3;
      const cmdScore = entry.representative.workaroundOrVerifyCommand ? 2 : 0;
      return hasRootCause + filesScore + cmdScore;
    };
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return b.representative.timestampMs - a.representative.timestampMs;
  });

  const maxWorkarounds = Math.min(5, Math.max(1, Math.floor((maxEpisodes * 5) / 16)));
  const maxCodeFixes = Math.min(3, Math.max(1, Math.floor((maxEpisodes * 3) / 16)));

  const pickedWorkarounds = workaroundPool.slice(0, maxWorkarounds);
  const pickedCodeFixes = codeFixPool.slice(0, maxCodeFixes);
  const userBudget = Math.max(
    0,
    maxEpisodes - pickedWorkarounds.length - pickedCodeFixes.length,
  );
  const pickedUserBugs = userBugPool.slice(0, userBudget);

  const selected: ClusteredEntry[] = [
    ...pickedWorkarounds,
    ...pickedCodeFixes,
    ...pickedUserBugs,
  ];

  // 若某一类不足导致未填满 maxEpisodes，由其他高质量候补项补齐
  if (selected.length < maxEpisodes) {
    const leftovers = [
      ...workaroundPool.slice(pickedWorkarounds.length),
      ...codeFixPool.slice(pickedCodeFixes.length),
      ...userBugPool.slice(pickedUserBugs.length),
    ].sort((a, b) => {
      const recA = a.sessionIds.size >= 2 ? 1 : 0;
      const recB = b.sessionIds.size >= 2 ? 1 : 0;
      if (recB !== recA) return recB - recA;
      if (b.touchedFiles.size !== a.touchedFiles.size) {
        return b.touchedFiles.size - a.touchedFiles.size;
      }
      return b.representative.timestampMs - a.representative.timestampMs;
    });
    for (const item of leftovers) {
      if (selected.length >= maxEpisodes) break;
      selected.push(item);
    }
  }

  // 最终排序：跨会话复发 exec_workaround 最前，其次完整 user_bug_fix，其次单次 exec_workaround，再其次 exec_code_fix
  selected.sort((a, b) => {
    const finalTier = (entry: ClusteredEntry): number => {
      const kind = entry.representative.kind;
      if (kind === 'exec_workaround' && entry.sessionIds.size >= 2) return 50;
      if (kind === 'user_bug_fix') return 40;
      if (kind === 'exec_workaround') return 30;
      return 20;
    };
    const ta = finalTier(a);
    const tb = finalTier(b);
    if (tb !== ta) return tb - ta;
    if (b.sessionIds.size !== a.sessionIds.size) {
      return b.sessionIds.size - a.sessionIds.size;
    }
    if (b.touchedFiles.size !== a.touchedFiles.size) {
      return b.touchedFiles.size - a.touchedFiles.size;
    }
    return b.representative.timestampMs - a.representative.timestampMs;
  });

  return selected.slice(0, maxEpisodes).map((entry, idx) => {
    const rep = entry.representative;
    const episodeId = `DBG-${String(idx + 1).padStart(2, '0')}`;
    return {
      episodeId,
      kind: rep.kind,
      sessionId: rep.sessionId,
      agent: rep.agent,
      date: rep.date,
      recurrenceSessions: entry.sessionIds.size,
      failureCount: entry.failureCount,
      symptom: rep.symptom,
      ...(rep.failingCommand === undefined ? {} : { failingCommand: rep.failingCommand }),
      ...(rep.errorSignature === undefined ? {} : { errorSignature: rep.errorSignature }),
      ...(rep.workaroundOrVerifyCommand === undefined
        ? {}
        : { workaroundOrVerifyCommand: rep.workaroundOrVerifyCommand }),
      touchedFiles: [...entry.touchedFiles].slice(0, MAX_TOUCHED_FILES_PER_EPISODE),
      resolutionSummary: rep.resolutionSummary,
    };
  });
}

function collectCorrectionEpisodes(
  db: DatabaseSync,
  projectKey: string,
  turnsBySession: ReadonlyMap<string, readonly TurnRow[]>,
  invocationsBySession: ReadonlyMap<string, readonly InvocationRow[]>,
  sessionById: ReadonlyMap<string, SessionRow>,
  projectCwd: string | undefined,
  maxCorrections: number,
): {
  readonly episodes: DossierCorrectionEpisode[];
  readonly totalDeduplicatedCount: number;
  readonly correctionSessionIds: ReadonlySet<string>;
} {
  interface RawCorrAgg {
    readonly topicKey: string;
    sessionIds: Set<string>;
    latestSessionId: string;
    latestAgent: string;
    latestTs: number;
    prevAssistantSummary: string;
    userCorrection: string;
    followupActionSummary?: string;
    touchedFiles: Set<string>;
  }

  const byTopic = new Map<string, RawCorrAgg>();
  const seenTurnIds = new Set<string>();
  const seenSessionPrefixes = new Set<string>();
  const correctionSessionIds = new Set<string>();

  const findPrevAssistantSummary = (
    sessionId: string,
    targetTurnId: string | undefined,
    tsMs: number,
  ): string => {
    const turns = turnsBySession.get(sessionId) ?? [];
    if (turns.length === 0) return '';
    let idx = targetTurnId
      ? turns.findIndex((t) => t.turn_id === targetTurnId)
      : -1;
    if (idx < 0) {
      idx = turns.findIndex((t) => t.timestamp >= tsMs);
      if (idx < 0) idx = turns.length;
    }
    for (let i = idx - 1; i >= 0; i -= 1) {
      const t = turns[i]!;
      if (t.role === 'assistant' && t.text_content.trim().length > 0) {
        return redactAndClip(t.text_content, MAX_CORRECTION_FIELD_CHARS);
      }
    }
    return '';
  };

  if (tableExists(db, 'interaction_verdicts')) {
    const verdictRows = db
      .prepare(
        `SELECT episode_id, session_id, user_turn_id, category, canonical_topic,
                human_summary, draft_content, evidence_json, created_at
         FROM interaction_verdicts
         WHERE project_key = ?
           AND category NOT IN ('one_off', 'chatter')
         ORDER BY created_at DESC`,
      )
      .all(projectKey) as ReadonlyArray<{
      readonly episode_id?: unknown;
      readonly session_id?: unknown;
      readonly user_turn_id?: unknown;
      readonly category?: unknown;
      readonly canonical_topic?: unknown;
      readonly human_summary?: unknown;
      readonly draft_content?: unknown;
      readonly evidence_json?: unknown;
      readonly created_at?: unknown;
    }>;

    for (const row of verdictRows) {
      const sessionId = asNonEmptyString(row.session_id);
      if (sessionId === undefined) continue;
      const userTurnId = asNonEmptyString(row.user_turn_id);
      const createdAt = normalizeTimestampMs(row.created_at);
      const evidence = parseJsonRecord(row.evidence_json);

      const rawUserText =
        asNonEmptyString(evidence?.['userText']) ??
        asNonEmptyString(row.human_summary) ??
        '';
      if (rawUserText.length < 8 || isHollowOrMetaUserText(rawUserText)) continue;

      const prevCtx =
        typeof evidence?.['prevContext'] === 'object' &&
        evidence['prevContext'] !== null
          ? (evidence['prevContext'] as Record<string, unknown>)
          : undefined;
      const rawPrevSummary =
        asNonEmptyString(prevCtx?.['assistantSummary']) ??
        findPrevAssistantSummary(sessionId, userTurnId, createdAt);

      const touched = parseStringArray(evidence?.['touchedFiles'])
        .map((p) => normalizeRelativeTargetPath(p, projectCwd))
        .filter((p): p is string => p !== undefined);

      const rawTopic = asNonEmptyString(row.canonical_topic);
      const topicKey =
        rawTopic !== undefined
          ? `topic:${rawTopic.toLowerCase()}`
          : `text:${collapseWs(rawUserText).slice(0, 60).toLowerCase()}`;

      const userCorrection = redactAndClip(rawUserText, MAX_CORRECTION_FIELD_CHARS);
      const prevAssistantSummary = redactAndClip(
        rawPrevSummary,
        MAX_CORRECTION_FIELD_CHARS,
      );
      const rawFollowup =
        asNonEmptyString(row.human_summary) ?? asNonEmptyString(row.draft_content);
      const followupActionSummary =
        rawFollowup !== undefined && collapseWs(rawFollowup) !== collapseWs(rawUserText)
          ? redactAndClip(rawFollowup, MAX_CORRECTION_FIELD_CHARS)
          : undefined;

      if (userTurnId !== undefined) seenTurnIds.add(userTurnId);
      seenSessionPrefixes.add(
        `${sessionId}:${collapseWs(userCorrection).slice(0, 40).toLowerCase()}`,
      );
      correctionSessionIds.add(sessionId);

      const session = sessionById.get(sessionId);
      const agent = session?.agent ?? 'unknown';
      const existing = byTopic.get(topicKey);
      if (existing === undefined) {
        byTopic.set(topicKey, {
          topicKey,
          sessionIds: new Set([sessionId]),
          latestSessionId: sessionId,
          latestAgent: agent,
          latestTs: createdAt,
          prevAssistantSummary,
          userCorrection,
          ...(followupActionSummary === undefined ? {} : { followupActionSummary }),
          touchedFiles: new Set(touched),
        });
      } else {
        existing.sessionIds.add(sessionId);
        for (const f of touched) existing.touchedFiles.add(f);
        if (createdAt > existing.latestTs) {
          existing.latestSessionId = sessionId;
          existing.latestAgent = agent;
          existing.latestTs = createdAt;
          if (prevAssistantSummary.length > 0) {
            existing.prevAssistantSummary = prevAssistantSummary;
          }
          if (userCorrection.length > 0) existing.userCorrection = userCorrection;
          if (followupActionSummary !== undefined) {
            existing.followupActionSummary = followupActionSummary;
          }
        }
      }
    }
  }

  if (tableExists(db, 'signals')) {
    const hasSignalStatus = hasTableColumn(db, 'signals', 'status');
    const signalRows = db
      .prepare(
        `SELECT signal_id, fingerprint, session_id, detected_at, payload_json
         FROM signals
         WHERE project_key = ? AND signal_type = 'correction'${hasSignalStatus ? " AND (status IS NULL OR status != 'dismissed')" : ''}
         ORDER BY detected_at DESC`,
      )
      .all(projectKey) as ReadonlyArray<{
      readonly signal_id?: unknown;
      readonly fingerprint?: unknown;
      readonly session_id?: unknown;
      readonly detected_at?: unknown;
      readonly payload_json?: unknown;
    }>;

    for (const row of signalRows) {
      const sessionId = asNonEmptyString(row.session_id);
      if (sessionId === undefined) continue;
      const detectedAt = normalizeTimestampMs(row.detected_at);
      const payload = parseJsonRecord(row.payload_json);
      const userTurnId =
        asNonEmptyString(payload?.['userTurnId']) ??
        asNonEmptyString(payload?.['turnId']);
      if (userTurnId !== undefined && seenTurnIds.has(userTurnId)) continue;

      const rawUserText = asNonEmptyString(payload?.['userText']) ?? '';
      if (rawUserText.length < 8 || isHollowOrMetaUserText(rawUserText)) continue;

      const userCorrection = redactAndClip(rawUserText, MAX_CORRECTION_FIELD_CHARS);
      const prefixKey = `${sessionId}:${collapseWs(userCorrection).slice(0, 40).toLowerCase()}`;
      if (seenSessionPrefixes.has(prefixKey)) continue;
      seenSessionPrefixes.add(prefixKey);
      correctionSessionIds.add(sessionId);

      const prevAssistantSummary = findPrevAssistantSummary(
        sessionId,
        userTurnId,
        detectedAt,
      );

      // Find immediate file_mutate invocations following detectedAt in same session
      const invs = invocationsBySession.get(sessionId) ?? [];
      const touched: string[] = [];
      for (const inv of invs) {
        if (
          inv.action_kind === 'file_mutate' &&
          inv.timestamp >= detectedAt &&
          inv.timestamp <= detectedAt + 300_000
        ) {
          const rel = normalizeRelativeTargetPath(inv.primary_target, projectCwd);
          if (rel !== undefined && !touched.includes(rel)) {
            touched.push(rel);
          }
        }
      }

      const followupActionSummary =
        touched.length > 0
          ? redactAndClip(
              `纠偏后修改文件：${touched.slice(0, 4).join('、')}`,
              MAX_CORRECTION_FIELD_CHARS,
            )
          : undefined;

      const fp = asNonEmptyString(row.fingerprint);
      const topicKey =
        fp !== undefined
          ? `sig:${fp}`
          : `sigtext:${collapseWs(userCorrection).slice(0, 60).toLowerCase()}`;

      const session = sessionById.get(sessionId);
      const agent = session?.agent ?? 'unknown';
      const existing = byTopic.get(topicKey);
      if (existing === undefined) {
        byTopic.set(topicKey, {
          topicKey,
          sessionIds: new Set([sessionId]),
          latestSessionId: sessionId,
          latestAgent: agent,
          latestTs: detectedAt,
          prevAssistantSummary,
          userCorrection,
          ...(followupActionSummary === undefined ? {} : { followupActionSummary }),
          touchedFiles: new Set(touched),
        });
      } else {
        existing.sessionIds.add(sessionId);
        for (const f of touched) existing.touchedFiles.add(f);
      }
    }
  }

  const sorted = [...byTopic.values()].sort((a, b) => {
    if (b.sessionIds.size !== a.sessionIds.size) {
      return b.sessionIds.size - a.sessionIds.size;
    }
    if (b.touchedFiles.size !== a.touchedFiles.size) {
      return b.touchedFiles.size - a.touchedFiles.size;
    }
    return b.latestTs - a.latestTs;
  });

  const episodes = sorted.slice(0, maxCorrections).map((entry, idx) => ({
    episodeId: `COR-${String(idx + 1).padStart(2, '0')}`,
    sessionId: entry.latestSessionId,
    agent: entry.latestAgent,
    date: formatUtcDate(entry.latestTs),
    recurrenceSessions: entry.sessionIds.size,
    prevAssistantSummary: entry.prevAssistantSummary,
    userCorrection: entry.userCorrection,
    touchedFiles: [...entry.touchedFiles].slice(0, MAX_TOUCHED_FILES_PER_EPISODE),
    ...(entry.followupActionSummary === undefined
      ? {}
      : { followupActionSummary: entry.followupActionSummary }),
  }));

  return {
    episodes,
    totalDeduplicatedCount: sorted.length,
    correctionSessionIds,
  };
}

function collectHotspotFiles(
  invocationsBySession: ReadonlyMap<string, readonly InvocationRow[]>,
  errorOrCorrectionSessionIds: ReadonlySet<string>,
  projectCwd: string | undefined,
  maxHotspotFiles: number,
): DossierHotspotFile[] {
  interface FileStats {
    editSessions: Set<string>;
    editCount: number;
    errorAssociatedSessions: Set<string>;
  }

  const fileMap = new Map<string, FileStats>();
  for (const [sessionId, invs] of invocationsBySession) {
    const isErrSession = errorOrCorrectionSessionIds.has(sessionId);
    for (const inv of invs) {
      if (inv.action_kind !== 'file_mutate') continue;
      const rel = normalizeRelativeTargetPath(inv.primary_target, projectCwd);
      if (rel === undefined) continue;

      let stats = fileMap.get(rel);
      if (stats === undefined) {
        stats = {
          editSessions: new Set<string>(),
          editCount: 0,
          errorAssociatedSessions: new Set<string>(),
        };
        fileMap.set(rel, stats);
      }
      stats.editSessions.add(sessionId);
      stats.editCount += 1;
      if (isErrSession) {
        stats.errorAssociatedSessions.add(sessionId);
      }
    }
  }

  return [...fileMap.entries()]
    .map(([relativePath, stats]) => ({
      relativePath,
      editSessions: stats.editSessions.size,
      editCount: stats.editCount,
      errorAssociatedSessions: stats.errorAssociatedSessions.size,
    }))
    .sort((a, b) => {
      const scoreA =
        a.errorAssociatedSessions * 3 +
        a.editSessions * 2 +
        Math.min(a.editCount, 20);
      const scoreB =
        b.errorAssociatedSessions * 3 +
        b.editSessions * 2 +
        Math.min(b.editCount, 20);
      if (scoreB !== scoreA) return scoreB - scoreA;
      if (b.editCount !== a.editCount) return b.editCount - a.editCount;
      return a.relativePath.localeCompare(b.relativePath);
    })
    .slice(0, maxHotspotFiles);
}

function collectCommandsAndCorpus(
  invocationsBySession: ReadonlyMap<string, readonly InvocationRow[]>,
  debugEpisodes: readonly DossierDebugEpisode[],
  maxCommandRecipes: number,
): {
  readonly commandRecipes: DossierCommandRecipe[];
  readonly observedCommandCorpus: string[];
} {
  interface CmdAgg {
    readonly command: string;
    sessionIds: Set<string>;
    runCount: number;
    failedCount: number;
    successCount: number;
  }

  const allSuccessCounts = new Map<string, number>();
  const recipeAggs = new Map<string, CmdAgg>();

  for (const [sessionId, invs] of invocationsBySession) {
    for (const inv of invs) {
      if (inv.action_kind !== 'exec') continue;
      const raw = inv.raw_command.trim();
      if (raw.length === 0) continue;
      const cleaned = cleanExecCommand(raw);
      if (cleaned.length === 0) continue;

      if (!inv.is_error) {
        allSuccessCounts.set(cleaned, (allSuccessCounts.get(cleaned) ?? 0) + 1);
      }

      if (!isNonTrivialRecipeCommand(cleaned)) continue;

      let agg = recipeAggs.get(cleaned);
      if (agg === undefined) {
        agg = {
          command: cleaned,
          sessionIds: new Set<string>(),
          runCount: 0,
          failedCount: 0,
          successCount: 0,
        };
        recipeAggs.set(cleaned, agg);
      }
      agg.sessionIds.add(sessionId);
      agg.runCount += 1;
      if (inv.is_error) {
        agg.failedCount += 1;
      } else {
        agg.successCount += 1;
      }
    }
  }

  const rankedRecipes = [...recipeAggs.values()]
    .filter((agg) => agg.successCount > 0)
    .map((agg) => ({
      command: agg.command,
      sessionCount: agg.sessionIds.size,
      runCount: agg.runCount,
      failedCount: agg.failedCount,
      isVerification: isVerificationSkillSteps([agg.command]),
      hasNonTrivialFlagsOrEnv: hasNonTrivialFlagsOrEnv(agg.command),
    }))
    .sort((a, b) => {
      const score = (r: typeof a): number =>
        (r.hasNonTrivialFlagsOrEnv ? 4 : 0) +
        (r.isVerification ? 3 : 0) +
        Math.min(r.sessionCount, 10) * 2 +
        Math.min(r.runCount, 20);
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      if (b.runCount !== a.runCount) return b.runCount - a.runCount;
      return a.command.localeCompare(b.command);
    })
    .slice(0, maxCommandRecipes);

  const commandRecipes: DossierCommandRecipe[] = rankedRecipes.map((r, idx) => ({
    recipeId: `CMD-${String(idx + 1).padStart(2, '0')}`,
    command: r.command,
    sessionCount: r.sessionCount,
    runCount: r.runCount,
    failedCount: r.failedCount,
    isVerification: r.isVerification,
    hasNonTrivialFlagsOrEnv: r.hasNonTrivialFlagsOrEnv,
  }));

  const corpus: string[] = [];
  const corpusSeen = new Set<string>();
  const pushCorpus = (cmd: string) => {
    const cleaned = redactPersonalHomePaths(cmd.trim());
    if (cleaned.length === 0 || corpusSeen.has(cleaned)) return;
    if (corpus.length >= MAX_OBSERVED_COMMAND_CORPUS) return;
    corpusSeen.add(cleaned);
    corpus.push(cleaned);
  };

  for (const recipe of commandRecipes) {
    pushCorpus(recipe.command);
  }
  for (const ep of debugEpisodes) {
    if (ep.workaroundOrVerifyCommand !== undefined) {
      pushCorpus(ep.workaroundOrVerifyCommand);
    }
  }

  const remainingSuccess = [...allSuccessCounts.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])));
  for (const [cmd] of remainingSuccess) {
    if (corpus.length >= MAX_OBSERVED_COMMAND_CORPUS) break;
    pushCorpus(cmd);
  }

  return {
    commandRecipes,
    observedCommandCorpus: corpus,
  };
}

const PROJECT_SKILL_SUBDIRS: readonly (readonly string[])[] = [
  ['.agents', 'skills'],
  ['.claude', 'skills'],
  ['.pi', 'skills'],
  ['.gemini', 'skills'],
  ['.codex', 'skills'],
  ['.workbuddy', 'skills'],
  ['.copilot', 'skills'],
];

function canonicalizePathSafe(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function parseSkillFrontmatterFields(rawMarkdown: string): {
  readonly name?: string;
  readonly scope?: string;
  readonly assetId?: string;
  readonly projectName?: string;
  readonly projectCwd?: string;
  readonly heading?: string;
} {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(rawMarkdown);
  const attrs: Record<string, string> = {};
  const body = fmMatch !== null ? rawMarkdown.slice(fmMatch[0].length) : rawMarkdown;
  if (fmMatch !== null) {
    for (const line of fmMatch[1]!.split(/\r?\n/u)) {
      const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(line.trim());
      if (kv === null) continue;
      const key = kv[1]!;
      let val = kv[2]!.trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      if (val.length > 0) {
        attrs[key] = val;
      }
    }
  }
  const headingLine = body
    .split(/\r?\n/u)
    .find((l) => l.trim().startsWith('#'));
  return {
    ...(attrs['name'] !== undefined ? { name: attrs['name'] } : {}),
    ...(attrs['scope'] !== undefined ? { scope: attrs['scope'] } : {}),
    ...(attrs['asset_id'] !== undefined ? { assetId: attrs['asset_id'] } : {}),
    ...(attrs['project_name'] !== undefined ? { projectName: attrs['project_name'] } : {}),
    ...(attrs['project_cwd'] !== undefined ? { projectCwd: attrs['project_cwd'] } : {}),
    ...(headingLine !== undefined ? { heading: collapseWs(headingLine) } : {}),
  };
}

function readSkillMetaJson(skillDir: string): {
  readonly projectKey?: string;
  readonly projectCwd?: string;
  readonly scope?: string;
} {
  const metaPath = join(skillDir, 'meta.json');
  if (!existsSync(metaPath)) return {};
  try {
    const parsed = parseJsonRecord(readFileSync(metaPath, 'utf8'));
    if (parsed === undefined) return {};
    const projectKey = asNonEmptyString(parsed['projectKey']);
    const projectCwd =
      asNonEmptyString(parsed['projectCwd']) ?? asNonEmptyString(parsed['repoRoot']);
    const scope = asNonEmptyString(parsed['scope']);
    return {
      ...(projectKey !== undefined ? { projectKey } : {}),
      ...(projectCwd !== undefined ? { projectCwd } : {}),
      ...(scope !== undefined ? { scope } : {}),
    };
  } catch {
    return {};
  }
}

function extractSkillSlugFromTargetPaths(targetPathsJson: unknown): string | undefined {
  if (typeof targetPathsJson !== 'string' || targetPathsJson.trim().length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(targetPathsJson);
    if (!Array.isArray(parsed)) return undefined;
    for (const rawPath of parsed) {
      if (typeof rawPath !== 'string') continue;
      const match = /[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/u.exec(rawPath);
      if (match?.[1]) {
        return match[1];
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function collectEnabledSkillsSummaryLines(params: {
  readonly db: DatabaseSync | undefined;
  readonly projectKey: string;
  readonly projectCwd: string | undefined;
  readonly projectName: string;
  readonly pathOpts: VigilPathOptions;
}): string[] {
  const { db, projectKey, projectCwd, projectName, pathOpts } = params;
  const canonicalProjectCwd =
    projectCwd !== undefined ? canonicalizePathSafe(projectCwd) : undefined;
  const cleanProjNamePrefix =
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 20)
      .replace(/-+$/gu, '') || 'project';
  const legacyHashPrefix =
    projectCwd !== undefined
      ? `${computeVigilProjectSlug(projectCwd)}-`
      : `${cleanProjNamePrefix}-`;
  const retroPrefix = `${cleanProjNamePrefix}-retro-`;
  const lowerProjectName = projectName.trim().toLowerCase();

  const summaries: string[] = [];
  const seenSkillKeys = new Set<string>();
  const seenAssetIds = new Set<string>();
  const seenDirs = new Set<string>();

  const recordSkill = (entry: {
    readonly key: string;
    readonly label: string;
    readonly assetId?: string;
    readonly realDir?: string;
  }) => {
    const normKey = entry.key.toLowerCase();
    if (seenSkillKeys.has(normKey)) return;
    if (entry.realDir !== undefined && seenDirs.has(entry.realDir)) return;
    seenSkillKeys.add(normKey);
    if (entry.realDir !== undefined) seenDirs.add(entry.realDir);
    if (entry.assetId !== undefined && entry.assetId.length > 0) {
      seenAssetIds.add(entry.assetId);
    }
    summaries.push(entry.label);
  };

  const matchesDirPrefix = (dirName: string): boolean =>
    dirName.startsWith(legacyHashPrefix) ||
    dirName.startsWith(`vigil-${legacyHashPrefix}`) ||
    dirName.startsWith(retroPrefix) ||
    dirName.startsWith(`vigil-${retroPrefix}`);

  // 1. 扫描全局 ~/.vigil/skills（托管技能 + 带 meta.json/frontmatter 的技能目录）
  const skillsDir = vigilSkillsDir(pathOpts);
  if (existsSync(skillsDir)) {
    const managedSkills = listExecutableSkillsSync(pathOpts);
    const managedSlugs = new Set<string>();
    for (const skill of managedSkills) {
      managedSlugs.add(skill.slug);
      const meta = readSkillMetaJson(skill.skillDir);
      const skillCwd = skill.projectCwd ?? meta.projectCwd;
      const matchesCwd =
        canonicalProjectCwd !== undefined &&
        skillCwd !== undefined &&
        canonicalizePathSafe(skillCwd) === canonicalProjectCwd;
      const matchesProjectKey = meta.projectKey === projectKey;
      const matchesProjectName =
        skillCwd === undefined &&
        skill.projectName !== undefined &&
        skill.projectName.trim().toLowerCase() === lowerProjectName;
      const isGlobal = skill.scope === 'global' || meta.scope === 'global';

      if (
        !isGlobal &&
        !matchesCwd &&
        !matchesProjectKey &&
        !matchesProjectName &&
        !matchesDirPrefix(skill.slug)
      ) {
        continue;
      }

      const stepsHint =
        skill.steps.length > 0
          ? ` | steps: ${skill.steps.slice(0, 3).join(' ; ')}`
          : '';
      recordSkill({
        key: skill.slug,
        assetId: skill.assetId,
        realDir: canonicalizePathSafe(skill.skillDir),
        label: `- ${skill.slug}: ${collapseWs(skill.title)}${stepsHint}`,
      });
    }

    try {
      const rawEntries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const d of rawEntries) {
        if (d.name.startsWith('.') || managedSlugs.has(d.name)) continue;
        const skillDir = join(skillsDir, d.name);
        try {
          if (!statSync(skillDir).isDirectory()) continue;
        } catch {
          continue;
        }
        const skillMd = join(skillDir, 'SKILL.md');
        if (!existsSync(skillMd)) continue;
        try {
          const content = readFileSync(skillMd, 'utf8').trim();
          if (content.length === 0) continue;
          const fm = parseSkillFrontmatterFields(content);
          const meta = readSkillMetaJson(skillDir);
          const skillCwd = fm.projectCwd ?? meta.projectCwd;
          const matchesCwd =
            canonicalProjectCwd !== undefined &&
            skillCwd !== undefined &&
            canonicalizePathSafe(skillCwd) === canonicalProjectCwd;
          const matchesProjectKey = meta.projectKey === projectKey;
          const matchesProjectName =
            skillCwd === undefined &&
            fm.projectName !== undefined &&
            fm.projectName.trim().toLowerCase() === lowerProjectName;
          const isGlobal = fm.scope === 'global' || meta.scope === 'global';

          if (
            !isGlobal &&
            !matchesCwd &&
            !matchesProjectKey &&
            !matchesProjectName &&
            !matchesDirPrefix(d.name)
          ) {
            continue;
          }

          const title = fm.heading ?? fm.name ?? d.name;
          recordSkill({
            key: d.name,
            ...(fm.assetId !== undefined ? { assetId: fm.assetId } : {}),
            realDir: canonicalizePathSafe(skillDir),
            label: `- ${d.name}: ${collapseWs(title)}`,
          });
        } catch {
          // Ignore individual unreadable SKILL.md
        }
      }
    } catch {
      // Ignore skills dir read errors
    }
  }

  // 2. 扫描项目目录内宿主技能目录（.agents/skills、.claude/skills 等，含软链）
  if (projectCwd !== undefined && existsSync(projectCwd)) {
    for (const relSubdir of PROJECT_SKILL_SUBDIRS) {
      const hostSkillsDir = join(projectCwd, ...relSubdir);
      if (!existsSync(hostSkillsDir)) continue;
      try {
        const entries = readdirSync(hostSkillsDir).sort();
        for (const entryName of entries) {
          if (entryName.startsWith('.')) continue;
          const fullDir = join(hostSkillsDir, entryName);
          try {
            if (!statSync(fullDir).isDirectory()) continue;
          } catch {
            continue;
          }
          const skillMd = join(fullDir, 'SKILL.md');
          if (!existsSync(skillMd)) continue;
          try {
            const content = readFileSync(skillMd, 'utf8').trim();
            if (content.length === 0) continue;
            const fm = parseSkillFrontmatterFields(content);
            const normalizedSlug = entryName.startsWith('vigil-')
              ? entryName.slice('vigil-'.length)
              : entryName;
            const title = fm.heading ?? fm.name ?? entryName;
            recordSkill({
              key: normalizedSlug,
              ...(fm.assetId !== undefined ? { assetId: fm.assetId } : {}),
              realDir: canonicalizePathSafe(fullDir),
              label: `- ${entryName}: ${collapseWs(title)}`,
            });
          } catch {
            // Ignore unreadable skill file
          }
        }
      } catch {
        // Ignore host skills dir read error
      }
    }
  }

  // 3. 补充 SQLite assets 表中仍处于 active 的 L2_SKILL（按 project_key 或 global scope）
  if (db !== undefined && tableExists(db, 'assets')) {
    try {
      const activeSkillRows = db
        .prepare(
          `SELECT asset_id, title, scope, target_paths_json
           FROM assets
           WHERE level = 'L2_SKILL'
             AND status = 'active'
             AND (project_key = ? OR scope = 'global')`,
        )
        .all(projectKey) as ReadonlyArray<{
        readonly asset_id?: unknown;
        readonly title?: unknown;
        readonly scope?: unknown;
        readonly target_paths_json?: unknown;
      }>;

      for (const row of activeSkillRows) {
        const assetId = asNonEmptyString(row.asset_id);
        const title = asNonEmptyString(row.title);
        if (assetId === undefined || title === undefined) continue;
        if (seenAssetIds.has(assetId)) continue;
        const slugFromPath = extractSkillSlugFromTargetPaths(row.target_paths_json);
        if (slugFromPath !== undefined && seenSkillKeys.has(slugFromPath.toLowerCase())) {
          continue;
        }
        const key = slugFromPath ?? assetId;
        const scopeLabel = asNonEmptyString(row.scope) === 'global' ? 'global' : 'project';
        recordSkill({
          key,
          assetId,
          label: `- ${key} (${scopeLabel}): ${collapseWs(title)}`,
        });
      }
    } catch {
      // Ignore assets query failures on partial schemas
    }
  }

  return summaries;
}

function collectExistingRuleDocs(
  projectCwd: string | undefined,
  projectName: string,
  homeDir: string,
  db?: DatabaseSync,
  projectKey?: string,
): DossierExistingRuleDoc[] {
  const docs: DossierExistingRuleDoc[] = [];
  const seenPaths = new Set<string>();

  const tryAddFile = (sourceLabel: string, absPath: string) => {
    if (docs.length >= MAX_EXISTING_RULE_DOCS) return;
    const norm = resolve(absPath);
    if (seenPaths.has(norm) || !existsSync(norm)) return;
    try {
      const raw = readFileSync(norm, 'utf8').trim();
      if (raw.length === 0) return;
      seenPaths.add(norm);
      const displayPath = redactPersonalHomePaths(
        formatDisplayPath(norm, homeDir),
      );
      docs.push({
        sourceLabel,
        filePath: displayPath,
        excerpt: redactAndClip(raw, MAX_RULE_DOC_EXCERPT_CHARS, true),
      });
    } catch {
      // Ignore unreadable files
    }
  };

  if (projectCwd !== undefined && existsSync(projectCwd)) {
    tryAddFile('AGENTS.md', join(projectCwd, 'AGENTS.md'));
    tryAddFile('CLAUDE.md', join(projectCwd, 'CLAUDE.md'));
    tryAddFile('.cursorrules', join(projectCwd, '.cursorrules'));
    tryAddFile('.claude/CLAUDE.md', join(projectCwd, '.claude', 'CLAUDE.md'));
  }

  const pathOpts: VigilPathOptions = { homeDir };
  if (projectCwd !== undefined) {
    tryAddFile('Vigil 项目手册', vigilProjectHandbookPath(projectCwd, pathOpts));
    tryAddFile('Vigil 项目拦截规则', vigilProjectPolicyPath(projectCwd, pathOpts));
  }

  const handbookDir = vigilHandbookDir(pathOpts);
  tryAddFile('Vigil 全局规范', join(handbookDir, 'global.md'));

  const rulesDir = vigilHandbookRulesDir(pathOpts);
  if (docs.length < MAX_EXISTING_RULE_DOCS && existsSync(rulesDir)) {
    try {
      const entries = readdirSync(rulesDir).sort();
      for (const file of entries) {
        if (!file.endsWith('.md')) continue;
        tryAddFile(`Vigil 全局规范 (${file})`, join(rulesDir, file));
      }
    } catch {
      // Ignore readdir failure
    }
  }

  const skillsDir = vigilSkillsDir(pathOpts);
  const skillSummaries = collectEnabledSkillsSummaryLines({
    db,
    projectKey: projectKey ?? projectName,
    projectCwd,
    projectName,
    pathOpts,
  });
  if (skillSummaries.length > 0) {
    const displayPath = redactPersonalHomePaths(
      formatDisplayPath(skillsDir, homeDir),
    );
    docs.push({
      sourceLabel: 'Vigil 已启用技能',
      filePath: displayPath,
      excerpt: redactAndClip(
        skillSummaries.join('\n'),
        MAX_RULE_DOC_EXCERPT_CHARS,
        true,
      ),
    });
  }

  return docs;
}

function collectExistingGuards(
  projectCwd: string | undefined,
  homeDir: string,
): DossierExistingGuard[] {
  try {
    const policy = loadMergedPolicySync(projectCwd, undefined, { homeDir });
    const guards: DossierExistingGuard[] = [];

    for (const rule of policy.commandGuards) {
      if (guards.length >= MAX_EXISTING_GUARDS) break;
      if (rule.enabled === false) continue;
      guards.push({
        id: rule.id,
        kind: 'commandGuard',
        scope: rule.originScope ?? 'global',
        action: rule.action === 'deny' ? 'deny' : 'confirm',
        pattern: redactPersonalHomePaths(rule.pattern),
        reason: redactAndClip(rule.reason, MAX_GUARD_REASON_CHARS),
      });
    }

    for (const rule of policy.codeRules) {
      if (guards.length >= MAX_EXISTING_GUARDS) break;
      if (rule.enabled === false) continue;
      const pattern =
        rule.forbidPattern !== undefined && rule.forbidPattern.length > 0
          ? redactPersonalHomePaths(rule.forbidPattern)
          : rule.protectPath
            ? '[protectPath]'
            : '';
      if (pattern.length === 0) continue;
      guards.push({
        id: rule.id,
        kind: 'codeRule',
        scope: projectCwd !== undefined ? 'private_project' : 'global',
        action: rule.severity === 'red' ? 'deny' : 'confirm',
        pattern,
        files: rule.files.map((f) => redactPersonalHomePaths(f)),
        reason: redactAndClip(rule.reason, MAX_GUARD_REASON_CHARS),
      });
    }

    return guards;
  } catch {
    return [];
  }
}

/**
 * 为指定项目构建 0-token 因果复盘卷宗（`ProjectCausalDossier`），
 * 从 `~/.smartflow/trace.db` 与现有规范文档中提取 5 条因果信号流并全量脱敏个人路径。
 */
export function buildProjectCausalDossier(
  options: BuildProjectCausalDossierOptions,
): ProjectCausalDossier | undefined {
  const dbPath = options.dbPath ?? defaultTraceDbPath();
  const homeDir = options.homeDir ?? homedir();
  const nowMs = options.nowMs ?? Date.now();
  const maxDebugEpisodes = Math.max(
    1,
    options.maxDebugEpisodes ?? DEFAULT_MAX_DEBUG_EPISODES,
  );
  const maxCorrectionEpisodes = Math.max(
    1,
    options.maxCorrectionEpisodes ?? DEFAULT_MAX_CORRECTION_EPISODES,
  );
  const maxHotspotFiles = Math.max(
    1,
    options.maxHotspotFiles ?? DEFAULT_MAX_HOTSPOT_FILES,
  );
  const maxCommandRecipes = Math.max(
    1,
    options.maxCommandRecipes ?? DEFAULT_MAX_COMMAND_RECIPES,
  );

  const db = openReadOnlyDb(dbPath);
  if (db === undefined) return undefined;

  try {
    if (!tableExists(db, 'sessions')) return undefined;

    const rawSessions = db
      .prepare(
        `SELECT session_id, agent, cwd, last_active_at, turn_count
         FROM sessions
         WHERE project_key = ?
         ORDER BY last_active_at DESC`,
      )
      .all(options.projectKey) as ReadonlyArray<{
      readonly session_id?: unknown;
      readonly agent?: unknown;
      readonly cwd?: unknown;
      readonly last_active_at?: unknown;
      readonly turn_count?: unknown;
    }>;

    if (rawSessions.length === 0) return undefined;

    const sessions: SessionRow[] = [];
    const sessionById = new Map<string, SessionRow>();
    const agentsBreakdown: Record<string, number> = {};
    const cwdAgg = new Map<string, { count: number; lastActiveAt: number }>();
    let sumSessionTurnCount = 0;

    for (const row of rawSessions) {
      const sessionId = asNonEmptyString(row.session_id);
      if (sessionId === undefined) continue;
      const agent = asNonEmptyString(row.agent) ?? 'unknown';
      const cwd = asNonEmptyString(row.cwd);
      const lastActiveAt = normalizeTimestampMs(row.last_active_at);
      const turnCount = Math.max(0, asFiniteNumber(row.turn_count) ?? 0);
      sumSessionTurnCount += turnCount;
      agentsBreakdown[agent] = (agentsBreakdown[agent] ?? 0) + 1;

      if (cwd !== undefined) {
        const existingCwd = cwdAgg.get(cwd);
        if (existingCwd === undefined) {
          cwdAgg.set(cwd, { count: 1, lastActiveAt });
        } else {
          existingCwd.count += 1;
          if (lastActiveAt > existingCwd.lastActiveAt) {
            existingCwd.lastActiveAt = lastActiveAt;
          }
        }
      }

      const sRow: SessionRow = {
        session_id: sessionId,
        agent,
        ...(cwd === undefined ? {} : { cwd }),
        last_active_at: lastActiveAt,
        turn_count: turnCount,
      };
      sessions.push(sRow);
      sessionById.set(sessionId, sRow);
    }

    const existsCache = new Map<string, boolean>();
    const projectCwd =
      options.projectCwdOverride !== undefined
        ? resolve(options.projectCwdOverride)
        : pickBestProjectCwd(
            [...cwdAgg.entries()].map(([cwd, meta]) => ({
              cwd,
              count: meta.count,
              lastActiveAt: meta.lastActiveAt,
            })),
            existsCache,
          ).projectCwd;

    const projectName =
      basename(projectCwd ?? options.projectKey) || options.projectKey;

    const turnsBySession = new Map<string, TurnRow[]>();
    let totalActualTurns = 0;
    if (tableExists(db, 'turns')) {
      const rawTurns = db
        .prepare(
          `SELECT turn_id, session_id, seq, role, timestamp, text_content
           FROM (
             SELECT t.turn_id, t.session_id, t.seq, t.role, t.timestamp,
                    SUBSTR(t.text_content, 1, 2000) AS text_content
             FROM turns t
             JOIN sessions s ON s.session_id = t.session_id
             WHERE s.project_key = ?
             ORDER BY s.last_active_at DESC, t.session_id DESC, t.seq DESC
             LIMIT ${MAX_DOSSIER_TURNS}
           )
           ORDER BY session_id ASC, seq ASC`,
        )
        .all(options.projectKey) as ReadonlyArray<{
        readonly turn_id?: unknown;
        readonly session_id?: unknown;
        readonly seq?: unknown;
        readonly role?: unknown;
        readonly timestamp?: unknown;
        readonly text_content?: unknown;
      }>;

      for (const row of rawTurns) {
        const turnId = asNonEmptyString(row.turn_id);
        const sessionId = asNonEmptyString(row.session_id);
        if (turnId === undefined || sessionId === undefined) continue;
        totalActualTurns += 1;
        let list = turnsBySession.get(sessionId);
        if (list === undefined) {
          list = [];
          turnsBySession.set(sessionId, list);
        }
        list.push({
          turn_id: turnId,
          session_id: sessionId,
          seq: asFiniteNumber(row.seq) ?? 0,
          role: asNonEmptyString(row.role) ?? 'assistant',
          timestamp: normalizeTimestampMs(row.timestamp),
          text_content: typeof row.text_content === 'string' ? row.text_content : '',
        });
      }
      for (const list of turnsBySession.values()) {
        list.sort((a, b) => a.seq - b.seq);
      }
    }

    const invocationsBySession = new Map<string, InvocationRow[]>();
    let totalExecErrors = 0;
    const errorOrCorrectionSessionIds = new Set<string>();

    if (tableExists(db, 'tool_invocations')) {
      const rawInvs = db
        .prepare(
          `SELECT invocation_id, session_id, turn_id, seq, timestamp,
                  tool_name, action_kind, raw_command, cmd_skeleton,
                  primary_target, is_error, error_fingerprint, error_snippet
           FROM (
             SELECT ti.invocation_id, ti.session_id, ti.turn_id, ti.seq, ti.timestamp,
                    ti.tool_name, ti.action_kind,
                    SUBSTR(ti.raw_command, 1, 1024) AS raw_command,
                    SUBSTR(ti.cmd_skeleton, 1, 512) AS cmd_skeleton,
                    ti.primary_target, ti.is_error, ti.error_fingerprint,
                    SUBSTR(ti.error_snippet, 1, 512) AS error_snippet
             FROM tool_invocations ti
             JOIN sessions s ON s.session_id = ti.session_id
             WHERE s.project_key = ?
             ORDER BY s.last_active_at DESC, ti.session_id DESC, ti.seq DESC
             LIMIT ${MAX_DOSSIER_INVOCATIONS}
           )
           ORDER BY session_id ASC, seq ASC`,
        )
        .all(options.projectKey) as ReadonlyArray<{
        readonly invocation_id?: unknown;
        readonly session_id?: unknown;
        readonly turn_id?: unknown;
        readonly seq?: unknown;
        readonly timestamp?: unknown;
        readonly tool_name?: unknown;
        readonly action_kind?: unknown;
        readonly raw_command?: unknown;
        readonly cmd_skeleton?: unknown;
        readonly primary_target?: unknown;
        readonly is_error?: unknown;
        readonly error_fingerprint?: unknown;
        readonly error_snippet?: unknown;
      }>;

      for (const row of rawInvs) {
        const invId = asNonEmptyString(row.invocation_id);
        const sessionId = asNonEmptyString(row.session_id);
        if (invId === undefined || sessionId === undefined) continue;
        const actionKind = asNonEmptyString(row.action_kind) ?? '';
        const isError =
          (asFiniteNumber(row.is_error) ?? 0) !== 0 || row.is_error === true;
        if (actionKind === 'exec' && isError) {
          totalExecErrors += 1;
          errorOrCorrectionSessionIds.add(sessionId);
        }

        let list = invocationsBySession.get(sessionId);
        if (list === undefined) {
          list = [];
          invocationsBySession.set(sessionId, list);
        }
        list.push({
          invocation_id: invId,
          session_id: sessionId,
          turn_id: asNonEmptyString(row.turn_id) ?? '',
          seq: asFiniteNumber(row.seq) ?? 0,
          timestamp: normalizeTimestampMs(row.timestamp),
          tool_name: asNonEmptyString(row.tool_name) ?? '',
          action_kind: actionKind,
          raw_command: typeof row.raw_command === 'string' ? row.raw_command : '',
          cmd_skeleton: typeof row.cmd_skeleton === 'string' ? row.cmd_skeleton : '',
          primary_target:
            typeof row.primary_target === 'string' ? row.primary_target : '',
          is_error: isError,
          error_fingerprint:
            typeof row.error_fingerprint === 'string' ? row.error_fingerprint : '',
          error_snippet:
            typeof row.error_snippet === 'string' ? row.error_snippet : '',
        });
      }
      for (const list of invocationsBySession.values()) {
        list.sort((a, b) => a.seq - b.seq);
      }
    }

    const execDebugCandidates = collectExecDebugEpisodes(
      invocationsBySession,
      turnsBySession,
      sessionById,
      projectCwd,
    );
    const userDebugCandidates = collectUserBugFixEpisodes(
      turnsBySession,
      invocationsBySession,
      sessionById,
      projectCwd,
    );
    const debugEpisodes = finalizeDebugEpisodes(
      execDebugCandidates,
      userDebugCandidates,
      maxDebugEpisodes,
    );

    const correctionResult = collectCorrectionEpisodes(
      db,
      options.projectKey,
      turnsBySession,
      invocationsBySession,
      sessionById,
      projectCwd,
      maxCorrectionEpisodes,
    );
    for (const sid of correctionResult.correctionSessionIds) {
      errorOrCorrectionSessionIds.add(sid);
    }

    const hotspotFiles = collectHotspotFiles(
      invocationsBySession,
      errorOrCorrectionSessionIds,
      projectCwd,
      maxHotspotFiles,
    );

    const { commandRecipes, observedCommandCorpus } = collectCommandsAndCorpus(
      invocationsBySession,
      debugEpisodes,
      maxCommandRecipes,
    );

    const existingRuleDocs = collectExistingRuleDocs(
      projectCwd,
      projectName,
      homeDir,
      db,
      options.projectKey,
    );
    const existingGuards = collectExistingGuards(projectCwd, homeDir);

    const dossier: ProjectCausalDossier = {
      projectKey: options.projectKey,
      projectName,
      ...(projectCwd === undefined ? {} : { projectCwd }),
      generatedAt: nowMs,
      stats: {
        sessionCount: sessions.length,
        turnCount: Math.max(sumSessionTurnCount, totalActualTurns),
        totalExecErrors,
        totalCorrections: correctionResult.totalDeduplicatedCount,
        agentsBreakdown,
      },
      debugEpisodes,
      correctionEpisodes: correctionResult.episodes,
      hotspotFiles,
      commandRecipes,
      existingRuleDocs,
      ...(existingGuards.length > 0 ? { existingGuards } : {}),
      observedCommandCorpus,
    };

    const serializedLen = Buffer.byteLength(JSON.stringify(dossier), 'utf8');
    if (serializedLen <= 40_000) {
      return dossier;
    }

    // 超出 40KB 时优先保留核心配方/排障命令与精简规则摘录，确保契约上限
    const anchoredSet = new Set<string>([
      ...commandRecipes.map((r) => r.command),
      ...debugEpisodes
        .map((ep) => ep.workaroundOrVerifyCommand)
        .filter((cmd): cmd is string => cmd !== undefined),
    ]);
    const trimmedCorpus = observedCommandCorpus.filter((cmd, idx) =>
      anchoredSet.has(cmd) || idx < 60,
    );
    const trimmedDocs = existingRuleDocs.map((doc) => ({
      ...doc,
      excerpt: clipText(doc.excerpt, 900, true),
    }));

    return {
      ...dossier,
      existingRuleDocs: trimmedDocs,
      observedCommandCorpus: trimmedCorpus,
    };
  } finally {
    db.close();
  }
}
