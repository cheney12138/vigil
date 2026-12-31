// ============================================================================
// Unix Domain Socket NDJSON 双向总线（IpcServerPort 的 Node 实现）
//
// 设计要点：
// - 服务端只做“行协议 + 路由”，领域逻辑全部通过 IpcServerHandlers 注入，
//   保持六边形架构依赖方向（adapters -> ports）。
// - 面向“短连接发完即关”（Pi 心跳扩展）与“长连接订阅”（SwiftUI 灵动岛 / CLI watch）
//   两种形态：短连接的任何写回失败都必须被吞掉，绝不冒泡成进程级异常。
// ============================================================================

import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';

import type {
  ArtifactUninstallMode,
  AssetCandidate,
  AssetDecisionAction,
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetDismissReason,
  AssetExportKind,
  AssetOverrideDraft,
  AssetWorkbenchSnapshot,
  AtomDetectorId,
  AutoCompactAuditSnapshot,
  AutoCompactCircuitReason,
  AutoCompactCircuitState,
  AutoCompactSkipReason,
  CacheKeepaliveAuditSnapshot,
  CompactionTriggerSource,
  ContextCompactPresetId,
  ContextPolicySnapshot,
  DistillPolicyConfig,
  DistillStrictness,
  GraduatableImmuneRuleId,
  ImmuneRuleModeMap,
  ImmuneUserFeedback,
  LegacyAssetAuditCode,
  LocalHookMutationAction,
  LocalHookMutationResult,
  LocalHooksSnapshot,
  ManagedArtifactCategory,
  PlanStepItem,
  PlanStepStatus,
  SessionHygieneAuditSnapshot,
} from '../../domain/types.js';
import {
  OTLP_TOOL_IDS,
  type OtlpToolControlAction,
  type OtlpToolId,
} from '../../ports/live.js';
import type {
  AgentSourceStatus,
  BeaconCompactionPayload,
  BeaconEvent,
  BeaconEventKind,
  BtwAskResponder,
  BtwEphemeralTurnDto,
  ClientFocusState,
  CommandSloConfigSnapshot,
  CommandSloSuppressMode,
  CommandStallSensitivity,
  ForegroundDeferralMode,
  HarnessPlaybookId,
  HygieneSnoozeMode,
  InteractionAction,
  InteractionRequest,
  InteractionResponse,
  IpcClientMessage,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveCorrectionKind,
  LlmConfigSaveRequest,
  LlmConfigTestRequest,
  LlmUsageAuditSnapshot,
  ManagedAgentSourceId,
  OtlpReceiverConfigPatch,
  OtlpReceiverStatus,
  PolicyRuleMutationResult,
  RemoteNotifyConfig,
  RetrospectiveItemDecisionAction,
  SourceControlAction,
  SourceControlOp,
  TerminalRoutingHint,
  UserPresenceState,
  WorktreeActionKind,
  WorktreeMergeStrategy,
} from '../../ports/index.js';

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const MAX_SUBSCRIBER_BUFFER_BYTES = 8 * 1024 * 1024;
const INTERACTION_KINDS: ReadonlySet<string> = new Set(['permission', 'question']);
const INTERACTION_ACTIONS: ReadonlySet<string> = new Set([
  'allow',
  'always_allow',
  'deny',
  'answer',
  'fallback_native',
]);
const ASSET_DECISION_ACTIONS: ReadonlySet<string> = new Set([
  'promote',
  'dismiss',
  'archive_covered',
]);
const POLICY_RULE_SCOPES: ReadonlySet<string> = new Set(['global', 'private_project']);
const POLICY_RULE_ACTIONS: ReadonlySet<string> = new Set(['deny', 'confirm', 'allow']);
const POLICY_RULE_SEVERITIES: ReadonlySet<string> = new Set(['red', 'amber']);
const LIVE_CORRECTION_KINDS: ReadonlySet<string> = new Set<LiveCorrectionKind>([
  'approval_deny',
  'approval_deny_rule',
  'wave_rollback',
  'manual_interrupt',
  'copy_steering',
  'cold_cache_handoff',
]);
const ASSET_DISMISS_REASONS: ReadonlySet<string> = new Set([
  'one_off',
  'too_broad',
  'low_value',
  'covered',
  'other',
]);
const LEGACY_AUDIT_CODES: ReadonlySet<string> = new Set<LegacyAssetAuditCode>([
  'overbroad_regex',
  'high_false_positive',
  'hardcoded_l2_script',
  'dormant_rule',
  'vague_rule',
]);
const ASSET_EXPORT_KINDS: ReadonlySet<string> = new Set([
  'l1_rule',
  'feature_brief',
  'l2_skill',
  'l3_hook',
]);
const ASSET_OVERRIDE_ORIGINS: ReadonlySet<string> = new Set([
  'ai_proposal',
  'ai_refined',
  'user_edited',
]);
const MANAGED_SOURCE_IDS: ReadonlySet<string> = new Set([
  'pi',
  'antigravity',
  'claude-code',
  'codex',
  'workbuddy',
  'dsh',
  'copilot',
]);
const BEACON_EVENT_KINDS: ReadonlySet<string> = new Set([
  'session_start',
  'user_prompt_submit',
  'tool_start',
  'tool_end',
  'plan_updated',
  'ui_prompt_start',
  'ui_prompt_end',
  'compact_start',
  'compact_end',
  'compact_skipped',
  'agent_settled',
  'session_end',
]);
const COMPACTION_TRIGGER_SOURCES: ReadonlySet<string> = new Set([
  'manual',
  'harness_native',
  'vigil_auto',
]);
const BEACON_COMPACTION_OUTCOMES: ReadonlySet<string> = new Set([
  'succeeded',
  'skipped',
  'failed',
  'circuit_broken',
]);
const AUTO_COMPACT_SKIP_REASONS: ReadonlySet<string> = new Set([
  'below_threshold',
  'insufficient_growth_since_last_compact',
  'turn_or_time_cooldown',
  'backoff_active',
  'circuit_broken_floor_saturated',
  'circuit_broken_repeated_failure',
  'unsafe_lifecycle_phase',
]);
const AUTO_COMPACT_CIRCUIT_STATES: ReadonlySet<string> = new Set([
  'armed',
  'cooldown',
  'backoff',
  'circuit_broken',
]);
const AUTO_COMPACT_CIRCUIT_REASONS: ReadonlySet<string> = new Set([
  'floor_saturated',
  'repeated_failure',
]);
const AUTO_COMPACT_AUDIT_MAX_ERROR_CHARS = 240;
const CONTEXT_COMPACT_PRESETS_SET: ReadonlySet<string> = new Set([
  'native_default',
  'compact',
  'balanced',
  'spacious',
]);
const PLAN_STEP_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
]);
const SOURCE_CONTROL_OPS: ReadonlySet<string> = new Set([
  'set_monitoring',
  'install_hook',
  'uninstall_hook',
  'dismiss_hook_drift',
  'remove_third_party_hook',
  'install_harness_pack',
  'uninstall_harness_pack',
  'set_harness_playbook',
  'promote_harness_pack_top',
]);
const HARNESS_PLAYBOOK_IDS: ReadonlySet<string> = new Set([
  'checklist-anchoring',
  'disjoint-parallel-subagents',
  'small-task-fast-path',
  'targeted-verify-first',
]);
const MANAGED_ARTIFACT_CATEGORIES: ReadonlySet<string> = new Set([
  'hook',
  'efficiency_fence',
  'handbook_skill',
  'handbook_rule',
  'policy_guard',
  'launch_agent',
  'legacy_rule',
  'context_policy',
]);
const ARTIFACT_UNINSTALL_MODES: ReadonlySet<string> = new Set([
  'external_only',
  'purge_local_data',
]);
const FOREGROUND_DEFERRAL_MODES: ReadonlySet<string> = new Set(['all', 'gui_only', 'off']);
const USER_PRESENCE_STATES: ReadonlySet<string> = new Set(['active', 'idle', 'away']);
const OTLP_TOOL_ID_SET: ReadonlySet<string> = new Set(OTLP_TOOL_IDS);
const LOCAL_HOOK_MUTATION_ACTIONS: ReadonlySet<string> = new Set(['mute', 'restore', 'uninstall']);
/** 探测“残留 socket 文件背后是否还有活着的 Daemon”的超时（毫秒）。 */
const SOCKET_PROBE_TIMEOUT_MS = 300;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';

/**
 * 默认 socket 路径：优先 AGENT_PULSE_SOCKET_PATH，其次按 uid 隔离的 /tmp 文件。
 * Windows 无路径化 Unix Socket，回落 named pipe。
 */
export function defaultSocketPath(): string {
  const fromEnv = process.env.AGENT_PULSE_SOCKET_PATH;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  // 单元测试进程未显式指定 socket 时必须隔离，严禁误连宿主机线上 Daemon 产生幽灵任务卡片。
  if (process.env.VITEST === 'true' || process.env.VITEST === '1') {
    if (process.platform === 'win32') {
      return `${WINDOWS_PIPE_PREFIX}agent-pulse-vitest-isolated-${process.pid}`;
    }
    return `/tmp/agent-pulse-vitest-isolated-${process.pid}.sock`;
  }
  if (process.platform === 'win32') {
    return `${WINDOWS_PIPE_PREFIX}agent-pulse`;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `/tmp/agent-pulse-${uid}.sock`;
}

export interface UnixSocketServerOptions {
  readonly socketPath?: string;
  /** 单行 NDJSON 上限，默认 1MB；超限直接断开该连接，保护服务端内存。 */
  readonly maxLineBytes?: number;
  readonly onWorkspaceDisplayConfig?: (config: {
    readonly idleRetentionMinutes?: number;
    readonly maxWorkspaces?: number;
    readonly pinnedWorkspaceIds?: readonly string[];
  }) => void;
  readonly onClearCompletedWorkspaces?: () => void;
  readonly onRuntimeGuardrailConfig?: (
    enabled: boolean,
    extra?: {
      readonly headlessGitGuardEnabled?: boolean;
      readonly skipRuntimeHintsUpdate?: boolean;
      readonly preventRepeatLargeReadEnabled?: boolean;
      readonly preventRunawayCommandEnabled?: boolean;
      readonly preventInteractiveHangEnabled?: boolean;
      readonly secretGuardEnabled?: boolean;
      readonly coldCacheAlertEnabled?: boolean;
      readonly cacheKeepaliveEnabled?: boolean;
      readonly cacheKeepaliveMaxPings?: number;
      readonly cacheKeepalivePauseOnBattery?: boolean;
      readonly cacheKeepaliveMinContextTokens?: number;
      readonly agyIslandQuestionReplyEnabled?: boolean;
      readonly steeringAutonomyMode?: 'observe' | 'assist' | 'autopilot';
      readonly immuneRuleModes?: Partial<ImmuneRuleModeMap> & {
        readonly shadow_code_redline_stop?: 'shadow' | 'soft_block';
      };
      readonly trustedProjects?: readonly string[];
      readonly dangerousCommandExcludeProjects?: readonly string[];
      readonly gitPushAndReleaseGuardEnabled?: boolean;
      readonly gitPushAndReleaseExcludeProjects?: readonly string[];
    },
  ) => void;
  readonly onDangerousCommandGuardConfig?: (enabled: boolean) => void;
}

interface ClientState {
  readonly socket: Socket;
  buffer: Buffer;
  subscribed: boolean;
  closed: boolean;
}

interface SocketFileIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

interface PendingInteractionRequester {
  readonly token: symbol;
  readonly state: ClientState;
}

function isWindowsPipePath(socketPath: string): boolean {
  return socketPath.startsWith(WINDOWS_PIPE_PREFIX);
}

/**
 * 探测 socket 文件后面是否真有 Daemon 在 listen。
 * 连接成功 => 有活着的实例；连接失败/超时 => 陈旧死文件。
 */
function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const probe = createConnection(socketPath);
    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.removeAllListeners();
      probe.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), SOCKET_PROBE_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });
}

function normalizeTerminalHint(raw: unknown): TerminalRoutingHint | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const termProgram = nonEmptyString(src.termProgram);
  const termBundleId = nonEmptyString(src.termBundleId);
  const tty = nonEmptyString(src.tty);
  const tmuxPane = nonEmptyString(src.tmuxPane);
  const tmuxClientTty = nonEmptyString(src.tmuxClientTty);
  const itermSessionId = nonEmptyString(src.itermSessionId);
  const weztermPane = nonEmptyString(src.weztermPane);
  const kittyWindowId = nonEmptyString(src.kittyWindowId);
  const zellijPaneId = nonEmptyString(src.zellijPaneId);
  const cmuxSurfaceId = nonEmptyString(src.cmuxSurfaceId);
  const hostPid = finiteNumber(src.hostPid);

  const hasAny =
    termProgram !== undefined ||
    termBundleId !== undefined ||
    tty !== undefined ||
    tmuxPane !== undefined ||
    tmuxClientTty !== undefined ||
    itermSessionId !== undefined ||
    weztermPane !== undefined ||
    kittyWindowId !== undefined ||
    zellijPaneId !== undefined ||
    cmuxSurfaceId !== undefined ||
    hostPid !== undefined;
  if (!hasAny) return undefined;
  return {
    ...(termProgram === undefined ? {} : { termProgram }),
    ...(termBundleId === undefined ? {} : { termBundleId }),
    ...(tty === undefined ? {} : { tty }),
    ...(tmuxPane === undefined ? {} : { tmuxPane }),
    ...(tmuxClientTty === undefined ? {} : { tmuxClientTty }),
    ...(itermSessionId === undefined ? {} : { itermSessionId }),
    ...(weztermPane === undefined ? {} : { weztermPane }),
    ...(kittyWindowId === undefined ? {} : { kittyWindowId }),
    ...(zellijPaneId === undefined ? {} : { zellijPaneId }),
    ...(cmuxSurfaceId === undefined ? {} : { cmuxSurfaceId }),
    ...(hostPid === undefined ? {} : { hostPid }),
  };
}

function normalizePlanStepStatus(raw: unknown): PlanStepStatus {
  if (typeof raw !== 'string') return 'pending';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'in_progress' || normalized === 'running') return 'in_progress';
  if (normalized === 'skipped') return 'skipped';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return PLAN_STEP_STATUSES.has(normalized) ? (normalized as PlanStepStatus) : 'pending';
}

function normalizePlanSteps(raw: unknown): readonly PlanStepItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: PlanStepItem[] = [];
  for (const item of raw) {
    if (steps.length >= 12) break;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawTitle =
      nonEmptyString(obj.title) ?? nonEmptyString(obj.content) ?? nonEmptyString(obj.step);
    if (rawTitle === undefined) continue;
    const collapsed = rawTitle.replace(/\s+/gu, ' ').trim();
    if (collapsed.length === 0) continue;
    const title = collapsed.length > 120 ? `${collapsed.slice(0, 119)}…` : collapsed;
    steps.push({
      title,
      status: normalizePlanStepStatus(obj.status),
    });
  }
  return steps.length > 0 ? steps : undefined;
}

function normalizeBeaconCompaction(raw: unknown): BeaconCompactionPayload | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.triggerSource !== 'string' ||
    !COMPACTION_TRIGGER_SOURCES.has(obj.triggerSource) ||
    typeof obj.outcome !== 'string' ||
    !BEACON_COMPACTION_OUTCOMES.has(obj.outcome)
  ) {
    return undefined;
  }
  const skipReason =
    typeof obj.skipReason === 'string' && AUTO_COMPACT_SKIP_REASONS.has(obj.skipReason)
      ? (obj.skipReason as AutoCompactSkipReason)
      : undefined;
  const nonNegIntOrNumber = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const tokensBefore = nonNegIntOrNumber(obj.tokensBefore);
  const tokensAfter = nonNegIntOrNumber(obj.tokensAfter);
  const thresholdTokens = nonNegIntOrNumber(obj.thresholdTokens);
  const durationMs = nonNegIntOrNumber(obj.durationMs);
  const timedOut = obj.timedOut === true ? true : undefined;
  const rawErrorMessage =
    typeof obj.errorMessage === 'string' ? obj.errorMessage.trim() : undefined;
  const errorMessage =
    rawErrorMessage !== undefined && rawErrorMessage.length > 0
      ? rawErrorMessage.slice(0, AUTO_COMPACT_AUDIT_MAX_ERROR_CHARS)
      : undefined;
  const circuitState =
    typeof obj.circuitState === 'string' && AUTO_COMPACT_CIRCUIT_STATES.has(obj.circuitState)
      ? (obj.circuitState as AutoCompactCircuitState)
      : undefined;
  const circuitReason =
    typeof obj.circuitReason === 'string' && AUTO_COMPACT_CIRCUIT_REASONS.has(obj.circuitReason)
      ? (obj.circuitReason as AutoCompactCircuitReason)
      : undefined;
  return {
    triggerSource: obj.triggerSource as CompactionTriggerSource,
    outcome: obj.outcome as BeaconCompactionPayload['outcome'],
    ...(skipReason === undefined ? {} : { skipReason }),
    ...(tokensBefore === undefined ? {} : { tokensBefore }),
    ...(tokensAfter === undefined ? {} : { tokensAfter }),
    ...(thresholdTokens === undefined ? {} : { thresholdTokens }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(timedOut === undefined ? {} : { timedOut }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
    ...(circuitState === undefined ? {} : { circuitState }),
    ...(circuitReason === undefined ? {} : { circuitReason }),
  };
}

/**
 * 服务端收到的 beacon 事件来自不可信客户端：做最小必要字段校验后补默认值，
 * 保证进入领域层（handlers.onBeacon）的对象形状稳定。
 */
function normalizeBeaconEvent(raw: unknown): BeaconEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const kind = candidate.kind;
  const sessionId = candidate.sessionId;
  if (typeof kind !== 'string' || !BEACON_EVENT_KINDS.has(kind)) return null;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  const rawTs = candidate.ts;
  const ts = typeof rawTs === 'number' && Number.isFinite(rawTs) ? rawTs : Date.now();
  const rawAgent = candidate.agentType;
  const agentType =
    typeof rawAgent === 'string' && rawAgent.length > 0 ? rawAgent : 'pi';
  const agentId = nonEmptyString(candidate.agentId);
  const terminal = normalizeTerminalHint(candidate.terminal);
  const planSteps = normalizePlanSteps(candidate.planSteps);
  const compaction = normalizeBeaconCompaction(candidate.compaction);
  const beaconVersion = finiteNumber(candidate.beaconVersion);
  const beaconFingerprint = nonEmptyString(candidate.beaconFingerprint)?.slice(0, 32);
  const sanitized: Record<string, unknown> = { ...candidate };
  delete sanitized.planSteps;
  delete sanitized.compaction;
  delete sanitized.beaconVersion;
  delete sanitized.beaconFingerprint;
  return {
    ...sanitized,
    kind: kind as BeaconEventKind,
    agentType,
    sessionId,
    ts,
    ...(agentId === undefined ? {} : { agentId }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(planSteps === undefined ? {} : { planSteps }),
    ...(compaction === undefined ? {} : { compaction }),
    ...(beaconVersion === undefined ? {} : { beaconVersion }),
    ...(beaconFingerprint === undefined ? {} : { beaconFingerprint }),
  } as BeaconEvent;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isImmuneUserFeedback(value: unknown): value is ImmuneUserFeedback {
  return (
    value === 'none' ||
    value === 'helpful' ||
    value === 'false_positive' ||
    value === 'snoozed'
  );
}

const DEFAULT_COMMAND_SLO_CONFIG: CommandSloConfigSnapshot = {
  sensitivity: 'strict_deadlock_only',
  overrides: [],
};

function isCommandSloSuppressMode(value: unknown): value is CommandSloSuppressMode {
  return (
    value === 'once' ||
    value === 'snooze_24h' ||
    value === 'whitelist_project' ||
    value === 'clear'
  );
}

function isCommandStallSensitivity(value: unknown): value is CommandStallSensitivity {
  return value === 'strict_deadlock_only' || value === 'balanced' || value === 'off';
}

function isHygieneSnoozeMode(value: unknown): value is HygieneSnoozeMode {
  return (
    value === 'session' ||
    value === 'false_positive' ||
    value === 'cooldown' ||
    value === 'clear'
  );
}

/** Readable project label from cwd（与服务端其它层保持同一口径的兜底）。 */
function projectNameOf(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/u, '');
  if (normalized.length === 0) return 'unknown';
  const index = normalized.lastIndexOf('/');
  const tail = index >= 0 ? normalized.slice(index + 1) : normalized;
  return tail.length === 0 ? normalized : tail;
}

function normalizeMatchedCommandSpans(
  raw: unknown,
): readonly { readonly start: number; readonly end: number }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const spans: { start: number; end: number }[] = [];
  for (const item of raw) {
    if (spans.length >= 64) break;
    if (!isPlainObject(item)) continue;
    const start = item.start;
    const end = item.end;
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start
    ) {
      continue;
    }
    spans.push({ start, end });
  }
  return spans.length > 0 ? spans : undefined;
}

function normalizePrePushInlineMutation(
  raw: unknown,
): { readonly matched: boolean; readonly kind: string; readonly summary: string } | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.matched !== 'boolean') return undefined;
  const kind = nonEmptyString(raw.kind);
  if (kind === undefined) return undefined;
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 300) : '';
  return {
    matched: raw.matched,
    kind: kind.slice(0, 80),
    summary,
  };
}

function normalizePolicyRuleSources(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const item of raw) {
    if (sources.length >= 16) break;
    const source = nonEmptyString(item);
    if (source === undefined || seen.has(source)) continue;
    seen.add(source);
    sources.push(source.slice(0, 64));
  }
  return sources.length > 0 ? sources : undefined;
}

/**
 * 交互请求来自不可信的 hook/extension 客户端：只做「必要字段」硬校验
 * （`requestId` / `kind` / `toolName`），其余字段补默认值，
 * 保证进入领域层（Daemon）的对象形状稳定，绝不因为缺字段抛异常。
 */
function normalizeInteractionRequest(raw: unknown): InteractionRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const requestId = nonEmptyString(candidate.requestId);
  if (requestId === undefined) return null;
  const kind = nonEmptyString(candidate.kind);
  if (kind === undefined || !INTERACTION_KINDS.has(kind)) return null;
  const toolName = nonEmptyString(candidate.toolName);
  if (toolName === undefined) return null;

  const cwd = nonEmptyString(candidate.cwd) ?? '';
  const createdAt = finiteNumber(candidate.createdAt) ?? Date.now();
  const rawExpiresAt = finiteNumber(candidate.expiresAt);
  const expiresAt = rawExpiresAt !== undefined && rawExpiresAt > 0 ? rawExpiresAt : 0;
  const toolUseId = nonEmptyString(candidate.toolUseId);
  const agentId = nonEmptyString(candidate.agentId);
  const terminal = normalizeTerminalHint(candidate.terminal);
  const matchedCommandSpans = normalizeMatchedCommandSpans(candidate.matchedCommandSpans);
  const prePushInlineMutation = normalizePrePushInlineMutation(candidate.prePushInlineMutation);
  const policyRuleSources = normalizePolicyRuleSources(candidate.policyRuleSources);
  const sanitized: Record<string, unknown> = { ...candidate };
  delete sanitized.matchedCommandSpans;
  delete sanitized.prePushInlineMutation;
  delete sanitized.policyRuleSources;
  return {
    ...sanitized,
    requestId,
    kind: kind as InteractionRequest['kind'],
    agentType: nonEmptyString(candidate.agentType) ?? 'unknown',
    sessionId: nonEmptyString(candidate.sessionId) ?? '',
    cwd,
    projectName: nonEmptyString(candidate.projectName) ?? projectNameOf(cwd),
    toolName,
    createdAt,
    expiresAt,
    ...(toolUseId === undefined ? {} : { toolUseId }),
    ...(agentId === undefined ? {} : { agentId }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(matchedCommandSpans === undefined ? {} : { matchedCommandSpans }),
    ...(prePushInlineMutation === undefined ? {} : { prePushInlineMutation }),
    ...(policyRuleSources === undefined ? {} : { policyRuleSources }),
  } as InteractionRequest;
}

/** 交互回执的最小校验：`requestId` 非空 + `action` 在允许集合内。 */
function normalizeInteractionResponse(raw: unknown): InteractionResponse | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const requestId = nonEmptyString(candidate.requestId);
  if (requestId === undefined) return null;
  const action = nonEmptyString(candidate.action);
  if (action === undefined || !INTERACTION_ACTIONS.has(action)) return null;
  const {
    diffFileCount: rawDiffFileCount,
    hasPrePushWarning: rawHasPrePushWarning,
    ...rest
  } = candidate;
  const diffFileCount =
    typeof rawDiffFileCount === 'number' &&
    Number.isFinite(rawDiffFileCount) &&
    rawDiffFileCount >= 0
      ? Math.trunc(rawDiffFileCount)
      : undefined;
  const hasPrePushWarning =
    typeof rawHasPrePushWarning === 'boolean' ? rawHasPrePushWarning : undefined;
  return {
    ...rest,
    requestId,
    action: action as InteractionAction,
    ...(diffFileCount === undefined ? {} : { diffFileCount }),
    ...(hasPrePushWarning === undefined ? {} : { hasPrePushWarning }),
  } as InteractionResponse;
}

function normalizeAssetOverrideDraft(raw: unknown): AssetOverrideDraft | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  if (typeof src.draftContent !== 'string' || src.draftContent.trim().length === 0) {
    return null;
  }
  let title: string | undefined;
  if (src.title !== undefined) {
    title = nonEmptyString(src.title);
    if (title === undefined) return null;
  }
  let exportKind: AssetExportKind | undefined;
  if (src.exportKind !== undefined) {
    const kind = nonEmptyString(src.exportKind);
    if (kind === undefined || !ASSET_EXPORT_KINDS.has(kind)) return null;
    exportKind = kind as AssetExportKind;
  }
  const origin = nonEmptyString(src.origin);
  if (origin === undefined || !ASSET_OVERRIDE_ORIGINS.has(origin)) {
    return null;
  }
  return {
    ...(title === undefined ? {} : { title }),
    draftContent: src.draftContent,
    ...(exportKind === undefined ? {} : { exportKind }),
    origin: origin as AssetOverrideDraft['origin'],
  };
}

/** 资产沉淀决策校验：`candidateId` 非空 + `action` / `dismissReason` / `overrideDraft` 合法。 */
function normalizeAssetDecisionRequest(raw: unknown): AssetDecisionRequest | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const candidateId = nonEmptyString(candidate.candidateId);
  if (candidateId === undefined) return null;
  const action = nonEmptyString(candidate.action);
  if (action === undefined || !ASSET_DECISION_ACTIONS.has(action)) return null;
  const targetOptionId = nonEmptyString(candidate.targetOptionId);

  let dismissReason: AssetDismissReason | undefined;
  if (candidate.dismissReason !== undefined) {
    const reason = nonEmptyString(candidate.dismissReason);
    if (reason === undefined || !ASSET_DISMISS_REASONS.has(reason)) return null;
    dismissReason = reason as AssetDismissReason;
  }

  let overrideDraft: AssetOverrideDraft | undefined;
  if (candidate.overrideDraft !== undefined) {
    const normalized = normalizeAssetOverrideDraft(candidate.overrideDraft);
    if (normalized === null) return null;
    overrideDraft = normalized;
  }

  return {
    candidateId,
    action: action as AssetDecisionAction,
    ...(targetOptionId === undefined ? {} : { targetOptionId }),
    ...(overrideDraft === undefined ? {} : { overrideDraft }),
    ...(dismissReason === undefined ? {} : { dismissReason }),
  };
}

/** 数据源运行时控制校验：`sourceId` 与 `op` 均须在白名单内，且 `enabled` / `playbookId` 合法。 */
function normalizeSourceControlAction(raw: unknown): SourceControlAction | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const sourceId = nonEmptyString(candidate.sourceId);
  if (sourceId === undefined || !MANAGED_SOURCE_IDS.has(sourceId)) return null;
  const op = nonEmptyString(candidate.op);
  if (op === undefined || !SOURCE_CONTROL_OPS.has(op)) return null;
  if (candidate.enabled !== undefined && typeof candidate.enabled !== 'boolean') {
    return null;
  }
  const playbookId = nonEmptyString(candidate.playbookId);
  if (candidate.playbookId !== undefined && (playbookId === undefined || !HARNESS_PLAYBOOK_IDS.has(playbookId))) {
    return null;
  }
  if (op === 'set_harness_playbook' && (playbookId === undefined || typeof candidate.enabled !== 'boolean')) {
    return null;
  }
  const hookName = nonEmptyString(candidate.hookName);
  if (candidate.hookName !== undefined && (hookName === undefined || hookName.length > 256)) {
    return null;
  }
  let hookCommands: readonly string[] | undefined;
  if (candidate.hookCommands !== undefined) {
    if (!Array.isArray(candidate.hookCommands) || candidate.hookCommands.length > 64) {
      return null;
    }
    const normalized: string[] = [];
    for (const item of candidate.hookCommands) {
      const cmd = nonEmptyString(item);
      if (cmd === undefined || cmd.length > 4096) {
        return null;
      }
      normalized.push(cmd);
    }
    hookCommands = normalized;
  }
  if (op === 'remove_third_party_hook' && hookName === undefined) {
    return null;
  }
  return {
    sourceId: sourceId as ManagedAgentSourceId,
    op: op as SourceControlOp,
    ...(typeof candidate.enabled === 'boolean' ? { enabled: candidate.enabled } : {}),
    ...(playbookId === undefined ? {} : { playbookId: playbookId as HarnessPlaybookId }),
    ...(hookName === undefined ? {} : { hookName }),
    ...(hookCommands === undefined ? {} : { hookCommands }),
  };
}

function normalizeClientFocusState(raw: unknown): ClientFocusState | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const frontmostBundleId = nonEmptyString(src.frontmostBundleId);
  const frontmostAppName = nonEmptyString(src.frontmostAppName);
  const frontmostPid = finiteNumber(src.frontmostPid);
  const rawMode = nonEmptyString(src.deferralMode);
  const deferralMode =
    rawMode !== undefined && FOREGROUND_DEFERRAL_MODES.has(rawMode)
      ? (rawMode as ForegroundDeferralMode)
      : undefined;
  const mounted = Array.isArray(src.mountedAntigravitySessionIds)
    ? src.mountedAntigravitySessionIds
        .map((item) => nonEmptyString(item))
        .filter((item): item is string => item !== undefined)
    : undefined;
  const isScreenLocked =
    typeof src.isScreenLocked === 'boolean' ? src.isScreenLocked : undefined;
  const isDisplaysAsleep =
    typeof src.isDisplaysAsleep === 'boolean' ? src.isDisplaysAsleep : undefined;
  const isScreensaverRunning =
    typeof src.isScreensaverRunning === 'boolean' ? src.isScreensaverRunning : undefined;
  const idleSeconds =
    typeof src.idleSeconds === 'number' && Number.isFinite(src.idleSeconds) && src.idleSeconds >= 0
      ? src.idleSeconds
      : undefined;
  const rawPresence = nonEmptyString(src.presenceState);
  const presenceState =
    rawPresence !== undefined && USER_PRESENCE_STATES.has(rawPresence)
      ? (rawPresence as UserPresenceState)
      : undefined;
  const updatedAt = finiteNumber(src.updatedAt) ?? Date.now();
  return {
    ...(frontmostBundleId === undefined ? {} : { frontmostBundleId }),
    ...(frontmostAppName === undefined ? {} : { frontmostAppName }),
    ...(frontmostPid === undefined ? {} : { frontmostPid }),
    ...(mounted === undefined ? {} : { mountedAntigravitySessionIds: mounted }),
    ...(deferralMode === undefined ? {} : { deferralMode }),
    ...(isScreenLocked === undefined ? {} : { isScreenLocked }),
    ...(isDisplaysAsleep === undefined ? {} : { isDisplaysAsleep }),
    ...(isScreensaverRunning === undefined ? {} : { isScreensaverRunning }),
    ...(idleSeconds === undefined ? {} : { idleSeconds }),
    ...(presenceState === undefined ? {} : { presenceState }),
    updatedAt,
  };
}

function normalizePinnedWorkspaceIds(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of raw) {
    const clean = nonEmptyString(entry);
    if (clean === undefined || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    ids.push(clean);
  }
  return ids;
}

function normalizeWorkspaceDisplayConfig(raw: unknown): {
  readonly idleRetentionMinutes?: number;
  readonly maxWorkspaces?: number;
  readonly pinnedWorkspaceIds?: readonly string[];
} {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const idleRetentionMinutes = finiteNumber(src.idleRetentionMinutes);
  const maxWorkspaces = finiteNumber(src.maxWorkspaces);
  const pinnedWorkspaceIds = normalizePinnedWorkspaceIds(src.pinnedWorkspaceIds);
  return {
    ...(idleRetentionMinutes === undefined ? {} : { idleRetentionMinutes }),
    ...(maxWorkspaces === undefined ? {} : { maxWorkspaces }),
    ...(pinnedWorkspaceIds === undefined ? {} : { pinnedWorkspaceIds }),
  };
}

function normalizeStringArray(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: string[] = [];
  for (const entry of raw) {
    const clean = nonEmptyString(entry);
    if (clean !== undefined) {
      items.push(clean);
    }
  }
  return items;
}

function normalizeFocusFilterUpdate(raw: unknown): {
  readonly focusMineOnly: boolean;
  readonly claimedKeys?: readonly string[];
  readonly identityAliases?: readonly string[];
} | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const src = raw as Record<string, unknown>;
  if (typeof src.focusMineOnly !== 'boolean') {
    return null;
  }
  const claimedKeys = normalizeStringArray(src.claimedKeys);
  const identityAliases = normalizeStringArray(src.identityAliases);
  return {
    focusMineOnly: src.focusMineOnly,
    ...(claimedKeys === undefined ? {} : { claimedKeys }),
    ...(identityAliases === undefined ? {} : { identityAliases }),
  };
}

function normalizeAttachments(raw: unknown, maxCount = 8): string[] {
  const attachments: string[] = [];
  if (!Array.isArray(raw)) {
    return attachments;
  }
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    attachments.push(trimmed);
    if (attachments.length >= maxCount) break;
  }
  return attachments;
}

export class UnixSocketServer implements IpcServerPort {
  readonly socketPath: string;

  private readonly maxLineBytes: number;
  private readonly onWorkspaceDisplayConfigOption:
    | ((config: {
        readonly idleRetentionMinutes?: number;
        readonly maxWorkspaces?: number;
        readonly pinnedWorkspaceIds?: readonly string[];
      }) => void)
    | undefined;
  private readonly onClearCompletedWorkspacesOption: (() => void) | undefined;
  private readonly onRuntimeGuardrailConfigOption:
    | ((
        enabled: boolean,
        extra?: {
          readonly headlessGitGuardEnabled?: boolean;
          readonly skipRuntimeHintsUpdate?: boolean;
          readonly preventRepeatLargeReadEnabled?: boolean;
          readonly preventRunawayCommandEnabled?: boolean;
          readonly preventInteractiveHangEnabled?: boolean;
          readonly secretGuardEnabled?: boolean;
          readonly coldCacheAlertEnabled?: boolean;
          readonly cacheKeepaliveEnabled?: boolean;
          readonly cacheKeepaliveMaxPings?: number;
          readonly cacheKeepalivePauseOnBattery?: boolean;
          readonly cacheKeepaliveMinContextTokens?: number;
          readonly agyIslandQuestionReplyEnabled?: boolean;
          readonly immuneRuleModes?: Partial<ImmuneRuleModeMap>;
          readonly trustedProjects?: readonly string[];
          readonly dangerousCommandExcludeProjects?: readonly string[];
          readonly gitPushAndReleaseGuardEnabled?: boolean;
          readonly gitPushAndReleaseExcludeProjects?: readonly string[];
        },
      ) => void)
    | undefined;
  private readonly onDangerousCommandGuardConfigOption: ((enabled: boolean) => void) | undefined;
  private readonly clients = new Set<ClientState>();
  /** requestId → 发起该交互请求的连接与唯一令牌（等待期间断开或被覆盖时精确清理）。 */
  private readonly interactionRequesters = new Map<string, PendingInteractionRequester>();
  private server: Server | null = null;
  private handlers: IpcServerHandlers | null = null;
  private started = false;
  private starting = false;
  private stopping = false;
  private listeningSocketIdentity: SocketFileIdentity | undefined;

  constructor(options?: UnixSocketServerOptions) {
    this.socketPath = options?.socketPath ?? defaultSocketPath();
    const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxLineBytes = maxLineBytes > 0 ? maxLineBytes : DEFAULT_MAX_LINE_BYTES;
    this.onWorkspaceDisplayConfigOption = options?.onWorkspaceDisplayConfig;
    this.onClearCompletedWorkspacesOption = options?.onClearCompletedWorkspaces;
    this.onRuntimeGuardrailConfigOption = options?.onRuntimeGuardrailConfig;
    this.onDangerousCommandGuardConfigOption = options?.onDangerousCommandGuardConfig;
  }

  async start(handlers: IpcServerHandlers): Promise<void> {
    if (this.started || this.starting) {
      throw new Error(`Unix Socket 服务端已启动（${this.socketPath}），禁止重复 start`);
    }
    this.starting = true;
    this.stopping = false;
    this.handlers = handlers;

    try {
      if (!isWindowsPipePath(this.socketPath)) {
        await this.prepareSocketPath();
      }

      const server = createServer((socket) => this.handleConnection(socket));
      this.server = server;
      // listen 之后仍需一个常驻 error 监听，避免运行时错误变成未捕获异常。
      server.on('error', () => {
        /* 已通过 start() 的 Promise 上报首错；后续错误不打断既有连接 */
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.socketPath);
      });

      if (!isWindowsPipePath(this.socketPath)) {
        // 仅当前用户可读写；失败不致命（某些容器/文件系统不支持 chmod）。
        try {
          chmodSync(this.socketPath, 0o600);
        } catch {
          /* 忽略：权限加固属于尽力而为 */
        }
        this.listeningSocketIdentity = this.readSocketIdentity();
      } else {
        this.listeningSocketIdentity = undefined;
      }

      this.started = true;
    } catch (error) {
      this.server = null;
      this.handlers = null;
      this.listeningSocketIdentity = undefined;
      throw error;
    } finally {
      this.starting = false;
    }
  }

  broadcast(message: IpcServerMessage): void {
    let hasSubscriber = false;
    for (const state of this.clients) {
      if (state.subscribed && !state.closed) {
        hasSubscriber = true;
        break;
      }
    }
    if (!hasSubscriber) {
      return;
    }
    let payload: string;
    try {
      payload = `${JSON.stringify(message)}\n`;
    } catch {
      return;
    }
    for (const state of [...this.clients]) {
      if (!state.subscribed || state.closed) continue;
      if (state.socket.writableLength > MAX_SUBSCRIBER_BUFFER_BYTES) {
        this.dropClient(state);
        continue;
      }
      if (!this.writeRaw(state, payload)) {
        this.dropClient(state);
      }
    }
  }

  broadcastLlmUsageAudit(audit: LlmUsageAuditSnapshot): void {
    this.broadcast({
      type: 'llm_usage_audit_update',
      audit,
      ts: Date.now(),
    });
  }

  broadcastAutoCompactAudit(snapshot: AutoCompactAuditSnapshot): void {
    this.broadcast({
      type: 'auto_compact_audit_snapshot',
      snapshot,
      ts: Date.now(),
    });
  }

  broadcastCacheKeepaliveAudit(snapshot: CacheKeepaliveAuditSnapshot): void {
    this.broadcast({
      type: 'cache_keepalive_audit_snapshot',
      snapshot,
      ts: Date.now(),
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    // 交互请求的 Promise 链要多跳微任务才落定（daemon resolve -> handler promise -> settle 写回），
    // 所以先让已决的请求把 `interaction_result` 写回 socket，再处理真正还挂着的。
    await this.settleMicrotasks();
    // 仍未落定的按「请求方已断开」收口，避免 Daemon 侧遗留幽灵确认卡。
    this.abortPendingInteractions();
    await this.settleMicrotasks();
    for (const state of [...this.clients]) {
      this.dropClient(state);
    }
    this.clients.clear();

    const expectedIdentity = this.listeningSocketIdentity;
    this.listeningSocketIdentity = undefined;
    const server = this.server;
    this.server = null;
    this.started = false;
    this.handlers = null;

    if (server !== null) {
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    if (!isWindowsPipePath(this.socketPath)) {
      this.unlinkSocketIfMatches(expectedIdentity);
    }
    this.stopping = false;
  }

  getSubscriberCount(): number {
    let count = 0;
    for (const state of this.clients) {
      if (state.subscribed && !state.closed) count += 1;
    }
    return count;
  }

  // --------------------------------------------------------------------------
  // 启动前清理陈旧 socket 文件
  // --------------------------------------------------------------------------

  private readSocketIdentity(): SocketFileIdentity | undefined {
    try {
      const stats = lstatSync(this.socketPath);
      if (!stats.isSocket()) return undefined;
      return { dev: stats.dev, ino: stats.ino };
    } catch {
      return undefined;
    }
  }

  private unlinkSocketIfMatches(expected: SocketFileIdentity | undefined): void {
    try {
      const current = lstatSync(this.socketPath);
      if (!current.isSocket()) return;
      if (
        expected !== undefined &&
        (current.dev !== expected.dev || current.ino !== expected.ino)
      ) {
        return;
      }
      unlinkSync(this.socketPath);
    } catch {
      /* 文件已不存在或无权删除：忽略 */
    }
  }

  private async prepareSocketPath(): Promise<void> {
    let stats;
    try {
      stats = lstatSync(this.socketPath);
    } catch {
      return; // 路径干净，直接 listen
    }

    if (stats.isDirectory()) {
      throw new Error(`Unix Socket 路径被目录占用，请换路径：${this.socketPath}`);
    }

    if (!stats.isSocket()) {
      // 普通文件 / 符号链接等残留占位：直接清理（不跟随符号链接，lstat 保证）。
      try {
        unlinkSync(this.socketPath);
      } catch {
        /* 清理失败则由 listen 报出真实错误 */
      }
      return;
    }

    const staleIdentity: SocketFileIdentity = { dev: stats.dev, ino: stats.ino };
    const alive = await probeSocketAlive(this.socketPath);
    if (alive) {
      throw new Error(
        `Unix Socket 已被占用（${this.socketPath}）：已有 Vigil Daemon 在运行`,
      );
    }

    // probeSocketAlive 期间若有新实例重建了同路径 socket，(dev, ino) 会变化；仅清理确认未变的死文件。
    this.unlinkSocketIfMatches(staleIdentity);
  }

  // --------------------------------------------------------------------------
  // 连接生命周期
  // --------------------------------------------------------------------------

  private handleConnection(socket: Socket): void {
    if (this.stopping) {
      try {
        socket.destroy();
      } catch {
        /* 忽略 */
      }
      return;
    }
    const state: ClientState = {
      socket,
      buffer: Buffer.alloc(0),
      subscribed: false,
      closed: false,
    };
    this.clients.add(state);

    socket.on('data', (chunk: Buffer) => this.consume(state, chunk));
    // 短连接发完即关会触发 EPIPE/ECONNRESET：必须消费掉，绝不让它变成未捕获异常。
    socket.on('error', () => this.dropClient(state));
    socket.on('close', () => this.dropClient(state));
  }

  private dropClient(state: ClientState): void {
    if (state.closed) return;
    state.closed = true;
    state.subscribed = false;
    state.buffer = Buffer.alloc(0);
    this.clients.delete(state);
    // 请求方在等待期间断开：通知 Daemon 把该请求 resolve 成 fallback_native，
    // 否则灵动岛会永远挂着一张没人能回答的确认卡。
    for (const [requestId, requester] of [...this.interactionRequesters]) {
      if (requester.state !== state) continue;
      this.interactionRequesters.delete(requestId);
      this.notifyInteractionCleanup(requestId, 'requester_disconnected');
    }
    if (!state.socket.destroyed) {
      try {
        state.socket.destroy();
      } catch {
        /* 忽略 */
      }
    }
  }

  // --------------------------------------------------------------------------
  // NDJSON 行拆包（粘包 / 分片 / 超长行保护）
  // --------------------------------------------------------------------------

  private consume(state: ClientState, chunk: Buffer): void {
    if (state.closed || this.stopping) return;

    const firstNewline = chunk.indexOf(0x0a);
    if (
      (firstNewline === -1 && state.buffer.length + chunk.length > this.maxLineBytes) ||
      (firstNewline !== -1 && state.buffer.length + firstNewline > this.maxLineBytes)
    ) {
      this.failConnection(state, `单行 NDJSON 超过上限 ${this.maxLineBytes} 字节`);
      return;
    }

    state.buffer =
      state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);

    for (;;) {
      const newlineIndex = state.buffer.indexOf(0x0a);
      if (newlineIndex === -1) break;

      const lineBuffer = state.buffer.subarray(0, newlineIndex);
      state.buffer = state.buffer.subarray(newlineIndex + 1);

      if (lineBuffer.length > this.maxLineBytes) {
        this.failConnection(state, `单行 NDJSON 超过上限 ${this.maxLineBytes} 字节`);
        return;
      }
      this.handleLine(state, lineBuffer.toString('utf8'));
      if (state.closed) return;
    }

    if (state.buffer.length > this.maxLineBytes) {
      this.failConnection(state, `单行 NDJSON 超过上限 ${this.maxLineBytes} 字节`);
    }
  }

  private failConnection(state: ClientState, message: string): void {
    this.write(state, { type: 'error', message, ts: Date.now() });
    this.dropClient(state);
  }

  private handleLine(state: ClientState, line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.write(state, {
        type: 'error',
        message: '无法解析的 NDJSON 行（JSON 语法错误）',
        ts: Date.now(),
      });
      return;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.write(state, {
        type: 'error',
        message: 'NDJSON 行必须是 JSON 对象',
        ts: Date.now(),
      });
      return;
    }

    const message = parsed as IpcClientMessage;
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== 'string' || type.length === 0) {
      this.write(state, {
        type: 'error',
        message: '缺少消息 type 字段',
        ts: Date.now(),
      });
      return;
    }

    switch (message.type) {
      case 'subscribe':
        state.subscribed = true;
        this.replySnapshot(state);
        this.handlers?.onClientSubscribed?.();
        return;
      case 'get_snapshot':
        this.replySnapshot(state);
        return;
      case 'ping':
        this.write(state, { type: 'pong', ts: Date.now() });
        return;
      case 'beacon':
        this.handleBeacon(state, message);
        return;
      case 'request_diagnose':
        this.handleRequestDiagnose(state, message);
        return;
      case 'interaction_request':
        this.handleInteractionRequest(state, message);
        return;
      case 'interaction_response':
        this.handleInteractionResponse(state, message);
        return;
      case 'asset_decision':
        this.handleAssetDecision(state, message);
        return;
      case 'asset_ai_review':
        this.handleAssetAiReview(state, message);
        return;
      case 'asset_ai_refine':
        this.handleAssetAiRefine(state, message);
        return;
      case 'source_control':
        this.handleSourceControl(state, message);
        return;
      case 'client_focus_state':
        this.handleClientFocusState(state, message);
        return;
      case 'focus_filter_update':
        this.handleFocusFilterUpdate(state, message);
        return;
      case 'harness_workshop_refresh':
        this.handleHarnessWorkshopRefresh(state, message);
        return;
      case 'cost_audit_refresh':
        this.handleCostAuditRefresh(state, message);
        return;
      case 'workspace_display_config':
        this.handleWorkspaceDisplayConfig(state, message);
        return;
      case 'clear_completed_workspaces':
        this.handleClearCompletedWorkspaces(state);
        return;
      case 'runtime_guardrail_config':
        this.handleRuntimeGuardrailConfig(state, message);
        return;
      case 'managed_artifacts_refresh':
        this.handleManagedArtifactsRefresh(state);
        return;
      case 'managed_artifacts_uninstall':
        this.handleManagedArtifactsUninstall(state, message);
        return;
      case 'managed_artifacts_migrate':
        this.handleManagedArtifactsMigrate(state);
        return;
      case 'llm_config_refresh':
        this.handleLlmConfigRefresh(state);
        return;
      case 'llm_config_save':
        this.handleLlmConfigSave(state, message);
        return;
      case 'llm_config_test':
        this.handleLlmConfigTest(state, message);
        return;
      case 'llm_usage_audit_get':
        this.handleLlmUsageAuditGet(state, message);
        return;
      case 'approval_audit_refresh':
        this.handleApprovalAuditRefresh(state);
        return;
      case 'revoke_always_allow_rule':
        this.handleRevokeAlwaysAllowRule(state, message);
        return;
      case 'rollback_wave_checkpoint':
        this.handleRollbackWaveCheckpoint(state, message);
        return;
      case 'undo_wave_rollback':
        this.handleUndoWaveRollback(state, message);
        return;
      case 'policy_rule_upsert':
        this.handlePolicyRuleUpsert(state, message);
        return;
      case 'policy_rule_delete':
        this.handlePolicyRuleDelete(state, message);
        return;
      case 'policy_code_rule_upsert':
        this.handlePolicyCodeRuleUpsert(state, message);
        return;
      case 'policy_code_rule_delete':
        this.handlePolicyCodeRuleDelete(state, message);
        return;
      case 'policy_delivery_contract_upsert':
        this.handlePolicyDeliveryContractUpsert(state, message);
        return;
      case 'policy_delivery_contract_delete':
        this.handlePolicyDeliveryContractDelete(state, message);
        return;
      case 'record_live_correction':
        this.handleRecordLiveCorrection(state, message);
        return;
      case 'headless_steer_enqueue':
        this.handleHeadlessSteerEnqueue(state, message);
        return;
      case 'headless_steer_clear':
        this.handleHeadlessSteerClear(state, message);
        return;
      case 'session_force_settle':
        this.handleSessionForceSettle(state, message);
        return;
      case 'orchestrator_post_comment':
        this.handleOrchestratorPostComment(state, message);
        return;
      case 'notify_config_get':
        this.handleNotifyConfigGet(state, message);
        return;
      case 'notify_config_update':
        this.handleNotifyConfigUpdate(state, message);
        return;
      case 'notify_test':
        this.handleNotifyTest(state, message);
        return;
      case 'worktree_create':
        this.handleWorktreeCreate(state, message);
        return;
      case 'worktree_inspect':
        this.handleWorktreeInspect(state, message);
        return;
      case 'worktree_merge_back':
        this.handleWorktreeMergeBack(state, message);
        return;
      case 'worktree_remove':
        this.handleWorktreeRemove(state, message);
        return;
      case 'distill_policy_update':
        this.handleDistillPolicyUpdate(state, message);
        return;
      case 'distill_scan_now':
        this.handleDistillScanNow(state, message);
        return;
      case 'distill_rescue_rejected':
        this.handleDistillRescueRejected(state, message);
        return;
      case 'dismiss_migration_notice':
        this.handleDismissMigrationNotice(state);
        return;
      case 'live_distill_action':
        this.handleLiveDistillAction(state, message);
        return;
      case 'distill_mark_seen':
        this.handleDistillMarkSeen(state, message);
        return;
      case 'legacy_audit_action':
        this.handleLegacyAuditAction(state, message);
        return;
      case 'distill_disable_asset':
        this.handleDistillDisableAsset(state, message);
        return;
      case 'distill_evolve_skill':
        this.handleDistillEvolveSkill(state, message);
        return;
      case 'distill_promote_asset_global':
        this.handleDistillPromoteAssetGlobal(state, message);
        return;
      case 'distill_demote_asset_project':
        this.handleDistillDemoteAssetProject(state, message);
        return;
      case 'retrospective_list':
        this.handleRetrospectiveList(state);
        return;
      case 'retrospective_run':
        this.handleRetrospectiveRun(state, message);
        return;
      case 'retrospective_decide_item':
        this.handleRetrospectiveDecideItem(state, message);
        return;
      case 'immune_trace_get':
        this.handleImmuneTraceGet(state, message);
        return;
      case 'immune_trace_feedback':
        this.handleImmuneTraceFeedback(state, message);
        return;
      case 'checklist_waive':
        this.handleChecklistWaive(state, message);
        return;
      case 'btw_ask':
        this.handleBtwAsk(state, message);
        return;
      case 'btw_ask_cancel':
        this.handleBtwAskCancel(message);
        return;
      case 'immune_audit_summary':
        this.handleImmuneAuditSummary(state, message);
        return;
      case 'context_ablation_scan':
        this.handleContextAblationScan(state, message);
        return;
      case 'context_ablation_archive':
        this.handleContextAblationAction(state, message, 'archive');
        return;
      case 'context_ablation_restore':
        this.handleContextAblationAction(state, message, 'restore');
        return;
      case 'hygiene_session_audit':
        this.handleHygieneSessionAudit(state, message);
        return;
      case 'hygiene_snooze':
        this.handleHygieneSnooze(state, message);
        return;
      case 'flight_timeline_list':
        this.handleFlightTimelineList(state, message);
        return;
      case 'flight_anchor_diff':
        this.handleFlightAnchorDiff(state, message);
        return;
      case 'flight_rollback_anchor':
        this.handleFlightRollbackAnchor(state, message);
        return;
      case 'context_policy_get':
        this.handleContextPolicyGet(state);
        return;
      case 'context_policy_update':
        this.handleContextPolicyUpdate(state, message);
        return;
      case 'context_policy_reset_agent':
        this.handleContextPolicyResetAgent(state, message);
        return;
      case 'context_policy_adopt_external':
        this.handleContextPolicyAdoptExternal(state, message);
        return;
      case 'auto_compact_audit_get':
        this.handleAutoCompactAuditGet(state, message);
        return;
      case 'auto_compact_audit_clear':
        this.handleAutoCompactAuditClear(state);
        return;
      case 'otlp_receiver_get':
        this.handleOtlpReceiverGet(state);
        return;
      case 'otlp_receiver_config':
        this.handleOtlpReceiverConfig(state, message);
        return;
      case 'otlp_tool_control':
        this.handleOtlpToolControl(state, message);
        return;
      case 'local_hooks_refresh':
        this.handleLocalHooksRefresh(state);
        return;
      case 'local_hooks_mutate':
        this.handleLocalHooksMutate(state, message);
        return;
      case 'command_slo_suppress':
        this.handleCommandSloSuppress(state, message);
        return;
      case 'command_slo_config_get':
        this.handleCommandSloConfigGet(state, message);
        return;
      case 'command_slo_set_sensitivity':
        this.handleCommandSloSetSensitivity(state, message);
        return;
      case 'command_slo_remove_override':
        this.handleCommandSloRemoveOverride(state, message);
        return;
      case 'host_presence_update':
        this.handleHostPresenceUpdate(state, message);
        return;
      case 'cache_keepalive_session_toggle':
        this.handleCacheKeepaliveSessionToggle(state, message);
        return;
      case 'cache_keepalive_audit_get':
        this.handleCacheKeepaliveAuditGet(state, message);
        return;
      case 'cache_keepalive_audit_clear':
        this.handleCacheKeepaliveAuditClear(state);
        return;
      case 'cache_keepalive_sidecar_install':
        this.handleCacheKeepaliveSidecarInstall(state, message);
        return;
      default:
        this.write(state, {
          type: 'error',
          message: `未知消息类型：${type}`,
          ts: Date.now(),
        });
    }
  }

  // --------------------------------------------------------------------------
  // 消息处理
  // --------------------------------------------------------------------------

  private replySnapshot(state: ClientState): void {
    const sessions = this.handlers?.getSnapshot() ?? [];
    const workspaces = this.handlers?.getWorkspaces?.();
    const notch = this.handlers?.getNotch?.();
    const llmUsage = this.handlers?.getUsageSummary?.();
    const pendingInteractions = this.handlers?.getPendingInteractions?.() ?? [];
    const assetCandidates = this.handlers?.getAssetCandidates?.();
    const assetWorkbenchSnap = this.handlers?.getAssetWorkbenchSnapshot?.();
    const agentSources = this.handlers?.getAgentSources?.();
    const harnessWorkshop = this.handlers?.getHarnessWorkshop?.();
    const costAuditSnapshot = this.handlers?.getCostAuditSnapshot?.();
    const managedArtifacts = this.handlers?.getManagedArtifacts?.();
    const llmConfig = this.handlers?.getLlmConfig?.();
    const approvalAudit = this.handlers?.getApprovalAudit?.();
    const projectRetrospective = this.handlers?.getProjectRetrospective?.();
    const contextPolicy = this.handlers?.getContextPolicySnapshot?.();
    const autoCompactAudit = this.handlers?.getAutoCompactAuditSnapshot?.();
    const otlpReceiver = this.handlers?.getOtlpReceiverStatus?.();
    const rawCommandSloConfig = this.handlers?.onCommandSloConfigGet?.();
    const commandSloConfig =
      rawCommandSloConfig !== undefined && !(rawCommandSloConfig instanceof Promise)
        ? rawCommandSloConfig
        : undefined;
    this.write(state, {
      type: 'snapshot',
      sessions,
      ...(workspaces === undefined ? {} : { workspaces }),
      ...(notch === undefined ? {} : { notch }),
      ...(llmUsage === undefined ? {} : { llmUsage }),
      // 始终显式下发 pendingInteractions（含空数组 []），保证客户端重连后能权威同步清空幽灵确认卡。
      pendingInteractions,
      // assetCandidates 由紧随其后的 asset_candidates_update 独占下发，避免 snapshot 重复携带大数组。
      ...(assetWorkbenchSnap?.observability === undefined
        ? {}
        : { distilledObservability: assetWorkbenchSnap.observability }),
      ...(agentSources === undefined ? {} : { agentSources }),
      ...(harnessWorkshop === undefined ? {} : { harnessWorkshop }),
      ...(managedArtifacts === undefined ? {} : { managedArtifacts }),
      ...(llmConfig === undefined ? {} : { llmConfig }),
      ...(approvalAudit === undefined ? {} : { approvalAudit }),
      ...(projectRetrospective === undefined ? {} : { projectRetrospective }),
      ...(contextPolicy === undefined ? {} : { contextPolicy }),
      ...(autoCompactAudit === undefined ? {} : { autoCompactAudit }),
      ...(otlpReceiver === undefined ? {} : { otlpReceiver }),
      ...(commandSloConfig === undefined ? {} : { commandSloConfig }),
      ts: Date.now(),
    });
    if (assetCandidates !== undefined || this.handlers?.getAssetWorkbenchSnapshot !== undefined) {
      this.write(
        state,
        this.buildAssetCandidatesUpdateMessage(undefined, undefined, assetWorkbenchSnap, {
          // 紧随 snapshot 下发时若 snapshot 已携带同一份 distilledObservability，避免单次订阅重复编码传输。
          omitObservability: assetWorkbenchSnap?.observability !== undefined,
        }),
      );
    }
    if (costAuditSnapshot !== undefined) {
      this.write(state, {
        type: 'cost_audit_snapshot',
        snapshot: costAuditSnapshot,
      });
    }
    if (autoCompactAudit !== undefined) {
      this.write(state, {
        type: 'auto_compact_audit_snapshot',
        snapshot: autoCompactAudit,
        ts: Date.now(),
      });
    }
    const localHooks = this.handlers?.getLocalHooksSnapshot?.();
    if (localHooks !== undefined) {
      this.write(state, {
        type: 'local_hooks_update',
        snapshot: localHooks,
        ts: Date.now(),
      });
    }
  }

  private handleBeacon(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'beacon' }>,
  ): void {
    const event = normalizeBeaconEvent(message.event);
    if (event === null) {
      this.write(state, {
        type: 'error',
        message: 'beacon 事件缺少必要字段（kind / sessionId）',
        ts: Date.now(),
      });
      return;
    }

    const handlers = this.handlers;
    if (handlers === null) {
      this.write(state, {
        type: 'ack',
        requestType: 'beacon',
        ok: false,
        detail: '服务端尚未就绪',
        ts: Date.now(),
      });
      return;
    }

    try {
      const runtimeHint = handlers.onBeacon(event);
      this.write(state, {
        type: 'ack',
        requestType: 'beacon',
        ok: true,
        ...(runtimeHint === undefined ? {} : { runtimeHint }),
        ts: Date.now(),
      });
    } catch (error) {
      this.write(state, {
        type: 'ack',
        requestType: 'beacon',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private handleRequestDiagnose(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'request_diagnose' }>,
  ): void {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    if (sessionId.length === 0) {
      this.write(state, {
        type: 'error',
        message: 'request_diagnose 缺少 sessionId',
        ts: Date.now(),
      });
      return;
    }

    const episodeId =
      typeof message.episodeId === 'string' ? message.episodeId : undefined;
    const turnId =
      typeof message.turnId === 'string' ? message.turnId : undefined;

    const handlers = this.handlers;
    const diagnose = handlers?.onRequestDiagnose;
    if (diagnose === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'request_diagnose',
        ok: false,
        detail: '诊断处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => diagnose(sessionId, episodeId, turnId))
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'request_diagnose',
          ok: true,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'request_diagnose',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  // --------------------------------------------------------------------------
  // 交互总线：hook 阻塞提问 ⇄ Daemon ⇄ 灵动岛 UI
  // --------------------------------------------------------------------------

  /** 除请求方自己以外，是否有活着的 UI 订阅者（决定要不要等用户回答）。 */
  private hasSubscriberOtherThan(state: ClientState): boolean {
    for (const candidate of this.clients) {
      if (candidate === state) continue;
      if (!candidate.subscribed || candidate.closed) continue;
      return true;
    }
    return false;
  }

  private notifyInteractionCleanup(requestId: string, reason: string): void {
    try {
      this.handlers?.onInteractionResponse?.({
        requestId,
        action: 'fallback_native',
        reason,
      });
    } catch {
      /* 清理失败绝不影响连接生命周期 */
    }
  }

  /** 让排在微任务队列里的 Promise 链跑完（setImmediate 会清空整轮微任务）。 */
  private async settleMicrotasks(): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  /** 服务端停机：把还在等回答的请求全部标记成「请求方已断开」。 */
  private abortPendingInteractions(): void {
    const pending = [...this.interactionRequesters.keys()];
    this.interactionRequesters.clear();
    for (const requestId of pending) {
      this.notifyInteractionCleanup(requestId, 'requester_disconnected');
    }
  }

  private handleInteractionRequest(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'interaction_request' }>,
  ): void {
    const request = normalizeInteractionRequest(message.request);
    if (request === null) {
      this.write(state, {
        type: 'error',
        message: 'interaction_request 缺少必要字段（requestId / kind / toolName）',
        ts: Date.now(),
      });
      return;
    }

    if (state.closed || this.stopping) {
      return;
    }

    const token = Symbol(request.requestId);
    const previousRequester = this.interactionRequesters.get(request.requestId);
    if (previousRequester !== undefined) {
      this.interactionRequesters.delete(request.requestId);
      if (!previousRequester.state.closed) {
        this.write(previousRequester.state, {
          type: 'interaction_result',
          response: {
            requestId: request.requestId,
            action: 'fallback_native',
            reason: 'superseded',
          },
          ts: Date.now(),
        });
      }
    }

    // 单播回执：请求 socket 已关或已被新请求覆盖就丢掉，绝不写回幽灵连接。
    const settle = (response: InteractionResponse): void => {
      const current = this.interactionRequesters.get(request.requestId);
      if (current === undefined || current.token !== token) return;
      this.interactionRequesters.delete(request.requestId);
      if (state.closed) return;
      this.write(state, { type: 'interaction_result', response, ts: Date.now() });
    };

    const handler = this.handlers?.onInteractionRequest;
    if (handler === undefined) {
      // 没注入 handler：不等，直接让 hook 回退原生弹窗。
      if (!state.closed) {
        this.write(state, {
          type: 'interaction_result',
          response: {
            requestId: request.requestId,
            action: 'fallback_native',
            reason: 'daemon_no_handler',
          },
          ts: Date.now(),
        });
      }
      return;
    }

    const hasSubscribers = this.hasSubscriberOtherThan(state);
    this.interactionRequesters.set(request.requestId, { token, state });
    const isRequesterAlive = (): boolean => {
      if (this.stopping || state.closed || state.socket.destroyed || !state.socket.writable) {
        return false;
      }
      const current = this.interactionRequesters.get(request.requestId);
      return current !== undefined && current.token === token;
    };
    const requestContext: {
      readonly hasSubscribers: boolean;
      readonly isRequesterAlive?: () => boolean;
    } = {
      hasSubscribers,
      isRequesterAlive,
    };
    void Promise.resolve()
      .then(() => {
        if (!isRequesterAlive()) {
          return {
            requestId: request.requestId,
            action: 'fallback_native' as const,
            reason: 'requester_disconnected',
          };
        }
        return handler(request, requestContext);
      })
      .then(
        (response) => settle(response),
        (error: unknown) =>
          settle({
            requestId: request.requestId,
            action: 'fallback_native',
            reason: `daemon_handler_error: ${(error as Error).message}`,
          }),
      );
  }

  private handleInteractionResponse(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'interaction_response' }>,
  ): void {
    const response = normalizeInteractionResponse(message.response);
    if (response === null) {
      this.write(state, {
        type: 'error',
        message: 'interaction_response 缺少必要字段（requestId / action）',
        ts: Date.now(),
      });
      return;
    }

    try {
      this.handlers?.onInteractionResponse?.(response);
    } catch (error) {
      this.write(state, {
        type: 'ack',
        requestType: 'interaction_response',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
      return;
    }
    this.write(state, {
      type: 'ack',
      requestType: 'interaction_response',
      ok: true,
      ts: Date.now(),
    });
  }

  private handleAssetDecision(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'asset_decision' }>,
  ): void {
    const decision = normalizeAssetDecisionRequest(message.decision);
    if (decision === null) {
      this.write(state, {
        type: 'error',
        message: 'asset_decision 缺少必要字段或参数非法（candidateId / action / dismissReason / overrideDraft）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onAssetDecision;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'asset_decision',
        ok: false,
        detail: '资产工作台处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(decision))
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_decision',
          ok: result.ok,
          detail: result.message,
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage(result));
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_decision',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private buildAssetCandidatesUpdateMessage(
    lastDecision?: AssetDecisionResult,
    overrideCandidates?: readonly AssetCandidate[],
    overrideSnapshot?: AssetWorkbenchSnapshot,
    options?: { readonly omitObservability?: boolean },
  ): Extract<IpcServerMessage, { type: 'asset_candidates_update' }> {
    const snap = overrideSnapshot ?? this.handlers?.getAssetWorkbenchSnapshot?.();
    const assetCandidates =
      overrideCandidates ?? snap?.candidates ?? this.handlers?.getAssetCandidates?.() ?? [];
    return {
      type: 'asset_candidates_update',
      assetCandidates,
      ...(lastDecision === undefined ? {} : { lastDecision }),
      ...(snap === undefined
        ? {}
        : {
            rejectedCandidates: snap.rejectedCandidates,
            ...(snap.totalRejectedCount === undefined
              ? {}
              : { totalRejectedCount: snap.totalRejectedCount }),
            distillPolicy: snap.distillPolicy,
            ...(snap.migrationNotice === undefined
              ? {}
              : { migrationNotice: snap.migrationNotice }),
            legacyAuditFindings: snap.legacyAuditFindings,
            idleBudgetStatus: snap.idleBudgetStatus,
            liveDistillPrompts: snap.livePrompts,
            unreadCandidateCount: snap.unreadCandidateCount,
            ...(snap.unreadCandidateIds === undefined
              ? {}
              : { unreadCandidateIds: snap.unreadCandidateIds }),
            ...(snap.observability === undefined || options?.omitObservability === true
              ? {}
              : { distilledObservability: snap.observability }),
          }),
      ts: Date.now(),
    };
  }

  private handleDistillPolicyUpdate(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_policy_update' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const rawPatch = isPlainObject(raw.patch) ? raw.patch : undefined;
    if (rawPatch === undefined) {
      this.write(state, {
        type: 'error',
        message: 'distill_policy_update 缺少合法的 patch 对象',
        ts: Date.now(),
      });
      return;
    }

    const patch: Record<string, unknown> = {};
    if (rawPatch.strictness === 'strict' || rawPatch.strictness === 'standard') {
      patch.strictness = rawPatch.strictness as DistillStrictness;
    }
    if (typeof rawPatch.liveStripEnabled === 'boolean') {
      patch.liveStripEnabled = rawPatch.liveStripEnabled;
    }
    if (typeof rawPatch.autoDeliveryContractsEnabled === 'boolean') {
      patch.autoDeliveryContractsEnabled = rawPatch.autoDeliveryContractsEnabled;
    }
    if (typeof rawPatch.autoL2ScriptsEnabled === 'boolean') {
      patch.autoL2ScriptsEnabled = rawPatch.autoL2ScriptsEnabled;
    }
    if (
      typeof rawPatch.idleSemanticBudgetPerDay === 'number' &&
      Number.isFinite(rawPatch.idleSemanticBudgetPerDay)
    ) {
      patch.idleSemanticBudgetPerDay = Math.max(0, Math.floor(rawPatch.idleSemanticBudgetPerDay));
    }
    if (isPlainObject(rawPatch.enabledDetectors)) {
      const validDetectors: Partial<Record<AtomDetectorId, boolean>> = {};
      const allowed: readonly AtomDetectorId[] = [
        'approval_reject_exact',
        'wave_rollback_context',
        'real_env_trap',
        'l1_violation_upgrade',
        'semantic_correction',
        'workflow_skill',
      ];
      for (const detId of allowed) {
        if (typeof rawPatch.enabledDetectors[detId] === 'boolean') {
          validDetectors[detId] = rawPatch.enabledDetectors[detId] as boolean;
        }
      }
      patch.enabledDetectors = validDetectors;
    }

    const handler = this.handlers?.onDistillPolicyUpdate;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_policy_update',
        ok: false,
        detail: '沉淀策略处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(patch as Partial<DistillPolicyConfig>))
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_policy_update',
          ok: true,
          detail: '沉淀策略已更新',
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_policy_update',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDistillScanNow(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_scan_now' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const includeSemanticJudge =
      typeof raw.includeSemanticJudge === 'boolean' ? raw.includeSemanticJudge : undefined;

    const handler = this.handlers?.onDistillScanNow;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_scan_now',
        ok: false,
        detail: '立即扫描处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          ...(includeSemanticJudge === undefined ? {} : { includeSemanticJudge }),
        }),
      )
      .then((res) => {
        const resObj =
          res !== undefined && res !== null && typeof res === 'object'
            ? (res as { readonly ok?: unknown; readonly message?: unknown })
            : undefined;
        const ok = typeof resObj?.ok === 'boolean' ? resObj.ok : true;
        const msg = nonEmptyString(resObj?.message);
        const detail = msg ?? '已完成规则沉淀扫描';
        this.write(state, {
          type: 'ack',
          requestType: 'distill_scan_now',
          ok,
          detail,
          ...(msg === undefined ? {} : { message: msg }),
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_scan_now',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDistillRescueRejected(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_rescue_rejected' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const fingerprint = nonEmptyString(raw.fingerprint);
    if (fingerprint === undefined) {
      this.write(state, {
        type: 'error',
        message: 'distill_rescue_rejected 缺少必要字段 fingerprint',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onDistillRescueRejected;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_rescue_rejected',
        ok: false,
        detail: '捞回处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(fingerprint))
      .then((res) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_rescue_rejected',
          ok: res.ok,
          ...(res.message === undefined ? {} : { detail: res.message }),
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_rescue_rejected',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDismissMigrationNotice(state: ClientState): void {
    const handler = this.handlers?.onDismissMigrationNotice;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'dismiss_migration_notice',
        ok: false,
        detail: '迁移横幅处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'dismiss_migration_notice',
          ok: true,
          detail: '已关闭升级迁移提示',
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'dismiss_migration_notice',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleLiveDistillAction(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'live_distill_action' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const promptId = nonEmptyString(raw.promptId);
    const action = raw.action;
    const dismissReason = raw.dismissReason;
    if (
      promptId === undefined ||
      (action !== 'promote' && action !== 'dismiss') ||
      (dismissReason !== undefined &&
        (typeof dismissReason !== 'string' || !ASSET_DISMISS_REASONS.has(dismissReason)))
    ) {
      this.write(state, {
        type: 'error',
        message: 'live_distill_action 缺少必要字段或参数非法（promptId / action）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onLiveDistillAction;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'live_distill_action',
        ok: false,
        detail: '实时提示处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          promptId,
          action,
          ...(dismissReason === undefined
            ? {}
            : { dismissReason: dismissReason as AssetDismissReason }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'live_distill_action',
          ok: result.ok,
          detail: result.message,
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage(result));
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'live_distill_action',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDistillMarkSeen(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_mark_seen' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const candidateIds = Array.isArray(raw.candidateIds)
      ? raw.candidateIds
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : undefined;

    const handler = this.handlers?.onDistillMarkSeen;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_mark_seen',
        ok: false,
        detail: '未读标记处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          ...(candidateIds === undefined ? {} : { candidateIds }),
        }),
      )
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_mark_seen',
          ok: true,
          detail: '已标记候选为已读',
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_mark_seen',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleLegacyAuditAction(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'legacy_audit_action' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const assetId = nonEmptyString(raw.assetId);
    const code = nonEmptyString(raw.code);
    const action = raw.action;
    const narrowPattern = nonEmptyString(raw.narrowPattern);

    if (
      assetId === undefined ||
      code === undefined ||
      !LEGACY_AUDIT_CODES.has(code) ||
      (action !== 'keep' && action !== 'narrow')
    ) {
      this.write(state, {
        type: 'error',
        message: 'legacy_audit_action 缺少必要字段或参数非法（assetId / code / action）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onLegacyAuditAction;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'legacy_audit_action',
        ok: false,
        detail: '存量规则审计处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          assetId,
          code: code as LegacyAssetAuditCode,
          action,
          ...(narrowPattern === undefined ? {} : { narrowPattern }),
        }),
      )
      .then((res) => {
        this.write(state, {
          type: 'ack',
          requestType: 'legacy_audit_action',
          ok: res.ok,
          detail: res.message,
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'legacy_audit_action',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDistillDisableAsset(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_disable_asset' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const assetId = nonEmptyString(raw.assetId);
    if (assetId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'distill_disable_asset 缺少必要字段（assetId）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onDistillDisableAsset;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_disable_asset',
        ok: false,
        detail: '停用规则处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ assetId }))
      .then((res) => {
        const msg = nonEmptyString(res.message);
        const detail = msg ?? (res.ok ? '已停用并移除规则' : '停用规则失败');
        this.write(state, {
          type: 'ack',
          requestType: 'distill_disable_asset',
          ok: res.ok,
          detail,
          ...(msg === undefined ? {} : { message: msg }),
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_disable_asset',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDistillEvolveSkill(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_evolve_skill' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const assetId = nonEmptyString(raw.assetId);
    const action = raw.action;
    if (action === 'downgrade_l1_rule') {
      const msg = '已下线不可逆的技能降级操作，请直接停用技能或在项目深度复盘中管理规矩';
      this.write(state, {
        type: 'ack',
        requestType: 'distill_evolve_skill',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }
    if (
      assetId === undefined ||
      (action !== 'escalate_l3_gate' && action !== 'revoke_l3_gate')
    ) {
      this.write(state, {
        type: 'error',
        message: 'distill_evolve_skill 缺少或包含非法字段（assetId / action）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onDistillEvolveSkill;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_evolve_skill',
        ok: false,
        detail: '技能演化处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ assetId, action }))
      .then((res) => {
        const msg = nonEmptyString(res.message);
        const detail = msg ?? (res.ok ? '技能演化已完成' : '技能演化失败');
        this.write(state, {
          type: 'ack',
          requestType: 'distill_evolve_skill',
          ok: res.ok,
          detail,
          ...(msg === undefined ? {} : { message: msg }),
          ts: Date.now(),
        });
        this.broadcast(this.buildAssetCandidatesUpdateMessage());
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_evolve_skill',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDistillPromoteAssetGlobal(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_promote_asset_global' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const assetId = nonEmptyString(raw.assetId);
    if (assetId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'distill_promote_asset_global 缺少必要字段（assetId）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onDistillPromoteAssetGlobal;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_promote_asset_global',
        ok: false,
        detail: '升级为全局规则处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ assetId }))
      .then((res) => {
        const msg = nonEmptyString(res.message);
        const detail = msg ?? (res.ok ? '已升级为全局规则' : '升级为全局规则失败');
        this.write(state, {
          type: 'ack',
          requestType: 'distill_promote_asset_global',
          ok: res.ok,
          detail,
          ...(msg === undefined ? {} : { message: msg }),
          ts: Date.now(),
        });
        this.broadcast(
          this.buildAssetCandidatesUpdateMessage(undefined, undefined, res.snapshot),
        );
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_promote_asset_global',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleDistillDemoteAssetProject(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'distill_demote_asset_project' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const assetId = nonEmptyString(raw.assetId);
    if (assetId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'distill_demote_asset_project 缺少必要字段（assetId）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onDistillDemoteAssetProject;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'distill_demote_asset_project',
        ok: false,
        detail: '退回原项目处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ assetId }))
      .then((res) => {
        const msg = nonEmptyString(res.message);
        const detail = msg ?? (res.ok ? '已退回原项目生效' : '退回原项目失败');
        this.write(state, {
          type: 'ack',
          requestType: 'distill_demote_asset_project',
          ok: res.ok,
          detail,
          ...(msg === undefined ? {} : { message: msg }),
          ts: Date.now(),
        });
        this.broadcast(
          this.buildAssetCandidatesUpdateMessage(undefined, undefined, res.snapshot),
        );
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'distill_demote_asset_project',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleRetrospectiveList(state: ClientState): void {
    const handler = this.handlers?.onRetrospectiveList;
    if (handler === undefined) {
      const msg = '项目深度复盘处理器未注册';
      this.write(state, {
        type: 'ack',
        requestType: 'retrospective_list',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((snapshot) => {
        const ts = Date.now();
        this.write(state, {
          type: 'retrospective_snapshot',
          snapshot,
          ts,
        });
        this.write(state, {
          type: 'ack',
          requestType: 'retrospective_list',
          ok: true,
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'retrospective_list',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleRetrospectiveRun(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'retrospective_run' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const projectKey = nonEmptyString(raw.projectKey);
    if (projectKey === undefined) {
      const msg = 'retrospective_run 缺少必要字段（projectKey）';
      this.write(state, {
        type: 'ack',
        requestType: 'retrospective_run',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }
    if (raw.force !== undefined && typeof raw.force !== 'boolean') {
      const msg = 'retrospective_run 参数 force 非法（必须为布尔值）';
      this.write(state, {
        type: 'ack',
        requestType: 'retrospective_run',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }
    const force = raw.force;

    const handler = this.handlers?.onRetrospectiveRun;
    if (handler === undefined) {
      const msg = '项目深度复盘处理器未注册';
      this.write(state, {
        type: 'ack',
        requestType: 'retrospective_run',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          projectKey,
          ...(force === undefined ? {} : { force }),
        }),
      )
      .then((res) => {
        const msg = nonEmptyString(res.message);
        const ts = Date.now();
        if (!res.ok && res.snapshot !== undefined) {
          this.write(state, {
            type: 'retrospective_snapshot',
            snapshot: res.snapshot,
            ...(msg === undefined ? {} : { lastActionMessage: msg }),
            lastActionOk: false,
            ts,
          });
        }
        this.write(state, {
          type: 'ack',
          requestType: 'retrospective_run',
          ok: res.ok,
          ...(msg === undefined ? {} : { detail: msg, message: msg }),
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'retrospective_run',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleRetrospectiveDecideItem(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'retrospective_decide_item' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const projectKey = nonEmptyString(raw.projectKey);
    const itemId = nonEmptyString(raw.itemId);
    const action = raw.action;
    if (
      projectKey === undefined ||
      itemId === undefined ||
      (action !== 'adopt' && action !== 'dismiss')
    ) {
      const msg = 'retrospective_decide_item 缺少必要字段或参数非法（projectKey / itemId / action）';
      this.write(state, {
        type: 'ack',
        requestType: 'retrospective_decide_item',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onRetrospectiveDecideItem;
    if (handler === undefined) {
      const msg = '复盘建议决策处理器未注册';
      this.write(state, {
        type: 'ack',
        requestType: 'retrospective_decide_item',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          projectKey,
          itemId,
          action: action as RetrospectiveItemDecisionAction,
        }),
      )
      .then((res) => {
        const msg = nonEmptyString(res.message);
        const ts = Date.now();
        if (!res.ok && res.snapshot !== undefined) {
          this.write(state, {
            type: 'retrospective_snapshot',
            snapshot: res.snapshot,
            ...(msg === undefined ? {} : { lastActionMessage: msg }),
            lastActionOk: false,
            ts,
          });
        }
        this.write(state, {
          type: 'ack',
          requestType: 'retrospective_decide_item',
          ok: res.ok,
          ...(msg === undefined ? {} : { detail: msg, message: msg }),
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'retrospective_decide_item',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleAssetAiReview(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'asset_ai_review' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const candidateId = nonEmptyString(raw.candidateId);
    if (candidateId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'asset_ai_review 缺少必要字段（candidateId）',
        ts: Date.now(),
      });
      return;
    }
    if (raw.force !== undefined && typeof raw.force !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'asset_ai_review 参数 force 非法（必须为布尔值）',
        ts: Date.now(),
      });
      return;
    }
    const force = raw.force;

    const handler = this.handlers?.onAssetAiReview;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'asset_ai_review',
        ok: false,
        detail: 'AI 资产复核处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ candidateId, ...(force === undefined ? {} : { force }) }))
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_ai_review',
          ok: result.ok,
          ...(result.error === undefined ? {} : { detail: result.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_ai_review',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleAssetAiRefine(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'asset_ai_refine' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const candidateId = nonEmptyString(raw.candidateId);
    if (candidateId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'asset_ai_refine 缺少必要字段（candidateId）',
        ts: Date.now(),
      });
      return;
    }
    const instruction = nonEmptyString(raw.instruction);
    if (instruction === undefined) {
      this.write(state, {
        type: 'error',
        message: 'asset_ai_refine 缺少必要字段（instruction）',
        ts: Date.now(),
      });
      return;
    }

    let currentTitle: string | undefined;
    if (raw.currentTitle !== undefined) {
      if (typeof raw.currentTitle !== 'string') {
        this.write(state, {
          type: 'error',
          message: 'asset_ai_refine 参数 currentTitle 非法',
          ts: Date.now(),
        });
        return;
      }
      currentTitle = nonEmptyString(raw.currentTitle);
    }

    let currentDraft: string | undefined;
    if (raw.currentDraft !== undefined) {
      if (typeof raw.currentDraft !== 'string') {
        this.write(state, {
          type: 'error',
          message: 'asset_ai_refine 参数 currentDraft 非法',
          ts: Date.now(),
        });
        return;
      }
      if (raw.currentDraft.trim().length > 0) {
        currentDraft = raw.currentDraft;
      }
    }

    let currentExportKind: AssetExportKind | undefined;
    if (raw.currentExportKind !== undefined) {
      const kind = nonEmptyString(raw.currentExportKind);
      if (kind === undefined || !ASSET_EXPORT_KINDS.has(kind)) {
        this.write(state, {
          type: 'error',
          message: 'asset_ai_refine 参数 currentExportKind 非法',
          ts: Date.now(),
        });
        return;
      }
      currentExportKind = kind as AssetExportKind;
    }

    const handler = this.handlers?.onAssetAiRefine;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'asset_ai_refine',
        ok: false,
        detail: 'AI 资产精修处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          candidateId,
          instruction,
          ...(currentTitle === undefined ? {} : { currentTitle }),
          ...(currentDraft === undefined ? {} : { currentDraft }),
          ...(currentExportKind === undefined ? {} : { currentExportKind }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_ai_refine',
          ok: result.ok,
          ...(result.error === undefined ? {} : { detail: result.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_ai_refine',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleSourceControl(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'source_control' }>,
  ): void {
    const control = normalizeSourceControlAction(message.control);
    if (control === null) {
      this.write(state, {
        type: 'error',
        message: 'source_control 缺少必要字段或参数非法（sourceId / op）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onSourceControl;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'source_control',
        ok: false,
        detail: '数据源控制处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(control))
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'source_control',
          ok: result.ok,
          ...(result.message === undefined ? {} : { detail: result.message }),
          ts: Date.now(),
        });
        const agentSources: readonly AgentSourceStatus[] =
          this.handlers?.getAgentSources?.() ?? [];
        this.broadcast({
          type: 'agent_sources_update',
          agentSources,
          lastResult: result,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'source_control',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleHostPresenceUpdate(
    _state: ClientState,
    message: Extract<IpcClientMessage, { type: 'host_presence_update' }>,
  ): void {
    const raw = message as {
      isSleeping?: unknown;
      isScreenLocked?: unknown;
      isLowPowerMode?: unknown;
      isOnBattery?: unknown;
    };
    if (
      typeof raw.isSleeping !== 'boolean' ||
      typeof raw.isScreenLocked !== 'boolean' ||
      typeof raw.isLowPowerMode !== 'boolean' ||
      typeof raw.isOnBattery !== 'boolean'
    ) {
      return;
    }
    try {
      this.handlers?.onHostPresenceUpdate?.({
        isSleeping: raw.isSleeping,
        isScreenLocked: raw.isScreenLocked,
        isLowPowerMode: raw.isLowPowerMode,
        isOnBattery: raw.isOnBattery,
      });
    } catch {
      /* 宿主机电源/锁屏状态上报为尽力而为，不打断连接 */
    }
  }

  private handleCacheKeepaliveSessionToggle(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'cache_keepalive_session_toggle' }>,
  ): void {
    const raw = message as { sessionId?: unknown; paused?: unknown };
    const sessionId = nonEmptyString(raw.sessionId);
    if (sessionId === undefined || typeof raw.paused !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'cache_keepalive_session_toggle 缺少 sessionId 或布尔型 paused 字段',
        ts: Date.now(),
      });
      return;
    }
    const handler = this.handlers?.onCacheKeepaliveSessionToggle;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'cache_keepalive_session_toggle',
        ok: false,
        detail: '保活会话开关处理器未启用',
        ts: Date.now(),
      });
      return;
    }
    try {
      handler({ sessionId, paused: raw.paused });
      this.write(state, {
        type: 'ack',
        requestType: 'cache_keepalive_session_toggle',
        ok: true,
        ts: Date.now(),
      });
    } catch (error: unknown) {
      this.write(state, {
        type: 'ack',
        requestType: 'cache_keepalive_session_toggle',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private handleClientFocusState(
    _state: ClientState,
    message: Extract<IpcClientMessage, { type: 'client_focus_state' }>,
  ): void {
    const normalized = normalizeClientFocusState(message.state);
    if (normalized === null) return;
    try {
      this.handlers?.onClientFocusState?.(normalized);
    } catch {
      /* 聚焦上报为尽力而为，不打断连接 */
    }
  }

  private handleFocusFilterUpdate(
    _state: ClientState,
    message: Extract<IpcClientMessage, { type: 'focus_filter_update' }>,
  ): void {
    const normalized = normalizeFocusFilterUpdate(message);
    if (normalized === null) return;
    try {
      this.handlers?.onFocusFilterUpdate?.(normalized);
    } catch {
      /* 聚焦过滤更新静默降级，不打断连接 */
    }
  }

  private handleHarnessWorkshopRefresh(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'harness_workshop_refresh' }>,
  ): void {
    const handler = this.handlers?.onHarnessWorkshopRefresh;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'harness_workshop_refresh',
        ok: false,
        detail: '能效工坊体检服务未启用',
        ts: Date.now(),
      });
      return;
    }
    const rawDays = (message as { days?: unknown }).days;
    const days = typeof rawDays === 'number' && Number.isFinite(rawDays) && rawDays > 0 ? Math.floor(rawDays) : undefined;
    void Promise.resolve()
      .then(() => handler(days === undefined ? {} : { days }))
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'harness_workshop_refresh',
          ok: true,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'harness_workshop_refresh',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleCostAuditRefresh(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'cost_audit_refresh' }>,
  ): void {
    const handler = this.handlers?.onCostAuditRefresh;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'cost_audit_refresh',
        ok: false,
        detail: '耗能解剖体检服务未启用',
        ts: Date.now(),
      });
      return;
    }
    const raw = message as unknown as Record<string, unknown>;
    const days =
      typeof raw.days === 'number' && Number.isFinite(raw.days) && raw.days > 0
        ? Math.floor(raw.days)
        : undefined;
    const sync = typeof raw.sync === 'boolean' ? raw.sync : undefined;
    void Promise.resolve()
      .then(() => handler(days, sync))
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'cost_audit_refresh',
          ok: true,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'cost_audit_refresh',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleWorkspaceDisplayConfig(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'workspace_display_config' }>,
  ): void {
    const handler =
      this.handlers?.onWorkspaceDisplayConfig ?? this.onWorkspaceDisplayConfigOption;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'workspace_display_config',
        ok: false,
        detail: '工作区展示配置处理器未启用',
        ts: Date.now(),
      });
      return;
    }
    const config = normalizeWorkspaceDisplayConfig(message);
    try {
      handler(config);
      this.write(state, {
        type: 'ack',
        requestType: 'workspace_display_config',
        ok: true,
        ts: Date.now(),
      });
    } catch (error: unknown) {
      this.write(state, {
        type: 'ack',
        requestType: 'workspace_display_config',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private handleClearCompletedWorkspaces(state: ClientState): void {
    const handler =
      this.handlers?.onClearCompletedWorkspaces ?? this.onClearCompletedWorkspacesOption;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'clear_completed_workspaces',
        ok: false,
        detail: '清理已完成工作区处理器未启用',
        ts: Date.now(),
      });
      return;
    }
    try {
      handler();
      this.write(state, {
        type: 'ack',
        requestType: 'clear_completed_workspaces',
        ok: true,
        ts: Date.now(),
      });
    } catch (error: unknown) {
      this.write(state, {
        type: 'ack',
        requestType: 'clear_completed_workspaces',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private handleRuntimeGuardrailConfig(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'runtime_guardrail_config' }>,
  ): void {
    const rawEnabled = (message as { enabled?: unknown }).enabled;
    const rawDangerous = (message as { dangerousCommandGuardEnabled?: unknown })
      .dangerousCommandGuardEnabled;
    const rawHeadlessGitGuard = (message as { headlessGitGuardEnabled?: unknown })
      .headlessGitGuardEnabled;
    const rawPreventRepeatLargeRead = (message as { preventRepeatLargeReadEnabled?: unknown })
      .preventRepeatLargeReadEnabled;
    const rawPreventRunawayCommand = (message as { preventRunawayCommandEnabled?: unknown })
      .preventRunawayCommandEnabled;
    const rawPreventInteractiveHang = (message as { preventInteractiveHangEnabled?: unknown })
      .preventInteractiveHangEnabled;
    const rawSecretGuard = (message as { secretGuardEnabled?: unknown }).secretGuardEnabled;
    const rawColdCacheAlert = (message as { coldCacheAlertEnabled?: unknown })
      .coldCacheAlertEnabled;
    const rawCacheKeepaliveEnabled = (message as { cacheKeepaliveEnabled?: unknown })
      .cacheKeepaliveEnabled;
    const rawCacheKeepaliveMaxPings = (message as { cacheKeepaliveMaxPings?: unknown })
      .cacheKeepaliveMaxPings;
    const rawCacheKeepalivePauseOnBattery = (
      message as { cacheKeepalivePauseOnBattery?: unknown }
    ).cacheKeepalivePauseOnBattery;
    const rawCacheKeepaliveMinContextTokens = (
      message as { cacheKeepaliveMinContextTokens?: unknown }
    ).cacheKeepaliveMinContextTokens;
    const rawAgyIslandQuestionReply = (message as { agyIslandQuestionReplyEnabled?: unknown })
      .agyIslandQuestionReplyEnabled;
    const rawSteeringAutonomyMode = (message as { steeringAutonomyMode?: unknown })
      .steeringAutonomyMode;
    const rawImmuneRuleModes = (message as { immuneRuleModes?: unknown }).immuneRuleModes;
    const rawTrustedProjects = (message as { trustedProjects?: unknown }).trustedProjects;
    const rawDangerousCommandExcludeProjects = (
      message as { dangerousCommandExcludeProjects?: unknown }
    ).dangerousCommandExcludeProjects;
    const rawGitPushAndReleaseGuard = (
      message as { gitPushAndReleaseGuardEnabled?: unknown }
    ).gitPushAndReleaseGuardEnabled;
    const rawGitPushAndReleaseExcludeProjects = (
      message as { gitPushAndReleaseExcludeProjects?: unknown }
    ).gitPushAndReleaseExcludeProjects;

    if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 缺少布尔型 enabled 字段',
        ts: Date.now(),
      });
      return;
    }
    if (rawDangerous !== undefined && typeof rawDangerous !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 dangerousCommandGuardEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (rawHeadlessGitGuard !== undefined && typeof rawHeadlessGitGuard !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 headlessGitGuardEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (rawPreventRepeatLargeRead !== undefined && typeof rawPreventRepeatLargeRead !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 preventRepeatLargeReadEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (rawPreventRunawayCommand !== undefined && typeof rawPreventRunawayCommand !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 preventRunawayCommandEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (rawPreventInteractiveHang !== undefined && typeof rawPreventInteractiveHang !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 preventInteractiveHangEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (rawSecretGuard !== undefined && typeof rawSecretGuard !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 secretGuardEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (rawColdCacheAlert !== undefined && typeof rawColdCacheAlert !== 'boolean') {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 coldCacheAlertEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (
      rawCacheKeepaliveEnabled !== undefined &&
      typeof rawCacheKeepaliveEnabled !== 'boolean'
    ) {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 cacheKeepaliveEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (
      rawCacheKeepaliveMaxPings !== undefined &&
      (typeof rawCacheKeepaliveMaxPings !== 'number' ||
        !Number.isFinite(rawCacheKeepaliveMaxPings))
    ) {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 cacheKeepaliveMaxPings 必须为数字',
        ts: Date.now(),
      });
      return;
    }
    if (
      rawCacheKeepalivePauseOnBattery !== undefined &&
      typeof rawCacheKeepalivePauseOnBattery !== 'boolean'
    ) {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 cacheKeepalivePauseOnBattery 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (
      rawCacheKeepaliveMinContextTokens !== undefined &&
      (typeof rawCacheKeepaliveMinContextTokens !== 'number' ||
        !Number.isFinite(rawCacheKeepaliveMinContextTokens))
    ) {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 cacheKeepaliveMinContextTokens 必须为数字',
        ts: Date.now(),
      });
      return;
    }
    if (
      rawAgyIslandQuestionReply !== undefined &&
      typeof rawAgyIslandQuestionReply !== 'boolean'
    ) {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 agyIslandQuestionReplyEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }
    if (
      rawGitPushAndReleaseGuard !== undefined &&
      typeof rawGitPushAndReleaseGuard !== 'boolean'
    ) {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 的 gitPushAndReleaseGuardEnabled 必须为布尔值',
        ts: Date.now(),
      });
      return;
    }

    let steeringAutonomyMode: 'observe' | 'assist' | 'autopilot' | undefined;
    if (rawSteeringAutonomyMode !== undefined) {
      if (
        rawSteeringAutonomyMode !== 'observe' &&
        rawSteeringAutonomyMode !== 'assist' &&
        rawSteeringAutonomyMode !== 'autopilot'
      ) {
        this.write(state, {
          type: 'error',
          message:
            'runtime_guardrail_config 的 steeringAutonomyMode 必须为 observe、assist 或 autopilot',
          ts: Date.now(),
        });
        return;
      }
      steeringAutonomyMode = rawSteeringAutonomyMode;
    }

    let immuneRuleModes:
      | (Partial<ImmuneRuleModeMap> & {
          readonly shadow_code_redline_stop?: 'shadow' | 'soft_block';
        })
      | undefined;
    if (rawImmuneRuleModes !== undefined) {
      if (!isPlainObject(rawImmuneRuleModes)) {
        this.write(state, {
          type: 'error',
          message: 'runtime_guardrail_config 的 immuneRuleModes 必须为对象',
          ts: Date.now(),
        });
        return;
      }
      const allowedKeys = new Set<string>([
        'shadow_loop_breaker',
        'shadow_unverified_stop',
        'shadow_evidence_tamper',
        'shadow_checklist_incomplete',
        'shadow_code_redline_stop',
      ]);
      const parsedModes: Partial<Record<string, 'shadow' | 'soft_block'>> = {};
      for (const [key, value] of Object.entries(rawImmuneRuleModes)) {
        if (!allowedKeys.has(key)) {
          this.write(state, {
            type: 'error',
            message: `runtime_guardrail_config 的 immuneRuleModes 包含未知规则：${key}`,
            ts: Date.now(),
          });
          return;
        }
        if (value !== 'shadow' && value !== 'soft_block') {
          this.write(state, {
            type: 'error',
            message: `runtime_guardrail_config 的 immuneRuleModes.${key} 必须为 shadow 或 soft_block`,
            ts: Date.now(),
          });
          return;
        }
        parsedModes[key] = value;
      }
      if (Object.keys(parsedModes).length > 0) {
        immuneRuleModes = parsedModes as Partial<ImmuneRuleModeMap> & {
          readonly shadow_code_redline_stop?: 'shadow' | 'soft_block';
        };
      }
    }

    let trustedProjects: readonly string[] | undefined;
    if (rawTrustedProjects !== undefined) {
      if (
        !Array.isArray(rawTrustedProjects) ||
        !rawTrustedProjects.every((item) => typeof item === 'string')
      ) {
        this.write(state, {
          type: 'error',
          message: 'runtime_guardrail_config 的 trustedProjects 必须为字符串数组',
          ts: Date.now(),
        });
        return;
      }
      trustedProjects = rawTrustedProjects;
    }

    let dangerousCommandExcludeProjects: readonly string[] | undefined;
    if (rawDangerousCommandExcludeProjects !== undefined) {
      if (
        !Array.isArray(rawDangerousCommandExcludeProjects) ||
        !rawDangerousCommandExcludeProjects.every((item) => typeof item === 'string')
      ) {
        this.write(state, {
          type: 'error',
          message: 'runtime_guardrail_config 的 dangerousCommandExcludeProjects 必须为字符串数组',
          ts: Date.now(),
        });
        return;
      }
      dangerousCommandExcludeProjects = rawDangerousCommandExcludeProjects;
    }

    let gitPushAndReleaseExcludeProjects: readonly string[] | undefined;
    if (rawGitPushAndReleaseExcludeProjects !== undefined) {
      if (
        !Array.isArray(rawGitPushAndReleaseExcludeProjects) ||
        !rawGitPushAndReleaseExcludeProjects.every((item) => typeof item === 'string')
      ) {
        this.write(state, {
          type: 'error',
          message: 'runtime_guardrail_config 的 gitPushAndReleaseExcludeProjects 必须为字符串数组',
          ts: Date.now(),
        });
        return;
      }
      gitPushAndReleaseExcludeProjects = rawGitPushAndReleaseExcludeProjects;
    }

    const hasEfficiencyConfig =
      rawPreventRepeatLargeRead !== undefined ||
      rawPreventRunawayCommand !== undefined ||
      rawPreventInteractiveHang !== undefined ||
      rawSecretGuard !== undefined ||
      rawColdCacheAlert !== undefined ||
      rawCacheKeepaliveEnabled !== undefined ||
      rawCacheKeepaliveMaxPings !== undefined ||
      rawCacheKeepalivePauseOnBattery !== undefined ||
      rawCacheKeepaliveMinContextTokens !== undefined;
    const hasImmuneRuleModes = immuneRuleModes !== undefined;
    const hasSteeringAutonomyMode = steeringAutonomyMode !== undefined;
    const hasProjectLists =
      trustedProjects !== undefined ||
      dangerousCommandExcludeProjects !== undefined ||
      gitPushAndReleaseExcludeProjects !== undefined;
    if (
      rawEnabled === undefined &&
      rawDangerous === undefined &&
      rawHeadlessGitGuard === undefined &&
      rawGitPushAndReleaseGuard === undefined &&
      rawAgyIslandQuestionReply === undefined &&
      !hasEfficiencyConfig &&
      !hasImmuneRuleModes &&
      !hasSteeringAutonomyMode &&
      !hasProjectLists
    ) {
      this.write(state, {
        type: 'error',
        message: 'runtime_guardrail_config 缺少布尔型 enabled 字段',
        ts: Date.now(),
      });
      return;
    }

    const runtimeHandler =
      this.handlers?.onRuntimeGuardrailConfig ?? this.onRuntimeGuardrailConfigOption;
    const dangerousHandler =
      this.handlers?.onDangerousCommandGuardConfig ?? this.onDangerousCommandGuardConfigOption;

    if (
      (rawEnabled !== undefined ||
        rawHeadlessGitGuard !== undefined ||
        rawGitPushAndReleaseGuard !== undefined ||
        rawAgyIslandQuestionReply !== undefined ||
        hasEfficiencyConfig ||
        hasImmuneRuleModes ||
        hasSteeringAutonomyMode ||
        hasProjectLists) &&
      runtimeHandler === undefined
    ) {
      this.write(state, {
        type: 'ack',
        requestType: 'runtime_guardrail_config',
        ok: false,
        detail: '运行时护栏提示配置处理器未启用',
        ts: Date.now(),
      });
      return;
    }
    if (rawDangerous !== undefined && dangerousHandler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'runtime_guardrail_config',
        ok: false,
        detail: '高危终端命令拦截配置处理器未启用',
        ts: Date.now(),
      });
      return;
    }

    try {
      const extraPayload = {
        ...(rawHeadlessGitGuard === undefined
          ? {}
          : { headlessGitGuardEnabled: rawHeadlessGitGuard }),
        ...(rawPreventRepeatLargeRead === undefined
          ? {}
          : { preventRepeatLargeReadEnabled: rawPreventRepeatLargeRead }),
        ...(rawPreventRunawayCommand === undefined
          ? {}
          : { preventRunawayCommandEnabled: rawPreventRunawayCommand }),
        ...(rawPreventInteractiveHang === undefined
          ? {}
          : { preventInteractiveHangEnabled: rawPreventInteractiveHang }),
        ...(rawSecretGuard === undefined ? {} : { secretGuardEnabled: rawSecretGuard }),
        ...(rawColdCacheAlert === undefined
          ? {}
          : { coldCacheAlertEnabled: rawColdCacheAlert }),
        ...(rawCacheKeepaliveEnabled === undefined
          ? {}
          : { cacheKeepaliveEnabled: rawCacheKeepaliveEnabled }),
        ...(rawCacheKeepaliveMaxPings === undefined
          ? {}
          : { cacheKeepaliveMaxPings: rawCacheKeepaliveMaxPings }),
        ...(rawCacheKeepalivePauseOnBattery === undefined
          ? {}
          : { cacheKeepalivePauseOnBattery: rawCacheKeepalivePauseOnBattery }),
        ...(rawCacheKeepaliveMinContextTokens === undefined
          ? {}
          : { cacheKeepaliveMinContextTokens: rawCacheKeepaliveMinContextTokens }),
        ...(rawAgyIslandQuestionReply === undefined
          ? {}
          : { agyIslandQuestionReplyEnabled: rawAgyIslandQuestionReply }),
        ...(steeringAutonomyMode === undefined ? {} : { steeringAutonomyMode }),
        ...(immuneRuleModes === undefined ? {} : { immuneRuleModes }),
        ...(trustedProjects === undefined ? {} : { trustedProjects }),
        ...(dangerousCommandExcludeProjects === undefined
          ? {}
          : { dangerousCommandExcludeProjects }),
        ...(rawGitPushAndReleaseGuard === undefined
          ? {}
          : { gitPushAndReleaseGuardEnabled: rawGitPushAndReleaseGuard }),
        ...(gitPushAndReleaseExcludeProjects === undefined
          ? {}
          : { gitPushAndReleaseExcludeProjects }),
      };
      if (rawEnabled !== undefined) {
        runtimeHandler?.(
          rawEnabled,
          Object.keys(extraPayload).length === 0 ? undefined : extraPayload,
        );
      } else if (
        rawHeadlessGitGuard !== undefined ||
        rawGitPushAndReleaseGuard !== undefined ||
        rawAgyIslandQuestionReply !== undefined ||
        hasEfficiencyConfig ||
        hasImmuneRuleModes ||
        hasSteeringAutonomyMode ||
        hasProjectLists
      ) {
        runtimeHandler?.(false, {
          ...extraPayload,
          skipRuntimeHintsUpdate: true,
        });
      }
      if (rawDangerous !== undefined) {
        dangerousHandler?.(rawDangerous);
      }
      this.write(state, {
        type: 'ack',
        requestType: 'runtime_guardrail_config',
        ok: true,
        ts: Date.now(),
      });
    } catch (error: unknown) {
      this.write(state, {
        type: 'ack',
        requestType: 'runtime_guardrail_config',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private handleManagedArtifactsRefresh(state: ClientState): void {
    const handler = this.handlers?.onManagedArtifactsRefresh;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'managed_artifacts_refresh',
        ok: false,
        detail: '托管产出物盘点服务未启用',
        ts: Date.now(),
      });
      return;
    }
    void Promise.resolve()
      .then(() => handler())
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'managed_artifacts_refresh',
          ok: true,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'managed_artifacts_refresh',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleManagedArtifactsUninstall(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'managed_artifacts_uninstall' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    let artifactId: string | undefined;
    if (raw.artifactId !== undefined) {
      artifactId = nonEmptyString(raw.artifactId);
      if (artifactId === undefined) {
        this.write(state, {
          type: 'error',
          message: 'managed_artifacts_uninstall 参数 artifactId 非法',
          ts: Date.now(),
        });
        return;
      }
    }

    let category: ManagedArtifactCategory | undefined;
    if (raw.category !== undefined) {
      const cat = nonEmptyString(raw.category);
      if (cat === undefined || !MANAGED_ARTIFACT_CATEGORIES.has(cat)) {
        this.write(state, {
          type: 'error',
          message: 'managed_artifacts_uninstall 参数 category 非法',
          ts: Date.now(),
        });
        return;
      }
      category = cat as ManagedArtifactCategory;
    }

    let mode: ArtifactUninstallMode | undefined;
    if (raw.mode !== undefined) {
      const m = nonEmptyString(raw.mode);
      if (m === undefined || !ARTIFACT_UNINSTALL_MODES.has(m)) {
        this.write(state, {
          type: 'error',
          message: 'managed_artifacts_uninstall 参数 mode 非法（仅支持 external_only | purge_local_data）',
          ts: Date.now(),
        });
        return;
      }
      mode = m as ArtifactUninstallMode;
    }

    const handler = this.handlers?.onManagedArtifactsUninstall;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'managed_artifacts_uninstall',
        ok: false,
        detail: '托管产出物卸载处理器未启用',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          ...(artifactId === undefined ? {} : { artifactId }),
          ...(category === undefined ? {} : { category }),
          ...(mode === undefined ? {} : { mode }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'managed_artifacts_uninstall',
          ok: result.ok,
          detail: result.message,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'managed_artifacts_uninstall',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleManagedArtifactsMigrate(state: ClientState): void {
    const handler = this.handlers?.onManagedArtifactsMigrate;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'managed_artifacts_migrate',
        ok: false,
        detail: '历史规则迁移处理器未启用',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'managed_artifacts_migrate',
          ok: result.ok,
          detail: result.message,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'managed_artifacts_migrate',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  private handleLlmConfigRefresh(state: ClientState): void {
    const handler = this.handlers?.onLlmConfigRefresh;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'llm_config_refresh',
        ok: false,
        detail: '模型配置服务未启用',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((snapshot) => {
        const ts = Date.now();
        this.write(state, {
          type: 'llm_config_snapshot',
          snapshot,
          ts,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'llm_config_refresh',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleLlmConfigSave(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'llm_config_save' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'llm_config_save 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    if (!isPlainObject(raw.config)) {
      this.write(state, {
        type: 'llm_config_save_result',
        requestId,
        result: { ok: false, message: 'llm_config_save 缺少有效的 config 对象' },
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onLlmConfigSave;
    if (handler === undefined) {
      this.write(state, {
        type: 'llm_config_save_result',
        requestId,
        result: { ok: false, message: '模型配置保存处理器未启用' },
        ts: Date.now(),
      });
      return;
    }

    const rawConfig = raw.config as Record<string, unknown>;
    let config: LlmConfigSaveRequest = raw.config as unknown as LlmConfigSaveRequest;
    if ('dailyAutoDiagnoseLimit' in rawConfig) {
      const rawLimit = rawConfig['dailyAutoDiagnoseLimit'];
      if (typeof rawLimit === 'number' && Number.isFinite(rawLimit)) {
        config = {
          ...config,
          dailyAutoDiagnoseLimit: rawLimit,
        };
      } else {
        const sanitized = { ...rawConfig };
        delete sanitized['dailyAutoDiagnoseLimit'];
        config = sanitized as unknown as LlmConfigSaveRequest;
      }
    }
    void Promise.resolve()
      .then(() => handler(config))
      .then((result) => {
        const ts = Date.now();
        this.write(state, {
          type: 'llm_config_save_result',
          requestId,
          result,
          ts,
        });
        if (result.ok && result.snapshot !== undefined) {
          this.broadcast({
            type: 'llm_config_snapshot',
            snapshot: result.snapshot,
            ts,
          });
        }
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'llm_config_save_result',
          requestId,
          result: {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          },
          ts: Date.now(),
        });
      });
  }

  private handleLlmConfigTest(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'llm_config_test' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'llm_config_test 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    if (!isPlainObject(raw.target)) {
      this.write(state, {
        type: 'llm_config_test_result',
        requestId,
        result: {
          ok: false,
          latencyMs: 0,
          errorMessage: 'llm_config_test 缺少有效的 target 对象',
        },
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onLlmConfigTest;
    if (handler === undefined) {
      this.write(state, {
        type: 'llm_config_test_result',
        requestId,
        result: {
          ok: false,
          latencyMs: 0,
          errorMessage: '模型连通性测试处理器未启用',
        },
        ts: Date.now(),
      });
      return;
    }

    const target = raw.target as unknown as LlmConfigTestRequest;
    const startedAt = Date.now();
    void Promise.resolve()
      .then(() => handler(target))
      .then((result) => {
        this.write(state, {
          type: 'llm_config_test_result',
          requestId,
          result,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'llm_config_test_result',
          requestId,
          result: {
            ok: false,
            latencyMs: Math.max(0, Date.now() - startedAt),
            errorMessage: error instanceof Error ? error.message : String(error),
          },
          ts: Date.now(),
        });
      });
  }

  private handleLlmUsageAuditGet(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'llm_usage_audit_get' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    let limit: number | undefined;
    if (raw.limit !== undefined) {
      if (typeof raw.limit !== 'number' || !Number.isFinite(raw.limit) || raw.limit <= 0) {
        const msg = 'llm_usage_audit_get 参数 limit 非法（必须为正数）';
        this.write(state, {
          type: 'ack',
          requestType: 'llm_usage_audit_get',
          ok: false,
          detail: msg,
          message: msg,
          ts: Date.now(),
        });
        return;
      }
      limit = Math.floor(raw.limit);
    }

    const handler = this.handlers?.onLlmUsageAuditGet;
    if (handler === undefined) {
      const msg = 'LLM 用量审计处理器未注册';
      this.write(state, {
        type: 'ack',
        requestType: 'llm_usage_audit_get',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(limit !== undefined ? { limit } : undefined))
      .then((audit) => {
        const ts = Date.now();
        this.write(state, {
          type: 'llm_usage_audit_update',
          audit,
          ts,
        });
        this.write(state, {
          type: 'ack',
          requestType: 'llm_usage_audit_get',
          ok: true,
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'llm_usage_audit_get',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleImmuneTraceGet(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'immune_trace_get' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const traceId = nonEmptyString(raw.traceId);
    if (traceId === undefined) {
      this.write(state, {
        type: 'immune_trace_detail',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        traceId: typeof raw.traceId === 'string' ? raw.traceId : '',
        error: 'immune_trace_get 缺少必要字段（traceId）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onImmuneTraceGet;
    if (handler === undefined) {
      this.write(state, {
        type: 'immune_trace_detail',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        traceId,
        error: '免疫追溯查询处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ traceId }))
      .then((trace) => {
        if (trace === undefined) {
          this.write(state, {
            type: 'immune_trace_detail',
            ...(requestId === undefined ? {} : { requestId }),
            ok: false,
            traceId,
            error: '未找到对应的免疫追溯记录',
            ts: Date.now(),
          });
          return;
        }
        this.write(state, {
          type: 'immune_trace_detail',
          ...(requestId === undefined ? {} : { requestId }),
          ok: true,
          traceId,
          trace,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'immune_trace_detail',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          traceId,
          error: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleImmuneTraceFeedback(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'immune_trace_feedback' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const traceId = nonEmptyString(raw.traceId);
    const feedback = raw.feedback;
    const note = nonEmptyString(raw.note);

    if (traceId === undefined || !isImmuneUserFeedback(feedback)) {
      this.write(state, {
        type: 'immune_trace_feedback_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        traceId: traceId ?? (typeof raw.traceId === 'string' ? raw.traceId : ''),
        feedback: isImmuneUserFeedback(feedback) ? feedback : 'none',
        message:
          'immune_trace_feedback 缺少必要字段或 feedback 非法（none | helpful | false_positive | snoozed）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onImmuneTraceFeedback;
    if (handler === undefined) {
      this.write(state, {
        type: 'immune_trace_feedback_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        traceId,
        feedback,
        message: '免疫反馈处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          traceId,
          feedback,
          ...(note === undefined ? {} : { note }),
        }),
      )
      .then((res) => {
        this.write(state, {
          type: 'immune_trace_feedback_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: res.ok,
          traceId,
          feedback,
          message: res.message,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'immune_trace_feedback_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          traceId,
          feedback,
          message: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleChecklistWaive(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'checklist_waive' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const sessionId = nonEmptyString(raw.sessionId);
    const waveId = nonEmptyString(raw.waveId);
    const waiveAll = raw.waiveAll === true;
    const note = nonEmptyString(raw.note);
    const itemIds = Array.isArray(raw.itemIds)
      ? raw.itemIds
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : undefined;

    if (sessionId === undefined || (!waiveAll && (itemIds === undefined || itemIds.length === 0))) {
      this.write(state, {
        type: 'checklist_waive_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        sessionId: sessionId ?? '',
        waivedCount: 0,
        message: 'checklist_waive 缺少 sessionId 或豁免条目参数（需指定 itemIds 或 waiveAll: true）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onChecklistWaive;
    if (handler === undefined) {
      this.write(state, {
        type: 'checklist_waive_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        sessionId,
        waivedCount: 0,
        message: '清单豁免处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          sessionId,
          ...(waveId === undefined ? {} : { waveId }),
          ...(itemIds === undefined ? {} : { itemIds }),
          ...(waiveAll ? { waiveAll: true } : {}),
          ...(note === undefined ? {} : { note }),
        }),
      )
      .then((res) => {
        this.write(state, {
          type: 'checklist_waive_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: res.ok,
          sessionId,
          waivedCount: res.waivedCount,
          message: res.message,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'checklist_waive_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          sessionId,
          waivedCount: 0,
          message: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleBtwAsk(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'btw_ask' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const waveId = nonEmptyString(raw.waveId);
    const sessionId = nonEmptyString(raw.sessionId);
    if (requestId === undefined || waveId === undefined || sessionId === undefined) {
      return;
    }

    const question = typeof raw.question === 'string' ? raw.question : '';
    const history: BtwEphemeralTurnDto[] = [];
    if (Array.isArray(raw.history)) {
      for (const item of raw.history) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
        const turn = item as Record<string, unknown>;
        if (
          typeof turn.question !== 'string' ||
          typeof turn.answer !== 'string' ||
          typeof turn.createdAt !== 'number' ||
          !Number.isFinite(turn.createdAt)
        ) {
          continue;
        }
        const modelLabel = nonEmptyString(turn.modelLabel);
        history.push({
          question: turn.question,
          answer: turn.answer,
          createdAt: turn.createdAt,
          ...(modelLabel === undefined ? {} : { modelLabel }),
        });
      }
    }

    const handler = this.handlers?.onBtwAsk;
    if (handler === undefined) {
      this.write(state, {
        type: 'btw_ask_result',
        requestId,
        waveId,
        ok: false,
        errorCode: 'network_error',
        userMessage: '旁路问答处理器未注册',
      });
      return;
    }

    const responder: BtwAskResponder = {
      emitChunk: (chunk) => {
        this.write(state, {
          type: 'btw_ask_chunk',
          requestId: chunk.requestId,
          waveId: chunk.waveId,
          seq: chunk.seq,
          delta: chunk.delta,
        });
      },
      emitResult: (result) => {
        this.write(state, {
          type: 'btw_ask_result',
          ...result,
        });
      },
    };

    try {
      handler(
        {
          requestId,
          waveId,
          sessionId,
          question,
          ...(history.length === 0 ? {} : { history }),
        },
        responder,
      );
    } catch {
      responder.emitResult({
        requestId,
        waveId,
        ok: false,
        errorCode: 'network_error',
        userMessage: '模型请求失败，请检查网络或代理配置',
      });
    }
  }

  private handleBtwAskCancel(
    message: Extract<IpcClientMessage, { type: 'btw_ask_cancel' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      return;
    }
    const waveId = nonEmptyString(raw.waveId);
    try {
      this.handlers?.onBtwAskCancel?.({
        requestId,
        ...(waveId === undefined ? {} : { waveId }),
      });
    } catch {
      /* fail-open */
    }
  }

  private handleImmuneAuditSummary(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'immune_audit_summary' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    let sinceDays: number | undefined;
    if (raw.sinceDays !== undefined) {
      if (
        typeof raw.sinceDays !== 'number' ||
        !Number.isFinite(raw.sinceDays) ||
        raw.sinceDays <= 0
      ) {
        this.write(state, {
          type: 'immune_audit_summary_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          summary: {
            generatedAt: Date.now(),
            totalTraces: 0,
            rules: [],
          },
          ts: Date.now(),
        });
        return;
      }
      sinceDays = raw.sinceDays;
    }

    const handler = this.handlers?.onImmuneAuditSummary;
    if (handler === undefined) {
      this.write(state, {
        type: 'immune_audit_summary_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        summary: {
          generatedAt: Date.now(),
          totalTraces: 0,
          rules: [],
        },
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(sinceDays !== undefined ? { sinceDays } : {}))
      .then((summary) => {
        this.write(state, {
          type: 'immune_audit_summary_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: true,
          summary,
          ts: Date.now(),
        });
      })
      .catch(() => {
        this.write(state, {
          type: 'immune_audit_summary_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          summary: {
            generatedAt: Date.now(),
            totalTraces: 0,
            rules: [],
          },
          ts: Date.now(),
        });
      });
  }

  private handleContextAblationScan(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'context_ablation_scan' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    let windowDays: number | undefined;
    if (raw.windowDays !== undefined) {
      if (
        typeof raw.windowDays !== 'number' ||
        !Number.isFinite(raw.windowDays) ||
        raw.windowDays <= 0
      ) {
        this.write(state, {
          type: 'context_ablation_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          error: 'windowDays 必须为正数',
          ts: Date.now(),
        });
        return;
      }
      windowDays = raw.windowDays;
    }

    const handler = this.handlers?.onContextAblationScan;
    if (handler === undefined) {
      this.write(state, {
        type: 'context_ablation_snapshot',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        error: '上下文消融扫描处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(windowDays !== undefined ? { windowDays } : {}))
      .then((snapshot) => {
        this.write(state, {
          type: 'context_ablation_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: true,
          snapshot,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'context_ablation_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleContextAblationAction(
    state: ClientState,
    message: Extract<
      IpcClientMessage,
      { type: 'context_ablation_archive' | 'context_ablation_restore' }
    >,
    action: 'archive' | 'restore',
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const assetId = nonEmptyString(raw.assetId);
    if (assetId === undefined) {
      this.write(state, {
        type: 'context_ablation_action_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        result: {
          ok: false,
          action,
          assetId: typeof raw.assetId === 'string' ? raw.assetId : '',
          error: `context_ablation_${action} 缺少必要字段（assetId）`,
        },
        ts: Date.now(),
      });
      return;
    }

    const handler =
      action === 'archive'
        ? this.handlers?.onContextAblationArchive
        : this.handlers?.onContextAblationRestore;
    if (handler === undefined) {
      this.write(state, {
        type: 'context_ablation_action_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        result: {
          ok: false,
          action,
          assetId,
          error: '上下文消融操作处理器未注册',
        },
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ assetId }))
      .then((result) => {
        const ts = Date.now();
        this.write(state, {
          type: 'context_ablation_action_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: result.ok,
          result,
          ts,
        });
        if (result.ok && result.snapshot !== undefined) {
          this.broadcast({
            type: 'context_ablation_snapshot',
            ok: true,
            snapshot: result.snapshot,
            ts,
          });
        }
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'context_ablation_action_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          result: {
            ok: false,
            action,
            assetId,
            error: error instanceof Error ? error.message : String(error),
          },
          ts: Date.now(),
        });
      });
  }

  private emptyHygieneAuditSnapshot(sinceDays?: number): SessionHygieneAuditSnapshot {
    return {
      generatedAt: Date.now(),
      sinceDays: sinceDays ?? 14,
      totalSessions: 0,
      totalAlerts: 0,
      adoptedCount: 0,
      ignoredDegradedCount: 0,
      ignoredRecoveredCount: 0,
      falsePositiveCount: 0,
      adoptionRate: null,
      falsePositiveRate: null,
      sessions: [],
    };
  }

  private handleHygieneSessionAudit(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'hygiene_session_audit' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    let sinceDays: number | undefined;
    if (raw.sinceDays !== undefined) {
      if (
        typeof raw.sinceDays !== 'number' ||
        !Number.isFinite(raw.sinceDays) ||
        raw.sinceDays <= 0
      ) {
        this.write(state, {
          type: 'hygiene_session_audit_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          snapshot: this.emptyHygieneAuditSnapshot(),
          ts: Date.now(),
        });
        return;
      }
      sinceDays = raw.sinceDays;
    }

    const handler = this.handlers?.onHygieneSessionAudit;
    if (handler === undefined) {
      this.write(state, {
        type: 'hygiene_session_audit_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        snapshot: this.emptyHygieneAuditSnapshot(sinceDays),
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(sinceDays !== undefined ? { sinceDays } : {}))
      .then((snapshot) => {
        this.write(state, {
          type: 'hygiene_session_audit_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: true,
          snapshot,
          ts: Date.now(),
        });
      })
      .catch(() => {
        this.write(state, {
          type: 'hygiene_session_audit_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          snapshot: this.emptyHygieneAuditSnapshot(sinceDays),
          ts: Date.now(),
        });
      });
  }

  private handleHygieneSnooze(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'hygiene_snooze' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const sessionId = nonEmptyString(raw.sessionId);
    const rawMode = raw.mode;
    const mode: HygieneSnoozeMode = isHygieneSnoozeMode(rawMode) ? rawMode : 'clear';

    const replyError = (error: string): void => {
      this.write(state, {
        type: 'hygiene_snooze_result',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        sessionId: sessionId ?? (typeof raw.sessionId === 'string' ? raw.sessionId : ''),
        mode,
        error,
      });
    };

    if (sessionId === undefined || !isHygieneSnoozeMode(rawMode)) {
      replyError('hygiene_snooze 缺少有效的 sessionId 或 mode（session | false_positive | cooldown | clear）');
      return;
    }

    let turns: number | undefined;
    if (raw.turns !== undefined) {
      if (typeof raw.turns !== 'number' || !Number.isFinite(raw.turns) || raw.turns <= 0) {
        replyError('hygiene_snooze 的 turns 必须为正整数');
        return;
      }
      turns = Math.trunc(raw.turns);
    }

    let durationMs: number | undefined;
    if (raw.durationMs !== undefined) {
      if (
        typeof raw.durationMs !== 'number' ||
        !Number.isFinite(raw.durationMs) ||
        raw.durationMs <= 0
      ) {
        replyError('hygiene_snooze 的 durationMs 必须为正数');
        return;
      }
      durationMs = Math.trunc(raw.durationMs);
    }

    let contextFillRatio: number | undefined;
    if (raw.contextFillRatio !== undefined) {
      if (
        typeof raw.contextFillRatio !== 'number' ||
        !Number.isFinite(raw.contextFillRatio) ||
        raw.contextFillRatio < 0
      ) {
        replyError('hygiene_snooze 的 contextFillRatio 必须为非负有限数字');
        return;
      }
      contextFillRatio = raw.contextFillRatio;
    }

    const traceId = nonEmptyString(raw.traceId);
    const handler = this.handlers?.onHygieneSnooze;
    if (handler === undefined) {
      replyError('hygiene_snooze 处理器未注册');
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          sessionId,
          mode: rawMode,
          ...(turns === undefined ? {} : { turns }),
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(contextFillRatio === undefined ? {} : { contextFillRatio }),
          ...(traceId === undefined ? {} : { traceId }),
        }),
      )
      .then((res) => {
        this.write(state, {
          type: 'hygiene_snooze_result',
          ...(requestId === undefined ? {} : { requestId }),
          ok: res.ok,
          sessionId,
          mode: rawMode,
          ...(res.error === undefined ? {} : { error: res.error }),
        });
      })
      .catch((error: unknown) => {
        replyError(error instanceof Error ? error.message : String(error));
      });
  }

  private handleFlightTimelineList(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'flight_timeline_list' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'flight_timeline_list 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    const waveId = nonEmptyString(raw.waveId);
    const sessionId = nonEmptyString(raw.sessionId);
    const rawLimit = finiteNumber(raw.limit);
    const limit =
      rawLimit !== undefined && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
    const emptySnapshot = {
      cwd: cwd ?? '',
      ...(waveId === undefined ? {} : { waveId }),
      ...(sessionId === undefined ? {} : { sessionId }),
      generatedAt: Date.now(),
      totalAnchors: 0,
      anchors: [],
    };
    const handler = this.handlers?.onFlightTimelineList;
    if (cwd === undefined || handler === undefined) {
      this.write(state, {
        type: 'flight_timeline_result',
        requestId,
        snapshot: emptySnapshot,
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          cwd,
          ...(waveId === undefined ? {} : { waveId }),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(limit === undefined ? {} : { limit }),
        }),
      )
      .then((snapshot) => {
        this.write(state, {
          type: 'flight_timeline_result',
          requestId,
          snapshot,
          ts: Date.now(),
        });
      })
      .catch(() => {
        this.write(state, {
          type: 'flight_timeline_result',
          requestId,
          snapshot: emptySnapshot,
          ts: Date.now(),
        });
      });
  }

  private handleFlightAnchorDiff(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'flight_anchor_diff' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'flight_anchor_diff 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    const checkpointId = nonEmptyString(raw.checkpointId);
    const compareToCheckpointId = nonEmptyString(raw.compareToCheckpointId);
    const compareTarget: 'working_tree' | 'previous_anchor' =
      compareToCheckpointId !== undefined ? 'previous_anchor' : 'working_tree';

    if (cwd === undefined || checkpointId === undefined) {
      this.write(state, {
        type: 'flight_anchor_diff_result',
        requestId,
        diff: {
          ok: false,
          checkpointId: checkpointId ?? '',
          compareTarget,
          totalChangedFiles: 0,
          files: [],
          truncated: false,
          summary: 'flight_anchor_diff 缺少 cwd 或 checkpointId',
          error: 'INVALID_REQUEST',
        },
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onFlightAnchorDiff;
    if (handler === undefined) {
      this.write(state, {
        type: 'flight_anchor_diff_result',
        requestId,
        diff: {
          ok: false,
          checkpointId,
          compareTarget,
          totalChangedFiles: 0,
          files: [],
          truncated: false,
          summary: '飞行黑匣子差异对比服务未启用',
          error: 'NOT_ENABLED',
        },
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          cwd,
          checkpointId,
          ...(compareToCheckpointId === undefined ? {} : { compareToCheckpointId }),
        }),
      )
      .then((diff) => {
        this.write(state, {
          type: 'flight_anchor_diff_result',
          requestId,
          diff,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'flight_anchor_diff_result',
          requestId,
          diff: {
            ok: false,
            checkpointId,
            compareTarget,
            totalChangedFiles: 0,
            files: [],
            truncated: false,
            summary: error instanceof Error ? error.message : String(error),
            error: 'HANDLER_FAILED',
          },
          ts: Date.now(),
        });
      });
  }

  private handleFlightRollbackAnchor(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'flight_rollback_anchor' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'flight_rollback_anchor 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    const checkpointId = nonEmptyString(raw.checkpointId);
    if (cwd === undefined || checkpointId === undefined) {
      this.write(state, {
        type: 'flight_rollback_result',
        requestId,
        result: {
          ok: false,
          status: 'error',
          checkpointId: checkpointId ?? '',
          restoredFiles: [],
          removedNewFiles: [],
          summary: 'flight_rollback_anchor 缺少 cwd 或 checkpointId',
          error: 'INVALID_REQUEST',
        },
        status: 'error',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onFlightRollbackAnchor;
    if (handler === undefined) {
      this.write(state, {
        type: 'flight_rollback_result',
        requestId,
        result: {
          ok: false,
          status: 'error',
          checkpointId,
          restoredFiles: [],
          removedNewFiles: [],
          summary: '飞行黑匣子锚点回滚服务未启用',
          error: 'NOT_ENABLED',
        },
        status: 'error',
        ts: Date.now(),
      });
      return;
    }

    const waveId = nonEmptyString(raw.waveId);
    const filePaths = Array.isArray(raw.filePaths)
      ? raw.filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : undefined;
    const reason = nonEmptyString(raw.reason);
    const allowPeerOverlap =
      typeof raw.allowPeerOverlap === 'boolean' ? raw.allowPeerOverlap : undefined;

    void Promise.resolve()
      .then(() =>
        handler({
          cwd,
          checkpointId,
          ...(waveId === undefined ? {} : { waveId }),
          ...(filePaths === undefined ? {} : { filePaths }),
          ...(reason === undefined ? {} : { reason }),
          ...(allowPeerOverlap === undefined ? {} : { allowPeerOverlap }),
        }),
      )
      .then((outcome) => {
        this.write(state, {
          type: 'flight_rollback_result',
          requestId,
          result: outcome.result,
          ...(outcome.result.status !== undefined ? { status: outcome.result.status } : {}),
          ...(outcome.result.peerConflictPaths !== undefined
            ? { peerConflictPaths: outcome.result.peerConflictPaths }
            : {}),
          ...(outcome.result.safeRollbackPaths !== undefined
            ? { safeRollbackPaths: outcome.result.safeRollbackPaths }
            : {}),
          ...(outcome.result.bashUntrackedPaths !== undefined
            ? { bashUntrackedPaths: outcome.result.bashUntrackedPaths }
            : {}),
          ...(outcome.timeline === undefined ? {} : { timeline: outcome.timeline }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'flight_rollback_result',
          requestId,
          result: {
            ok: false,
            status: 'error',
            checkpointId,
            restoredFiles: [],
            removedNewFiles: [],
            summary: error instanceof Error ? error.message : String(error),
            error: 'HANDLER_FAILED',
          },
          status: 'error',
          ts: Date.now(),
        });
      });
  }

  private handleApprovalAuditRefresh(state: ClientState): void {
    const handler = this.handlers?.onApprovalAuditRefresh;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'approval_audit_refresh',
        ok: false,
        detail: '审批审计服务未启用',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((audit) => {
        this.write(state, {
          type: 'approval_audit_update',
          audit,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'approval_audit_refresh',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleRevokeAlwaysAllowRule(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'revoke_always_allow_rule' }>,
  ): void {
    const handler = this.handlers?.onRevokeAlwaysAllowRule;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'revoke_always_allow_rule',
        ok: false,
        detail: '审批规则撤销服务未启用',
        ts: Date.now(),
      });
      return;
    }

    const raw = message as unknown as Record<string, unknown>;
    const sessionId = nonEmptyString(raw.sessionId);
    const ruleKey = nonEmptyString(raw.ruleKey);
    const clearAll = typeof raw.clearAll === 'boolean' ? raw.clearAll : undefined;

    void Promise.resolve()
      .then(() =>
        handler({
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(ruleKey === undefined ? {} : { ruleKey }),
          ...(clearAll === undefined ? {} : { clearAll }),
        }),
      )
      .then((audit) => {
        const ts = Date.now();
        this.write(state, {
          type: 'ack',
          requestType: 'revoke_always_allow_rule',
          ok: true,
          ts,
        });
        this.broadcast({
          type: 'approval_audit_update',
          audit,
          lastRuleNotice: clearAll === true ? '已清除全部会话豁免规则' : '已撤销会话豁免规则',
          ts,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'revoke_always_allow_rule',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleRollbackWaveCheckpoint(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'rollback_wave_checkpoint' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'rollback_wave_checkpoint 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    const waveId = nonEmptyString(raw.waveId);
    if (cwd === undefined || waveId === undefined) {
      this.write(state, {
        type: 'wave_checkpoint_result',
        requestId,
        action: 'rollback',
        cwd: cwd ?? '',
        waveId: waveId ?? '',
        ok: false,
        summary: 'rollback_wave_checkpoint 缺少 cwd 或 waveId',
        error: 'INVALID_REQUEST',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onRollbackWaveCheckpoint;
    if (handler === undefined) {
      this.write(state, {
        type: 'wave_checkpoint_result',
        requestId,
        action: 'rollback',
        cwd,
        waveId,
        ok: false,
        summary: '波次快照回退服务未启用',
        error: 'NOT_ENABLED',
        ts: Date.now(),
      });
      return;
    }

    const checkpointId = nonEmptyString(raw.checkpointId);
    const filePaths = Array.isArray(raw.filePaths)
      ? raw.filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : undefined;
    const reason = nonEmptyString(raw.reason);

    void Promise.resolve()
      .then(() =>
        handler({
          requestId,
          cwd,
          waveId,
          ...(checkpointId === undefined ? {} : { checkpointId }),
          ...(filePaths === undefined ? {} : { filePaths }),
          ...(reason === undefined ? {} : { reason }),
        }),
      )
      .then((result) => {
        const ts = Date.now();
        this.write(state, {
          type: 'wave_checkpoint_result',
          requestId,
          action: 'rollback',
          cwd,
          waveId,
          ok: result.ok,
          summary: result.summary,
          ...(result.restoredCount === undefined ? {} : { restoredCount: result.restoredCount }),
          ...(result.removedCount === undefined ? {} : { removedCount: result.removedCount }),
          ...(result.error === undefined ? {} : { error: result.error }),
          ts,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'wave_checkpoint_result',
          requestId,
          action: 'rollback',
          cwd,
          waveId,
          ok: false,
          summary: error instanceof Error ? error.message : String(error),
          error: 'HANDLER_FAILED',
          ts: Date.now(),
        });
      });
  }

  private handleUndoWaveRollback(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'undo_wave_rollback' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'undo_wave_rollback 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    const waveId = nonEmptyString(raw.waveId);
    if (cwd === undefined || waveId === undefined) {
      this.write(state, {
        type: 'wave_checkpoint_result',
        requestId,
        action: 'undo',
        cwd: cwd ?? '',
        waveId: waveId ?? '',
        ok: false,
        summary: 'undo_wave_rollback 缺少 cwd 或 waveId',
        error: 'INVALID_REQUEST',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onUndoWaveRollback;
    if (handler === undefined) {
      this.write(state, {
        type: 'wave_checkpoint_result',
        requestId,
        action: 'undo',
        cwd,
        waveId,
        ok: false,
        summary: '波次撤销回退服务未启用',
        error: 'NOT_ENABLED',
        ts: Date.now(),
      });
      return;
    }

    const checkpointId = nonEmptyString(raw.checkpointId);
    void Promise.resolve()
      .then(() =>
        handler({
          requestId,
          cwd,
          waveId,
          ...(checkpointId === undefined ? {} : { checkpointId }),
        }),
      )
      .then((result) => {
        const ts = Date.now();
        this.write(state, {
          type: 'wave_checkpoint_result',
          requestId,
          action: 'undo',
          cwd,
          waveId,
          ok: result.ok,
          summary: result.summary,
          ...(result.restoredCount === undefined ? {} : { restoredCount: result.restoredCount }),
          ...(result.removedCount === undefined ? {} : { removedCount: result.removedCount }),
          ...(result.error === undefined ? {} : { error: result.error }),
          ts,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'wave_checkpoint_result',
          requestId,
          action: 'undo',
          cwd,
          waveId,
          ok: false,
          summary: error instanceof Error ? error.message : String(error),
          error: 'HANDLER_FAILED',
          ts: Date.now(),
        });
      });
  }

  private runPolicyMutationAck(
    state: ClientState,
    requestType: string,
    execute: () => Promise<PolicyRuleMutationResult> | PolicyRuleMutationResult,
    fallbackError: string,
  ): void {
    void Promise.resolve()
      .then(execute)
      .then((result) => {
        const ts = Date.now();
        this.write(state, {
          type: 'ack',
          requestType,
          ok: result.ok,
          ...(result.ok
            ? result.notice === undefined
              ? {}
              : { detail: result.notice }
            : { detail: result.error ?? result.notice ?? fallbackError }),
          ts,
        });
        if (result.ok && result.audit !== undefined) {
          this.broadcast({
            type: 'approval_audit_update',
            audit: result.audit,
            ...(result.notice === undefined ? {} : { lastRuleNotice: result.notice }),
            ts,
          });
        }
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType,
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handlePolicyRuleDeleteCommon(
    state: ClientState,
    requestType: string,
    raw: Record<string, unknown>,
    handler:
      | ((payload: {
          readonly filePath: string;
          readonly ruleId: string;
        }) => Promise<PolicyRuleMutationResult> | PolicyRuleMutationResult)
      | undefined,
    fallbackError: string,
  ): void {
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType,
        ok: false,
        detail: '策略规则管理服务未启用',
        ts: Date.now(),
      });
      return;
    }

    const filePath = nonEmptyString(raw.filePath);
    const ruleId = nonEmptyString(raw.ruleId);
    if (filePath === undefined || ruleId === undefined) {
      this.write(state, {
        type: 'ack',
        requestType,
        ok: false,
        detail: `${requestType} 缺少 filePath 或 ruleId`,
        ts: Date.now(),
      });
      return;
    }

    this.runPolicyMutationAck(state, requestType, () => handler({ filePath, ruleId }), fallbackError);
  }

  private handlePolicyRuleUpsert(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'policy_rule_upsert' }>,
  ): void {
    const handler = this.handlers?.onPolicyRuleUpsert;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'policy_rule_upsert',
        ok: false,
        detail: '策略规则管理服务未启用',
        ts: Date.now(),
      });
      return;
    }

    const raw = message as unknown as Record<string, unknown>;
    const scopeRaw = nonEmptyString(raw.scope);
    const pattern = nonEmptyString(raw.pattern);
    const actionRaw = nonEmptyString(raw.action);
    const reason = nonEmptyString(raw.reason) ?? '';
    if (
      scopeRaw === undefined ||
      !POLICY_RULE_SCOPES.has(scopeRaw) ||
      pattern === undefined ||
      actionRaw === undefined ||
      !POLICY_RULE_ACTIONS.has(actionRaw) ||
      (raw.excludeProjects !== undefined && !Array.isArray(raw.excludeProjects))
    ) {
      this.write(state, {
        type: 'ack',
        requestType: 'policy_rule_upsert',
        ok: false,
        detail: 'policy_rule_upsert 参数无效（缺少 scope/pattern/action）',
        ts: Date.now(),
      });
      return;
    }

    const cwd = nonEmptyString(raw.cwd);
    const ruleId = nonEmptyString(raw.ruleId);
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined;
    const excludeProjects = normalizeStringArray(raw.excludeProjects);

    this.runPolicyMutationAck(
      state,
      'policy_rule_upsert',
      () =>
        handler({
          scope: scopeRaw as 'global' | 'private_project',
          ...(cwd === undefined ? {} : { cwd }),
          ...(ruleId === undefined ? {} : { ruleId }),
          pattern,
          action: actionRaw as 'deny' | 'confirm' | 'allow',
          reason,
          ...(enabled === undefined ? {} : { enabled }),
          ...(excludeProjects === undefined ? {} : { excludeProjects }),
        }),
      '策略规则保存失败',
    );
  }

  private handlePolicyRuleDelete(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'policy_rule_delete' }>,
  ): void {
    this.handlePolicyRuleDeleteCommon(
      state,
      'policy_rule_delete',
      message as unknown as Record<string, unknown>,
      this.handlers?.onPolicyRuleDelete,
      '策略规则删除失败',
    );
  }

  private handlePolicyCodeRuleUpsert(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'policy_code_rule_upsert' }>,
  ): void {
    const handler = this.handlers?.onPolicyCodeRuleUpsert;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'policy_code_rule_upsert',
        ok: false,
        detail: '策略规则管理服务未启用',
        ts: Date.now(),
      });
      return;
    }

    const raw = message as unknown as Record<string, unknown>;
    const scopeRaw = nonEmptyString(raw.scope);
    const cwd = nonEmptyString(raw.cwd);
    const files = normalizeStringArray(raw.files);
    const severityRaw = nonEmptyString(raw.severity);
    const reason = nonEmptyString(raw.reason);
    const protectPathRaw = raw.protectPath;
    const protectPath = protectPathRaw === true;
    const forbidPattern = nonEmptyString(raw.forbidPattern);
    const forbidImportsFromRaw = raw.forbidImportsFrom;
    const forbidImportsFrom =
      forbidImportsFromRaw !== undefined ? normalizeStringArray(forbidImportsFromRaw) : undefined;
    const commentPolicyRaw = raw.commentPolicy;
    let commentPolicy:
      | {
          readonly mode: 'off' | 'structured_only';
          readonly allowUrls?: boolean;
          readonly allowIssueRefs?: boolean;
          readonly issueRefPattern?: string;
          readonly allowLanguageDocLinks?: boolean;
          readonly allowDocstrings?: boolean;
          readonly scope?: 'added_lines_only' | 'whole_file';
        }
      | undefined;
    let commentPolicyInvalid = false;
    if (commentPolicyRaw !== undefined) {
      if (
        !isPlainObject(commentPolicyRaw) ||
        (commentPolicyRaw.mode !== 'off' && commentPolicyRaw.mode !== 'structured_only')
      ) {
        commentPolicyInvalid = true;
      } else {
        const scopeVal = commentPolicyRaw.scope;
        if (scopeVal !== undefined && scopeVal !== 'added_lines_only' && scopeVal !== 'whole_file') {
          commentPolicyInvalid = true;
        } else {
          const issueRefPattern = nonEmptyString(commentPolicyRaw.issueRefPattern);
          commentPolicy = {
            mode: commentPolicyRaw.mode,
            ...(typeof commentPolicyRaw.allowUrls === 'boolean'
              ? { allowUrls: commentPolicyRaw.allowUrls }
              : {}),
            ...(typeof commentPolicyRaw.allowIssueRefs === 'boolean'
              ? { allowIssueRefs: commentPolicyRaw.allowIssueRefs }
              : {}),
            ...(issueRefPattern !== undefined ? { issueRefPattern } : {}),
            ...(typeof commentPolicyRaw.allowLanguageDocLinks === 'boolean'
              ? { allowLanguageDocLinks: commentPolicyRaw.allowLanguageDocLinks }
              : {}),
            ...(typeof commentPolicyRaw.allowDocstrings === 'boolean'
              ? { allowDocstrings: commentPolicyRaw.allowDocstrings }
              : {}),
            ...(scopeVal !== undefined ? { scope: scopeVal } : {}),
          };
        }
      }
    }

    const hasRuleBody =
      protectPath ||
      forbidPattern !== undefined ||
      (forbidImportsFrom !== undefined && forbidImportsFrom.length > 0) ||
      commentPolicy !== undefined;

    if (
      scopeRaw === undefined ||
      !POLICY_RULE_SCOPES.has(scopeRaw) ||
      (scopeRaw === 'private_project' && cwd === undefined) ||
      files === undefined ||
      files.length === 0 ||
      severityRaw === undefined ||
      !POLICY_RULE_SEVERITIES.has(severityRaw) ||
      reason === undefined ||
      (protectPathRaw !== undefined && typeof protectPathRaw !== 'boolean') ||
      (forbidImportsFromRaw !== undefined && !Array.isArray(forbidImportsFromRaw)) ||
      commentPolicyInvalid ||
      !hasRuleBody ||
      (raw.exclude !== undefined && !Array.isArray(raw.exclude)) ||
      (raw.excludeProjects !== undefined && !Array.isArray(raw.excludeProjects))
    ) {
      this.write(state, {
        type: 'ack',
        requestType: 'policy_code_rule_upsert',
        ok: false,
        detail:
          'policy_code_rule_upsert 参数无效（需提供合法 scope/files/severity/reason 与 forbidPattern/forbidImportsFrom/commentPolicy/protectPath 之一）',
        ts: Date.now(),
      });
      return;
    }

    const ruleId = nonEmptyString(raw.ruleId);
    const exclude = normalizeStringArray(raw.exclude);
    const excludeProjects = normalizeStringArray(raw.excludeProjects);
    const ignoreCommentLines =
      typeof raw.ignoreCommentLines === 'boolean' ? raw.ignoreCommentLines : undefined;
    const fixHint = nonEmptyString(raw.fixHint);
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined;

    this.runPolicyMutationAck(
      state,
      'policy_code_rule_upsert',
      () =>
        handler({
          scope: scopeRaw as 'global' | 'private_project',
          ...(cwd === undefined ? {} : { cwd }),
          ...(ruleId === undefined ? {} : { ruleId }),
          files,
          ...(exclude === undefined ? {} : { exclude }),
          ...(forbidPattern === undefined ? {} : { forbidPattern }),
          ...(forbidImportsFrom === undefined || forbidImportsFrom.length === 0
            ? {}
            : { forbidImportsFrom }),
          ...(commentPolicy === undefined ? {} : { commentPolicy }),
          ...(protectPathRaw === undefined ? {} : { protectPath }),
          ...(ignoreCommentLines === undefined ? {} : { ignoreCommentLines }),
          severity: severityRaw as 'red' | 'amber',
          reason,
          ...(fixHint === undefined ? {} : { fixHint }),
          ...(enabled === undefined ? {} : { enabled }),
          ...(excludeProjects === undefined ? {} : { excludeProjects }),
        }),
      '代码红线保存失败',
    );
  }

  private handlePolicyCodeRuleDelete(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'policy_code_rule_delete' }>,
  ): void {
    this.handlePolicyRuleDeleteCommon(
      state,
      'policy_code_rule_delete',
      message as unknown as Record<string, unknown>,
      this.handlers?.onPolicyCodeRuleDelete,
      '代码红线删除失败',
    );
  }

  private handlePolicyDeliveryContractUpsert(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'policy_delivery_contract_upsert' }>,
  ): void {
    const handler = this.handlers?.onPolicyDeliveryContractUpsert;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'policy_delivery_contract_upsert',
        ok: false,
        detail: '策略规则管理服务未启用',
        ts: Date.now(),
      });
      return;
    }

    const raw = message as unknown as Record<string, unknown>;
    const scopeRaw = nonEmptyString(raw.scope);
    const cwd = nonEmptyString(raw.cwd);
    const whenModified = normalizeStringArray(raw.whenModified);
    const requireVerify = normalizeStringArray(raw.requireVerify);
    const label = nonEmptyString(raw.label);
    const verifyHint = nonEmptyString(raw.verifyHint);

    if (
      scopeRaw === undefined ||
      !POLICY_RULE_SCOPES.has(scopeRaw) ||
      (scopeRaw === 'private_project' && cwd === undefined) ||
      whenModified === undefined ||
      whenModified.length === 0 ||
      requireVerify === undefined ||
      requireVerify.length === 0 ||
      label === undefined ||
      verifyHint === undefined ||
      (raw.exclude !== undefined && !Array.isArray(raw.exclude)) ||
      (raw.excludeProjects !== undefined && !Array.isArray(raw.excludeProjects))
    ) {
      this.write(state, {
        type: 'ack',
        requestType: 'policy_delivery_contract_upsert',
        ok: false,
        detail:
          'policy_delivery_contract_upsert 参数无效（需提供合法 scope/whenModified/requireVerify/label/verifyHint）',
        ts: Date.now(),
      });
      return;
    }

    const ruleId = nonEmptyString(raw.ruleId);
    const exclude = normalizeStringArray(raw.exclude);
    const excludeProjects = normalizeStringArray(raw.excludeProjects);
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined;

    this.runPolicyMutationAck(
      state,
      'policy_delivery_contract_upsert',
      () =>
        handler({
          scope: scopeRaw as 'global' | 'private_project',
          ...(cwd === undefined ? {} : { cwd }),
          ...(ruleId === undefined ? {} : { ruleId }),
          whenModified,
          ...(exclude === undefined ? {} : { exclude }),
          requireVerify,
          label,
          verifyHint,
          ...(enabled === undefined ? {} : { enabled }),
          ...(excludeProjects === undefined ? {} : { excludeProjects }),
        }),
      '交付契约保存失败',
    );
  }

  private handlePolicyDeliveryContractDelete(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'policy_delivery_contract_delete' }>,
  ): void {
    this.handlePolicyRuleDeleteCommon(
      state,
      'policy_delivery_contract_delete',
      message as unknown as Record<string, unknown>,
      this.handlers?.onPolicyDeliveryContractDelete,
      '交付契约删除失败',
    );
  }

  private handleRecordLiveCorrection(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'record_live_correction' }>,
  ): void {
    const handler = this.handlers?.onRecordLiveCorrection;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'record_live_correction',
        ok: false,
        detail: '实时纠偏采集服务未启用',
        ts: Date.now(),
      });
      return;
    }

    const raw = message as unknown as Record<string, unknown>;
    const kindRaw = nonEmptyString(raw.kind);
    const agent = nonEmptyString(raw.agent);
    const title = nonEmptyString(raw.title);
    if (
      kindRaw === undefined ||
      !LIVE_CORRECTION_KINDS.has(kindRaw) ||
      agent === undefined ||
      title === undefined
    ) {
      this.write(state, {
        type: 'ack',
        requestType: 'record_live_correction',
        ok: false,
        detail: 'record_live_correction 参数无效（缺少 kind/agent/title）',
        ts: Date.now(),
      });
      return;
    }

    const cwd = nonEmptyString(raw.cwd);
    const projectName = nonEmptyString(raw.projectName);
    const detail = nonEmptyString(raw.detail);
    const command = nonEmptyString(raw.command);
    const reason = nonEmptyString(raw.reason);
    const sessionId = nonEmptyString(raw.sessionId);

    void Promise.resolve()
      .then(() =>
        handler({
          kind: kindRaw as LiveCorrectionKind,
          agent,
          ...(cwd === undefined ? {} : { cwd }),
          ...(projectName === undefined ? {} : { projectName }),
          title,
          ...(detail === undefined ? {} : { detail }),
          ...(command === undefined ? {} : { command }),
          ...(reason === undefined ? {} : { reason }),
          ...(sessionId === undefined ? {} : { sessionId }),
        }),
      )
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'record_live_correction',
          ok: true,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'record_live_correction',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleHeadlessSteerEnqueue(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'headless_steer_enqueue' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'headless_steer_enqueue 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    const modeRaw = nonEmptyString(raw.mode);
    const mode =
      modeRaw === 'soft_inject' || modeRaw === 'hard_brake' ? modeRaw : undefined;
    const steerMessage = typeof raw.message === 'string' ? raw.message.trim() : '';
    const attachments = normalizeAttachments(raw.attachments);
    if (
      cwd === undefined ||
      mode === undefined ||
      (steerMessage.length === 0 && attachments.length === 0)
    ) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'steer_enqueue',
        cwd: cwd ?? '',
        ok: false,
        summary: 'headless_steer_enqueue 参数无效（缺少 cwd/mode/message）',
        error: 'INVALID_REQUEST',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onHeadlessSteerEnqueue;
    if (handler === undefined) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'steer_enqueue',
        cwd,
        ok: false,
        summary: '无窗实时纠偏服务未启用',
        error: 'NOT_ENABLED',
        ts: Date.now(),
      });
      return;
    }

    const sessionId = nonEmptyString(raw.sessionId);
    const terminateStalledProcess =
      typeof raw.terminateStalledProcess === 'boolean' ? raw.terminateStalledProcess : undefined;
    void Promise.resolve()
      .then(() =>
        handler({
          requestId,
          cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
          mode,
          message: steerMessage,
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(terminateStalledProcess === undefined ? {} : { terminateStalledProcess }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'steer_enqueue',
          cwd,
          ok: result.ok,
          summary: result.summary,
          ...(result.error === undefined ? {} : { error: result.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'steer_enqueue',
          cwd,
          ok: false,
          summary: error instanceof Error ? error.message : String(error),
          error: 'HANDLER_FAILED',
          ts: Date.now(),
        });
      });
  }

  private handleHeadlessSteerClear(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'headless_steer_clear' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'headless_steer_clear 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    if (cwd === undefined) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'steer_clear',
        cwd: '',
        ok: false,
        summary: 'headless_steer_clear 缺少 cwd',
        error: 'INVALID_REQUEST',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onHeadlessSteerClear;
    if (handler === undefined) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'steer_clear',
        cwd,
        ok: false,
        summary: '无窗实时纠偏清理服务未启用',
        error: 'NOT_ENABLED',
        ts: Date.now(),
      });
      return;
    }

    const sessionId = nonEmptyString(raw.sessionId);
    void Promise.resolve()
      .then(() =>
        handler({
          requestId,
          cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'steer_clear',
          cwd,
          ok: result.ok,
          summary: result.summary,
          ...(result.error === undefined ? {} : { error: result.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'steer_clear',
          cwd,
          ok: false,
          summary: error instanceof Error ? error.message : String(error),
          error: 'HANDLER_FAILED',
          ts: Date.now(),
        });
      });
  }

  private handleSessionForceSettle(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'session_force_settle' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'session_force_settle 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const cwd = nonEmptyString(raw.cwd);
    const sessionId = nonEmptyString(raw.sessionId);
    const reason = nonEmptyString(raw.reason);
    if (cwd === undefined) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'force_settle',
        cwd: '',
        ...(sessionId === undefined ? {} : { sessionId }),
        ok: false,
        summary: 'session_force_settle 缺少 cwd',
        error: 'INVALID_REQUEST',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onSessionForceSettle;
    if (handler === undefined) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'force_settle',
        cwd,
        ...(sessionId === undefined ? {} : { sessionId }),
        ok: false,
        summary: '会话强制收口服务未启用',
        error: 'NOT_ENABLED',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          requestId,
          cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(reason === undefined ? {} : { reason }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'force_settle',
          cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
          ok: result.ok,
          summary: result.summary,
          ...(result.error === undefined ? {} : { error: result.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'force_settle',
          cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
          ok: false,
          summary: error instanceof Error ? error.message : String(error),
          error: 'HANDLER_FAILED',
          ts: Date.now(),
        });
      });
  }

  private handleOrchestratorPostComment(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'orchestrator_post_comment' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'orchestrator_post_comment 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    const provider = nonEmptyString(raw.provider);
    const issueId = nonEmptyString(raw.issueId);
    const content = typeof raw.content === 'string' ? raw.content.trim() : '';
    const cwd = nonEmptyString(raw.cwd);
    const attachments = normalizeAttachments(raw.attachments);
    if (
      provider === undefined ||
      issueId === undefined ||
      (content.length === 0 && attachments.length === 0)
    ) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'post_comment',
        cwd: cwd ?? '',
        ok: false,
        summary: 'orchestrator_post_comment 参数无效（缺少 provider/issueId/content）',
        error: 'INVALID_REQUEST',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onOrchestratorPostComment;
    if (handler === undefined) {
      this.write(state, {
        type: 'headless_control_result',
        requestId,
        action: 'post_comment',
        cwd: cwd ?? '',
        ok: false,
        summary: '编排平台追评服务未启用',
        error: 'NOT_ENABLED',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          requestId,
          provider,
          issueId,
          ...(cwd === undefined ? {} : { cwd }),
          content,
          ...(attachments.length === 0 ? {} : { attachments }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'post_comment',
          cwd: cwd ?? '',
          ok: result.ok,
          summary: result.summary,
          ...(result.error === undefined ? {} : { error: result.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'headless_control_result',
          requestId,
          action: 'post_comment',
          cwd: cwd ?? '',
          ok: false,
          summary: error instanceof Error ? error.message : String(error),
          error: 'HANDLER_FAILED',
          ts: Date.now(),
        });
      });
  }

  private handleNotifyConfigGet(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'notify_config_get' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const handler = this.handlers?.onNotifyConfigGet;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'notify_config_get',
        ok: false,
        detail: '远程通知配置服务未启用',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((snapshot) => {
        this.write(state, {
          type: 'notify_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          config: snapshot.config,
          ...(snapshot.presenceState === undefined
            ? {}
            : { presenceState: snapshot.presenceState }),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'notify_config_get',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleNotifyConfigUpdate(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'notify_config_update' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'notify_config_update 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }
    if (!isPlainObject(raw.config)) {
      this.write(state, {
        type: 'ack',
        requestType: 'notify_config_update',
        ok: false,
        detail: 'notify_config_update 缺少有效的 config 对象',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onNotifyConfigUpdate;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'notify_config_update',
        ok: false,
        detail: '远程通知配置更新服务未启用',
        ts: Date.now(),
      });
      return;
    }

    const config = raw.config as unknown as RemoteNotifyConfig;
    void Promise.resolve()
      .then(() => handler(config))
      .then((result) => {
        if (result.ok && result.config !== undefined) {
          this.write(state, {
            type: 'notify_config_snapshot',
            requestId,
            config: result.config,
            ...(result.presenceState === undefined
              ? {}
              : { presenceState: result.presenceState }),
          });
          this.broadcast({
            type: 'notify_config_snapshot',
            config: result.config,
            ...(result.presenceState === undefined
              ? {}
              : { presenceState: result.presenceState }),
          });
          return;
        }
        if (result.config !== undefined) {
          this.write(state, {
            type: 'notify_config_snapshot',
            requestId,
            config: result.config,
            ...(result.presenceState === undefined
              ? {}
              : { presenceState: result.presenceState }),
            error: result.error ?? '保存远程通知配置失败',
          });
          return;
        }
        this.write(state, {
          type: 'ack',
          requestType: 'notify_config_update',
          ok: false,
          detail: result.error ?? '保存远程通知配置失败',
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'notify_config_update',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleNotifyTest(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'notify_test' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'notify_test 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onNotifyTest;
    if (handler === undefined) {
      this.write(state, {
        type: 'notify_test_result',
        requestId,
        ok: false,
        summary: '通知测试服务未启用',
      });
      return;
    }

    const channelId = nonEmptyString(raw.channelId);
    void Promise.resolve()
      .then(() => handler(channelId))
      .then((result) => {
        this.write(state, {
          type: 'notify_test_result',
          requestId,
          ok: result.ok,
          summary: result.summary,
          ...(result.results === undefined ? {} : { results: result.results }),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'notify_test_result',
          requestId,
          ok: false,
          summary: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private writeWorktreeInvalid(
    state: ClientState,
    requestId: string,
    action: WorktreeActionKind,
    summary: string,
    extra?: { readonly mainRepoRoot?: string; readonly worktreePath?: string; readonly branch?: string },
  ): void {
    this.write(state, {
      type: 'worktree_action_result',
      requestId,
      result: {
        action,
        ok: false,
        summary,
        ...(extra?.mainRepoRoot === undefined ? {} : { mainRepoRoot: extra.mainRepoRoot }),
        ...(extra?.worktreePath === undefined ? {} : { worktreePath: extra.worktreePath }),
        ...(extra?.branch === undefined ? {} : { branch: extra.branch }),
        error: 'INVALID_REQUEST',
      },
    });
  }

  private writeWorktreeNotEnabled(
    state: ClientState,
    requestId: string,
    action: WorktreeActionKind,
    extra?: { readonly mainRepoRoot?: string; readonly worktreePath?: string; readonly branch?: string },
  ): void {
    this.write(state, {
      type: 'worktree_action_result',
      requestId,
      result: {
        action,
        ok: false,
        summary: 'Worktree 管理服务未启用',
        ...(extra?.mainRepoRoot === undefined ? {} : { mainRepoRoot: extra.mainRepoRoot }),
        ...(extra?.worktreePath === undefined ? {} : { worktreePath: extra.worktreePath }),
        ...(extra?.branch === undefined ? {} : { branch: extra.branch }),
        error: 'NOT_ENABLED',
      },
    });
  }

  private handleWorktreeCreate(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'worktree_create' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'worktree_create 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }

    const repoRoot = nonEmptyString(raw.repoRoot);
    const branchSlug = nonEmptyString(raw.branchSlug);
    if (repoRoot === undefined || branchSlug === undefined) {
      this.writeWorktreeInvalid(state, requestId, 'create', 'worktree_create 缺少 repoRoot 或 branchSlug');
      return;
    }

    const handler = this.handlers?.onWorktreeCreate;
    if (handler === undefined) {
      this.writeWorktreeNotEnabled(state, requestId, 'create');
      return;
    }

    const baseRef = nonEmptyString(raw.baseRef);
    const targetDir = nonEmptyString(raw.targetDir);
    void Promise.resolve()
      .then(() =>
        handler({
          repoRoot,
          branchSlug,
          ...(baseRef === undefined ? {} : { baseRef }),
          ...(targetDir === undefined ? {} : { targetDir }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result: {
            action: 'create',
            ok: false,
            summary: error instanceof Error ? error.message : String(error),
            error: 'HANDLER_FAILED',
          },
        });
      });
  }

  private handleWorktreeInspect(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'worktree_inspect' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'worktree_inspect 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }

    const worktreePath = nonEmptyString(raw.worktreePath);
    if (worktreePath === undefined) {
      this.writeWorktreeInvalid(state, requestId, 'inspect', 'worktree_inspect 缺少 worktreePath');
      return;
    }

    const handler = this.handlers?.onWorktreeInspect;
    if (handler === undefined) {
      this.writeWorktreeNotEnabled(state, requestId, 'inspect', { worktreePath });
      return;
    }

    const baseRef = nonEmptyString(raw.baseRef);
    void Promise.resolve()
      .then(() =>
        handler({
          worktreePath,
          ...(baseRef === undefined ? {} : { baseRef }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result: {
            action: 'inspect',
            ok: false,
            summary: error instanceof Error ? error.message : String(error),
            worktreePath,
            error: 'HANDLER_FAILED',
          },
        });
      });
  }

  private handleWorktreeMergeBack(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'worktree_merge_back' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'worktree_merge_back 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }

    const mainRepoRoot = nonEmptyString(raw.mainRepoRoot);
    const worktreePath = nonEmptyString(raw.worktreePath);
    const branch = nonEmptyString(raw.branch);
    const strategyRaw = nonEmptyString(raw.strategy);
    if (
      mainRepoRoot === undefined ||
      worktreePath === undefined ||
      branch === undefined ||
      (strategyRaw !== undefined && strategyRaw !== 'merge_no_ff' && strategyRaw !== 'squash')
    ) {
      this.writeWorktreeInvalid(
        state,
        requestId,
        'merge_back',
        'worktree_merge_back 参数无效（缺少 mainRepoRoot/worktreePath/branch 或 strategy 非法）',
        {
          ...(mainRepoRoot === undefined ? {} : { mainRepoRoot }),
          ...(worktreePath === undefined ? {} : { worktreePath }),
          ...(branch === undefined ? {} : { branch }),
        },
      );
      return;
    }

    const handler = this.handlers?.onWorktreeMergeBack;
    if (handler === undefined) {
      this.writeWorktreeNotEnabled(state, requestId, 'merge_back', {
        mainRepoRoot,
        worktreePath,
        branch,
      });
      return;
    }

    const strategy = strategyRaw as WorktreeMergeStrategy | undefined;
    void Promise.resolve()
      .then(() =>
        handler({
          mainRepoRoot,
          worktreePath,
          branch,
          ...(strategy === undefined ? {} : { strategy }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result: {
            action: 'merge_back',
            ok: false,
            summary: error instanceof Error ? error.message : String(error),
            mainRepoRoot,
            worktreePath,
            branch,
            error: 'HANDLER_FAILED',
          },
        });
      });
  }

  private handleWorktreeRemove(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'worktree_remove' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    if (requestId === undefined) {
      this.write(state, {
        type: 'error',
        message: 'worktree_remove 缺少必要字段（requestId）',
        ts: Date.now(),
      });
      return;
    }

    const mainRepoRoot = nonEmptyString(raw.mainRepoRoot);
    const worktreePath = nonEmptyString(raw.worktreePath);
    if (mainRepoRoot === undefined || worktreePath === undefined) {
      this.writeWorktreeInvalid(
        state,
        requestId,
        'remove',
        'worktree_remove 缺少 mainRepoRoot 或 worktreePath',
        {
          ...(mainRepoRoot === undefined ? {} : { mainRepoRoot }),
          ...(worktreePath === undefined ? {} : { worktreePath }),
        },
      );
      return;
    }

    const handler = this.handlers?.onWorktreeRemove;
    if (handler === undefined) {
      this.writeWorktreeNotEnabled(state, requestId, 'remove', {
        mainRepoRoot,
        worktreePath,
      });
      return;
    }

    const deleteBranch = typeof raw.deleteBranch === 'boolean' ? raw.deleteBranch : undefined;
    const force = typeof raw.force === 'boolean' ? raw.force : undefined;
    void Promise.resolve()
      .then(() =>
        handler({
          mainRepoRoot,
          worktreePath,
          ...(deleteBranch === undefined ? {} : { deleteBranch }),
          ...(force === undefined ? {} : { force }),
        }),
      )
      .then((result) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result,
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'worktree_action_result',
          requestId,
          result: {
            action: 'remove',
            ok: false,
            summary: error instanceof Error ? error.message : String(error),
            mainRepoRoot,
            worktreePath,
            error: 'HANDLER_FAILED',
          },
        });
      });
  }

  private emitContextPolicySnapshot(state: ClientState, snapshot: ContextPolicySnapshot): void {
    const msg: IpcServerMessage = {
      type: 'context_policy_snapshot',
      snapshot,
    };
    this.write(state, msg);
    let payload: string;
    try {
      payload = `${JSON.stringify(msg)}\n`;
    } catch {
      return;
    }
    for (const client of [...this.clients]) {
      if (client === state || !client.subscribed) continue;
      if (!this.writeRaw(client, payload)) {
        this.dropClient(client);
      }
    }
  }

  private handleCacheKeepaliveAuditGet(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'cache_keepalive_audit_get' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    let windowDays: number | undefined;
    let limit: number | undefined;
    if (raw.windowDays !== undefined) {
      if (
        typeof raw.windowDays !== 'number' ||
        !Number.isFinite(raw.windowDays) ||
        raw.windowDays <= 0
      ) {
        const msg = 'cache_keepalive_audit_get 参数 windowDays 非法（必须为正数）';
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_audit_get',
          ok: false,
          detail: msg,
          message: msg,
          ts: Date.now(),
        });
        return;
      }
      windowDays = Math.floor(raw.windowDays);
    }
    if (raw.limit !== undefined) {
      if (typeof raw.limit !== 'number' || !Number.isFinite(raw.limit) || raw.limit <= 0) {
        const msg = 'cache_keepalive_audit_get 参数 limit 非法（必须为正数）';
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_audit_get',
          ok: false,
          detail: msg,
          message: msg,
          ts: Date.now(),
        });
        return;
      }
      limit = Math.floor(raw.limit);
    }

    const req =
      windowDays === undefined && limit === undefined
        ? undefined
        : {
            ...(windowDays === undefined ? {} : { windowDays }),
            ...(limit === undefined ? {} : { limit }),
          };
    const handler = this.handlers?.onCacheKeepaliveAuditGet;
    if (handler === undefined) {
      const cached = this.handlers?.getCacheKeepaliveAuditSnapshot?.(req);
      if (cached !== undefined) {
        const ts = Date.now();
        this.write(state, { type: 'cache_keepalive_audit_snapshot', snapshot: cached, ts });
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_audit_get',
          ok: true,
          ts,
        });
        return;
      }
      this.write(state, {
        type: 'ack',
        requestType: 'cache_keepalive_audit_get',
        ok: false,
        detail: '缓存保活审计处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(req))
      .then((snapshot) => {
        const ts = Date.now();
        this.write(state, { type: 'cache_keepalive_audit_snapshot', snapshot, ts });
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_audit_get',
          ok: true,
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_audit_get',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleCacheKeepaliveAuditClear(state: ClientState): void {
    const handler = this.handlers?.onCacheKeepaliveAuditClear;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'cache_keepalive_audit_clear',
        ok: false,
        detail: '缓存保活审计处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((maybeSnapshot) => {
        const snapshot = maybeSnapshot ?? this.handlers?.getCacheKeepaliveAuditSnapshot?.();
        const ts = Date.now();
        if (snapshot !== undefined) {
          this.broadcastCacheKeepaliveAudit(snapshot);
        }
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_audit_clear',
          ok: true,
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_audit_clear',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleCacheKeepaliveSidecarInstall(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'cache_keepalive_sidecar_install' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    if (raw.uninstall !== undefined && typeof raw.uninstall !== 'boolean') {
      const msg = 'cache_keepalive_sidecar_install 参数 uninstall 非法（必须为布尔值）';
      this.write(state, {
        type: 'ack',
        requestType: 'cache_keepalive_sidecar_install',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onCacheKeepaliveSidecarInstall;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'cache_keepalive_sidecar_install',
        ok: false,
        detail: 'Antigravity 保活 Sidecar 安装处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    const req = raw.uninstall === undefined ? {} : { uninstall: raw.uninstall };
    void Promise.resolve()
      .then(() => handler(req))
      .then((result) => {
        const ts = Date.now();
        this.broadcastCacheKeepaliveAudit(result.snapshot);
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_sidecar_install',
          ok: result.ok,
          detail: result.message,
          message: result.message,
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'cache_keepalive_sidecar_install',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleAutoCompactAuditGet(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'auto_compact_audit_get' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    let windowDays: number | undefined;
    let limit: number | undefined;
    if (raw.windowDays !== undefined) {
      if (
        typeof raw.windowDays !== 'number' ||
        !Number.isFinite(raw.windowDays) ||
        raw.windowDays <= 0
      ) {
        const msg = 'auto_compact_audit_get 参数 windowDays 非法（必须为正数）';
        this.write(state, {
          type: 'ack',
          requestType: 'auto_compact_audit_get',
          ok: false,
          detail: msg,
          message: msg,
          ts: Date.now(),
        });
        return;
      }
      windowDays = Math.floor(raw.windowDays);
    }
    if (raw.limit !== undefined) {
      if (typeof raw.limit !== 'number' || !Number.isFinite(raw.limit) || raw.limit <= 0) {
        const msg = 'auto_compact_audit_get 参数 limit 非法（必须为正数）';
        this.write(state, {
          type: 'ack',
          requestType: 'auto_compact_audit_get',
          ok: false,
          detail: msg,
          message: msg,
          ts: Date.now(),
        });
        return;
      }
      limit = Math.floor(raw.limit);
    }

    const req =
      windowDays === undefined && limit === undefined
        ? undefined
        : {
            ...(windowDays === undefined ? {} : { windowDays }),
            ...(limit === undefined ? {} : { limit }),
          };
    const handler = this.handlers?.onAutoCompactAuditGet;
    if (handler === undefined) {
      const cached = this.handlers?.getAutoCompactAuditSnapshot?.(req);
      if (cached !== undefined) {
        const ts = Date.now();
        this.write(state, { type: 'auto_compact_audit_snapshot', snapshot: cached, ts });
        this.write(state, {
          type: 'ack',
          requestType: 'auto_compact_audit_get',
          ok: true,
          ts,
        });
        return;
      }
      this.write(state, {
        type: 'ack',
        requestType: 'auto_compact_audit_get',
        ok: false,
        detail: '自动压缩审计处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(req))
      .then((snapshot) => {
        const ts = Date.now();
        this.write(state, { type: 'auto_compact_audit_snapshot', snapshot, ts });
        this.write(state, {
          type: 'ack',
          requestType: 'auto_compact_audit_get',
          ok: true,
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'auto_compact_audit_get',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleAutoCompactAuditClear(state: ClientState): void {
    const handler = this.handlers?.onAutoCompactAuditClear;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'auto_compact_audit_clear',
        ok: false,
        detail: '自动压缩审计处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((maybeSnapshot) => {
        const snapshot = maybeSnapshot ?? this.handlers?.getAutoCompactAuditSnapshot?.();
        const ts = Date.now();
        if (snapshot !== undefined) {
          this.broadcastAutoCompactAudit(snapshot);
        }
        this.write(state, {
          type: 'ack',
          requestType: 'auto_compact_audit_clear',
          ok: true,
          ts,
        });
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'auto_compact_audit_clear',
          ok: false,
          detail,
          message: detail,
          ts: Date.now(),
        });
      });
  }

  private handleContextPolicyGet(state: ClientState): void {
    const handler = this.handlers?.onContextPolicyGet;
    if (handler === undefined) {
      const cached = this.handlers?.getContextPolicySnapshot?.();
      if (cached !== undefined) {
        this.write(state, { type: 'context_policy_snapshot', snapshot: cached });
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_get',
          ok: true,
          ts: Date.now(),
        });
        return;
      }
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_get',
        ok: false,
        detail: '上下文策略处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((snapshot) => {
        this.write(state, { type: 'context_policy_snapshot', snapshot });
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_get',
          ok: true,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_get',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleContextPolicyUpdate(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'context_policy_update' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const target = nonEmptyString(raw.target);
    const preset = nonEmptyString(raw.preset);
    const rawSourceId = raw.sourceId === undefined ? undefined : nonEmptyString(raw.sourceId);
    const forceTakeover = typeof raw.forceTakeover === 'boolean' ? raw.forceTakeover : undefined;

    if (target !== 'headless_default' && target !== 'agent') {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_update',
        ok: false,
        detail: 'context_policy_update 参数 target 非法',
        ts: Date.now(),
      });
      return;
    }
    if (preset === undefined || !CONTEXT_COMPACT_PRESETS_SET.has(preset)) {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_update',
        ok: false,
        detail: 'context_policy_update 参数 preset 非法',
        ts: Date.now(),
      });
      return;
    }
    if (target === 'agent') {
      if (rawSourceId === undefined || !MANAGED_SOURCE_IDS.has(rawSourceId)) {
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_update',
          ok: false,
          detail: 'context_policy_update 缺少或包含非法的 sourceId',
          ts: Date.now(),
        });
        return;
      }
    } else if (raw.sourceId !== undefined && (rawSourceId === undefined || !MANAGED_SOURCE_IDS.has(rawSourceId))) {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_update',
        ok: false,
        detail: 'context_policy_update 参数 sourceId 非法',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onContextPolicyUpdate;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_update',
        ok: false,
        detail: '上下文策略处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          target,
          ...(rawSourceId === undefined ? {} : { sourceId: rawSourceId as ManagedAgentSourceId }),
          preset: preset as ContextCompactPresetId,
          ...(forceTakeover === undefined ? {} : { forceTakeover }),
        }),
      )
      .then((snapshot) => {
        this.emitContextPolicySnapshot(state, snapshot);
        const matchedAgent =
          rawSourceId !== undefined
            ? snapshot.agents.find((a) => a.sourceId === rawSourceId)
            : undefined;
        const syncFailed = matchedAgent?.syncStatus === 'error';
        const detail = syncFailed ? matchedAgent?.statusNote : undefined;
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_update',
          ok: !syncFailed,
          ...(detail === undefined ? {} : { detail }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_update',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleContextPolicyResetAgent(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'context_policy_reset_agent' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const sourceId = nonEmptyString(raw.sourceId);
    if (sourceId === undefined || !MANAGED_SOURCE_IDS.has(sourceId)) {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_reset_agent',
        ok: false,
        detail: 'context_policy_reset_agent 参数 sourceId 非法',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onContextPolicyResetAgent;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_reset_agent',
        ok: false,
        detail: '上下文策略处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ sourceId: sourceId as ManagedAgentSourceId }))
      .then((snapshot) => {
        this.emitContextPolicySnapshot(state, snapshot);
        const agent = snapshot.agents.find((a) => a.sourceId === sourceId);
        const syncFailed = agent?.syncStatus === 'error';
        const detail = syncFailed ? agent?.statusNote : undefined;
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_reset_agent',
          ok: !syncFailed,
          ...(detail === undefined ? {} : { detail }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_reset_agent',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleContextPolicyAdoptExternal(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'context_policy_adopt_external' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const sourceId = nonEmptyString(raw.sourceId);
    if (sourceId === undefined || !MANAGED_SOURCE_IDS.has(sourceId)) {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_adopt_external',
        ok: false,
        detail: 'context_policy_adopt_external 参数 sourceId 非法',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onContextPolicyAdoptExternal;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'context_policy_adopt_external',
        ok: false,
        detail: '上下文策略处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ sourceId: sourceId as ManagedAgentSourceId }))
      .then((snapshot) => {
        this.emitContextPolicySnapshot(state, snapshot);
        const agent = snapshot.agents.find((a) => a.sourceId === sourceId);
        const syncFailed = agent?.syncStatus === 'error';
        const detail = syncFailed ? agent?.statusNote : undefined;
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_adopt_external',
          ok: !syncFailed,
          ...(detail === undefined ? {} : { detail }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'context_policy_adopt_external',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private emitOtlpReceiverStatus(state: ClientState, status: OtlpReceiverStatus): void {
    const msg: IpcServerMessage = {
      type: 'otlp_receiver_status',
      status,
      ts: Date.now(),
    };
    this.write(state, msg);
    let payload: string;
    try {
      payload = `${JSON.stringify(msg)}\n`;
    } catch {
      return;
    }
    for (const client of [...this.clients]) {
      if (client === state || !client.subscribed) continue;
      if (!this.writeRaw(client, payload)) {
        this.dropClient(client);
      }
    }
  }

  private handleOtlpReceiverGet(state: ClientState): void {
    const handler = this.handlers?.onOtlpReceiverGet;
    if (handler === undefined) {
      const fallback = this.handlers?.getOtlpReceiverStatus?.();
      if (fallback !== undefined) {
        this.write(state, {
          type: 'otlp_receiver_status',
          status: fallback,
          ts: Date.now(),
        });
      } else {
        this.write(state, {
          type: 'error',
          message: 'OTLP 接收器状态处理器未注册',
          ts: Date.now(),
        });
      }
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((status) => {
        const resolved = status ?? this.handlers?.getOtlpReceiverStatus?.();
        if (resolved !== undefined) {
          this.write(state, {
            type: 'otlp_receiver_status',
            status: resolved,
            ts: Date.now(),
          });
        }
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleOtlpReceiverConfig(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'otlp_receiver_config' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    let enabled: boolean | undefined;
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== 'boolean') {
        this.write(state, {
          type: 'error',
          message: 'otlp_receiver_config 参数 enabled 必须是布尔值',
          ts: Date.now(),
        });
        return;
      }
      enabled = raw.enabled;
    }

    let port: number | undefined;
    if (raw.port !== undefined) {
      if (
        typeof raw.port !== 'number' ||
        !Number.isInteger(raw.port) ||
        raw.port < 1024 ||
        raw.port > 65535
      ) {
        this.write(state, {
          type: 'error',
          message: 'otlp_receiver_config 参数 port 必须是 1024..65535 之间的整数',
          ts: Date.now(),
        });
        return;
      }
      port = raw.port;
    }

    const handler = this.handlers?.onOtlpReceiverConfig;
    if (handler === undefined) {
      this.write(state, {
        type: 'error',
        message: 'OTLP 接收器配置处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    const patch: OtlpReceiverConfigPatch = {
      ...(enabled === undefined ? {} : { enabled }),
      ...(port === undefined ? {} : { port }),
    };

    void Promise.resolve()
      .then(() => handler(patch))
      .then((status) => {
        this.emitOtlpReceiverStatus(state, status);
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleOtlpToolControl(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'otlp_tool_control' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    if (typeof raw.toolId !== 'string' || !OTLP_TOOL_ID_SET.has(raw.toolId)) {
      this.write(state, {
        type: 'error',
        message: 'otlp_tool_control 参数 toolId 不受支持',
        ts: Date.now(),
      });
      return;
    }
    const toolId = raw.toolId as OtlpToolId;

    if (raw.action !== 'install' && raw.action !== 'uninstall') {
      this.write(state, {
        type: 'error',
        message: 'otlp_tool_control 参数 action 必须是 install 或 uninstall',
        ts: Date.now(),
      });
      return;
    }
    const action: OtlpToolControlAction = raw.action;

    const handler = this.handlers?.onOtlpToolControl;
    if (handler === undefined) {
      this.write(state, {
        type: 'error',
        message: 'OTLP 工具接入处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ toolId, action }))
      .then((status) => {
        this.emitOtlpReceiverStatus(state, status);
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private emitToRequesterAndSubscribers(state: ClientState, msg: IpcServerMessage): void {
    this.write(state, msg);
    let payload: string;
    try {
      payload = `${JSON.stringify(msg)}\n`;
    } catch {
      return;
    }
    for (const client of [...this.clients]) {
      if (client === state || !client.subscribed) continue;
      if (!this.writeRaw(client, payload)) {
        this.dropClient(client);
      }
    }
  }

  private handleLocalHooksRefresh(state: ClientState): void {
    const handler = this.handlers?.onLocalHooksRefresh;
    if (handler === undefined) {
      const msg = '当前服务未启用本机 Hook 盘点能力';
      this.write(state, {
        type: 'ack',
        requestType: 'local_hooks_refresh',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((snapshot) => {
        const ts = Date.now();
        this.emitToRequesterAndSubscribers(state, {
          type: 'local_hooks_update',
          snapshot,
          ts,
        });
        this.write(state, {
          type: 'ack',
          requestType: 'local_hooks_refresh',
          ok: true,
          ts,
        });
      })
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'local_hooks_refresh',
          ok: false,
          detail: msg,
          message: msg,
          ts: Date.now(),
        });
      });
  }

  private handleLocalHooksMutate(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'local_hooks_mutate' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const hookId = nonEmptyString(raw.hookId);
    if (hookId === undefined) {
      const msg = 'local_hooks_mutate 参数 hookId 必须为非空字符串';
      this.write(state, {
        type: 'ack',
        requestType: 'local_hooks_mutate',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    if (typeof raw.action !== 'string' || !LOCAL_HOOK_MUTATION_ACTIONS.has(raw.action)) {
      const msg = 'local_hooks_mutate 参数 action 非法（仅支持 mute | restore | uninstall）';
      this.write(state, {
        type: 'ack',
        requestType: 'local_hooks_mutate',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }
    const action = raw.action as LocalHookMutationAction;

    const handler = this.handlers?.onLocalHooksMutate;
    if (handler === undefined) {
      const msg = '当前服务未启用本机 Hook 治理能力';
      this.write(state, {
        type: 'ack',
        requestType: 'local_hooks_mutate',
        ok: false,
        detail: msg,
        message: msg,
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler({ hookId, action }))
      .then((result: LocalHookMutationResult) => {
        const ts = Date.now();
        this.emitToRequesterAndSubscribers(state, {
          type: 'local_hooks_mutate_result',
          result,
          ts,
        });
        this.emitToRequesterAndSubscribers(state, {
          type: 'local_hooks_update',
          snapshot: result.snapshot,
          ts,
        });
        this.write(state, {
          type: 'ack',
          requestType: 'local_hooks_mutate',
          ok: result.ok,
          detail: result.message,
          message: result.message,
          ts,
        });
      })
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        this.write(state, {
          type: 'ack',
          requestType: 'local_hooks_mutate',
          ok: false,
          detail: msg,
          message: msg,
          ts: Date.now(),
        });
      });
  }

  private handleCommandSloSuppress(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'command_slo_suppress' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const commandKey = nonEmptyString(raw.commandKey);
    const sessionId = nonEmptyString(raw.sessionId);
    const projectCwd = nonEmptyString(raw.projectCwd);
    const rawMode = raw.mode;

    const replyError = (error: string): void => {
      this.write(state, {
        type: 'command_slo_config_snapshot',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        config: DEFAULT_COMMAND_SLO_CONFIG,
        error,
        ts: Date.now(),
      });
    };

    if (commandKey === undefined || !isCommandSloSuppressMode(rawMode)) {
      replyError(
        'command_slo_suppress 缺少有效的 commandKey 或 mode（once | snooze_24h | whitelist_project | clear）',
      );
      return;
    }

    let durationMs: number | undefined;
    if (raw.durationMs !== undefined) {
      if (
        typeof raw.durationMs !== 'number' ||
        !Number.isFinite(raw.durationMs) ||
        raw.durationMs <= 0
      ) {
        replyError('command_slo_suppress 的 durationMs 必须为正有限数字');
        return;
      }
      durationMs = Math.trunc(raw.durationMs);
    }

    const handler = this.handlers?.onCommandSloSuppress;
    if (handler === undefined) {
      replyError('command_slo_suppress 处理器未注册');
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          ...(sessionId === undefined ? {} : { sessionId }),
          commandKey,
          ...(projectCwd === undefined ? {} : { projectCwd }),
          mode: rawMode,
          ...(durationMs === undefined ? {} : { durationMs }),
        }),
      )
      .then((res) => {
        const ts = Date.now();
        this.emitToRequesterAndSubscribers(state, {
          type: 'command_slo_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: res.ok,
          config: res.config,
          ...(res.error === undefined ? {} : { error: res.error }),
          ts,
        });
      })
      .catch((error: unknown) => {
        replyError(error instanceof Error ? error.message : String(error));
      });
  }

  private handleCommandSloConfigGet(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'command_slo_config_get' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const handler = this.handlers?.onCommandSloConfigGet;
    if (handler === undefined) {
      this.write(state, {
        type: 'command_slo_config_snapshot',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        config: DEFAULT_COMMAND_SLO_CONFIG,
        error: 'command_slo_config_get 处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler())
      .then((config) => {
        this.write(state, {
          type: 'command_slo_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: true,
          config,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'command_slo_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          config: DEFAULT_COMMAND_SLO_CONFIG,
          error: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleCommandSloSetSensitivity(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'command_slo_set_sensitivity' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const rawSensitivity = raw.sensitivity;
    if (!isCommandStallSensitivity(rawSensitivity)) {
      this.write(state, {
        type: 'command_slo_config_snapshot',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        config: DEFAULT_COMMAND_SLO_CONFIG,
        error:
          'command_slo_set_sensitivity 参数 sensitivity 非法（仅支持 strict_deadlock_only | balanced | off）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onCommandSloSetSensitivity;
    if (handler === undefined) {
      this.write(state, {
        type: 'command_slo_config_snapshot',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        config: DEFAULT_COMMAND_SLO_CONFIG,
        error: 'command_slo_set_sensitivity 处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(rawSensitivity))
      .then((res) => {
        this.emitToRequesterAndSubscribers(state, {
          type: 'command_slo_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: res.ok,
          config: res.config,
          ...(res.error === undefined ? {} : { error: res.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'command_slo_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          config: DEFAULT_COMMAND_SLO_CONFIG,
          error: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  private handleCommandSloRemoveOverride(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'command_slo_remove_override' }>,
  ): void {
    const raw = message as unknown as Record<string, unknown>;
    const requestId = nonEmptyString(raw.requestId);
    const key = nonEmptyString(raw.key);
    const clearAll = raw.clearAll === true;
    const handler = this.handlers?.onCommandSloRemoveOverride;

    if (handler === undefined) {
      this.write(state, {
        type: 'command_slo_config_snapshot',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        config: DEFAULT_COMMAND_SLO_CONFIG,
        error: 'command_slo_remove_override 处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    if (!clearAll && key === undefined) {
      this.write(state, {
        type: 'command_slo_config_snapshot',
        ...(requestId === undefined ? {} : { requestId }),
        ok: false,
        config: DEFAULT_COMMAND_SLO_CONFIG,
        error: 'command_slo_remove_override 缺少 key 或 clearAll: true',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() =>
        handler({
          ...(key === undefined ? {} : { key }),
          ...(clearAll ? { clearAll: true } : {}),
        }),
      )
      .then((res) => {
        this.emitToRequesterAndSubscribers(state, {
          type: 'command_slo_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: res.ok,
          config: res.config,
          ...(res.error === undefined ? {} : { error: res.error }),
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'command_slo_config_snapshot',
          ...(requestId === undefined ? {} : { requestId }),
          ok: false,
          config: DEFAULT_COMMAND_SLO_CONFIG,
          error: error instanceof Error ? error.message : String(error),
          ts: Date.now(),
        });
      });
  }

  // --------------------------------------------------------------------------
  // 安全写入
  // --------------------------------------------------------------------------

  private write(state: ClientState, message: IpcServerMessage): void {
    let payload: string;
    try {
      payload = `${JSON.stringify(message)}\n`;
    } catch {
      return;
    }
    if (!this.writeRaw(state, payload)) {
      this.dropClient(state);
    }
  }

  private writeRaw(state: ClientState, payload: string): boolean {
    if (state.closed) return false;
    const socket = state.socket;
    if (socket.destroyed || !socket.writable) return false;
    try {
      socket.write(payload);
      return true;
    } catch {
      return false;
    }
  }
}
