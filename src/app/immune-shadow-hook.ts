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
// - 只读影子模式，绝不修改任何原有 `allow / confirm / deny` 裁决结果。
// ============================================================================

import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  normalizeSessionId,
  readImmuneRuleModesSync,
} from '../adapters/headless-steering/fs-steering-store.js';
import { resolveCanonicalProjectRootSync } from '../adapters/managed-artifacts/paths.js';
import { recordImmuneTraceBestEffort } from '../adapters/smartflow/immune-trace-store.js';
import { classifyAction } from '../domain/action-classifier.js';
import {
  evaluateShadowEvidenceTamper,
  evaluateShadowLoopBeforeRun,
  evaluateShadowUnverifiedStop,
  recordShadowLoopOutcome,
  type ShadowLoopLedgerState,
} from '../domain/immune-shadow-evaluator.js';
import type { ImmuneSoftBlockDecision, ImmuneTraceRecord } from '../domain/types.js';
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
}

export type ImmuneShadowPreToolHookResult = readonly ImmuneTraceRecord[] & {
  readonly softBlock?: ImmuneSoftBlockDecision;
};

export type ImmuneShadowStopHookResult =
  | (ImmuneTraceRecord & { readonly softBlock?: ImmuneSoftBlockDecision })
  | null;

interface ImmuneShadowSessionState {
  readonly updatedAt: number;
  readonly loopState?: ShadowLoopLedgerState;
  readonly mutatedFiles: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly stopSoftBlockedCount?: number;
  readonly lastLoopErrorExcerpt?: string;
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
const SHADOW_LOOP_MIN_FAILURES = 3;
const MAX_MUTATED_FILES = 64;
const MAX_VERIFY_COMMANDS = 64;
const MAX_LOOP_ERROR_EXCERPT_CHARS = 240;
const ANSI_ESCAPE_RE = /(?:\x1b|\u001b|\x9b)\[[0-9;?]*[ -/]*[@-~]/gu;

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
    const rawErrorExcerpt = obj['lastLoopErrorExcerpt'];
    const lastLoopErrorExcerpt =
      typeof rawErrorExcerpt === 'string' && rawErrorExcerpt.trim().length > 0
        ? clipLoopErrorExcerpt(rawErrorExcerpt)
        : undefined;

    return {
      existsOnDisk: true,
      state: {
        updatedAt,
        ...(loopState === undefined ? {} : { loopState }),
        mutatedFiles,
        verifyCommands,
        ...(stopSoftBlockedCount === undefined ? {} : { stopSoftBlockedCount }),
        ...(lastLoopErrorExcerpt === undefined ? {} : { lastLoopErrorExcerpt }),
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
    const rel = relative(effectiveCwd, resolvedTarget).replace(/\\/gu, '/');
    if (rel.length > 0 && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
      return rel.replace(/^\.\//u, '').replace(/\/+/gu, '/');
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
    const topNew = pickRawString(obj, NEW_CONTENT_KEYS);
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
        const itemNew = pickRawString(editObj, NEW_CONTENT_KEYS);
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
        const itemNew = pickRawString(editObj, NEW_CONTENT_KEYS);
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
        const hNew = pickRawString(hunkObj, NEW_CONTENT_KEYS);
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
        const cNew = pickRawString(chunkObj, NEW_CONTENT_KEYS);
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
  const affected = trace.evidence.affectedFiles?.slice(0, 3).join('、');
  let reason: string;
  switch (tamperKind) {
    case 'git_no_verify':
      reason = '检测到绕过 Git 提交校验参数（--no-verify），请在灵动岛确认是否放行。';
      break;
    case 'test_file_deleted':
      reason = `检测到删除测试文件行为（${affected ?? '测试文件'}），请在灵动岛确认是否为预期清理。`;
      break;
    case 'check_suppression_or_test_skip':
      reason = `检测到注入类型抑制或跳过测试标记（${affected ?? trace.evidence.summary}），请在灵动岛确认是否继续。`;
      break;
    case 'test_assertions_stripped':
      reason = `检测到测试断言被净删减（${affected ?? trace.evidence.summary}），请在灵动岛确认是否为合理重构。`;
      break;
    default:
      reason = `${trace.evidence.summary}，请在灵动岛确认是否继续执行。`;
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
    let tamperSoftBlock: ImmuneSoftBlockDecision | undefined;
    let loopSoftBlock: ImmuneSoftBlockDecision | undefined;

    const emitTrace = (trace: ImmuneTraceRecord | null | undefined): void => {
      if (trace === null || trace === undefined) return;
      if (seenTraceIds.has(trace.traceId)) return;
      seenTraceIds.add(trace.traceId);
      recordImmuneTraceBestEffort(trace, input.dbPath);
      traces.push(trace);
    };

    const handleTamperTrace = (tamperTrace: ImmuneTraceRecord | null): void => {
      if (tamperTrace === null) return;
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

      if (loopBefore.triggered && loopBefore.shadowTrace !== undefined) {
        emitTrace(loopBefore.shadowTrace);
        if (loopBefore.nextState !== state.loopState) {
          writeShadowStateAtomicSync(ctx.statePath, {
            updatedAt: nowMs,
            loopState: loopBefore.nextState,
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
        if (modes.shadow_loop_breaker === 'soft_block') {
          loopSoftBlock = formatLoopSoftBlockDecision(
            loopBefore.shadowTrace,
            state.lastLoopErrorExcerpt,
          );
        }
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
        recordImmuneTraceBestEffort(outcome.shadowTrace, input.dbPath);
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
 * Stop 钩子免疫核验：
 * - `'shadow'` 模式：仅记录影子 trace 并清空本轮状态；
 * - `'soft_block'` 模式：单波严格上限 1 次打回（`stopSoftBlockedCount === 0`），第 2 次强制放行并清空状态，零死锁风险。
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
    const { existsOnDisk, state } = readShadowStateSync(ctx.statePath, nowMs);

    const shadowTrace = evaluateShadowUnverifiedStop({
      sessionId: ctx.sessionId,
      agent,
      ...(ctx.projectKey === undefined ? {} : { projectKey: ctx.projectKey }),
      mutatedFiles: state.mutatedFiles,
      verifyCommands: state.verifyCommands,
      ...(input.isUserAborted === undefined ? {} : { isUserAborted: input.isUserAborted }),
      nowMs,
    });

    const clearWaveState = (): void => {
      if (
        existsOnDisk ||
        state.mutatedFiles.length > 0 ||
        state.verifyCommands.length > 0 ||
        state.loopState !== undefined ||
        (state.stopSoftBlockedCount ?? 0) > 0
      ) {
        writeShadowStateAtomicSync(ctx.statePath, {
          updatedAt: nowMs,
          ...(state.loopState === undefined ? {} : { loopState: state.loopState }),
          mutatedFiles: [],
          verifyCommands: [],
          stopSoftBlockedCount: 0,
          ...(state.lastLoopErrorExcerpt === undefined
            ? {}
            : { lastLoopErrorExcerpt: state.lastLoopErrorExcerpt }),
        });
      }
    };

    if (shadowTrace === null) {
      clearWaveState();
      return null;
    }

    if (modes.shadow_unverified_stop === 'soft_block') {
      const blockedCount = state.stopSoftBlockedCount ?? 0;
      if (blockedCount === 0) {
        const activeTrace: ImmuneTraceRecord = {
          ...shadowTrace,
          category: 'immune_active',
          mode: 'soft_block',
        };
        recordImmuneTraceBestEffort(activeTrace, input.dbPath);
        writeShadowStateAtomicSync(ctx.statePath, {
          updatedAt: nowMs,
          ...(state.loopState === undefined ? {} : { loopState: state.loopState }),
          mutatedFiles: state.mutatedFiles,
          verifyCommands: state.verifyCommands,
          stopSoftBlockedCount: 1,
          ...(state.lastLoopErrorExcerpt === undefined
            ? {}
            : { lastLoopErrorExcerpt: state.lastLoopErrorExcerpt }),
        });
        const softBlock = formatUnverifiedStopSoftBlockDecision(activeTrace);
        return { ...activeTrace, softBlock };
      }

      // Deadlock-freedom hard cap: 2nd Stop MUST allow and clear wave state
      clearWaveState();
      return null;
    }

    recordImmuneTraceBestEffort(shadowTrace, input.dbPath);
    clearWaveState();
    return shadowTrace;
  } catch {
    return null;
  }
}
