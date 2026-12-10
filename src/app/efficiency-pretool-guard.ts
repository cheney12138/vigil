// ============================================================================
// Efficiency PreToolUse Physical Guard (<3ms, Synchronous, Fail-Open)
//
// 将纯领域防浪费内核（`src/domain/efficiency-guard.ts`）物理接入各工具运行时 Hook：
// 1. 重复通读大文件拦截（带 60s 逃生舱 & 文件修改自动失效）；
// 2. 失控全量搜索（未排除大目录的递归 grep / 全目录 find / 整份大文件 cat）；
// 3. 连续相同报错死循环刹车（未改代码连续失败 2 次后拦停第 3 次并复位逃生舱）。
//
// 约束：
// - 全程同步 <3ms、原子写盘（tmp + rename）、严格 fail-open（任何异常直接放行）；
// - VITEST 未传隔离配置时通过 `fs-steering-store` 默认关闭，保证既有单测零回归。
// ============================================================================

import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  analyzeRunawayShellCommand,
  evaluateErrorLoopBeforeRun,
  evaluateRepeatLargeReadLedger,
  extractUnboundedCatTarget,
  recordErrorLoopOutcome,
  type ErrorLoopLedgerState,
  type LargeReadLedgerEntry,
} from '../domain/efficiency-guard.js';
import {
  isPreventRepeatLargeReadEnabledSync,
  isPreventRunawayCommandEnabledSync,
  normalizeSessionId,
} from '../adapters/headless-steering/fs-steering-store.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';
import { isFileMutationToolName } from './policy-pretool-guard.js';

export interface EfficiencyPreToolGuardInput {
  readonly agent: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly commandOverride?: string;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly policyDbPath?: string;
  readonly preventRepeatLargeReadEnabled?: boolean;
  readonly preventRunawayCommandEnabled?: boolean;
}

export interface EfficiencyPreToolGuardResult {
  readonly decision: 'allow' | 'deny';
  readonly ruleId?: string;
  readonly reason?: string;
  readonly targetEncoded?: string;
}

export interface EfficiencyToolOutcomeInput {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName: string;
  readonly toolInput?: unknown;
  readonly commandOverride?: string;
  readonly isError: boolean;
  readonly nowMs?: number;
  readonly homeDir?: string;
  readonly guardConfigPath?: string;
  readonly guardStateDir?: string;
  readonly preventRunawayCommandEnabled?: boolean;
}

interface GuardStateLedger {
  readonly updatedAt: number;
  readonly largeReads: readonly LargeReadLedgerEntry[];
  readonly errorLoop?: ErrorLoopLedgerState;
}

const ALLOW_RESULT: EfficiencyPreToolGuardResult = Object.freeze({
  decision: 'allow',
});

const LEDGER_TTL_MS = 4 * 60 * 60 * 1000;
const LARGE_DIR_NAMES: readonly string[] = ['.git', 'node_modules', '.build', 'dist'];

const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'file_read',
  'cat_file',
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

const SLICE_READ_KEYS: readonly string[] = [
  'StartLine',
  'EndLine',
  'start_line',
  'end_line',
  'startLine',
  'endLine',
  'offset',
  'limit',
  'ByteOffset',
  'byte_offset',
  'lines',
  'line_range',
  'view_range',
];

const READ_PATH_KEYS: readonly string[] = [
  'file_path',
  'path',
  'Path',
  'AbsolutePath',
  'target_file',
  'TargetFile',
  'filePath',
  'file',
];

const COMMAND_KEYS: readonly string[] = [
  'command',
  'cmd',
  'CommandLine',
  'commandLine',
  'command_line',
  'script',
  'shell_command',
];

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

function hasNonEmptySliceField(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

/**
 * 判断读取入参是否带行号/字节偏移/范围片段；只要存在任一有效片段参数即放行。
 */
export function isSlicedRead(toolInput: unknown): boolean {
  const obj = asPlainObject(toolInput);
  if (obj === undefined) return false;
  return SLICE_READ_KEYS.some((key) => hasNonEmptySliceField(obj[key]));
}

function resolveGuardStateFilePath(
  sessionId: string,
  homeDir?: string,
  guardStateDir?: string,
): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 20);
  const baseDir =
    typeof guardStateDir === 'string' && guardStateDir.trim().length > 0
      ? guardStateDir.trim()
      : join(homeDir ?? homedir(), '.agentpulse', 'guard-state');
  return join(baseDir, `${digest}.json`);
}

function isValidLargeReadEntry(value: unknown): value is LargeReadLedgerEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['filePath'] === 'string' &&
    typeof candidate['mtimeMs'] === 'number' &&
    Number.isFinite(candidate['mtimeMs']) &&
    typeof candidate['sizeBytes'] === 'number' &&
    Number.isFinite(candidate['sizeBytes']) &&
    typeof candidate['readAt'] === 'number' &&
    Number.isFinite(candidate['readAt'])
  );
}

function isValidErrorLoopState(value: unknown): value is ErrorLoopLedgerState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['consecutiveFailures'] === 'number' &&
    Number.isFinite(candidate['consecutiveFailures'])
  );
}

function readGuardStateLedgerSync(filePath: string, nowMs: number): GuardStateLedger {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { updatedAt: nowMs, largeReads: [] };
    }
    const obj = parsed as Record<string, unknown>;
    const updatedAt = obj['updatedAt'];
    if (
      typeof updatedAt !== 'number' ||
      !Number.isFinite(updatedAt) ||
      nowMs - updatedAt > LEDGER_TTL_MS
    ) {
      return { updatedAt: nowMs, largeReads: [] };
    }
    const largeReads = Array.isArray(obj['largeReads'])
      ? obj['largeReads'].filter(isValidLargeReadEntry)
      : [];
    const errorLoop = isValidErrorLoopState(obj['errorLoop']) ? obj['errorLoop'] : undefined;
    return {
      updatedAt,
      largeReads,
      ...(errorLoop === undefined ? {} : { errorLoop }),
    };
  } catch {
    return { updatedAt: nowMs, largeReads: [] };
  }
}

function writeGuardStateLedgerAtomicSync(filePath: string, ledger: GuardStateLedger): void {
  const dir = dirname(filePath);
  let tmpPath: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
    writeFileSync(tmpPath, JSON.stringify(ledger), 'utf8');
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

function resolveTargetPath(rawPath: string, cwd: string | undefined): string {
  const trimmed = rawPath.trim();
  if (isAbsolute(trimmed)) {
    return resolve(trimmed);
  }
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length > 0) {
    return resolve(cleanCwd, trimmed);
  }
  return resolve(trimmed);
}

function canonicalizeExistingFilePath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    return absPath;
  }
}

function detectHasLargeDirs(cwd: string | undefined): boolean {
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length === 0) {
    return true;
  }
  try {
    return LARGE_DIR_NAMES.some((dir) => existsSync(join(cleanCwd, dir)));
  } catch {
    return true;
  }
}

function extractShellCommand(toolInput: unknown, commandOverride?: string): string | undefined {
  if (typeof commandOverride === 'string' && commandOverride.trim().length > 0) {
    return commandOverride.trim();
  }
  const obj = asPlainObject(toolInput);
  return pickNonEmptyString(obj, COMMAND_KEYS);
}

function projectKeyFromCwd(cwd: string | undefined): string | undefined {
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length === 0) return undefined;
  const base = basename(cleanCwd);
  return base.length > 0 ? base : undefined;
}

/**
 * 在工具执行前评估防浪费护栏：
 * - 重复通读大文件拦截；
 * - 失控全量搜索 / 整份大文件 cat；
 * - 连续相同报错死循环刹车；
 * - 写/改文件时自动清零错误循环计数。
 *
 * 严格 fail-open：任何内部异常一律放行，绝不阻断宿主 Hook。
 */
export function evaluateEfficiencyPreToolGuard(
  input: EfficiencyPreToolGuardInput,
): EfficiencyPreToolGuardResult {
  try {
    const lowerTool = input.toolName.trim().toLowerCase();
    if (lowerTool.length === 0) {
      return ALLOW_RESULT;
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
        ? input.nowMs
        : Date.now();
    const validSessionId = normalizeSessionId(input.sessionId);

    const repeatLargeReadEnabled =
      input.preventRepeatLargeReadEnabled ??
      isPreventRepeatLargeReadEnabledSync(input.homeDir, input.guardConfigPath);
    const runawayCommandEnabled =
      input.preventRunawayCommandEnabled ??
      isPreventRunawayCommandEnabledSync(input.homeDir, input.guardConfigPath);

    if (!repeatLargeReadEnabled && !runawayCommandEnabled) {
      return ALLOW_RESULT;
    }

    // 1) 写/改文件工具：任一防浪费开关开启且存在有效会话时，清零错误循环计数并放行
    if (isFileMutationToolName(lowerTool)) {
      if (validSessionId !== undefined) {
        const ledgerPath = resolveGuardStateFilePath(
          validSessionId,
          input.homeDir,
          input.guardStateDir,
        );
        const ledger = readGuardStateLedgerSync(ledgerPath, nowMs);
        const nextErrorLoop = recordErrorLoopOutcome({
          state: ledger.errorLoop,
          kind: 'file_mutation',
          nowMs,
        });
        writeGuardStateLedgerAtomicSync(ledgerPath, {
          updatedAt: nowMs,
          largeReads: ledger.largeReads,
          errorLoop: nextErrorLoop,
        });
      }
      return ALLOW_RESULT;
    }

    const projectKey = projectKeyFromCwd(input.cwd);

    // 2) 读取工具：仅当开启开关、存在有效会话、非切片读且目标文件存在时检查重复大文件通读
    if (READ_TOOL_NAMES.has(lowerTool)) {
      if (!repeatLargeReadEnabled || validSessionId === undefined) {
        return ALLOW_RESULT;
      }
      if (isSlicedRead(input.toolInput)) {
        return ALLOW_RESULT;
      }
      const obj = asPlainObject(input.toolInput);
      const rawPath = pickNonEmptyString(obj, READ_PATH_KEYS);
      if (rawPath === undefined) {
        return ALLOW_RESULT;
      }

      const absPath = resolveTargetPath(rawPath, input.cwd);
      let stat;
      try {
        stat = statSync(absPath);
      } catch {
        return ALLOW_RESULT;
      }
      if (!stat.isFile()) {
        return ALLOW_RESULT;
      }

      const canonicalPath = canonicalizeExistingFilePath(absPath);
      const ledgerPath = resolveGuardStateFilePath(
        validSessionId,
        input.homeDir,
        input.guardStateDir,
      );
      const ledger = readGuardStateLedgerSync(ledgerPath, nowMs);
      const decision = evaluateRepeatLargeReadLedger({
        entries: ledger.largeReads,
        filePath: canonicalPath,
        displayName: rawPath,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
        isSlicedRead: false,
        nowMs,
      });

      writeGuardStateLedgerAtomicSync(ledgerPath, {
        updatedAt: nowMs,
        largeReads: decision.nextEntries,
        ...(ledger.errorLoop === undefined ? {} : { errorLoop: ledger.errorLoop }),
      });

      if (decision.decision === 'deny') {
        recordPolicyHitBestEffort(
          {
            agent: input.agent,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: decision.ruleId ?? 'efficiency_repeat_large_read',
            ruleKind: 'efficiency_guard',
            decision: 'deny',
            toolName: input.toolName,
            ...(decision.targetEncoded === undefined ? {} : { target: decision.targetEncoded }),
            timestamp: nowMs,
          },
          input.policyDbPath,
        );
        return {
          decision: 'deny',
          ...(decision.ruleId === undefined ? {} : { ruleId: decision.ruleId }),
          ...(decision.reason === undefined ? {} : { reason: decision.reason }),
          ...(decision.targetEncoded === undefined
            ? {}
            : { targetEncoded: decision.targetEncoded }),
        };
      }
      return ALLOW_RESULT;
    }

    // 3) Shell 工具：检查失控搜索/大文件 cat + 重复报错死循环刹车
    if (SHELL_TOOL_NAMES.has(lowerTool)) {
      if (!runawayCommandEnabled) {
        return ALLOW_RESULT;
      }
      const command = extractShellCommand(input.toolInput, input.commandOverride);
      if (command === undefined || command.length === 0) {
        return ALLOW_RESULT;
      }

      let targetFileSizeBytes: number | undefined;
      const catTarget = extractUnboundedCatTarget(command);
      if (catTarget !== undefined) {
        try {
          const catAbsPath = resolveTargetPath(catTarget, input.cwd);
          const stat = statSync(catAbsPath);
          if (stat.isFile()) {
            targetFileSizeBytes = stat.size;
          }
        } catch {
          /* ignore missing/unreadable cat target */
        }
      }

      const hasLargeDirs = detectHasLargeDirs(input.cwd);
      const finding = analyzeRunawayShellCommand(command, {
        hasLargeDirs,
        ...(targetFileSizeBytes === undefined ? {} : { targetFileSizeBytes }),
      });
      if (finding !== undefined) {
        recordPolicyHitBestEffort(
          {
            agent: input.agent,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: finding.ruleId,
            ruleKind: 'efficiency_guard',
            decision: 'deny',
            toolName: input.toolName,
            target: finding.targetEncoded,
            timestamp: nowMs,
          },
          input.policyDbPath,
        );
        return {
          decision: 'deny',
          ruleId: finding.ruleId,
          reason: finding.reason,
          targetEncoded: finding.targetEncoded,
        };
      }

      if (validSessionId !== undefined) {
        const ledgerPath = resolveGuardStateFilePath(
          validSessionId,
          input.homeDir,
          input.guardStateDir,
        );
        const ledger = readGuardStateLedgerSync(ledgerPath, nowMs);
        const loopDecision = evaluateErrorLoopBeforeRun({
          state: ledger.errorLoop,
          command,
          nowMs,
        });
        if (loopDecision.decision === 'deny') {
          writeGuardStateLedgerAtomicSync(ledgerPath, {
            updatedAt: nowMs,
            largeReads: ledger.largeReads,
            errorLoop: loopDecision.nextState,
          });
          recordPolicyHitBestEffort(
            {
              agent: input.agent,
              ...(projectKey === undefined ? {} : { projectKey }),
              ruleId: loopDecision.ruleId ?? 'efficiency_error_loop_brake',
              ruleKind: 'efficiency_guard',
              decision: 'deny',
              toolName: input.toolName,
              ...(loopDecision.targetEncoded === undefined
                ? {}
                : { target: loopDecision.targetEncoded }),
              timestamp: nowMs,
            },
            input.policyDbPath,
          );
          return {
            decision: 'deny',
            ...(loopDecision.ruleId === undefined ? {} : { ruleId: loopDecision.ruleId }),
            ...(loopDecision.reason === undefined ? {} : { reason: loopDecision.reason }),
            ...(loopDecision.targetEncoded === undefined
              ? {}
              : { targetEncoded: loopDecision.targetEncoded }),
          };
        }
      }
    }

    return ALLOW_RESULT;
  } catch {
    return ALLOW_RESULT;
  }
}

/**
 * 在 PostToolUse / PostToolUseFailure 记录命令结果或文件改动状态（严格 fail-open）。
 */
export function recordEfficiencyToolOutcomeSync(input: EfficiencyToolOutcomeInput): void {
  try {
    const runawayCommandEnabled =
      input.preventRunawayCommandEnabled ??
      isPreventRunawayCommandEnabledSync(input.homeDir, input.guardConfigPath);
    if (!runawayCommandEnabled) {
      return;
    }

    const validSessionId = normalizeSessionId(input.sessionId);
    if (validSessionId === undefined) {
      return;
    }

    const lowerTool = input.toolName.trim().toLowerCase();
    if (lowerTool.length === 0) {
      return;
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
        ? input.nowMs
        : Date.now();

    if (isFileMutationToolName(lowerTool) && !input.isError) {
      const ledgerPath = resolveGuardStateFilePath(
        validSessionId,
        input.homeDir,
        input.guardStateDir,
      );
      const ledger = readGuardStateLedgerSync(ledgerPath, nowMs);
      const nextErrorLoop = recordErrorLoopOutcome({
        state: ledger.errorLoop,
        kind: 'file_mutation',
        nowMs,
      });
      writeGuardStateLedgerAtomicSync(ledgerPath, {
        updatedAt: nowMs,
        largeReads: ledger.largeReads,
        errorLoop: nextErrorLoop,
      });
      return;
    }

    if (SHELL_TOOL_NAMES.has(lowerTool)) {
      const command = extractShellCommand(input.toolInput, input.commandOverride);
      if (command === undefined || command.length === 0) {
        return;
      }
      const ledgerPath = resolveGuardStateFilePath(
        validSessionId,
        input.homeDir,
        input.guardStateDir,
      );
      const ledger = readGuardStateLedgerSync(ledgerPath, nowMs);
      const nextErrorLoop = recordErrorLoopOutcome({
        state: ledger.errorLoop,
        kind: input.isError ? 'shell_error' : 'shell_success',
        command,
        nowMs,
      });
      writeGuardStateLedgerAtomicSync(ledgerPath, {
        updatedAt: nowMs,
        largeReads: ledger.largeReads,
        errorLoop: nextErrorLoop,
      });
    }
  } catch {
    // Fail-open: never block or throw inside PostToolUse / PostToolUseFailure
  }
}
