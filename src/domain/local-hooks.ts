// ============================================================================
// Local Hook Inventory & Conflict Classification (Pure Domain — Zero Node I/O)
//
// 职责：
// - 定义全本机 Coding Agent Hook（含用户配置、插件 Hook、Pi 扩展）的统一只读快照与治理动作契约；
// - 纯确定性识别潜在冲突与风险（如挂在 Stop 阻断结束、与 Vigil 上下文提醒/执行前拦截重叠）；
// - 确定性排序与汇总统计，供 IPC / macOS 设置面板与 CLI 复用。
// ============================================================================

export type LocalHookAgentId =
  | 'antigravity'
  | 'claude-code'
  | 'codex'
  | 'workbuddy'
  | 'dsh'
  | 'copilot'
  | 'pi';

export type LocalHookOriginKind = 'vigil' | 'user_config' | 'plugin' | 'pi_extension';

export type LocalHookStatus = 'active' | 'muted';

export type LocalHookRiskLevel = 'none' | 'info' | 'warn' | 'high';

export type LocalHookConflictCode =
  | 'blocking_stop'
  | 'compact_overlap'
  | 'pre_tool_overlap'
  | 'dual_telemetry';

export interface LocalHookConflictInfo {
  readonly code: LocalHookConflictCode;
  readonly level: LocalHookRiskLevel;
  readonly label: string;
  readonly reason: string;
}

export interface LocalHookItem {
  readonly id: string;
  readonly name: string;
  readonly agentType: LocalHookAgentId;
  readonly originKind: LocalHookOriginKind;
  readonly pluginName?: string;
  readonly status: LocalHookStatus;
  readonly isVigil: boolean;
  readonly events: readonly string[];
  readonly matchers: readonly string[];
  readonly commandPreview: string;
  readonly scriptPath?: string;
  readonly configPath: string;
  readonly displayConfigPath: string;
  readonly entryCount: number;
  readonly riskLevel: LocalHookRiskLevel;
  readonly conflicts: readonly LocalHookConflictInfo[];
  readonly mutedAt?: number;
  readonly canMute: boolean;
  readonly canUninstall: boolean;
  readonly note?: string;
}

export interface LocalHooksSummary {
  readonly totalCount: number;
  readonly externalCount: number;
  readonly vigilCount: number;
  readonly mutedCount: number;
  readonly conflictCount: number;
  readonly blockingStopCount: number;
}

export interface LocalHooksSnapshot {
  readonly scannedAt: number;
  readonly summary: LocalHooksSummary;
  readonly items: readonly LocalHookItem[];
}

export type LocalHookMutationAction = 'mute' | 'restore' | 'uninstall';

export interface LocalHookMutationResult {
  readonly ok: boolean;
  readonly action: LocalHookMutationAction;
  readonly hookId: string;
  readonly message: string;
  readonly snapshot: LocalHooksSnapshot;
}

const COMPACT_OVERLAP_RE =
  /(?:compact|context[-_]?remind|billion[-_]?context|token[-_]?guard|context[-_]?policy|memory[-_]?rehydrat|400k)/iu;

const KNOWN_READONLY_TELEMETRY_OR_MEMORY_RE =
  /(?:herdr|loongsuite|catpaw-pilot|agent-state|thedotmack|claude-mem|telemetry|beacon|pulse)/iu;

const MEMORY_PLUGIN_RE = /(?:thedotmack|claude-mem)/iu;

const KNOWN_CONTEXT_ENRICH_PRETOOL_RE = /(?:gitnexus)/iu;

const EXPLICIT_STOP_BLOCKER_RE =
  /(?:block|ralph|gate|guard|enforce|verify|check|lint|deny|prevent|loop)/iu;

function buildReadonlyTelemetryConflict(haystack: string): LocalHookConflictInfo {
  const isMemoryPlugin = MEMORY_PLUGIN_RE.test(haystack);
  return {
    code: 'dual_telemetry',
    level: 'info',
    label: isMemoryPlugin ? '记忆 / 监听插件' : '第三方监听',
    reason:
      '只读遥测或记忆落盘类 Hook，通常可与 Vigil 安全共存，不会阻断会话结束；若不需要可随时屏蔽。',
  };
}

const RISK_RANK: Readonly<Record<LocalHookRiskLevel, number>> = {
  high: 0,
  warn: 1,
  info: 2,
  none: 3,
};

function normalizeEventLower(event: string): string {
  return event.trim().toLowerCase();
}

export function highestRiskLevel(conflicts: readonly LocalHookConflictInfo[]): LocalHookRiskLevel {
  let best: LocalHookRiskLevel = 'none';
  for (const conflict of conflicts) {
    if (RISK_RANK[conflict.level] < RISK_RANK[best]) {
      best = conflict.level;
    }
  }
  return best;
}

/**
 * 纯确定性冲突/风险评估：
 * - Vigil 自身 Hook 不标记冲突；
 * - 已知只读遥测 / 记忆落盘 Hook（非压缩重叠、非 PreToolUse/PermissionRequest）优先标为 `info`；
 * - 其余外部 Hook 挂载 `Stop` 时，命中显式阻断词标为 `high`（可能阻断结束），否则标为 `warn`（挂载结束钩子）；
 * - 外部 Hook 涉及上下文压缩/提醒且挂在 `PreInvocation` / `Stop` / `PreCompact` / `UserPromptSubmit` / `pi_extension` 时标为 `warn`；
 * - 外部 Hook 挂载 `PreToolUse` / `PermissionRequest` 时，已知上下文增强类（如 gitnexus）标为 `info`，其余标为 `warn`。
 */
export function classifyLocalHookConflicts(input: {
  readonly isVigil: boolean;
  readonly status: LocalHookStatus;
  readonly name: string;
  readonly pluginName?: string;
  readonly commandPreview: string;
  readonly scriptPath?: string;
  readonly events: readonly string[];
}): {
  readonly riskLevel: LocalHookRiskLevel;
  readonly conflicts: readonly LocalHookConflictInfo[];
} {
  if (input.isVigil) {
    return { riskLevel: 'none', conflicts: [] };
  }

  const normalizedEvents = new Set(input.events.map(normalizeEventLower));
  const haystack = [
    input.name,
    input.pluginName ?? '',
    input.commandPreview,
    input.scriptPath ?? '',
  ]
    .join(' ')
    .trim();

  const touchesContextLifecycle =
    normalizedEvents.has('preinvocation') ||
    normalizedEvents.has('stop') ||
    normalizedEvents.has('precompact') ||
    normalizedEvents.has('userpromptsubmit') ||
    normalizedEvents.has('pi_extension');

  const isCompactOverlap =
    COMPACT_OVERLAP_RE.test(haystack) && (touchesContextLifecycle || normalizedEvents.size === 0);

  // Priority 1 — Known read-only telemetry / memory hooks
  if (
    KNOWN_READONLY_TELEMETRY_OR_MEMORY_RE.test(haystack) &&
    !isCompactOverlap &&
    !normalizedEvents.has('pretooluse') &&
    !normalizedEvents.has('permissionrequest')
  ) {
    return {
      riskLevel: 'info',
      conflicts: [buildReadonlyTelemetryConflict(haystack)],
    };
  }

  const conflicts: LocalHookConflictInfo[] = [];

  // Priority 2 — External Stop hooks (non-whitelisted)
  if (normalizedEvents.has('stop')) {
    const isExplicitBlocker = EXPLICIT_STOP_BLOCKER_RE.test(haystack);
    conflicts.push({
      code: 'blocking_stop',
      level: isExplicitBlocker ? 'high' : 'warn',
      label: isExplicitBlocker ? '可能阻断结束' : '挂载结束钩子',
      reason:
        '挂载在 Stop 生命周期，若返回 block 或 continue: false 会阻止会话正常结束并触发额外续跑（如 Stop hook blocked termination）。',
    });
  }

  // Priority 3 — Context compact / reminder overlap
  if (isCompactOverlap) {
    conflicts.push({
      code: 'compact_overlap',
      level: 'warn',
      label: '压缩提醒重叠',
      reason: '与 Vigil 上下文容量提醒 / 压缩机制功能重叠，可能向对话重复注入系统提示或强推压缩。',
    });
  }

  // Priority 4 — PreToolUse / PermissionRequest overlap
  if (normalizedEvents.has('pretooluse') || normalizedEvents.has('permissionrequest')) {
    if (KNOWN_CONTEXT_ENRICH_PRETOOL_RE.test(haystack) && !isCompactOverlap) {
      conflicts.push({
        code: 'pre_tool_overlap',
        level: 'info',
        label: '上下文增强',
        reason: '在工具执行前补充上下文信息，通常与 Vigil 互补共存；若感知明显变慢可按需屏蔽。',
      });
    } else {
      conflicts.push({
        code: 'pre_tool_overlap',
        level: 'warn',
        label: '拦截链路叠加',
        reason: '与 Vigil 同挂在工具执行前（PreToolUse / PermissionRequest），串行触发可能增加延迟或产生叠加拦截。',
      });
    }
  }

  // Fallback — Known telemetry/memory hooks that did not trigger higher-priority rules
  if (conflicts.length === 0 && KNOWN_READONLY_TELEMETRY_OR_MEMORY_RE.test(haystack)) {
    conflicts.push(buildReadonlyTelemetryConflict(haystack));
  }

  return {
    riskLevel: highestRiskLevel(conflicts),
    conflicts,
  };
}

export function buildLocalHooksSnapshot(
  items: readonly LocalHookItem[],
  scannedAt: number,
): LocalHooksSnapshot {
  const sorted = [...items].sort((a, b) => {
    // 1. External hooks before Vigil's own hooks
    if (a.isVigil !== b.isVigil) return a.isVigil ? 1 : -1;
    // 2. Active hooks before muted hooks
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    // 3. Higher risk first
    const riskDiff = RISK_RANK[a.riskLevel] - RISK_RANK[b.riskLevel];
    if (riskDiff !== 0) return riskDiff;
    // 4. Deterministic agent + name tie-break
    const agentDiff = a.agentType.localeCompare(b.agentType);
    if (agentDiff !== 0) return agentDiff;
    return a.name.localeCompare(b.name);
  });

  let externalCount = 0;
  let vigilCount = 0;
  let mutedCount = 0;
  let conflictCount = 0;
  let blockingStopCount = 0;

  for (const item of sorted) {
    if (item.isVigil) {
      vigilCount += 1;
    } else {
      externalCount += 1;
    }
    if (item.status === 'muted') {
      mutedCount += 1;
    }
    if (!item.isVigil && item.status === 'active') {
      if (item.riskLevel === 'high' || item.riskLevel === 'warn') {
        conflictCount += 1;
      }
      if (item.conflicts.some((c) => c.code === 'blocking_stop')) {
        blockingStopCount += 1;
      }
    }
  }

  return {
    scannedAt,
    summary: {
      totalCount: sorted.length,
      externalCount,
      vigilCount,
      mutedCount,
      conflictCount,
      blockingStopCount,
    },
    items: sorted,
  };
}
