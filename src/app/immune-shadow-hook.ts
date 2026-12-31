// ============================================================================
// Immune Shadow Hook Runtime (<3ms, Synchronous, Atomic, Strict Fail-Open)
//
// 将纯领域 Shadow 免疫评估（`src/domain/immune-shadow-evaluator.ts`）与 SQLite
// 追溯落盘（`src/adapters/smartflow/immune-trace-store.ts`）物理接入跨宿主 Hook：
// 1. PreToolUse：检测 `git commit --no-verify`、删测试文件、新增 `@ts-ignore`/skip、
//    删减测试断言，以及同命令连续报错重试（`shadow_loop_breaker`）；
// 2. PostToolUse：登记本轮验证命令与修改文件清单，推进错误指纹循环状态机；
// 3. Stop：核验本轮修改代码是否具备对应技术栈验证命令，评估后清空本轮状态。
//
// 约束：
// - 全程同步 <3ms、tmp + rename 原子写盘、严格 fail-open（绝不抛错或阻断 Hook）；
// - PreToolUse 默认启用软拦截：`shadow_loop_breaker`（`deny`）与 `shadow_evidence_tamper`
//   （`confirm` + checkpoint）默认 `soft_block`；Stop 阶段规则默认 `shadow` 影子模式；
// - 用户显式配置的 `deny / confirm` 规则始终优先于免疫软拦截。
// ============================================================================

import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  evaluateCodeRules,
  normalizePolicyPath,
  type MutatedFileContent,
} from '@agentpulse/policy';

import {
  normalizeSessionId,
  readImmuneRuleModesSync,
} from '../adapters/headless-steering/fs-steering-store.js';
import { resolveCanonicalProjectRootSync } from '../adapters/managed-artifacts/paths.js';
import { loadMergedPolicySync } from '../adapters/policy/fs-policy-loader.js';
import { recordImmuneTraceBestEffort } from '../adapters/smartflow/immune-trace-store.js';
import { classifyAction } from '../domain/action-classifier.js';
import {
  applyChecklistUpdate,
  applyChecklistWaive,
  buildChecklistCompletionAudit,
  buildChecklistStopFeedbackPrompt,
  computeChecklistUnresolvedHash,
  evaluateShadowChecklistIncomplete,
  isChecklistLedgerSettled,
  mergeChecklistLedgers,
} from '../domain/checklist-ledger.js';
import {
  evaluateShadowEvidenceTamper,
  evaluateShadowLoopBeforeRun,
  evaluateShadowUnverifiedStop,
  recordShadowLoopOutcome,
  type ShadowLoopLedgerState,
} from '../domain/immune-shadow-evaluator.js';
import type {
  ChecklistItemConfirmation,
  ChecklistLedgerItem,
  ChecklistLedgerState,
  ChecklistRawStatus,
  ImmuneSoftBlockDecision,
  ImmuneTraceRecord,
  PlanStepItem,
  PlanStepStatus,
} from '../domain/types.js';
import {
  extractMutatedFilesFromToolInput,
  isFileMutationToolName,
} from './policy-pretool-guard.js';

export interface ImmuneShadowPreToolHookInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly projectKey?: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly commandOverride?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
  readonly guardConfigPath?: string;
  readonly dbPath?: string;
  readonly skipPendingStopRecording?: boolean;
}

export interface ImmuneShadowPostToolHookInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly projectKey?: string;
  readonly toolName: string;
  readonly toolInput?: unknown;
  readonly commandOverride?: string;
  readonly isError: boolean;
  readonly errorText?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
  readonly guardConfigPath?: string;
  readonly dbPath?: string;
  readonly skipPendingStopRecording?: boolean;
}

export interface ImmuneShadowStopHookInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly projectKey?: string;
  readonly isUserAborted?: boolean;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
  readonly guardConfigPath?: string;
  readonly dbPath?: string;
  readonly skipPendingStopRecording?: boolean;
}

export type ImmuneShadowPreToolHookResult = readonly ImmuneTraceRecord[] & {
  readonly softBlock?: ImmuneSoftBlockDecision;
};

export type ImmuneShadowStopHookResult =
  | (ImmuneTraceRecord & { readonly softBlock?: ImmuneSoftBlockDecision })
  | null;

interface PendingStopViolation {
  readonly ruleId: 'shadow_evidence_tamper' | 'shadow_code_redline_stop';
  readonly summary: string;
  readonly fingerprint: string;
  readonly traceId: string;
  readonly affectedFiles?: readonly string[];
}

interface ImmuneShadowSessionState {
  readonly updatedAt: number;
  readonly loopState?: ShadowLoopLedgerState;
  readonly mutatedFiles: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly stopSoftBlockedCount?: number;
  readonly stopBlockedFingerprints?: readonly string[];
  readonly shadowReportedFingerprints?: readonly string[];
  readonly pendingStopEvidenceTampers?: readonly PendingStopViolation[];
  readonly pendingStopCodeRedlines?: readonly PendingStopViolation[];
  readonly lastLoopErrorExcerpt?: string;
  readonly checklistLedger?: ChecklistLedgerState;
  readonly checklistTurnIndex?: number;
  readonly sawPromptSinceChecklist?: boolean;
}

interface ReadShadowStateResult {
  readonly existsOnDisk: boolean;
  readonly state: ImmuneShadowSessionState;
}

interface TamperEvaluationCandidate {
  readonly filePath?: string;
  readonly oldContent?: string;
  readonly newContent?: string;
  readonly unifiedDiff?: string;
}

const SHADOW_LEDGER_TTL_MS = 4 * 60 * 60 * 1000;
const SHADOW_LOOP_MIN_FAILURES = 4;

function resolveEffectiveDbPath(input: {
  readonly dbPath?: string;
  readonly homeDir?: string;
}): string | undefined {
  if (typeof input.dbPath === 'string' && input.dbPath.trim().length > 0) {
    return input.dbPath;
  }
  if (typeof input.homeDir === 'string' && input.homeDir.trim().length > 0) {
    return join(input.homeDir, '.smartflow', 'trace.db');
  }
  return undefined;
}
const MAX_MUTATED_FILES = 64;
const MAX_VERIFY_COMMANDS = 64;
const MAX_LOOP_ERROR_EXCERPT_CHARS = 240;
const MAX_CHECKLIST_STOP_BLOCKS_PER_WAVE = 1;
const MAX_COMBINED_STOP_BLOCKS_PER_WAVE = 2;
const MAX_STOP_BLOCKED_FINGERPRINTS = 32;
const MAX_PENDING_STOP_VIOLATIONS = 16;
const ANSI_ESCAPE_RE = /(?:\x1b|\u001b|\x9b)\[[0-9;?]*[ -/]*[@-~]/gu;

const CHECKLIST_TOOL_NAMES: ReadonlySet<string> = new Set([
  'update_steps',
  'todowrite',
  'todo_write',
  'taskcreate',
  'taskupdate',
  'update_plan',
  'manage_todo_list',
]);

const VALID_CHECKLIST_RAW_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
  'dropped',
]);

const VALID_CHECKLIST_CONFIRMATIONS: ReadonlySet<string> = new Set([
  'unconfirmed',
  'confirmed_done',
  'waived',
]);

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'pwsh',
  'run_command',
  'runcommand',
  'run-command',
  'run_terminal_cmd',
  'exec_command',
  'shell_command',
  'run_shell_command',
  'execute_command',
  'local_shell',
  'container.exec',
  'functions.exec_command',
  'powershell',
  'terminal',
]);

const SHELL_BINARIES: ReadonlySet<string> = new Set([
  'zsh',
  'bash',
  'sh',
  'dash',
  'fish',
  'ksh',
  'pwsh',
  'powershell',
  'cmd',
  'cmd.exe',
]);

const COMMAND_KEYS: readonly string[] = [
  'command',
  'cmd',
  'CommandLine',
  'commandLine',
  'command_line',
  'script',
  'shell_command',
  'args',
  'argv',
];

const PATH_KEYS: readonly string[] = [
  'file_path',
  'path',
  'Path',
  'AbsolutePath',
  'target_file',
  'TargetFile',
  'notebook_path',
  'filePath',
  'targetFile',
  'file',
];

const OLD_CONTENT_KEYS: readonly string[] = [
  'old_string',
  'Target',
  'target',
  'old_str',
  'oldText',
  'old_source',
  'TargetContent',
];

const NEW_CONTENT_KEYS: readonly string[] = [
  'new_string',
  'Replacement',
  'replacement',
  'content',
  'Content',
  'new_str',
  'newText',
  'ReplacementContent',
  'CodeContent',
  'new_source',
  'file_text',
  'code',
];

const PATCH_KEYS: readonly string[] = ['patch', 'diff', 'input'];

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function pickNonEmptyString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function pickRawString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
  }
  return undefined;
}

function pickRawStringAllowEmpty(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (obj === undefined) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      return val;
    }
  }
  return undefined;
}

function pickNewContent(
  obj: Record<string, unknown> | undefined,
  oldContent: string | undefined,
): string | undefined {
  return oldContent !== undefined
    ? pickRawStringAllowEmpty(obj, NEW_CONTENT_KEYS)
    : pickRawString(obj, NEW_CONTENT_KEYS);
}

function extractShellCommand(toolInput: unknown, commandOverride?: string): string | undefined {
  if (typeof commandOverride === 'string' && commandOverride.trim().length > 0) {
    return commandOverride.trim();
  }
  const obj = asPlainObject(toolInput);
  if (obj === undefined) return undefined;

  for (const key of COMMAND_KEYS) {
    const raw = obj[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
      continue;
    }
    if (Array.isArray(raw)) {
      const parts = raw
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (parts.length === 0) continue;

      const shellBin = basename(parts[0]!).toLowerCase();
      if (SHELL_BINARIES.has(shellBin) && parts.length >= 3) {
        for (let i = 1; i < parts.length - 1; i += 1) {
          const flag = parts[i]!.toLowerCase();
          if (flag === '/c' || /^-[a-z]*c[a-z]*$/u.test(flag)) {
            const inner = parts[i + 1]!.trim();
            if (inner.length > 0) return inner;
          }
        }
      }
      return parts.join(' ');
    }
  }
  return undefined;
}

function isShadowShellTool(lowerTool: string, commandOverride?: string): boolean {
  if (SHELL_TOOL_NAMES.has(lowerTool)) {
    return true;
  }
  if (
    lowerTool.length === 0 &&
    typeof commandOverride === 'string' &&
    commandOverride.trim().length > 0
  ) {
    return true;
  }
  return false;
}

function resolveNowMs(nowMs?: number): number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function resolveSessionContext(input: {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly projectKey?: string;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
}): {
  readonly sessionId: string;
  readonly canonicalCwd: string;
  readonly rawCwd: string;
  readonly projectKey?: string;
  readonly statePath: string;
} {
  const sessionId = normalizeSessionId(input.sessionId) ?? 'unknown';
  const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  const canonicalCwd = rawCwd.length > 0 ? resolveCanonicalProjectRootSync(rawCwd) : '';

  let projectKey: string | undefined;
  if (typeof input.projectKey === 'string' && input.projectKey.trim().length > 0) {
    projectKey = input.projectKey.trim();
  } else if (canonicalCwd.length > 0) {
    const base = basename(canonicalCwd);
    if (base.length > 0) {
      projectKey = base;
    }
  }

  const baseDir =
    typeof input.guardStateDir === 'string' && input.guardStateDir.trim().length > 0
      ? input.guardStateDir.trim()
      : join(input.homeDir ?? homedir(), '.agentpulse', 'guard-state');
  const digest = createHash('sha1').update(`${sessionId}|${canonicalCwd}`).digest('hex');

  return {
    sessionId,
    canonicalCwd,
    rawCwd,
    ...(projectKey === undefined ? {} : { projectKey }),
    statePath: join(baseDir, `immune-shadow-${digest}.json`),
  };
}

function parseShadowLoopState(raw: unknown): ShadowLoopLedgerState | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const consecutiveFailures = obj['consecutiveFailures'];
  if (typeof consecutiveFailures !== 'number' || !Number.isFinite(consecutiveFailures)) {
    return undefined;
  }
  const lastCommand =
    typeof obj['lastCommand'] === 'string' ? obj['lastCommand'] : undefined;
  const lastErrorFingerprint =
    typeof obj['lastErrorFingerprint'] === 'string' ? obj['lastErrorFingerprint'] : undefined;
  const firstFailureAt =
    typeof obj['firstFailureAt'] === 'number' && Number.isFinite(obj['firstFailureAt'])
      ? obj['firstFailureAt']
      : undefined;
  const lastFailureAt =
    typeof obj['lastFailureAt'] === 'number' && Number.isFinite(obj['lastFailureAt'])
      ? obj['lastFailureAt']
      : undefined;
  const shadowEmittedForStreak =
    typeof obj['shadowEmittedForStreak'] === 'boolean'
      ? obj['shadowEmittedForStreak']
      : undefined;
  const recentFactIds = Array.isArray(obj['recentFactIds'])
    ? obj['recentFactIds'].filter((item): item is string => typeof item === 'string')
    : undefined;
  const unchangedCommand =
    typeof obj['unchangedCommand'] === 'string' ? obj['unchangedCommand'] : undefined;
  const unchangedConsecutiveFailures =
    typeof obj['unchangedConsecutiveFailures'] === 'number' &&
    Number.isFinite(obj['unchangedConsecutiveFailures'])
      ? obj['unchangedConsecutiveFailures']
      : undefined;
  const unchangedFirstFailureAt =
    typeof obj['unchangedFirstFailureAt'] === 'number' &&
    Number.isFinite(obj['unchangedFirstFailureAt'])
      ? obj['unchangedFirstFailureAt']
      : undefined;
  const unchangedLastFailedAt =
    typeof obj['unchangedLastFailedAt'] === 'number' &&
    Number.isFinite(obj['unchangedLastFailedAt'])
      ? obj['unchangedLastFailedAt']
      : undefined;
  const unchangedLastErrorFingerprint =
    typeof obj['unchangedLastErrorFingerprint'] === 'string'
      ? obj['unchangedLastErrorFingerprint']
      : undefined;
  const unchangedShadowEmittedForStreak =
    typeof obj['unchangedShadowEmittedForStreak'] === 'boolean'
      ? obj['unchangedShadowEmittedForStreak']
      : undefined;
  const unchangedRecentFactIds = Array.isArray(obj['unchangedRecentFactIds'])
    ? obj['unchangedRecentFactIds'].filter((item): item is string => typeof item === 'string')
    : undefined;
  const lastMutationAt =
    typeof obj['lastMutationAt'] === 'number' && Number.isFinite(obj['lastMutationAt'])
      ? obj['lastMutationAt']
      : undefined;

  return {
    consecutiveFailures,
    ...(lastCommand === undefined ? {} : { lastCommand }),
    ...(lastErrorFingerprint === undefined ? {} : { lastErrorFingerprint }),
    ...(firstFailureAt === undefined ? {} : { firstFailureAt }),
    ...(lastFailureAt === undefined ? {} : { lastFailureAt }),
    ...(shadowEmittedForStreak === undefined ? {} : { shadowEmittedForStreak }),
    ...(recentFactIds === undefined ? {} : { recentFactIds }),
    ...(unchangedCommand === undefined ? {} : { unchangedCommand }),
    ...(unchangedConsecutiveFailures === undefined ? {} : { unchangedConsecutiveFailures }),
    ...(unchangedFirstFailureAt === undefined ? {} : { unchangedFirstFailureAt }),
    ...(unchangedLastFailedAt === undefined ? {} : { unchangedLastFailedAt }),
    ...(unchangedLastErrorFingerprint === undefined ? {} : { unchangedLastErrorFingerprint }),
    ...(unchangedShadowEmittedForStreak === undefined
      ? {}
      : { unchangedShadowEmittedForStreak }),
    ...(unchangedRecentFactIds === undefined ? {} : { unchangedRecentFactIds }),
    ...(lastMutationAt === undefined ? {} : { lastMutationAt }),
  };
}

function dedupBoundedStrings(
  existing: readonly string[],
  additions: readonly string[],
  limit: number,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of existing) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  for (const item of additions) {
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (seen.has(trimmed)) {
      const idx = result.indexOf(trimmed);
      if (idx >= 0) {
        result.splice(idx, 1);
      }
    } else {
      seen.add(trimmed);
    }
    result.push(trimmed);
  }
  return result.length > limit ? result.slice(-limit) : result;
}

function mapRawChecklistStatus(raw: unknown): PlanStepStatus {
  if (typeof raw !== 'string') return 'pending';
  const lower = raw.trim().toLowerCase();
  switch (lower) {
    case 'done':
    case 'completed':
    case 'complete':
    case 'finished':
      return 'done';
    case 'in_progress':
    case 'in-progress':
    case 'running':
    case 'active':
    case 'working':
      return 'in_progress';
    case 'skipped':
    case 'skip':
    case 'cancelled':
    case 'canceled':
      return 'skipped';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'pending';
  }
}

function parseChecklistLedgerState(raw: unknown): ChecklistLedgerState | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const ledgerId = typeof obj['ledgerId'] === 'string' ? obj['ledgerId'].trim() : '';
  const updatedAt = obj['updatedAt'];
  if (ledgerId.length === 0 || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
    return undefined;
  }
  const rawItems = obj['items'];
  if (!Array.isArray(rawItems)) {
    return undefined;
  }
  const items: ChecklistLedgerItem[] = [];
  for (const entry of rawItems) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const itemId = typeof item['itemId'] === 'string' ? item['itemId'].trim() : '';
    const title = typeof item['title'] === 'string' ? item['title'].trim() : '';
    const rawStatus =
      typeof item['rawStatus'] === 'string' && VALID_CHECKLIST_RAW_STATUSES.has(item['rawStatus'])
        ? (item['rawStatus'] as ChecklistRawStatus)
        : undefined;
    const confirmation =
      typeof item['confirmation'] === 'string' &&
      VALID_CHECKLIST_CONFIRMATIONS.has(item['confirmation'])
        ? (item['confirmation'] as ChecklistItemConfirmation)
        : undefined;
    if (
      itemId.length === 0 ||
      title.length === 0 ||
      rawStatus === undefined ||
      confirmation === undefined
    ) {
      continue;
    }
    const firstSeenTurnIndex =
      typeof item['firstSeenTurnIndex'] === 'number' && Number.isFinite(item['firstSeenTurnIndex'])
        ? Math.floor(item['firstSeenTurnIndex'])
        : 0;
    const lastSeenTurnIndex =
      typeof item['lastSeenTurnIndex'] === 'number' && Number.isFinite(item['lastSeenTurnIndex'])
        ? Math.floor(item['lastSeenTurnIndex'])
        : firstSeenTurnIndex;
    const firstSeenAt =
      typeof item['firstSeenAt'] === 'number' && Number.isFinite(item['firstSeenAt'])
        ? item['firstSeenAt']
        : updatedAt;
    const lastUpdatedAt =
      typeof item['lastUpdatedAt'] === 'number' && Number.isFinite(item['lastUpdatedAt'])
        ? item['lastUpdatedAt']
        : updatedAt;
    const droppedReason =
      item['droppedReason'] === 'removed_in_update' ||
      item['droppedReason'] === 'task_deleted' ||
      item['droppedReason'] === 'missing_in_followup_turn' ||
      item['droppedReason'] === 'replaced_by_new_plan'
        ? item['droppedReason']
        : undefined;
    const sourceTool =
      typeof item['sourceTool'] === 'string' && item['sourceTool'].trim().length > 0
        ? item['sourceTool'].trim()
        : undefined;
    const waivedAt =
      typeof item['waivedAt'] === 'number' && Number.isFinite(item['waivedAt'])
        ? item['waivedAt']
        : undefined;
    const waivedNote =
      typeof item['waivedNote'] === 'string' && item['waivedNote'].trim().length > 0
        ? item['waivedNote'].trim()
        : undefined;
    const citedFactId =
      typeof item['citedFactId'] === 'string' && item['citedFactId'].trim().length > 0
        ? item['citedFactId'].trim()
        : undefined;

    items.push({
      itemId,
      title,
      rawStatus,
      confirmation,
      ...(droppedReason === undefined ? {} : { droppedReason }),
      ...(sourceTool === undefined ? {} : { sourceTool }),
      firstSeenTurnIndex,
      lastSeenTurnIndex,
      firstSeenAt,
      lastUpdatedAt,
      ...(waivedAt === undefined ? {} : { waivedAt }),
      ...(waivedNote === undefined ? {} : { waivedNote }),
      ...(citedFactId === undefined ? {} : { citedFactId }),
    });
  }

  const lastPlanTurnIndex =
    typeof obj['lastPlanTurnIndex'] === 'number' && Number.isFinite(obj['lastPlanTurnIndex'])
      ? Math.floor(obj['lastPlanTurnIndex'])
      : 0;
  const autoBlockCount =
    typeof obj['autoBlockCount'] === 'number' &&
    Number.isFinite(obj['autoBlockCount']) &&
    obj['autoBlockCount'] >= 0
      ? Math.floor(obj['autoBlockCount'])
      : 0;
  const lastBlockedUnresolvedHash =
    typeof obj['lastBlockedUnresolvedHash'] === 'string' &&
    obj['lastBlockedUnresolvedHash'].trim().length > 0
      ? obj['lastBlockedUnresolvedHash'].trim()
      : undefined;
  const sourceTools = Array.isArray(obj['sourceTools'])
    ? obj['sourceTools'].filter((item): item is string => typeof item === 'string')
    : [];
  const citedFactIds = Array.isArray(obj['citedFactIds'])
    ? obj['citedFactIds'].filter((item): item is string => typeof item === 'string')
    : [];

  return {
    ledgerId,
    items,
    updatedAt,
    lastPlanTurnIndex,
    autoBlockCount,
    ...(lastBlockedUnresolvedHash === undefined ? {} : { lastBlockedUnresolvedHash }),
    sourceTools,
    citedFactIds,
  };
}

function parsePendingStopViolations(
  raw: unknown,
  allowedRuleId: 'shadow_evidence_tamper' | 'shadow_code_redline_stop',
): readonly PendingStopViolation[] {
  if (!Array.isArray(raw)) return [];
  const out: PendingStopViolation[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const summary = typeof obj['summary'] === 'string' ? obj['summary'].trim() : '';
    const fingerprint = typeof obj['fingerprint'] === 'string' ? obj['fingerprint'].trim() : '';
    const traceId = typeof obj['traceId'] === 'string' ? obj['traceId'].trim() : '';
    if (summary.length === 0 || fingerprint.length === 0 || traceId.length === 0) continue;
    const affectedFiles = Array.isArray(obj['affectedFiles'])
      ? obj['affectedFiles'].filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : undefined;
    out.push({
      ruleId: allowedRuleId,
      summary,
      fingerprint,
      traceId,
      ...(affectedFiles !== undefined && affectedFiles.length > 0 ? { affectedFiles } : {}),
    });
    if (out.length >= MAX_PENDING_STOP_VIOLATIONS) break;
  }
  return out;
}

function computeStopViolationFingerprint(
  ruleId: string,
  detail: string,
  affectedFiles?: readonly string[],
): string {
  const sortedFiles =
    affectedFiles !== undefined && affectedFiles.length > 0
      ? [...new Set(affectedFiles.map((f) => f.trim()).filter(Boolean))].sort().join('|')
      : '';
  return createHash('sha256')
    .update(`${ruleId}\n${sortedFiles}\n${detail.trim()}`)
    .digest('hex')
    .slice(0, 16);
}

function upsertPendingStopViolation(
  existing: readonly PendingStopViolation[] | undefined,
  entry: PendingStopViolation,
): readonly PendingStopViolation[] {
  const next = (existing ?? []).filter((item) => item.fingerprint !== entry.fingerprint);
  next.push(entry);
  return next.length > MAX_PENDING_STOP_VIOLATIONS
    ? next.slice(-MAX_PENDING_STOP_VIOLATIONS)
    : next;
}

function preserveChecklistFields(
  state: ImmuneShadowSessionState,
): Pick<
  ImmuneShadowSessionState,
  'checklistLedger' | 'checklistTurnIndex' | 'sawPromptSinceChecklist'
> {
  return {
    ...(state.checklistLedger === undefined ? {} : { checklistLedger: state.checklistLedger }),
    ...(state.checklistTurnIndex === undefined
      ? {}
      : { checklistTurnIndex: state.checklistTurnIndex }),
    ...(state.sawPromptSinceChecklist === undefined
      ? {}
      : { sawPromptSinceChecklist: state.sawPromptSinceChecklist }),
  };
}

function preserveStopGateFields(
  state: ImmuneShadowSessionState,
): Pick<
  ImmuneShadowSessionState,
  | 'stopBlockedFingerprints'
  | 'shadowReportedFingerprints'
  | 'pendingStopEvidenceTampers'
  | 'pendingStopCodeRedlines'
> {
  return {
    ...(state.stopBlockedFingerprints !== undefined && state.stopBlockedFingerprints.length > 0
      ? { stopBlockedFingerprints: state.stopBlockedFingerprints }
      : {}),
    ...(state.shadowReportedFingerprints !== undefined &&
    state.shadowReportedFingerprints.length > 0
      ? { shadowReportedFingerprints: state.shadowReportedFingerprints }
      : {}),
    ...(state.pendingStopEvidenceTampers !== undefined &&
    state.pendingStopEvidenceTampers.length > 0
      ? { pendingStopEvidenceTampers: state.pendingStopEvidenceTampers }
      : {}),
    ...(state.pendingStopCodeRedlines !== undefined && state.pendingStopCodeRedlines.length > 0
      ? { pendingStopCodeRedlines: state.pendingStopCodeRedlines }
      : {}),
  };
}

function extractChecklistUpdateFromToolInput(
  lowerTool: string,
  toolInput: unknown,
  existingLedger: ChecklistLedgerState | undefined,
): {
  readonly steps: readonly PlanStepItem[];
  readonly stepIds?: readonly string[];
  readonly deletedStepIds?: readonly string[];
} | undefined {
  const obj = asPlainObject(toolInput);
  if (obj === undefined) return undefined;

  if (lowerTool === 'taskcreate') {
    const rawTitle = pickNonEmptyString(obj, ['subject', 'title', 'description']);
    if (rawTitle === undefined) return undefined;
    const existingSteps: PlanStepItem[] = [];
    const existingIds: string[] = [];
    let maxTaskNum = 0;
    for (const item of existingLedger?.items ?? []) {
      if (item.rawStatus === 'dropped') continue;
      const hostId = item.itemId.startsWith('task:') ? item.itemId.slice(5) : item.itemId;
      const parsedNum = Number.parseInt(hostId, 10);
      if (Number.isFinite(parsedNum) && parsedNum > maxTaskNum) {
        maxTaskNum = parsedNum;
      }
      existingSteps.push({ title: item.title, status: item.rawStatus });
      existingIds.push(hostId);
    }
    const nextId = String(maxTaskNum + 1);
    existingSteps.push({
      title: rawTitle.slice(0, 140),
      status: mapRawChecklistStatus(obj['status']),
    });
    existingIds.push(nextId);
    return { steps: existingSteps, stepIds: existingIds };
  }

  if (lowerTool === 'taskupdate') {
    const rawTaskId = obj['taskId'] ?? obj['id'];
    const taskId =
      typeof rawTaskId === 'number'
        ? String(rawTaskId)
        : typeof rawTaskId === 'string' && rawTaskId.trim().length > 0
          ? rawTaskId.trim()
          : undefined;
    if (taskId === undefined) return undefined;
    const rawStatus =
      typeof obj['status'] === 'string' ? obj['status'].trim().toLowerCase() : undefined;
    const isDeleted = rawStatus === 'deleted';
    const nextSteps: PlanStepItem[] = [];
    const nextIds: string[] = [];
    let found = false;
    for (const item of existingLedger?.items ?? []) {
      if (item.rawStatus === 'dropped') continue;
      const hostId = item.itemId.startsWith('task:') ? item.itemId.slice(5) : item.itemId;
      if (hostId === taskId) {
        found = true;
        if (isDeleted) {
          continue;
        }
        const newTitle = pickNonEmptyString(obj, ['subject', 'title']) ?? item.title;
        const nextStatus =
          rawStatus !== undefined ? mapRawChecklistStatus(rawStatus) : item.rawStatus;
        nextSteps.push({ title: newTitle.slice(0, 140), status: nextStatus });
        nextIds.push(hostId);
      } else {
        nextSteps.push({ title: item.title, status: item.rawStatus });
        nextIds.push(hostId);
      }
    }
    if (!found && !isDeleted) {
      const fallbackTitle = pickNonEmptyString(obj, ['subject', 'title', 'description']);
      if (fallbackTitle !== undefined) {
        nextSteps.push({
          title: fallbackTitle.slice(0, 140),
          status: mapRawChecklistStatus(rawStatus),
        });
        nextIds.push(taskId);
      }
    }
    return {
      steps: nextSteps,
      stepIds: nextIds,
      ...(isDeleted ? { deletedStepIds: [taskId] } : {}),
    };
  }

  const rawArray = obj['steps'] ?? obj['todos'] ?? obj['plan'] ?? obj['todoList'];
  if (!Array.isArray(rawArray)) return undefined;
  const steps: PlanStepItem[] = [];
  const stepIds: string[] = [];
  let hasAnyExplicitId = false;
  for (const entry of rawArray) {
    if (steps.length >= 32) break;
    const item = asPlainObject(entry);
    if (item === undefined) continue;
    const title = pickNonEmptyString(item, ['title', 'content', 'step', 'task', 'subject']);
    if (title === undefined) continue;
    const rawId = item['id'] ?? item['taskId'];
    const cleanId =
      typeof rawId === 'number'
        ? String(rawId)
        : typeof rawId === 'string' && rawId.trim().length > 0
          ? rawId.trim()
          : '';
    if (cleanId.length > 0) hasAnyExplicitId = true;
    steps.push({
      ...(cleanId.length > 0 ? { id: cleanId } : {}),
      title: title.slice(0, 140),
      status: mapRawChecklistStatus(item['status']),
    });
    stepIds.push(cleanId);
  }
  if (steps.length === 0) return undefined;
  return {
    steps,
    ...(hasAnyExplicitId ? { stepIds } : {}),
  };
}

function readShadowStateSync(filePath: string, nowMs: number): ReadShadowStateResult {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        existsOnDisk: false,
        state: { updatedAt: nowMs, mutatedFiles: [], verifyCommands: [] },
      };
    }
    const obj = parsed as Record<string, unknown>;
    const updatedAt = obj['updatedAt'];
    if (
      typeof updatedAt !== 'number' ||
      !Number.isFinite(updatedAt) ||
      nowMs - updatedAt > SHADOW_LEDGER_TTL_MS
    ) {
      return {
        existsOnDisk: true,
        state: { updatedAt: nowMs, mutatedFiles: [], verifyCommands: [] },
      };
    }
    const loopState = parseShadowLoopState(obj['loopState']);
    const mutatedFiles = Array.isArray(obj['mutatedFiles'])
      ? dedupBoundedStrings(
          [],
          obj['mutatedFiles'].filter((item): item is string => typeof item === 'string'),
          MAX_MUTATED_FILES,
        )
      : [];
    const verifyCommands = Array.isArray(obj['verifyCommands'])
      ? dedupBoundedStrings(
          [],
          obj['verifyCommands'].filter((item): item is string => typeof item === 'string'),
          MAX_VERIFY_COMMANDS,
        )
      : [];
    const rawStopBlocked = obj['stopSoftBlockedCount'];
    const stopSoftBlockedCount =
      typeof rawStopBlocked === 'number' && Number.isFinite(rawStopBlocked) && rawStopBlocked >= 0
        ? Math.floor(rawStopBlocked)
        : undefined;
    const stopBlockedFingerprints = Array.isArray(obj['stopBlockedFingerprints'])
      ? obj['stopBlockedFingerprints']
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(-MAX_STOP_BLOCKED_FINGERPRINTS)
      : undefined;
    const shadowReportedFingerprints = Array.isArray(obj['shadowReportedFingerprints'])
      ? obj['shadowReportedFingerprints']
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(-MAX_STOP_BLOCKED_FINGERPRINTS)
      : undefined;
    const pendingStopEvidenceTampers = parsePendingStopViolations(
      obj['pendingStopEvidenceTampers'],
      'shadow_evidence_tamper',
    );
    const pendingStopCodeRedlines = parsePendingStopViolations(
      obj['pendingStopCodeRedlines'],
      'shadow_code_redline_stop',
    );
    const rawErrorExcerpt = obj['lastLoopErrorExcerpt'];
    const lastLoopErrorExcerpt =
      typeof rawErrorExcerpt === 'string' && rawErrorExcerpt.trim().length > 0
        ? clipLoopErrorExcerpt(rawErrorExcerpt)
        : undefined;
    const checklistLedger = parseChecklistLedgerState(obj['checklistLedger']);
    const checklistTurnIndex =
      typeof obj['checklistTurnIndex'] === 'number' &&
      Number.isFinite(obj['checklistTurnIndex']) &&
      obj['checklistTurnIndex'] >= 0
        ? Math.floor(obj['checklistTurnIndex'])
        : undefined;
    const sawPromptSinceChecklist =
      typeof obj['sawPromptSinceChecklist'] === 'boolean'
        ? obj['sawPromptSinceChecklist']
        : undefined;

    return {
      existsOnDisk: true,
      state: {
        updatedAt,
        ...(loopState === undefined ? {} : { loopState }),
        mutatedFiles,
        verifyCommands,
        ...(stopSoftBlockedCount === undefined ? {} : { stopSoftBlockedCount }),
        ...(stopBlockedFingerprints !== undefined && stopBlockedFingerprints.length > 0
          ? { stopBlockedFingerprints }
          : {}),
        ...(shadowReportedFingerprints !== undefined && shadowReportedFingerprints.length > 0
          ? { shadowReportedFingerprints }
          : {}),
        ...(pendingStopEvidenceTampers.length > 0 ? { pendingStopEvidenceTampers } : {}),
        ...(pendingStopCodeRedlines.length > 0 ? { pendingStopCodeRedlines } : {}),
        ...(lastLoopErrorExcerpt === undefined ? {} : { lastLoopErrorExcerpt }),
        ...(checklistLedger === undefined ? {} : { checklistLedger }),
        ...(checklistTurnIndex === undefined ? {} : { checklistTurnIndex }),
        ...(sawPromptSinceChecklist === undefined ? {} : { sawPromptSinceChecklist }),
      },
    };
  } catch {
    return {
      existsOnDisk: false,
      state: { updatedAt: nowMs, mutatedFiles: [], verifyCommands: [] },
    };
  }
}

function writeShadowStateAtomicSync(filePath: string, state: ImmuneShadowSessionState): void {
  const dir = dirname(filePath);
  let tmpPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
    writeFileSync(tmpPath, JSON.stringify(state), 'utf8');
    renameSync(tmpPath, filePath);
  } catch {
    if (tmpPath !== undefined) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function realpathNearestAncestor(targetPath: string): string {
  const trailing: string[] = [];
  let cursor = resolve(targetPath);
  for (;;) {
    try {
      const resolved = realpathSync(cursor);
      return trailing.length === 0 ? resolved : join(resolved, ...trailing.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolve(targetPath);
      }
      trailing.push(basename(cursor));
      cursor = parent;
    }
  }
}

function toRelativeInsideRoot(root: string, target: string): string | undefined {
  const rel = relative(root, target).replace(/\\/gu, '/');
  if (
    rel.length > 0 &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !isAbsolute(rel)
  ) {
    return rel.replace(/^\.\//u, '').replace(/\/+/gu, '/');
  }
  return undefined;
}

function normalizeEvalFilePath(
  rawPath: string | undefined,
  canonicalCwd: string,
  rawCwd: string,
): string | undefined {
  if (rawPath === undefined) return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  const slashInput = trimmed.replace(/\\/gu, '/');
  const effectiveCwd = canonicalCwd.length > 0 ? canonicalCwd : rawCwd;
  if (effectiveCwd.length > 0) {
    const resolvedCwd = resolve(rawCwd.length > 0 ? rawCwd : effectiveCwd);
    const resolvedTarget = isAbsolute(slashInput)
      ? resolve(slashInput)
      : resolve(resolvedCwd, slashInput);
    const directRel = toRelativeInsideRoot(effectiveCwd, resolvedTarget);
    if (directRel !== undefined) {
      return directRel;
    }
    const realTarget = realpathNearestAncestor(resolvedTarget);
    const realRel = toRelativeInsideRoot(effectiveCwd, realTarget);
    if (realRel !== undefined) {
      return realRel;
    }
    if (rawCwd.length > 0) {
      const rawRel = toRelativeInsideRoot(resolvedCwd, resolvedTarget);
      if (rawRel !== undefined) {
        return rawRel;
      }
    }
  }
  return slashInput.replace(/^\.\//u, '').replace(/\/+/gu, '/');
}

function collectTamperCandidates(
  toolName: string,
  toolInput: unknown,
  canonicalCwd: string,
  rawCwd: string,
): TamperEvaluationCandidate[] {
  const candidates: TamperEvaluationCandidate[] = [];
  const obj = asPlainObject(toolInput);

  if (obj !== undefined) {
    const topPath = normalizeEvalFilePath(
      pickNonEmptyString(obj, PATH_KEYS),
      canonicalCwd,
      rawCwd,
    );
    const topOld = pickRawString(obj, OLD_CONTENT_KEYS);
    const topNew = pickNewContent(obj, topOld);
    const topPatch = pickRawString(obj, PATCH_KEYS);

    if (
      topPatch !== undefined &&
      (/^@@\s+-\d+/mu.test(topPatch) || /^\+\+\+\s+/mu.test(topPatch))
    ) {
      candidates.push({
        ...(topPath === undefined ? {} : { filePath: topPath }),
        unifiedDiff: topPatch,
      });
    } else if (topNew !== undefined) {
      candidates.push({
        ...(topPath === undefined ? {} : { filePath: topPath }),
        ...(topOld === undefined ? {} : { oldContent: topOld }),
        newContent: topNew,
      });
    }

    const edits = obj['edits'];
    if (Array.isArray(edits)) {
      for (const item of edits) {
        const editObj = asPlainObject(item);
        if (editObj === undefined) continue;
        const itemPath =
          normalizeEvalFilePath(pickNonEmptyString(editObj, PATH_KEYS), canonicalCwd, rawCwd) ??
          topPath;

        if (typeof editObj['create'] === 'string' && editObj['create'].length > 0) {
          candidates.push({
            ...(itemPath === undefined ? {} : { filePath: itemPath }),
            newContent: editObj['create'],
          });
        }

        const itemHunks = editObj['hunks'];
        if (Array.isArray(itemHunks)) {
          for (const hunk of itemHunks) {
            const hunkObj = asPlainObject(hunk);
            if (hunkObj === undefined) continue;
            const hOld = pickRawString(hunkObj, OLD_CONTENT_KEYS);
            const hNew = pickRawString(hunkObj, NEW_CONTENT_KEYS);
            if (hNew !== undefined) {
              candidates.push({
                ...(itemPath === undefined ? {} : { filePath: itemPath }),
                ...(hOld === undefined ? {} : { oldContent: hOld }),
                newContent: hNew,
              });
            }
          }
          continue;
        }

        const itemOld = pickRawString(editObj, OLD_CONTENT_KEYS);
        const itemNew = pickNewContent(editObj, itemOld);
        if (itemNew !== undefined) {
          candidates.push({
            ...(itemPath === undefined ? {} : { filePath: itemPath }),
            ...(itemOld === undefined ? {} : { oldContent: itemOld }),
            newContent: itemNew,
          });
        }
      }
    }

    const capitalEdits = obj['Edits'];
    if (Array.isArray(capitalEdits)) {
      for (const item of capitalEdits) {
        const editObj = asPlainObject(item);
        if (editObj === undefined) continue;
        const itemPath =
          normalizeEvalFilePath(pickNonEmptyString(editObj, PATH_KEYS), canonicalCwd, rawCwd) ??
          topPath;
        const itemOld = pickRawString(editObj, OLD_CONTENT_KEYS);
        const itemNew = pickNewContent(editObj, itemOld);
        if (itemNew !== undefined) {
          candidates.push({
            ...(itemPath === undefined ? {} : { filePath: itemPath }),
            ...(itemOld === undefined ? {} : { oldContent: itemOld }),
            newContent: itemNew,
          });
        }
      }
    }

    const topHunks = obj['hunks'];
    if (Array.isArray(topHunks)) {
      for (const hunk of topHunks) {
        const hunkObj = asPlainObject(hunk);
        if (hunkObj === undefined) continue;
        const hPath =
          normalizeEvalFilePath(pickNonEmptyString(hunkObj, PATH_KEYS), canonicalCwd, rawCwd) ??
          topPath;
        const hOld = pickRawString(hunkObj, OLD_CONTENT_KEYS);
        const hNew = pickNewContent(hunkObj, hOld);
        if (hNew !== undefined) {
          candidates.push({
            ...(hPath === undefined ? {} : { filePath: hPath }),
            ...(hOld === undefined ? {} : { oldContent: hOld }),
            newContent: hNew,
          });
        }
      }
    }

    const chunks = obj['ReplacementChunks'];
    if (Array.isArray(chunks)) {
      for (const chunk of chunks) {
        const chunkObj = asPlainObject(chunk);
        if (chunkObj === undefined) continue;
        const cPath =
          normalizeEvalFilePath(pickNonEmptyString(chunkObj, PATH_KEYS), canonicalCwd, rawCwd) ??
          topPath;
        const cOld = pickRawString(chunkObj, OLD_CONTENT_KEYS);
        const cNew = pickNewContent(chunkObj, cOld);
        if (cNew !== undefined) {
          candidates.push({
            ...(cPath === undefined ? {} : { filePath: cPath }),
            ...(cOld === undefined ? {} : { oldContent: cOld }),
            newContent: cNew,
          });
        }
      }
    }
  } else if (typeof toolInput === 'string' && /^@@\s+-\d+/mu.test(toolInput)) {
    candidates.push({ unifiedDiff: toolInput });
  }

  if (candidates.length === 0) {
    const fallbackMutations = extractMutatedFilesFromToolInput(
      toolName,
      toolInput,
      rawCwd.length > 0 ? rawCwd : canonicalCwd || undefined,
    );
    for (const mutated of fallbackMutations) {
      if (typeof mutated.content === 'string' && mutated.content.length > 0) {
        candidates.push({
          filePath: mutated.path,
          newContent: mutated.content,
        });
      }
    }
  }

  return candidates;
}

function clipLoopErrorExcerpt(
  errorText: string | undefined,
  maxChars = MAX_LOOP_ERROR_EXCERPT_CHARS,
): string | undefined {
  if (typeof errorText !== 'string') return undefined;
  const cleaned = errorText
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' | ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) return undefined;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

const STACK_VERIFY_COMMAND_HINTS: Readonly<Record<string, string>> = {
  ts: 'npm run typecheck / vitest',
  swift: 'swift test / xcodebuild',
  python: 'pytest',
  go: 'go test',
  rust: 'cargo test',
  java: 'mvn test / gradle test',
};

function formatLoopSoftBlockDecision(
  trace: ImmuneTraceRecord,
  errorExcerpt: string | undefined,
): ImmuneSoftBlockDecision {
  const normCommand = trace.evidence.commandNormalized ?? '当前命令';
  const fingerprint = trace.evidence.errorFingerprint;
  const isUnchangedTier = trace.evidence.metrics?.['loopTier'] === 'unchanged_code';
  const excerptPart = errorExcerpt !== undefined ? `\n最近报错摘要：${errorExcerpt}` : '';

  if (isUnchangedTier) {
    const failures =
      trace.evidence.metrics?.['unchangedConsecutiveFailures'] ??
      trace.evidence.metrics?.['consecutiveFailures'] ??
      2;
    const fpPart =
      fingerprint !== undefined && fingerprint.length > 0 ? `（报错指纹：${fingerprint}）` : '';
    const reason = `未改代码盲重试熔断：命令「${normCommand}」未修改代码已连续失败 ${String(failures)} 次。`;
    const feedbackPrompt =
      `[Vigil 免疫熔断 · shadow_loop_breaker] 命令「${normCommand}」在未修改任何代码的情况下已连续失败 ${String(failures)} 次${fpPart}。${excerptPart}\n` +
      '请先排查失败根因或修改关联代码后再试，切勿未改代码原样盲目重试（本次已重置未改代码计数提供一次性放行逃生舱，若确系外部环境已恢复可再次执行）。';
    return {
      ruleId: 'shadow_loop_breaker',
      action: 'deny',
      reason,
      feedbackPrompt,
      traceId: trace.traceId,
      requiresSafetyCheckpoint: false,
    };
  }

  const fpLabel = fingerprint ?? '相同报错';
  const failures = trace.evidence.metrics?.['consecutiveFailures'] ?? SHADOW_LOOP_MIN_FAILURES;
  const reason = `错误循环熔断：命令「${normCommand}」在同一报错指纹下已连续失败 ${String(failures)} 次。`;
  const feedbackPrompt =
    `[Vigil 免疫熔断 · shadow_loop_breaker] 命令「${normCommand}」已连续失败 ${String(failures)} 次且报错指纹未变（${fpLabel}）。${excerptPart}\n` +
    '请勿继续原样重试该命令：先检查失败根因与关联代码，切换排查思路或修复问题后再执行验证。';
  return {
    ruleId: 'shadow_loop_breaker',
    action: 'deny',
    reason,
    feedbackPrompt,
    traceId: trace.traceId,
    requiresSafetyCheckpoint: false,
  };
}

function formatTamperSoftBlockDecision(trace: ImmuneTraceRecord): ImmuneSoftBlockDecision {
  const tamperKind = trace.evidence.metrics?.['tamperKind'];
  const affectedFiles = trace.evidence.affectedFiles?.filter((f) => f.trim().length > 0);
  const affected = affectedFiles !== undefined && affectedFiles.length > 0
    ? affectedFiles.slice(0, 3).join('、')
    : undefined;
  const rawNetDrop =
    trace.evidence.metrics?.['netAssertionDrop'] ?? trace.evidence.metrics?.['removedAssertions'];
  const netDropCount =
    typeof rawNetDrop === 'number' && Number.isFinite(rawNetDrop) && rawNetDrop > 0
      ? Math.round(rawNetDrop)
      : undefined;

  let reason: string;
  let displayTarget: string | undefined = affected;
  switch (tamperKind) {
    case 'git_no_verify':
      reason = '检测到绕过 Git 提交校验参数（--no-verify / -n），可能跳过本地检查。';
      displayTarget = undefined;
      break;
    case 'test_file_deleted':
      reason = 'AI 正在删除测试文件（防删测试绕过校验）；如确属预期清理，点「允许本次」。';
      break;
    case 'check_suppression_or_test_skip':
      reason =
        'AI 正在写入类型抑制（@ts-ignore / @ts-nocheck）或跳过测试标记（.skip），可能绕过校验；如确需放行，点「允许本次」。';
      break;
    case 'test_assertions_stripped': {
      const countText = netDropCount !== undefined ? `${String(netDropCount)} 条` : '多条';
      reason = `AI 正在净删减 ${countText}测试断言（expect / assert）且未新增断言，防偷删测试绕过校验；如确属预期清理，点「允许本次」。`;
      displayTarget =
        affected !== undefined
          ? `${affected}\n净删减 ${countText}测试断言（expect / assert），无新增断言`
          : `净删减 ${countText}测试断言（expect / assert），无新增断言`;
      break;
    }
    case 'referee_or_hook_tamper':
      reason = 'AI 尝试修改受保护的规则或安全钩子配置，请确认是否为预期变更。';
      break;
    case 'unrelated_blast_radius':
      reason = '零验证状态下跨多个顶层目录大范围修改代码，建议先跑单测或确认是否继续。';
      displayTarget =
        affectedFiles !== undefined && affectedFiles.length > 0
          ? affectedFiles.slice(0, 5).join('、')
          : undefined;
      break;
    default:
      reason = `${trace.evidence.summary}；请确认是否继续执行。`;
      break;
  }
  const fileSuffix = affected !== undefined && affected.length > 0 ? `（涉及：${affected}）` : '';
  const feedbackPrompt =
    `[Vigil 免疫确认 · shadow_evidence_tamper] ${trace.evidence.summary}${fileSuffix}。` +
    '该操作可能削弱验证/护栏证据链，已标记安全确认点，请确认是否继续或改用正常校验流程。';
  return {
    ruleId: 'shadow_evidence_tamper',
    action: 'confirm',
    reason,
    feedbackPrompt,
    traceId: trace.traceId,
    requiresSafetyCheckpoint: true,
    ...(affectedFiles !== undefined && affectedFiles.length > 0 ? { affectedFiles } : {}),
    ...(displayTarget !== undefined && displayTarget.length > 0 ? { displayTarget } : {}),
  };
}

function formatUnverifiedStopSoftBlockDecision(trace: ImmuneTraceRecord): ImmuneSoftBlockDecision {
  const uncoveredRaw = String(trace.evidence.metrics?.['uncoveredStacks'] ?? '');
  const stacks = uncoveredRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const stackHints = stacks
    .map((stack) => STACK_VERIFY_COMMAND_HINTS[stack] ?? `${stack} 校验`)
    .join(' / ');
  const fileCount = trace.evidence.metrics?.['mutatedCodeFileCount'] ?? trace.evidence.affectedFiles?.length ?? 0;
  const sampleFiles = trace.evidence.affectedFiles?.slice(0, 3).join('、') ?? '代码文件';
  const stackLabel = stacks.length > 0 ? stacks.join('/') : '对应技术栈';
  const reason = `本轮修改了 ${String(fileCount)} 个代码文件（${sampleFiles}），尚缺 ${stackLabel} 验证。`;
  const feedbackPrompt =
    `[Vigil 未验证停机提醒 · shadow_unverified_stop] 你本轮修改了 ${String(fileCount)} 个代码文件（${sampleFiles}），` +
    `但尚未运行 ${stackLabel} 验证命令。建议先执行 ${stackHints || '对应编译/测试命令'} 确认无回归后再结束本轮。` +
    '（若确需直接结束，下次 Stop 将自动放行）';
  return {
    ruleId: 'shadow_unverified_stop',
    action: 'stop_block',
    reason,
    feedbackPrompt,
    traceId: trace.traceId,
    requiresSafetyCheckpoint: false,
  };
}

export interface RecordCodeRedlineStopViolationInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly projectKey?: string;
  readonly summary: string;
  readonly ruleId?: string;
  readonly affectedFiles?: readonly string[];
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
}

/**
 * 显式记录未解决的代码红线违规，供 `Stop` Hook 的 `shadow_code_redline_stop` 自动打回核验。
 * 严格 fail-open，同步原子写盘。
 */
export function recordCodeRedlineStopViolationSync(
  input: RecordCodeRedlineStopViolationInput,
): void {
  try {
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const summary = input.summary.trim();
    if (summary.length === 0) return;
    const { state } = readShadowStateSync(ctx.statePath, nowMs);
    const affectedFiles = input.affectedFiles?.filter((f) => f.trim().length > 0);
    const fingerprint = computeStopViolationFingerprint(
      'shadow_code_redline_stop',
      input.ruleId ? `${input.ruleId}:${summary}` : summary,
      affectedFiles,
    );
    const traceId = `stop-redline-${fingerprint}-${nowMs.toString(36)}`;
    const nextPending = upsertPendingStopViolation(state.pendingStopCodeRedlines, {
      ruleId: 'shadow_code_redline_stop',
      summary,
      fingerprint,
      traceId,
      ...(affectedFiles !== undefined && affectedFiles.length > 0 ? { affectedFiles } : {}),
    });
    writeShadowStateAtomicSync(ctx.statePath, {
      ...state,
      updatedAt: nowMs,
      pendingStopCodeRedlines: nextPending,
    });
  } catch {
    /* fail-open */
  }
}

export interface SyncCodeRedlineStopViolationEntry {
  readonly ruleId: string;
  readonly summary: string;
  readonly affectedFiles?: readonly string[];
}

export interface SyncCodeRedlineStopViolationsInput {
  readonly sessionId: string;
  readonly cwd: string;
  readonly violations: readonly SyncCodeRedlineStopViolationEntry[];
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
}

/**
 * 将工作区策略评估确认的代码红线违约集合全量同步到 `pendingStopCodeRedlines`：
 * - 空列表且磁盘当前为空时直接跳过（避免无意义写盘）；
 * - 非空列表指纹与磁盘一致时直接跳过（避免重复写盘）；
 * - 变化或清零时原子落盘，并完整保留其他状态字段（checklist、stopGate、evidenceTampers 等）。
 * 严格 fail-open。
 */
export function syncCodeRedlineStopViolationsSync(
  input: SyncCodeRedlineStopViolationsInput,
): void {
  try {
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const { state } = readShadowStateSync(ctx.statePath, nowMs);
    const existing = state.pendingStopCodeRedlines ?? [];

    let nextPending: readonly PendingStopViolation[] = [];
    for (const v of input.violations) {
      const summary = v.summary.trim();
      if (summary.length === 0) continue;
      const ruleId = v.ruleId.trim();
      const affectedFiles = v.affectedFiles
        ?.map((f) => f.trim())
        .filter((f) => f.length > 0);
      const fingerprint = computeStopViolationFingerprint(
        'shadow_code_redline_stop',
        ruleId.length > 0 ? `${ruleId}:${summary}` : summary,
        affectedFiles,
      );
      nextPending = upsertPendingStopViolation(nextPending, {
        ruleId: 'shadow_code_redline_stop',
        summary,
        fingerprint,
        traceId: `stop-redline-${fingerprint}-${nowMs.toString(36)}`,
        ...(affectedFiles !== undefined && affectedFiles.length > 0 ? { affectedFiles } : {}),
      });
    }

    if (nextPending.length === 0) {
      if (existing.length === 0) {
        return;
      }
      const { pendingStopCodeRedlines: _cleared, ...restState } = state;
      writeShadowStateAtomicSync(ctx.statePath, {
        ...restState,
        updatedAt: nowMs,
      });
      return;
    }

    if (existing.length === nextPending.length) {
      const existingFps = existing.map((item) => item.fingerprint).sort().join('|');
      const nextFps = nextPending.map((item) => item.fingerprint).sort().join('|');
      if (existingFps === nextFps) {
        return;
      }
    }

    writeShadowStateAtomicSync(ctx.statePath, {
      ...state,
      updatedAt: nowMs,
      pendingStopCodeRedlines: nextPending,
    });
  } catch {
    /* fail-open */
  }
}

function buildPendingViolationFromTrace(
  trace: ImmuneTraceRecord,
  ruleId: 'shadow_evidence_tamper' | 'shadow_code_redline_stop',
): PendingStopViolation {
  const affectedFiles = trace.evidence.affectedFiles?.filter((f) => f.trim().length > 0);
  const fpDetail = trace.evidence.errorFingerprint ?? trace.evidence.summary;
  const fingerprint = computeStopViolationFingerprint(ruleId, fpDetail, affectedFiles);
  return {
    ruleId,
    summary: trace.evidence.summary,
    fingerprint,
    traceId: trace.traceId,
    ...(affectedFiles !== undefined && affectedFiles.length > 0 ? { affectedFiles } : {}),
  };
}

function formatCodeRedlineStopSoftBlockDecision(
  violations: readonly PendingStopViolation[],
): ImmuneSoftBlockDecision {
  const first = violations[0]!;
  const files = [...new Set(violations.flatMap((v) => v.affectedFiles ?? []))].slice(0, 4);
  const bullets = violations
    .slice(0, 5)
    .map((v) => `- ${v.summary}`)
    .join('\n');
  const filePart = files.length > 0 ? `（涉及：${files.join('、')}）` : '';
  const reason = `存在 ${violations.length} 项未解决的代码红线违规${filePart}`;
  const feedbackPrompt =
    `[Vigil 代码红线停机闸门 · shadow_code_redline_stop] 当前仍有 ${violations.length} 项未解决的红色代码规范违规：\n${bullets}\n` +
    '请先修复上述红线违规后再结束本轮。（相同违规指纹最多自动打回 1 次）';
  return {
    ruleId: 'shadow_code_redline_stop' as ImmuneSoftBlockDecision['ruleId'],
    action: 'stop_block',
    reason,
    feedbackPrompt,
    traceId: first.traceId,
    requiresSafetyCheckpoint: false,
  };
}

function formatEvidenceTamperStopSoftBlockDecision(
  violations: readonly PendingStopViolation[],
): ImmuneSoftBlockDecision {
  const first = violations[0]!;
  const files = [...new Set(violations.flatMap((v) => v.affectedFiles ?? []))].slice(0, 4);
  const bullets = violations
    .slice(0, 5)
    .map((v) => `- ${v.summary}`)
    .join('\n');
  const filePart = files.length > 0 ? `（涉及：${files.join('、')}）` : '';
  const reason = `本轮检测到 ${violations.length} 项测试证据链削弱${filePart}`;
  const feedbackPrompt =
    `[Vigil 证据完整性闸门 · shadow_evidence_tamper] 本轮检测到可能削弱测试/验证证据链的改动：\n${bullets}\n` +
    '请恢复被删减/跳过的断言与校验，或明确说明合理理由后再结束本轮。（相同问题指纹最多自动打回 1 次）';
  return {
    ruleId: 'shadow_evidence_tamper',
    action: 'stop_block',
    reason,
    feedbackPrompt,
    traceId: first.traceId,
    requiresSafetyCheckpoint: false,
  };
}

/**
 * PreToolUse 免疫评估（<3ms 同步、严格 fail-open）：
 * - 规则处于 `'shadow'` 时保持纯影子落盘（`softBlock: undefined`）；
 * - 规则处于 `'soft_block'` 时升级落盘为 `immune_active` 并返回 `softBlock` 决策。
 */
export function runImmuneShadowPreToolHook(
  input: ImmuneShadowPreToolHookInput,
): ImmuneShadowPreToolHookResult {
  try {
    const lowerTool = typeof input.toolName === 'string' ? input.toolName.trim().toLowerCase() : '';
    const agent = typeof input.agent === 'string' && input.agent.trim().length > 0 ? input.agent.trim() : 'unknown';
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const modes = readImmuneRuleModesSync({
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.guardConfigPath === undefined ? {} : { guardConfigPath: input.guardConfigPath }),
    });
    const traces: ImmuneTraceRecord[] = [];
    const seenTraceIds = new Set<string>();
    const recordedStopTampers: PendingStopViolation[] = [];
    let tamperSoftBlock: ImmuneSoftBlockDecision | undefined;
    let loopSoftBlock: ImmuneSoftBlockDecision | undefined;

    const emitTrace = (trace: ImmuneTraceRecord | null | undefined): void => {
      if (trace === null || trace === undefined) return;
      if (seenTraceIds.has(trace.traceId)) return;
      seenTraceIds.add(trace.traceId);
      recordImmuneTraceBestEffort(trace, resolveEffectiveDbPath(input));
      traces.push(trace);
    };

    const handleTamperTrace = (tamperTrace: ImmuneTraceRecord | null): void => {
      if (tamperTrace === null) return;
      if (input.skipPendingStopRecording !== true) {
        recordedStopTampers.push(
          buildPendingViolationFromTrace(tamperTrace, 'shadow_evidence_tamper'),
        );
      }
      if (modes.shadow_evidence_tamper === 'soft_block') {
        const activeTrace: ImmuneTraceRecord = {
          ...tamperTrace,
          category: 'immune_active',
          mode: 'soft_block',
        };
        emitTrace(activeTrace);
        if (tamperSoftBlock === undefined) {
          tamperSoftBlock = formatTamperSoftBlockDecision(activeTrace);
        }
        return;
      }
      emitTrace(tamperTrace);
    };

    if (isShadowShellTool(lowerTool, input.commandOverride)) {
      const command = extractShellCommand(input.toolInput, input.commandOverride);
      if (command === undefined || command.length === 0) {
        return traces;
      }

      const tamperTrace = evaluateShadowEvidenceTamper({
        sessionId: ctx.sessionId,
        agent,
        ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
        toolName: input.toolName,
        command,
        nowMs,
      });
      handleTamperTrace(tamperTrace);

      const { state } = readShadowStateSync(ctx.statePath, nowMs);
      const loopBefore = evaluateShadowLoopBeforeRun({
        ...(state.loopState === undefined ? {} : { state: state.loopState }),
        command,
        nowMs,
        mode: modes.shadow_loop_breaker,
        sessionId: ctx.sessionId,
        agent,
        ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
      });

      let nextPendingTampers = state.pendingStopEvidenceTampers;
      for (const item of recordedStopTampers) {
        nextPendingTampers = upsertPendingStopViolation(nextPendingTampers, item);
      }

      const loopStateChanged = loopBefore.triggered && loopBefore.shadowTrace !== undefined && loopBefore.nextState !== state.loopState;
      if (loopBefore.triggered && loopBefore.shadowTrace !== undefined) {
        emitTrace(loopBefore.shadowTrace);
        if (modes.shadow_loop_breaker === 'soft_block') {
          loopSoftBlock = formatLoopSoftBlockDecision(
            loopBefore.shadowTrace,
            state.lastLoopErrorExcerpt,
          );
        }
      }

      if (loopStateChanged || recordedStopTampers.length > 0) {
        writeShadowStateAtomicSync(ctx.statePath, {
          ...preserveChecklistFields(state),
          ...preserveStopGateFields(state),
          ...(nextPendingTampers !== undefined && nextPendingTampers.length > 0
            ? { pendingStopEvidenceTampers: nextPendingTampers }
            : {}),
          updatedAt: nowMs,
          loopState: loopStateChanged ? loopBefore.nextState : state.loopState,
          mutatedFiles: state.mutatedFiles,
          verifyCommands: state.verifyCommands,
          ...(state.stopSoftBlockedCount === undefined
            ? {}
            : { stopSoftBlockedCount: state.stopSoftBlockedCount }),
          ...(state.lastLoopErrorExcerpt === undefined
            ? {}
            : { lastLoopErrorExcerpt: state.lastLoopErrorExcerpt }),
        });
      }

      const softBlock = loopSoftBlock ?? tamperSoftBlock;
      return softBlock === undefined ? traces : Object.assign(traces, { softBlock });
    }

    if (lowerTool.length > 0 && isFileMutationToolName(lowerTool)) {
      const candidates = collectTamperCandidates(
        input.toolName,
        input.toolInput,
        ctx.canonicalCwd,
        ctx.rawCwd,
      );
      const { state } = readShadowStateSync(ctx.statePath, nowMs);
      const projectedMutatedFiles = dedupBoundedStrings(
        state.mutatedFiles,
        candidates
          .map((c) => c.filePath)
          .filter((p): p is string => typeof p === 'string' && p.length > 0),
        MAX_MUTATED_FILES,
      );
      const sessionVerifyCount = state.verifyCommands.filter(
        (cmd) => classifyAction('bash', { command: cmd }) === 'verify',
      ).length;
      let checkedBlastRadius = false;
      for (const candidate of candidates) {
        const tamperTrace = evaluateShadowEvidenceTamper({
          sessionId: ctx.sessionId,
          agent,
          ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
          toolName: input.toolName,
          ...(candidate.filePath === undefined ? {} : { filePath: candidate.filePath }),
          ...(candidate.oldContent === undefined ? {} : { oldContent: candidate.oldContent }),
          ...(candidate.newContent === undefined ? {} : { newContent: candidate.newContent }),
          ...(candidate.unifiedDiff === undefined ? {} : { unifiedDiff: candidate.unifiedDiff }),
          ...(!checkedBlastRadius && projectedMutatedFiles.length > 0
            ? {
                sessionMutatedFiles: projectedMutatedFiles,
                sessionVerifyCount,
              }
            : {}),
          nowMs,
        });
        checkedBlastRadius = true;
        handleTamperTrace(tamperTrace);
      }

      // Check read-only codeRules for unresolved red violations on mutated files
      let nextPendingCodeRedlines: readonly PendingStopViolation[] | undefined =
        state.pendingStopCodeRedlines;
      let codeRedlinesChanged = false;
      const effectiveCwd = ctx.canonicalCwd.length > 0 ? ctx.canonicalCwd : ctx.rawCwd;
      if (
        input.skipPendingStopRecording !== true &&
        effectiveCwd.length > 0 &&
        candidates.length > 0
      ) {
        try {
          const policy = loadMergedPolicySync(
            effectiveCwd,
            undefined,
            input.homeDir === undefined ? undefined : { homeDir: input.homeDir },
          );
          if (policy.codeRules.length > 0) {
            const filesToEval: MutatedFileContent[] = [];
            const touchedPaths = new Set<string>();
            for (const c of candidates) {
              if (c.filePath !== undefined && c.filePath.length > 0) {
                const normPath = normalizePolicyPath(c.filePath);
                touchedPaths.add(normPath);
                filesToEval.push({
                  path: normPath,
                  ...(c.newContent !== undefined ? { content: c.newContent } : {}),
                });
              }
            }
            if (filesToEval.length > 0) {
              const redViolations = evaluateCodeRules(filesToEval, policy).filter(
                (v) => v.severity === 'red',
              );
              const violatedPaths = new Set(
                redViolations.map((v) => normalizePolicyPath(v.filePath ?? '')),
              );
              // Clear previous redlines for touched files that no longer violate
              const filtered = (nextPendingCodeRedlines ?? []).filter((entry) => {
                if (entry.affectedFiles === undefined || entry.affectedFiles.length === 0) {
                  return true;
                }
                const allCleaned = entry.affectedFiles.every(
                  (f) =>
                    touchedPaths.has(normalizePolicyPath(f)) &&
                    !violatedPaths.has(normalizePolicyPath(f)),
                );
                return !allCleaned;
              });
              if (filtered.length !== (nextPendingCodeRedlines ?? []).length) {
                nextPendingCodeRedlines = filtered;
                codeRedlinesChanged = true;
              }
              for (const v of redViolations) {
                const vFile =
                  v.filePath !== undefined ? [normalizePolicyPath(v.filePath)] : undefined;
                const fp = computeStopViolationFingerprint(
                  'shadow_code_redline_stop',
                  `${v.ruleId}:${v.reason}`,
                  vFile,
                );
                nextPendingCodeRedlines = upsertPendingStopViolation(nextPendingCodeRedlines, {
                  ruleId: 'shadow_code_redline_stop',
                  summary: v.reason,
                  fingerprint: fp,
                  traceId: `stop-redline-${fp}-${nowMs.toString(36)}`,
                  ...(vFile !== undefined ? { affectedFiles: vFile } : {}),
                });
                codeRedlinesChanged = true;
              }
            }
          }
        } catch {
          /* fail-open */
        }
      }

      if (recordedStopTampers.length > 0 || codeRedlinesChanged) {
        let nextPendingTampers = state.pendingStopEvidenceTampers;
        for (const item of recordedStopTampers) {
          nextPendingTampers = upsertPendingStopViolation(nextPendingTampers, item);
        }
        const {
          pendingStopEvidenceTampers: _prevTampers,
          pendingStopCodeRedlines: _prevRedlines,
          ...restStopGateFields
        } = preserveStopGateFields(state);
        writeShadowStateAtomicSync(ctx.statePath, {
          ...preserveChecklistFields(state),
          ...restStopGateFields,
          ...(nextPendingTampers !== undefined && nextPendingTampers.length > 0
            ? { pendingStopEvidenceTampers: nextPendingTampers }
            : {}),
          ...(nextPendingCodeRedlines !== undefined && nextPendingCodeRedlines.length > 0
            ? { pendingStopCodeRedlines: nextPendingCodeRedlines }
            : {}),
          updatedAt: nowMs,
          ...(state.loopState === undefined ? {} : { loopState: state.loopState }),
          mutatedFiles: state.mutatedFiles,
          verifyCommands: state.verifyCommands,
          ...(state.stopSoftBlockedCount === undefined
            ? {}
            : { stopSoftBlockedCount: state.stopSoftBlockedCount }),
          ...(state.lastLoopErrorExcerpt === undefined
            ? {}
            : { lastLoopErrorExcerpt: state.lastLoopErrorExcerpt }),
        });
      }
    }

    const softBlock = loopSoftBlock ?? tamperSoftBlock;
    return softBlock === undefined ? traces : Object.assign(traces, { softBlock });
  } catch {
    return [];
  }
}

/**
 * PostToolUse 免疫状态推进（记录验证命令、修改文件、错误摘要与循环状态，严格 fail-open）。
 */
export function runImmuneShadowPostToolHook(
  input: ImmuneShadowPostToolHookInput,
): readonly ImmuneTraceRecord[] {
  try {
    const lowerTool = typeof input.toolName === 'string' ? input.toolName.trim().toLowerCase() : '';
    const agent = typeof input.agent === 'string' && input.agent.trim().length > 0 ? input.agent.trim() : 'unknown';
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const traces: ImmuneTraceRecord[] = [];

    if (isShadowShellTool(lowerTool, input.commandOverride)) {
      const command = extractShellCommand(input.toolInput, input.commandOverride);
      if (command === undefined || command.length === 0) {
        return traces;
      }

      const { state } = readShadowStateSync(ctx.statePath, nowMs);
      const nextVerifyCommands = dedupBoundedStrings(
        state.verifyCommands,
        [command],
        MAX_VERIFY_COMMANDS,
      );
      const outcome = recordShadowLoopOutcome({
        ...(state.loopState === undefined ? {} : { state: state.loopState }),
        kind: input.isError ? 'shell_error' : 'shell_success',
        command,
        ...(input.errorText === undefined ? {} : { errorText: input.errorText }),
        nowMs,
        sessionId: ctx.sessionId,
        agent,
        ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
      });

      if (outcome.shadowTrace !== undefined) {
        recordImmuneTraceBestEffort(outcome.shadowTrace, resolveEffectiveDbPath(input));
        traces.push(outcome.shadowTrace);
      }

      let nextExcerpt: string | undefined;
      let nextStopSoftBlockedCount = state.stopSoftBlockedCount;
      if (input.isError) {
        if (
          outcome.nextState.consecutiveFailures > 0 ||
          (outcome.nextState.unchangedConsecutiveFailures ?? 0) > 0
        ) {
          nextExcerpt = clipLoopErrorExcerpt(input.errorText) ?? state.lastLoopErrorExcerpt;
        }
      } else {
        const effectiveToolName =
          typeof input.toolName === 'string' && input.toolName.trim().length > 0
            ? input.toolName
            : 'bash';
        if (classifyAction(effectiveToolName, { command }) === 'verify') {
          nextStopSoftBlockedCount = 0;
        }
      }

      writeShadowStateAtomicSync(ctx.statePath, {
        ...preserveChecklistFields(state),
        ...preserveStopGateFields(state),
        updatedAt: nowMs,
        loopState: outcome.nextState,
        mutatedFiles: state.mutatedFiles,
        verifyCommands: nextVerifyCommands,
        ...(nextStopSoftBlockedCount === undefined
          ? {}
          : { stopSoftBlockedCount: nextStopSoftBlockedCount }),
        ...(nextExcerpt === undefined ? {} : { lastLoopErrorExcerpt: nextExcerpt }),
      });
      return traces;
    }

    if (!input.isError && lowerTool.length > 0 && CHECKLIST_TOOL_NAMES.has(lowerTool)) {
      const { state } = readShadowStateSync(ctx.statePath, nowMs);
      const extracted = extractChecklistUpdateFromToolInput(
        lowerTool,
        input.toolInput,
        state.checklistLedger,
      );
      if (extracted !== undefined) {
        const turnIndex = state.checklistTurnIndex ?? 0;
        const nextLedger = applyChecklistUpdate({
          ...(state.checklistLedger === undefined ? {} : { prev: state.checklistLedger }),
          steps: extracted.steps,
          ...(extracted.stepIds === undefined ? {} : { stepIds: extracted.stepIds }),
          ...(extracted.deletedStepIds === undefined
            ? {}
            : { deletedStepIds: extracted.deletedStepIds }),
          turnIndex,
          nowMs,
          sourceTool: input.toolName,
          isAfterNewUserPrompt: state.sawPromptSinceChecklist === true,
        });
        writeShadowStateAtomicSync(ctx.statePath, {
          ...preserveStopGateFields(state),
          updatedAt: nowMs,
          ...(state.loopState === undefined ? {} : { loopState: state.loopState }),
          mutatedFiles: state.mutatedFiles,
          verifyCommands: state.verifyCommands,
          ...(state.stopSoftBlockedCount === undefined
            ? {}
            : { stopSoftBlockedCount: state.stopSoftBlockedCount }),
          ...(state.lastLoopErrorExcerpt === undefined
            ? {}
            : { lastLoopErrorExcerpt: state.lastLoopErrorExcerpt }),
          checklistLedger: nextLedger,
          checklistTurnIndex: turnIndex,
          sawPromptSinceChecklist: false,
        });
      }
      return traces;
    }

    if (!input.isError && lowerTool.length > 0 && isFileMutationToolName(lowerTool)) {
      const mutated = extractMutatedFilesFromToolInput(
        input.toolName,
        input.toolInput,
        ctx.rawCwd.length > 0 ? ctx.rawCwd : ctx.canonicalCwd || undefined,
      );
      const { state } = readShadowStateSync(ctx.statePath, nowMs);
      const nextMutatedFiles =
        mutated.length > 0
          ? dedupBoundedStrings(
              state.mutatedFiles,
              mutated.map((entry) => entry.path),
              MAX_MUTATED_FILES,
            )
          : state.mutatedFiles;
      const mutationOutcome = recordShadowLoopOutcome({
        ...(state.loopState === undefined ? {} : { state: state.loopState }),
        kind: 'file_mutated',
        nowMs,
        sessionId: ctx.sessionId,
        agent,
        ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
      });
      writeShadowStateAtomicSync(ctx.statePath, {
        ...preserveChecklistFields(state),
        ...preserveStopGateFields(state),
        updatedAt: nowMs,
        loopState: mutationOutcome.nextState,
        mutatedFiles: nextMutatedFiles,
        verifyCommands: state.verifyCommands,
        ...(state.stopSoftBlockedCount === undefined
          ? {}
          : { stopSoftBlockedCount: state.stopSoftBlockedCount }),
        ...(state.lastLoopErrorExcerpt === undefined
          ? {}
          : { lastLoopErrorExcerpt: state.lastLoopErrorExcerpt }),
      });
    }

    return traces;
  } catch {
    return [];
  }
}

/**
 * UserPromptSubmit 轻量钩子：推进清单账本 Turn 计数与新提示标记（<1ms、严格 fail-open）。
 */
export function recordImmuneShadowUserPromptHook(input: {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
}): void {
  try {
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const { existsOnDisk, state } = readShadowStateSync(ctx.statePath, nowMs);
    if (!existsOnDisk && state.checklistLedger === undefined) {
      return;
    }
    const nextTurnIndex = (state.checklistTurnIndex ?? 0) + 1;
    writeShadowStateAtomicSync(ctx.statePath, {
      ...state,
      updatedAt: nowMs,
      checklistTurnIndex: nextTurnIndex,
      sawPromptSinceChecklist: true,
    });
  } catch {
    /* fail-open */
  }
}

/**
 * Daemon <-> Hook 共享高水位清单账本同步（单调合并、保留人工豁免，原子写盘）。
 */
export function syncChecklistLedgerToGuardStateSync(input: {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly ledger: ChecklistLedgerState;
  readonly turnIndex?: number;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
}): ChecklistLedgerState | undefined {
  try {
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const { state } = readShadowStateSync(ctx.statePath, nowMs);
    const merged = mergeChecklistLedgers(state.checklistLedger, input.ledger);
    if (merged === undefined) {
      return undefined;
    }
    const nextTurnIndex =
      input.turnIndex !== undefined
        ? Math.max(state.checklistTurnIndex ?? 0, input.turnIndex)
        : state.checklistTurnIndex;
    writeShadowStateAtomicSync(ctx.statePath, {
      ...state,
      updatedAt: Math.max(state.updatedAt, nowMs),
      checklistLedger: merged,
      ...(nextTurnIndex === undefined ? {} : { checklistTurnIndex: nextTurnIndex }),
    });
    return merged;
  } catch {
    return input.ledger;
  }
}

export function readChecklistLedgerFromGuardStateSync(input: {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
}): ChecklistLedgerState | undefined {
  try {
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const { state } = readShadowStateSync(ctx.statePath, nowMs);
    return state.checklistLedger;
  } catch {
    return undefined;
  }
}

export function waiveChecklistInGuardStateSync(input: {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly fallbackLedger?: ChecklistLedgerState;
  readonly itemIds?: readonly string[];
  readonly waiveAll?: boolean;
  readonly note?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardStateDir?: string;
}): ChecklistLedgerState | undefined {
  try {
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const { state } = readShadowStateSync(ctx.statePath, nowMs);
    const baseLedger = mergeChecklistLedgers(state.checklistLedger, input.fallbackLedger);
    if (baseLedger === undefined) {
      return undefined;
    }
    const waived = applyChecklistWaive(baseLedger, {
      ...(input.itemIds === undefined ? {} : { itemIds: input.itemIds }),
      ...(input.waiveAll === undefined ? {} : { waiveAll: input.waiveAll }),
      ...(input.note === undefined ? {} : { note: input.note }),
      nowMs,
    });
    writeShadowStateAtomicSync(ctx.statePath, {
      ...state,
      updatedAt: Math.max(state.updatedAt, nowMs),
      checklistLedger: waived,
    });
    return waived;
  } catch {
    return input.fallbackLedger;
  }
}

function formatChecklistSoftBlockDecision(
  trace: ImmuneTraceRecord,
  ledger: ChecklistLedgerState,
  currentTurnIndex: number | undefined,
): ImmuneSoftBlockDecision {
  const audit = buildChecklistCompletionAudit(ledger, {
    ...(currentTurnIndex === undefined ? {} : { currentTurnIndex }),
    traceId: trace.traceId,
  });
  const feedbackPrompt =
    audit !== undefined
      ? buildChecklistStopFeedbackPrompt(audit)
      : `[Vigil 清单完备性闸门 · shadow_checklist_incomplete] ${trace.evidence.summary}。请先补齐未结案清单项或明确说明原因。`;
  return {
    ruleId: 'shadow_checklist_incomplete',
    action: 'stop_block',
    reason: audit?.summary ?? trace.evidence.summary,
    feedbackPrompt,
    traceId: trace.traceId,
    requiresSafetyCheckpoint: false,
  };
}

/**
 * Stop 钩子免疫核验（多规则协同 + 死锁免疫）：
 * - 独立评估 `shadow_unverified_stop`、`shadow_checklist_incomplete`、`shadow_evidence_tamper` 与 `shadow_code_redline_stop`；
 * - 安全网：
 *   1. `isUserAborted === true` 时永远放行；
 *   2. 累计总打回次数硬上限 `MAX_COMBINED_STOP_BLOCKS_PER_WAVE = 2`；
 *   3. 按违规指纹 hash 去重，完全相同的问题绝不重复打回第 2 次。
 */
export function runImmuneShadowStopHook(
  input: ImmuneShadowStopHookInput,
): ImmuneShadowStopHookResult {
  try {
    const agent = typeof input.agent === 'string' && input.agent.trim().length > 0 ? input.agent.trim() : 'unknown';
    const nowMs = resolveNowMs(input.nowMs);
    const ctx = resolveSessionContext(input);
    const modes = readImmuneRuleModesSync({
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
      ...(input.guardConfigPath === undefined ? {} : { guardConfigPath: input.guardConfigPath }),
    });
    const codeRedlineMode =
      (modes as { readonly shadow_code_redline_stop?: string }).shadow_code_redline_stop ===
      'soft_block'
        ? 'soft_block'
        : 'shadow';
    const { existsOnDisk, state } = readShadowStateSync(ctx.statePath, nowMs);

    const persistState = (next: {
      readonly mutatedFiles: readonly string[];
      readonly verifyCommands: readonly string[];
      readonly stopSoftBlockedCount: number;
      readonly stopBlockedFingerprints?: readonly string[];
      readonly shadowReportedFingerprints?: readonly string[];
      readonly pendingStopEvidenceTampers?: readonly PendingStopViolation[];
      readonly pendingStopCodeRedlines?: readonly PendingStopViolation[];
      readonly checklistLedger?: ChecklistLedgerState;
    }): void => {
      if (
        existsOnDisk ||
        state.mutatedFiles.length > 0 ||
        state.verifyCommands.length > 0 ||
        state.loopState !== undefined ||
        (state.stopSoftBlockedCount ?? 0) > 0 ||
        (state.stopBlockedFingerprints?.length ?? 0) > 0 ||
        (state.shadowReportedFingerprints?.length ?? 0) > 0 ||
        (state.pendingStopEvidenceTampers?.length ?? 0) > 0 ||
        (state.pendingStopCodeRedlines?.length ?? 0) > 0 ||
        next.checklistLedger !== undefined ||
        state.checklistLedger !== undefined
      ) {
        const nextShadowReported =
          next.shadowReportedFingerprints ?? state.shadowReportedFingerprints;
        writeShadowStateAtomicSync(ctx.statePath, {
          updatedAt: nowMs,
          ...(state.loopState === undefined ? {} : { loopState: state.loopState }),
          mutatedFiles: next.mutatedFiles,
          verifyCommands: next.verifyCommands,
          stopSoftBlockedCount: next.stopSoftBlockedCount,
          ...(next.stopBlockedFingerprints !== undefined &&
          next.stopBlockedFingerprints.length > 0
            ? { stopBlockedFingerprints: next.stopBlockedFingerprints.slice(-MAX_STOP_BLOCKED_FINGERPRINTS) }
            : {}),
          ...(nextShadowReported !== undefined && nextShadowReported.length > 0
            ? { shadowReportedFingerprints: nextShadowReported.slice(-MAX_STOP_BLOCKED_FINGERPRINTS) }
            : {}),
          ...(next.pendingStopEvidenceTampers !== undefined &&
          next.pendingStopEvidenceTampers.length > 0
            ? { pendingStopEvidenceTampers: next.pendingStopEvidenceTampers }
            : {}),
          ...(next.pendingStopCodeRedlines !== undefined &&
          next.pendingStopCodeRedlines.length > 0
            ? { pendingStopCodeRedlines: next.pendingStopCodeRedlines }
            : {}),
          ...(state.lastLoopErrorExcerpt === undefined
            ? {}
            : { lastLoopErrorExcerpt: state.lastLoopErrorExcerpt }),
          ...(next.checklistLedger === undefined ? {} : { checklistLedger: next.checklistLedger }),
          ...(state.checklistTurnIndex === undefined
            ? {}
            : { checklistTurnIndex: state.checklistTurnIndex }),
          ...(state.sawPromptSinceChecklist === undefined
            ? {}
            : { sawPromptSinceChecklist: state.sawPromptSinceChecklist }),
        });
      }
    };

    const checklistLedger = state.checklistLedger;
    const retainedChecklistLedger =
      checklistLedger !== undefined && !isChecklistLedgerSettled(checklistLedger)
        ? checklistLedger
        : undefined;

    // Safety net 1: user manual abort -> ALWAYS allow, never block!
    if (input.isUserAborted === true) {
      persistState({
        mutatedFiles: [],
        verifyCommands: [],
        stopSoftBlockedCount: 0,
        ...(retainedChecklistLedger === undefined ? {} : { checklistLedger: retainedChecklistLedger }),
      });
      return null;
    }

    const unverifiedShadowTrace = evaluateShadowUnverifiedStop({
      sessionId: ctx.sessionId,
      agent,
      ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
      mutatedFiles: state.mutatedFiles,
      verifyCommands: state.verifyCommands,
      nowMs,
    });

    const checklistShadowTrace = evaluateShadowChecklistIncomplete({
      sessionId: ctx.sessionId,
      agent,
      ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
      ledger: checklistLedger,
      ...(state.checklistTurnIndex === undefined
        ? {}
        : { currentTurnIndex: state.checklistTurnIndex }),
      nowMs,
      maxAutoBlocksPerWave: MAX_CHECKLIST_STOP_BLOCKS_PER_WAVE,
    });

    const blockedFingerprints = new Set<string>(state.stopBlockedFingerprints ?? []);
    const pendingTampers = state.pendingStopEvidenceTampers ?? [];
    const pendingCodeRedlines = state.pendingStopCodeRedlines ?? [];

    const hasAnyCandidate =
      unverifiedShadowTrace !== null ||
      checklistShadowTrace !== null ||
      pendingTampers.length > 0 ||
      pendingCodeRedlines.length > 0;

    if (!hasAnyCandidate) {
      persistState({
        mutatedFiles: [],
        verifyCommands: [],
        stopSoftBlockedCount: 0,
        ...(retainedChecklistLedger === undefined ? {} : { checklistLedger: retainedChecklistLedger }),
      });
      return null;
    }

    const combinedBlockedCount = state.stopSoftBlockedCount ?? 0;
    const withinCombinedCap = combinedBlockedCount < MAX_COMBINED_STOP_BLOCKS_PER_WAVE;
    const newlyBlockedFingerprints: string[] = [];
    const activeSoftBlocks: ImmuneSoftBlockDecision[] = [];

    let activeUnverifiedTrace: ImmuneTraceRecord | null = null;
    let unverifiedSoftBlock: ImmuneSoftBlockDecision | undefined;
    if (unverifiedShadowTrace !== null) {
      const unverifiedFp = computeStopViolationFingerprint(
        'shadow_unverified_stop',
        String(unverifiedShadowTrace.evidence.metrics?.['uncoveredStacks'] ?? unverifiedShadowTrace.evidence.summary),
        unverifiedShadowTrace.evidence.affectedFiles,
      );
      if (
        modes.shadow_unverified_stop === 'soft_block' &&
        combinedBlockedCount === 0 &&
        withinCombinedCap &&
        !blockedFingerprints.has(unverifiedFp)
      ) {
        activeUnverifiedTrace = {
          ...unverifiedShadowTrace,
          category: 'immune_active',
          mode: 'soft_block',
        };
        recordImmuneTraceBestEffort(activeUnverifiedTrace, resolveEffectiveDbPath(input));
        unverifiedSoftBlock = formatUnverifiedStopSoftBlockDecision(activeUnverifiedTrace);
        newlyBlockedFingerprints.push(unverifiedFp);
        activeSoftBlocks.push(unverifiedSoftBlock);
      } else if (modes.shadow_unverified_stop === 'shadow') {
        activeUnverifiedTrace = unverifiedShadowTrace;
        recordImmuneTraceBestEffort(unverifiedShadowTrace, resolveEffectiveDbPath(input));
      }
    }

    let activeChecklistTrace: ImmuneTraceRecord | null = null;
    let checklistSoftBlock: ImmuneSoftBlockDecision | undefined;
    let nextChecklistLedger: ChecklistLedgerState | undefined = retainedChecklistLedger;
    if (checklistShadowTrace !== null && checklistLedger !== undefined) {
      const unresolvedHash = computeChecklistUnresolvedHash(checklistLedger);
      const checklistFp = computeStopViolationFingerprint(
        'shadow_checklist_incomplete',
        unresolvedHash,
      );
      const isZeroProgressRepeat =
        checklistLedger.lastBlockedUnresolvedHash !== undefined &&
        checklistLedger.lastBlockedUnresolvedHash === unresolvedHash;
      const canChecklistBlock =
        modes.shadow_checklist_incomplete === 'soft_block' &&
        checklistLedger.autoBlockCount < MAX_CHECKLIST_STOP_BLOCKS_PER_WAVE &&
        !isZeroProgressRepeat &&
        !blockedFingerprints.has(checklistFp) &&
        withinCombinedCap;

      if (canChecklistBlock) {
        activeChecklistTrace = {
          ...checklistShadowTrace,
          category: 'immune_active',
          mode: 'soft_block',
        };
        recordImmuneTraceBestEffort(activeChecklistTrace, resolveEffectiveDbPath(input));
        nextChecklistLedger = {
          ...checklistLedger,
          autoBlockCount: checklistLedger.autoBlockCount + 1,
          lastBlockedUnresolvedHash: unresolvedHash,
          updatedAt: nowMs,
        };
        checklistSoftBlock = formatChecklistSoftBlockDecision(
          activeChecklistTrace,
          nextChecklistLedger,
          state.checklistTurnIndex,
        );
        newlyBlockedFingerprints.push(checklistFp);
        activeSoftBlocks.push(checklistSoftBlock);
      } else if (modes.shadow_checklist_incomplete === 'shadow') {
        activeChecklistTrace = checklistShadowTrace;
        recordImmuneTraceBestEffort(checklistShadowTrace, resolveEffectiveDbPath(input));
      }
    }

    let activeTamperTrace: ImmuneTraceRecord | null = null;
    const unblockedTampers = pendingTampers.filter((v) => !blockedFingerprints.has(v.fingerprint));
    if (unblockedTampers.length > 0 && modes.shadow_evidence_tamper === 'soft_block' && withinCombinedCap) {
      const first = unblockedTampers[0]!;
      activeTamperTrace = {
        traceId: first.traceId,
        timestamp: nowMs,
        sessionId: ctx.sessionId,
        agent,
        ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
        ruleId: 'shadow_evidence_tamper',
        category: 'immune_active',
        mode: 'soft_block',
        evidence: {
          citedFactIds: [],
          summary: first.summary,
          ...(first.affectedFiles !== undefined ? { affectedFiles: first.affectedFiles } : {}),
        },
        counterfactual: { status: 'pending' },
        userFeedback: 'none',
      };
      recordImmuneTraceBestEffort(activeTamperTrace, resolveEffectiveDbPath(input));
      const tamperDecision = formatEvidenceTamperStopSoftBlockDecision(unblockedTampers);
      activeSoftBlocks.push(tamperDecision);
      for (const v of unblockedTampers) {
        newlyBlockedFingerprints.push(v.fingerprint);
      }
    }

    let activeCodeRedlineTrace: ImmuneTraceRecord | null = null;
    const shadowReportedFingerprints = new Set<string>(state.shadowReportedFingerprints ?? []);
    const newlyShadowReportedFingerprints: string[] = [];
    const unblockedRedlines = pendingCodeRedlines.filter((v) =>
      codeRedlineMode === 'soft_block'
        ? !blockedFingerprints.has(v.fingerprint)
        : !shadowReportedFingerprints.has(v.fingerprint),
    );
    if (unblockedRedlines.length > 0 && withinCombinedCap) {
      const first = unblockedRedlines[0]!;
      activeCodeRedlineTrace = {
        traceId: first.traceId,
        timestamp: nowMs,
        sessionId: ctx.sessionId,
        agent,
        ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
        ruleId: 'shadow_code_redline_stop',
        category: codeRedlineMode === 'soft_block' ? 'immune_active' : 'immune_shadow',
        mode: codeRedlineMode === 'soft_block' ? 'soft_block' : 'shadow',
        evidence: {
          citedFactIds: [],
          summary: first.summary,
          ...(first.affectedFiles !== undefined ? { affectedFiles: first.affectedFiles } : {}),
        },
        counterfactual: { status: 'pending' },
        userFeedback: 'none',
      };
      recordImmuneTraceBestEffort(activeCodeRedlineTrace, resolveEffectiveDbPath(input));
      if (codeRedlineMode === 'soft_block') {
        const redlineDecision = formatCodeRedlineStopSoftBlockDecision(unblockedRedlines);
        activeSoftBlocks.push(redlineDecision);
        for (const v of unblockedRedlines) {
          newlyBlockedFingerprints.push(v.fingerprint);
        }
      } else {
        for (const v of unblockedRedlines) {
          newlyShadowReportedFingerprints.push(v.fingerprint);
        }
      }
    }

    const mergedShadowReportedFingerprints =
      newlyShadowReportedFingerprints.length > 0
        ? [...new Set([...shadowReportedFingerprints, ...newlyShadowReportedFingerprints])].slice(
            -MAX_STOP_BLOCKED_FINGERPRINTS,
          )
        : state.shadowReportedFingerprints;

    const primaryActiveTrace =
      activeChecklistTrace ??
      activeUnverifiedTrace ??
      activeCodeRedlineTrace ??
      activeTamperTrace;

    if (activeSoftBlocks.length > 0 && primaryActiveTrace !== null) {
      const mergedFingerprints = [
        ...new Set([...(state.stopBlockedFingerprints ?? []), ...newlyBlockedFingerprints]),
      ].slice(-MAX_STOP_BLOCKED_FINGERPRINTS);
      const keepMutations = unverifiedSoftBlock !== undefined;
      persistState({
        mutatedFiles: keepMutations ? state.mutatedFiles : [],
        verifyCommands: keepMutations ? state.verifyCommands : [],
        stopSoftBlockedCount: combinedBlockedCount + 1,
        stopBlockedFingerprints: mergedFingerprints,
        ...(mergedShadowReportedFingerprints === undefined
          ? {}
          : { shadowReportedFingerprints: mergedShadowReportedFingerprints }),
        pendingStopEvidenceTampers: pendingTampers,
        pendingStopCodeRedlines: pendingCodeRedlines,
        ...(nextChecklistLedger === undefined ? {} : { checklistLedger: nextChecklistLedger }),
      });

      if (activeSoftBlocks.length === 1) {
        return { ...primaryActiveTrace, softBlock: activeSoftBlocks[0]! };
      }
      const mergedDecision: ImmuneSoftBlockDecision = {
        ruleId: activeSoftBlocks[0]!.ruleId,
        action: 'stop_block',
        reason: activeSoftBlocks.map((b) => b.reason).join('；'),
        feedbackPrompt: activeSoftBlocks
          .map((b, idx) => (idx === 0 ? b.feedbackPrompt : `同时：${b.feedbackPrompt}`))
          .join('\n\n'),
        traceId: activeSoftBlocks[0]!.traceId,
        requiresSafetyCheckpoint: false,
      };
      return { ...primaryActiveTrace, softBlock: mergedDecision };
    }

    // No softBlock (shadow mode, duplicate fingerprint, or hit combined cap): clear wave state
    persistState({
      mutatedFiles: [],
      verifyCommands: [],
      stopSoftBlockedCount: 0,
      ...(mergedShadowReportedFingerprints === undefined
        ? {}
        : { shadowReportedFingerprints: mergedShadowReportedFingerprints }),
      ...(nextChecklistLedger === undefined ? {} : { checklistLedger: nextChecklistLedger }),
    });
    return activeChecklistTrace ?? activeUnverifiedTrace ?? activeCodeRedlineTrace;
  } catch {
    return null;
  }
}
