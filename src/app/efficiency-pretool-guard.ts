// ============================================================================
// Efficiency PreToolUse Physical Guard (<3ms, Synchronous, Fail-Open)
//
// 将纯领域防浪费内核（`src/domain/efficiency-guard.ts`）物理接入各工具运行时 Hook：
// 1. 常驻 Watch / 流式 `logs -f` / 裸交互式 REPL 挂死拦截（`efficiency_interactive_hang`）；
// 2. 失控全量搜索（目标目录含重目录的递归 grep / find）与整份大文件 cat（`efficiency_runaway_search`）；
// （注：重复通读大文件已正式退场；连续报错重试止损已统一收口至 `shadow_loop_breaker` 免疫状态机）
//
// 约束：
// - 全程同步 <3ms、严格 fail-open（任何异常直接放行）；
// - VITEST 未传隔离配置时通过 `fs-steering-store` 默认关闭，保证既有单测零回归。
// ============================================================================

import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

import {
  HEAVY_DIR_NAMES,
  analyzeInteractiveHangCommand,
  analyzeRunawayShellCommand,
  extractUnboundedCatTarget,
} from '../domain/efficiency-guard.js';
import {
  isPreventInteractiveHangEnabledSync,
  isPreventRunawayCommandEnabledSync,
} from '../adapters/headless-steering/fs-steering-store.js';
import { recordPolicyHitBestEffort } from '../adapters/smartflow/policy-hit-recorder.js';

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
  /** @deprecated 「重复通读大文件」护栏已正式退场，保留字段仅用于向后兼容既有调用方类型。 */
  readonly preventRepeatLargeReadEnabled?: boolean;
  readonly preventRunawayCommandEnabled?: boolean;
  readonly preventInteractiveHangEnabled?: boolean;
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

const ALLOW_RESULT: EfficiencyPreToolGuardResult = Object.freeze({
  decision: 'allow',
});

const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'file_read',
  'cat_file',
]);

export const EFFICIENCY_SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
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

function isBackgroundToolInput(toolInput: unknown): boolean {
  const obj = asPlainObject(toolInput);
  if (obj === undefined) return false;
  return (
    obj['IsDaemon'] === true ||
    obj['isDaemon'] === true ||
    obj['run_in_background'] === true ||
    obj['background'] === true
  );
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

function detectHasLargeDirs(cwd: string | undefined): boolean {
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (cleanCwd.length === 0) {
    return true;
  }
  try {
    return HEAVY_DIR_NAMES.some((dir) => existsSync(join(cleanCwd, dir)));
  } catch {
    return true;
  }
}

const HEAVY_DIR_NAME_SET: ReadonlySet<string> = new Set(HEAVY_DIR_NAMES);
const MAX_HEAVY_SCAN_DEPTH = 3;
const MAX_HEAVY_SCAN_DIRS = 60;

/**
 * 基于目标搜索根目录与工作目录（含前置 `cd subdir` 相对路径）做物理重目录存在性检测。
 * 使用有界 BFS（最深 3 层、最多 60 个目录，跳过非重目录的隐藏目录）以识别 monorepo 子包重目录
 * （如 `find packages` 下的 `packages/app/node_modules`）。
 * 目标路径不存在或非目录时返回 `false`，避免对干净子目录误报。
 */
export function detectHasHeavyDirInTarget(
  targetRoot: string,
  cwd: string | undefined,
  effectiveRelativeCwd?: string,
): boolean {
  try {
    const cleanTarget = targetRoot.trim();
    if (cleanTarget.length === 0) {
      return false;
    }
    const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
    const cleanRelCwd = typeof effectiveRelativeCwd === 'string' ? effectiveRelativeCwd.trim() : '';

    let baseDir: string | undefined;
    if (cleanRelCwd.length > 0 && isAbsolute(cleanRelCwd)) {
      baseDir = resolve(cleanRelCwd);
    } else if (cleanCwd.length > 0) {
      baseDir =
        cleanRelCwd.length > 0 ? resolve(cleanCwd, cleanRelCwd) : resolve(cleanCwd);
    }

    let resolvedTarget: string;
    if (isAbsolute(cleanTarget)) {
      resolvedTarget = resolve(cleanTarget);
    } else if (baseDir !== undefined) {
      resolvedTarget = resolve(baseDir, cleanTarget);
    } else {
      return false;
    }

    const stat = statSync(resolvedTarget);
    if (!stat.isDirectory()) {
      return false;
    }

    const queue: Array<{ readonly dir: string; readonly depth: number }> = [
      { dir: resolvedTarget, depth: 0 },
    ];
    let visited = 0;

    while (queue.length > 0 && visited < MAX_HEAVY_SCAN_DIRS) {
      const current = queue.shift()!;
      visited += 1;

      if (HEAVY_DIR_NAMES.some((dir) => existsSync(join(current.dir, dir)))) {
        return true;
      }
      if (current.depth >= MAX_HEAVY_SCAN_DEPTH) {
        continue;
      }

      let entries;
      try {
        entries = readdirSync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const name = entry.name;
        if (HEAVY_DIR_NAME_SET.has(name)) {
          return true;
        }
        if (name.startsWith('.')) {
          continue;
        }
        if (visited + queue.length < MAX_HEAVY_SCAN_DIRS) {
          queue.push({ dir: join(current.dir, name), depth: current.depth + 1 });
        }
      }
    }
    return false;
  } catch {
    return false;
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
 * - 常驻 Watch / 流式 logs -f / 裸交互式 REPL 挂死拦截；
 * - 失控全量搜索（目标根目录物理含重目录）/ 整份大文件 cat；
 * （重复通读大文件已正式退场，读文件工具直接放行）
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

    // 读文件工具不再限制重复通读，直接放行
    if (READ_TOOL_NAMES.has(lowerTool)) {
      return ALLOW_RESULT;
    }

    if (!EFFICIENCY_SHELL_TOOL_NAMES.has(lowerTool)) {
      return ALLOW_RESULT;
    }

    const runawayCommandEnabled =
      input.preventRunawayCommandEnabled ??
      isPreventRunawayCommandEnabledSync(input.homeDir, input.guardConfigPath);
    const interactiveHangEnabled =
      input.preventInteractiveHangEnabled ??
      isPreventInteractiveHangEnabledSync(input.homeDir, input.guardConfigPath);

    if (!runawayCommandEnabled && !interactiveHangEnabled) {
      return ALLOW_RESULT;
    }

    const command = extractShellCommand(input.toolInput, input.commandOverride);
    if (command === undefined || command.length === 0) {
      return ALLOW_RESULT;
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
        ? input.nowMs
        : Date.now();
    const projectKey = projectKeyFromCwd(input.cwd);

    // 1) 防会话挂死：常驻 watch / 流式 logs -f / 裸交互式 REPL
    if (interactiveHangEnabled) {
      const isBackground = isBackgroundToolInput(input.toolInput);
      const hangFinding = analyzeInteractiveHangCommand(command, { isBackground });
      if (hangFinding !== undefined) {
        recordPolicyHitBestEffort(
          {
            agent: input.agent,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: hangFinding.ruleId,
            ruleKind: 'efficiency_guard',
            decision: 'deny',
            toolName: input.toolName,
            target: hangFinding.targetEncoded,
            timestamp: nowMs,
          },
          input.policyDbPath,
        );
        return {
          decision: 'deny',
          ruleId: hangFinding.ruleId,
          reason: hangFinding.reason,
          targetEncoded: hangFinding.targetEncoded,
        };
      }
    }

    // 2) 失控搜索 / 整份大文件 cat
    if (runawayCommandEnabled) {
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
        hasHeavyDirInTarget: (targetRoot, relCwd) =>
          detectHasHeavyDirInTarget(targetRoot, input.cwd, relCwd),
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
    }

    return ALLOW_RESULT;
  } catch {
    return ALLOW_RESULT;
  }
}

/**
 * @deprecated 连续报错重试止损已统一收口至 `shadow_loop_breaker`，此函数保留为向后兼容空实现。
 */
export function recordEfficiencyToolOutcomeSync(_input: EfficiencyToolOutcomeInput): void {
  // No-op: error loop tracking is unified into `shadow_loop_breaker`.
}
